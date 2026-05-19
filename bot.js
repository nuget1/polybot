const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const WHALE_THRESHOLD = 2000;
const SHARK_THRESHOLD = 500;
const DEFAULT_MIN_CONFLUENCE_SCORE = 55;
let MIN_CONFLUENCE_SCORE = DEFAULT_MIN_CONFLUENCE_SCORE;
const MIN_LIQUIDITY = 5000;          // must have at least $5K liquidity to exit
const MAX_PROB = 0.90;               // exclude near-certain markets (>90%)
const MIN_PROB = 0.10;               // exclude near-certain markets (<10%)
const POLL_INTERVAL_MS = 30 * 1000;
const RESOLUTION_CHECK_INTERVAL_MS = 5 * 60 * 1000; // check resolutions every 5 mins
const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
// Use Railway persistent volume if available, otherwise /tmp (resets on redeploy)
const PERSIST_DIR = fs.existsSync("/data") ? "/data" : "/tmp";
const PERSIST_FILE = path.join(PERSIST_DIR, "polysignal_trades.json");

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// ─── State ────────────────────────────────────────────────────────────────────

const marketCache = new Map();
const seenTradeIds = new Set();
const recentTrades = new Map();
const lastAlertState = new Map();
let tradeLog = [];
let pendingResolution = new Map();
let alertCountByMarket = new Map();   // "marketId|side" → count of alerts (per side, for pyramid scaling)

let lastPollTime = null;
let totalAlertsSent = 0;
let isPolling = false;

// ─── Persistence ──────────────────────────────────────────────────────────────

function saveTrades() {
  try {
    const data = {
      tradeLog,
      pendingResolution: [...pendingResolution.entries()],
      alertCountByMarket: [...alertCountByMarket.entries()],
      totalAlertsSent,
    };
    fs.writeFileSync(PERSIST_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error("[PERSIST] Save failed:", e.message);
  }
}

function loadTrades() {
  try {
    if (!fs.existsSync(PERSIST_FILE)) return;
    const data = JSON.parse(fs.readFileSync(PERSIST_FILE, "utf8"));
    if (data.tradeLog) tradeLog.push(...data.tradeLog);
    if (data.pendingResolution) {
      let dropped = 0;
      for (const [k, v] of data.pendingResolution) {
        // v35: validate that the stored key is a real conditionId (0x + 64 hex)
        if (typeof k === "string" && /^0x[a-fA-F0-9]{64}$/.test(k)) {
          pendingResolution.set(k, v);
        } else {
          dropped++;
        }
      }
      if (dropped > 0) console.log(`[PERSIST] Dropped ${dropped} pending entries with invalid IDs (legacy bug)`);
    }
    if (data.alertCountByMarket) {
      let droppedCounts = 0;
      for (const [k, v] of data.alertCountByMarket) {
        if (typeof k !== "string" || !k.includes("|")) {
          droppedCounts++;
          continue;
        }
        const sidePart = (k.split("|")[1] || "").toLowerCase();
        // Drop legacy keys: BUY/SELL collision (v41 bug) AND YES/NO collapse (v44 bug)
        // YES/NO conflated opposite outcomes of binary markets like "Paper Rex" vs "T1".
        if (["buy", "sell", "yes", "no"].includes(sidePart)) {
          droppedCounts++;
          continue;
        }
        alertCountByMarket.set(k, v);
      }
      if (droppedCounts > 0) console.log(`[PERSIST] Dropped ${droppedCounts} legacy pyramid keys (collapsed side bugs)`);
    }
    if (data.totalAlertsSent) totalAlertsSent = data.totalAlertsSent;

    // After loading: for each pending entry, find its tradeLog twin and replace the
    // pendingResolution value with that tradeLog object reference. This way when the
    // resolver mutates entry.result, it also updates the version in tradeLog.
    let relinked = 0;
    for (const [k, pendingEntry] of pendingResolution.entries()) {
      const twin = tradeLog.find(t => t.id === pendingEntry.id);
      if (twin) {
        pendingResolution.set(k, twin);
        relinked++;
      }
    }
    if (relinked > 0) console.log(`[PERSIST] Re-linked ${relinked} pending entries to tradeLog`);

    // BACKFILL: tradeLog entries marked "pending" whose markets are NOT in pendingResolution
    // are orphaned (their resolution was lost in an old version). Re-add them so the resolver retries.
    let recovered = 0;
    for (const t of tradeLog) {
      if (t.result === "pending" && t.marketId && !pendingResolution.has(t.marketId)) {
        if (typeof t.marketId === "string" && /^0x[a-fA-F0-9]{64}$/.test(t.marketId)) {
          pendingResolution.set(t.marketId, t);
          recovered++;
        }
      }
    }
    if (recovered > 0) console.log(`[PERSIST] Recovered ${recovered} orphaned pending tradeLog entries for re-check`);

    console.log(`[PERSIST] Loaded ${tradeLog.length} trades, ${pendingResolution.size} pending resolutions, ${alertCountByMarket.size} markets tracked`);
  } catch (e) {
    console.error("[PERSIST] Load failed:", e.message);
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatUSD(n) {
  if (n >= 1000) return `$${Math.round(n / 1000)}K`;
  return `$${Math.round(n)}`;
}

function getTier(usd) {
  if (usd >= WHALE_THRESHOLD) return { label: "WHALE", icon: "🐋" };
  if (usd >= SHARK_THRESHOLD) return { label: "SHARK", icon: "🦈" };
  return null;
}

function getMarketId(market) {
  // Only accept proper conditionId hex strings (0x + 64 hex chars = 66 total).
  // Falling back to numeric `market.id` causes resolver to mis-match against unrelated old markets.
  const candidates = [market.conditionId, market.condition_id, market.marketId];
  for (const c of candidates) {
    if (typeof c === "string" && /^0x[a-fA-F0-9]{64}$/.test(c)) {
      return c;
    }
  }
  return null;
}

function parseOutcomePrices(market) {
  try {
    const raw = market?.outcomePrices;
    if (!raw) return [];
    if (Array.isArray(raw)) return raw.map(parseFloat);
    if (typeof raw === "string") return JSON.parse(raw).map(parseFloat);
  } catch { return []; }
  return [];
}

function parseOutcomes(market) {
  try {
    const raw = market?.outcomes;
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    if (typeof raw === "string") return JSON.parse(raw);
  } catch { return []; }
  return [];
}

function buildPolymarketUrl(trade, market) {
  if (trade?.eventSlug) return `https://polymarket.com/event/${trade.eventSlug}`;
  if (trade?.slug) return `https://polymarket.com/event/${trade.slug}`;
  if (market?.slug) return `https://polymarket.com/event/${market.slug}`;
  const q = encodeURIComponent(market?.question || "");
  return `https://polymarket.com/search?q=${q}`;
}

function isTooSimilar(marketId, score, side) {
  const last = lastAlertState.get(marketId);
  if (!last) return false;
  const withinWindow = Date.now() - last.timestamp < 5 * 60 * 1000;
  return withinWindow && last.side === side && score <= last.score;
}

function recordAlert(marketId, score, side) {
  lastAlertState.set(marketId, { score, side, timestamp: Date.now() });
}

function getStats(windowMs = null, filterFn = null) {
  const now = Date.now();
  let filtered = windowMs
    ? tradeLog.filter((t) => now - t.timestamp <= windowMs)
    : tradeLog;
  if (filterFn) filtered = filtered.filter(filterFn);
  const total = filtered.length;
  if (total === 0) return null;
  const wins = filtered.filter((t) => t.result === "win").length;
  const losses = filtered.filter((t) => t.result === "loss").length;
  const pending = filtered.filter((t) => t.result === "pending").length;
  const winRate = wins + losses > 0 ? Math.round((wins / (wins + losses)) * 100) : 0;
  return { total, wins, losses, pending, winRate };
}

function getWindowStats(filterFn = null) {
  const h24 = getStats(24 * 60 * 60 * 1000, filterFn);
  const d3  = getStats(3 * 24 * 60 * 60 * 1000, filterFn);
  const d7  = getStats(7 * 24 * 60 * 60 * 1000, filterFn);
  return { h24, d3, d7 };
}

// Predicates for slicing the log
const isPyramid = (t) => (t.alertCount || 1) >= 2;
const isFirstAlert = (t) => (t.alertCount || 1) === 1;
const isSplitAlert = (t) => t.isSplit === true;

// Bet sizing — must match suggested bets in alert messages
function getBetSize(alertCount) {
  if (alertCount === 1) return 100;
  if (alertCount === 2) return 100;
  if (alertCount === 3) return 150;
  return 50; // alert 4+
}

// PnL for a single resolved trade. Each alert is its own bet at its own entry price.
//   Win:  return = bet / entryPrice (e.g. $100 at 30¢ → $333.33 if it wins)
//   Loss: return = $0
//   Missing entryPrice: returns skipped:true so we can count "not analyzable" separately
//   Pending: returns null
function pnlForTrade(t) {
  if (t.result !== "win" && t.result !== "loss") return null;
  const alertCount = t.alertCount || 1;
  const bet = getBetSize(alertCount);
  const entry = parseFloat(t.entryPrice || 0);
  if (!entry || entry <= 0 || entry >= 1) return { bet: 0, returned: 0, pnl: 0, skipped: true };
  const returned = t.result === "win" ? bet / entry : 0;
  return { bet, returned, pnl: returned - bet, skipped: false };
}

function aggregatePnL(trades) {
  let totalBet = 0, totalReturned = 0, count = 0, wins = 0, losses = 0, skipped = 0;
  for (const t of trades) {
    const p = pnlForTrade(t);
    if (!p) continue;
    if (p.skipped) { skipped++; continue; }
    totalBet += p.bet;
    totalReturned += p.returned;
    count++;
    if (t.result === "win") wins++;
    else if (t.result === "loss") losses++;
  }
  const net = totalReturned - totalBet;
  const roi = totalBet > 0 ? (net / totalBet) * 100 : 0;
  return { totalBet, totalReturned, net, roi, count, wins, losses, skipped };
}


// ─── Market Filters ───────────────────────────────────────────────────────────

function isShortDuration(market) {
  const endDate = market.endDate || market.end || market.resolutionTime || market.closeTime;
  if (!endDate) return true;
  const end = new Date(endDate);
  const hoursUntilEnd = (end - Date.now()) / (1000 * 60 * 60);
  return hoursUntilEnd > 0 && hoursUntilEnd <= 48;
}

function getResolutionLabel(market) {
  const endDate = market.endDate || market.end || market.resolutionTime || market.closeTime;
  if (!endDate) return null;
  const end = new Date(endDate);
  const hoursUntilEnd = (end - Date.now()) / (1000 * 60 * 60);
  const phTime = end.toLocaleString("en-PH", {
    timeZone: "Asia/Manila",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  if (hoursUntilEnd < 1) return `⏰ Resolves in <1 hour (${phTime} PHT)`;
  if (hoursUntilEnd < 6) return `⏰ Resolves in ~${Math.round(hoursUntilEnd)}h — ${phTime} PHT`;
  if (hoursUntilEnd < 24) return `⏰ Resolves today at ${phTime} PHT`;
  return `⏰ Resolves ${phTime} PHT`;
}

// Category detection from market question/tags
function getMarketCategory(market) {
  const text = (market.question || market.title || market.category || "").toLowerCase();
  const tags = (market.tags || []).map(t => (t.label || t.slug || "").toLowerCase()).join(" ");
  const full = `${text} ${tags}`;

  if (/military|war|troops|strike|missile|attack|invasion|conflict|nato|bomb|nuclear|weapon|army|airstr/.test(full)) return "MILITARY";
  if (/election|president|congress|senate|vote|poll|democrat|republican|political|minister|govern/.test(full)) return "POLITICS";
  if (/geopolit|sanction|treaty|diplomat|un |united nations|territory|border|ceasefire/.test(full)) return "GEOPOLITICS";
  if (/bitcoin|ethereum|crypto|btc|eth|sol|token|defi|blockchain|nft|coin/.test(full)) return "CRYPTO";
  if (/nba|nfl|mlb|nhl|soccer|football|basketball|tennis|golf|sports|match|game|tournament|championship/.test(full)) return "SPORTS";
  if (/fed|gdp|inflation|recession|rate|economy|market|stock|nasdaq|s&p|oil|gold/.test(full)) return "ECONOMY";
  return "OTHER";
}

// ─── Fetch Markets ────────────────────────────────────────────────────────────

async function fetchTopMarkets() {
  try {
    // Build 48hr window timestamps for expiry-based fetching
    const now = Math.floor(Date.now() / 1000);
    const in72hrs = now + (72 * 60 * 60);

    // Primary: fetch markets expiring within 72hrs directly (catches ALL expiring markets)
    // Also fetch top volume as backup to catch any the expiry query misses
    const [expiryRes, volRes] = await Promise.all([
      axios.get(`${GAMMA_API}/markets?active=true&closed=false&limit=100&order=endDate&ascending=true&endDateMin=${now}&endDateMax=${in72hrs}`, { timeout: 10000 }),
      axios.get(`${GAMMA_API}/markets?active=true&closed=false&limit=50&order=volume&ascending=false`, { timeout: 10000 }),
    ]);

    const all = [...(expiryRes.data || []), ...(volRes.data || [])];
    const seen = new Set();
    const merged = [];

    for (const m of all) {
      const id = getMarketId(m);
      if (!id || seen.has(id)) continue;
      seen.add(id);

      // Filter: min liquidity
      const liq = parseFloat(m.liquidity ?? 0);
      if (liq < MIN_LIQUIDITY) continue;

      // Filter: odds must be in tradeable range
      const prices = parseOutcomePrices(m);
      const prob = prices[0] ?? 0.5;
      if (prob > MAX_PROB || prob < MIN_PROB) continue;

      // Filter: skip spread, prop, and totals markets (unreliable price mapping)
      const q = (m.question || "").toLowerCase();
      if (/spread|\+\d\.5|\-\d\.5|over\/under|totals|1st half|2nd half|assists|rebounds|points scored/.test(q)) continue;

      merged.push(m);
      marketCache.set(id, m);
    }

    // Apply 48hr filter to the volume batch (expiry batch is already filtered by API)
    const shortDuration = merged.filter(isShortDuration);
    console.log(`[MARKETS] ${all.length} fetched → ${merged.length} pass filters → ${shortDuration.length} within 72hrs`);
    return shortDuration;
  } catch (e) {
    console.error("[MARKETS] Fetch failed:", e.message);
    return [];
  }
}

// ─── Fetch Trades ─────────────────────────────────────────────────────────────

async function fetchTrades(market) {
  const id = getMarketId(market);
  if (!id) return [];

  const endpoints = [
    `${DATA_API}/trades?market=${id}&limit=20`,
    `${DATA_API}/trades?conditionId=${id}&limit=20`,
  ];

  for (const url of endpoints) {
    try {
      const res = await axios.get(url, { timeout: 8000 });
      const data = res.data;
      const trades = data?.data || (Array.isArray(data) ? data : []);
      if (trades.length > 0) {
        console.log(`[TRADES] ${trades.length} trades for ${id.slice(0, 12)}...`);
        return trades;
      }
    } catch (e) {
      console.log(`[TRADES] Failed: ${e.message}`);
    }
  }
  return [];
}

// ─── Confluence Scoring ───────────────────────────────────────────────────────

function scoreConfluence(marketId, triggerTrade, market) {
  let score = 0;
  const signals = [];
  const trades = recentTrades.get(marketId) || [];

  const tradeUSD = triggerTrade.usd;
  const prices = parseOutcomePrices(market);
  const prob = prices[0] ?? 0.5;
  const liquidity = parseFloat(market?.liquidity ?? 0);
  const volume = parseFloat(market?.volume ?? 0);
  const category = getMarketCategory(market);

  // Signal 1: Trade size tier
  if (tradeUSD >= 25000) {
    score += 35;
    signals.push(`⚡ Mega Whale (${formatUSD(tradeUSD)})`);
  } else if (tradeUSD >= 10000) {
    score += 25;
    signals.push(`⚡ Whale Trade (${formatUSD(tradeUSD)})`);
  } else if (tradeUSD >= WHALE_THRESHOLD) {
    score += 18;
    signals.push(`⚡ Whale Entry (${formatUSD(tradeUSD)})`);
  } else {
    score += 10;
    signals.push(`⚡ Shark Entry (${formatUSD(tradeUSD)})`);
  }

  // Signal 2: Multiple trades in 30 min window
  const windowTrades = trades.filter(
    (t) => t.usd >= SHARK_THRESHOLD && Date.now() - t.timestamp < 30 * 60 * 1000
  );
  if (windowTrades.length >= 4) {
    score += 30;
    signals.push(`📈 ${windowTrades.length}x Trades (30min)`);
  } else if (windowTrades.length === 3) {
    score += 22;
    signals.push(`📈 3x Trades (30min)`);
  } else if (windowTrades.length === 2) {
    score += 15;
    signals.push(`📈 2x Trades (30min)`);
  }

  // Signal 3: Escalating size
  if (windowTrades.length >= 2) {
    const sorted = [...windowTrades].sort((a, b) => a.timestamp - b.timestamp);
    const isEscalating = sorted.every((t, i) => i === 0 || t.usd >= sorted[i - 1].usd * 0.9);
    if (isEscalating) {
      score += 15;
      signals.push(`🔼 Escalating Size`);
    }
  }

  // Signal 4: Directional momentum
  if (Math.abs(prob - 0.5) > 0.25) {
    score += 20;
    signals.push(`🎯 Strong Momentum (${Math.round(prob * 100)}% YES)`);
  } else if (Math.abs(prob - 0.5) > 0.15) {
    score += 12;
    signals.push(`🎯 Momentum (${Math.round(prob * 100)}% YES)`);
  } else if (Math.abs(prob - 0.5) > 0.08) {
    score += 6;
    signals.push(`🎯 Slight Lean (${Math.round(prob * 100)}% YES)`);
  }

  // Signal 5: Thin book
  if (liquidity > 0 && liquidity < 50000) {
    score += 15;
    signals.push(`⚠️ Thin Market ($${Math.round(liquidity / 1000)}K liq)`);
  } else if (liquidity > 0 && tradeUSD / liquidity > 0.05) {
    score += 10;
    signals.push(`⚠️ Thin Book (${Math.round((tradeUSD / liquidity) * 100)}% of liq)`);
  }

  // Signal 6: One-sided buying
  if (windowTrades.length >= 2) {
    const sides = windowTrades.map((t) => t.side);
    const dominant = sides.filter((s) => s === triggerTrade.side).length;
    if (dominant === sides.length) {
      score += 15;
      signals.push(`🔁 One-Sided (all ${triggerTrade.side})`);
    }
  }

  // Signal 7: High volume-to-liquidity ratio (market being heavily traded vs its size)
  if (liquidity > 0 && volume > 0) {
    const volLiqRatio = volume / liquidity;
    if (volLiqRatio > 5) {
      score += 20;
      signals.push(`🔥 Heavy Activity (vol ${Math.round(volLiqRatio)}x liquidity)`);
    } else if (volLiqRatio > 2) {
      score += 10;
      signals.push(`📊 Active Market (vol ${Math.round(volLiqRatio)}x liquidity)`);
    }
  }

  // Signal 8: Contrarian flag — whale betting against the dominant side
  const dominantSide = prob > 0.5 ? "YES" : "NO";
  const isContrarian = triggerTrade.side !== dominantSide && tradeUSD >= WHALE_THRESHOLD;
  if (isContrarian) {
    score += 20;
    signals.push(`🔀 Contrarian Whale (betting ${triggerTrade.side} at ${Math.round(prob * 100)}% YES)`);
  }

  // Category shown for context but doesn't affect score (sample too small)
  return { score: Math.min(Math.max(score, 0), 100), signals, prob, category };
}

// ─── Send Alert ───────────────────────────────────────────────────────────────

async function sendAlert(marketId, trade, market, score, signals, prob, category) {
  const tier = getTier(trade.usd);
  const confidence = score >= 85 ? "🔥 VERY HIGH" : score >= 70 ? "✅ HIGH" : "👀 MODERATE";

  const outcomes = parseOutcomes(market);
  const isMultiOption = outcomes.length > 2;

  const tradedOutcome = trade.outcomeName || trade.outcome || (Array.isArray(outcomes) && typeof trade.outcomeIndex === "number" ? outcomes[trade.outcomeIndex] : null) || trade.side;

  // Use live price from trade object directly (most accurate, real-time)
  // trade.price = price per share at time of trade (e.g. 0.28 = 28%)
  const livePrice = parseFloat(trade.price || 0);
  // Validate price is in realistic range (0.10 to 0.90 matches our odds filter)
  const pct = (livePrice >= 0.01 && livePrice <= 0.99) ? `${Math.round(livePrice * 100)}%` : "N/A";

  // Pyramid scaling — track alert count PER MARKET + SIDE
  // (so an "Over" pyramid is independent from an "Under" pyramid on the same market)
  // Pyramid key uses tradedOutcome (e.g. "Paper Rex" or "T1"), NOT trade.side ("BUY"/"SELL").
  // Two whales both BUYing but on different outcomes are betting OPPOSITE sides — that's a split, not a pyramid.
  const pyramidKey = `${marketId}|${(tradedOutcome || trade.side || "").toString().toLowerCase().trim()}`;
  const alertCount = (alertCountByMarket.get(pyramidKey) || 0) + 1;
  alertCountByMarket.set(pyramidKey, alertCount);

  // Detect SPLIT — has the OPPOSITE side already had alerts on this market?
  let oppositeSideCount = 0;
  for (const [k, v] of alertCountByMarket.entries()) {
    if (k.startsWith(`${marketId}|`) && k !== pyramidKey) {
      oppositeSideCount += v;
    }
  }
  const isSplit = oppositeSideCount > 0;

  let topBanner = "";
  let pyramidLine = "";
  if (alertCount === 1 && isSplit) {
    // First alert, but opposing whales already alerted — keep this in the body
    pyramidLine = `⚖️ *SPLIT — opposing whales* (${oppositeSideCount}x other side)`;
  } else if (alertCount === 2) {
    topBanner = `🔥 *PYRAMID 2nd · ${tradedOutcome}* — Suggested: *$100*`;
    if (isSplit) pyramidLine = `⚖️ _${oppositeSideCount}x opposing alerts on other side_`;
  } else if (alertCount === 3) {
    topBanner = `🔥🔥 *PYRAMID 3rd · ${tradedOutcome}* — Add *$150* (total: $250)`;
    if (isSplit) pyramidLine = `⚖️ _${oppositeSideCount}x opposing alerts on other side_`;
  } else if (alertCount >= 4) {
    topBanner = `🔥🔥🔥 *PYRAMID ${alertCount}th · ${tradedOutcome}* — Add *$50* (total: $${250 + 50 * (alertCount - 3)})`;
    if (isSplit) pyramidLine = `⚖️ _${oppositeSideCount}x opposing alerts on other side_`;
  }
  // Note: alertCount === 1 with no split has no pyramidLine (clean alert, no clutter)

  const marketTypeLine = isMultiOption
    ? `🔢 *${outcomes.length} options market*`
    : `🔢 *Binary market (YES/NO)*`;

  const resolutionLine = getResolutionLabel(market) || "";
  const url = buildPolymarketUrl(trade, market);

  // Category label
  const categoryIcons = {
    MILITARY: "🎖️ Military",
    POLITICS: "🏛️ Politics",
    GEOPOLITICS: "🌍 Geopolitics",
    CRYPTO: "🪙 Crypto",
    SPORTS: "🏆 Sports",
    ECONOMY: "📉 Economy",
    OTHER: "📋 Other",
  };
  const categoryLabel = categoryIcons[category] || "📋 Other";

  const endDate = market?.endDate || market?.end || market?.resolutionTime || market?.closeTime || null;
  const tradeEntry = {
    id: `trade-${Date.now()}`,
    marketId,
    market: market?.question || marketId,
    tradedOutcome,
    side: trade.side,
    score,
    usd: trade.usd,
    entryPrice: parseFloat(trade.price) || 0, // price per share at trade time (e.g. 0.42 = 42%)
    alertCount,
    isSplit,
    oppositeSideCount,
    result: "pending",
    timestamp: Date.now(),
    endDate,
    url,
    resolveChecked: false,
  };
  tradeLog.push(tradeEntry);
  if (endDate) pendingResolution.set(marketId, tradeEntry);
  saveTrades();

  const stats = getStats();
  const statsLine = stats && stats.total > 1
    ? `\n📊 *Session:* ${stats.wins}W / ${stats.losses}L (${stats.winRate}% WR)`
    : "";

  const msg = `${topBanner ? `${topBanner}\n` : ""}
*${confidence} CONFLUENCE — ${tier.icon} ${tier.label}*
━━━━━━━━━━━━━━━━━━━━━━

📋 *Market:*
${market?.question || marketId}
${marketTypeLine}  |  ${categoryLabel}
${resolutionLine}
${pyramidLine ? `\n${pyramidLine}\n` : ""}
💸 *Trigger:* ${formatUSD(trade.usd)} on *${tradedOutcome}*
📊 *${tradedOutcome} Price:* ${pct}  |  *Score:* ${score}/100

*Confluence signals:*
${signals.map((s) => `  • ${s}`).join("\n")}

💰 *Suggested Side:* *${tradedOutcome}*
${statsLine}
📝 _Result will be auto-logged when market resolves_

🔗 [View on Polymarket](${url})
━━━━━━━━━━━━━━━━━━━━━━
`.trim();

  await bot.sendMessage(CHAT_ID, msg, {
    parse_mode: "Markdown",
    disable_web_page_preview: true,
  });

  recordAlert(marketId, score, trade.side);
  totalAlertsSent++;
  console.log(`[ALERT] ${tier.label} | ${category} | Score:${score} | ${formatUSD(trade.usd)} | ${tradedOutcome} | ${market?.question?.slice(0, 40)}`);
}


// ─── Auto Resolution Checker ──────────────────────────────────────────────────

async function checkResolutions() {
  if (pendingResolution.size === 0) return;
  console.log(`[RESOLVE] Checking ${pendingResolution.size} pending markets...`);

  for (const [marketId, entry] of pendingResolution.entries()) {
    try {
      // Use conditionId param and check closed markets too
      const res = await axios.get(
        `${GAMMA_API}/markets?condition_ids=${marketId}&limit=1&closed=true`,
        { timeout: 8000 }
      );

      // Also try without closed filter in case it's still indexed as active
      const res2 = await axios.get(
        `${GAMMA_API}/markets?condition_ids=${marketId}&limit=1`,
        { timeout: 8000 }
      );

      const market = res.data?.[0] || res2.data?.[0];
      if (!market) continue;

      console.log(`[RESOLVE] Market state: closed=${market.closed} umaResolutionStatus=${market.umaResolutionStatus} outcomePrices=${JSON.stringify(market.outcomePrices)} outcomes=${JSON.stringify(market.outcomes)}`);

      // V2 resolution: market is resolved when umaResolutionStatus === "resolved"
      // The winning outcome has outcomePrices = "1", the losing one = "0"
      const umaStatus = (market.umaResolutionStatus || "").toString().toLowerCase();
      const isResolved = umaStatus === "resolved";

      if (!isResolved) continue;

      // Parse outcomes + prices (both are JSON-string-encoded arrays in V2)
      let outcomes, prices;
      try {
        outcomes = typeof market.outcomes === "string" ? JSON.parse(market.outcomes) : market.outcomes;
        prices = typeof market.outcomePrices === "string" ? JSON.parse(market.outcomePrices) : market.outcomePrices;
      } catch (e) {
        console.log(`[RESOLVE] Failed to parse outcomes/prices: ${e.message}`);
        continue;
      }

      if (!Array.isArray(outcomes) || !Array.isArray(prices) || outcomes.length !== prices.length) {
        console.log(`[RESOLVE] Outcomes/prices malformed, skipping`);
        continue;
      }

      // Find winning outcome — the one whose price is "1" (or 1)
      let winningOutcome = null;
      for (let i = 0; i < outcomes.length; i++) {
        const p = parseFloat(prices[i]);
        if (p === 1 || p > 0.99) {
          winningOutcome = outcomes[i];
          break;
        }
      }

      if (!winningOutcome) {
        console.log(`[RESOLVE] No outcome has price=1, market may be 50/50 or unresolved`);
        continue;
      }

      // Compare winning outcome to what we traded
      const tradedStr = (entry.tradedOutcome || entry.side || "").toString().toLowerCase().trim();
      const winnerStr = winningOutcome.toString().toLowerCase().trim();

      const result = winnerStr === tradedStr ? "win" : "loss";
      console.log(`[RESOLVE] ${entry.market.slice(0, 40)} → traded ${tradedStr}, won ${winnerStr} → ${result.toUpperCase()}`);

      entry.result = result;
      entry.resolveChecked = true;
      pendingResolution.delete(marketId);

      // Also update ALL matching entries in tradeLog (1st alert + pyramids on same market)
      // pendingResolution and tradeLog hold separate object refs after a load() — must update both
      let tradeLogUpdated = 0;
      for (const t of tradeLog) {
        if (t.marketId === marketId && t.result === "pending") {
          // Each trade entry knows its own side; recompute win/loss per entry
          const tradeStr = (t.tradedOutcome || t.side || "").toString().toLowerCase().trim();
          t.result = tradeStr === winnerStr ? "win" : "loss";
          t.resolveChecked = true;
          tradeLogUpdated++;
        }
      }
      console.log(`[RESOLVE] Updated ${tradeLogUpdated} tradeLog entries for ${marketId.slice(0, 12)}...`);

      // Clear all per-side counters for this market on resolution
      for (const key of [...alertCountByMarket.keys()]) {
        if (key.startsWith(`${marketId}|`)) alertCountByMarket.delete(key);
      }
      saveTrades();

      const phTime = new Date().toLocaleString("en-PH", {
        timeZone: "Asia/Manila",
        month: "short", day: "numeric",
        hour: "numeric", minute: "2-digit", hour12: true,
      });

      const { h24, d3, d7 } = getWindowStats();
      const fmtWindow = (w) => w ? `${w.wins}W/${w.losses}L (${w.winRate}% WR)` : "No data yet";

      const icon = result === "win" ? "✅" : "❌";
      const label = result === "win" ? "WIN" : "LOSS";

      // Compute this trade's PnL + running totals
      const thisPnL = pnlForTrade(entry);
      let pnlSection = "";
      if (thisPnL && !thisPnL.skipped) {
        const sign = thisPnL.pnl >= 0 ? "+" : "-";
        const ic = thisPnL.pnl >= 0 ? "🟢" : "🔴";
        pnlSection = `\n💰 *This trade PnL:* ${ic} ${sign}$${Math.abs(thisPnL.pnl).toFixed(2)}` +
                     `\n   ($${thisPnL.bet} bet @ ${(parseFloat(entry.entryPrice) * 100).toFixed(0)}% → $${thisPnL.returned.toFixed(2)})`;
      }

      const allTimePnL = aggregatePnL(tradeLog.filter(t => t.result === "win" || t.result === "loss"));
      let totalPnLLine = "";
      if (allTimePnL.count > 0) {
        const sign = allTimePnL.net >= 0 ? "+" : "-";
        const ic = allTimePnL.net >= 0 ? "🟢" : "🔴";
        totalPnLLine = `\n📈 *All-time PnL:* ${ic} ${sign}$${Math.abs(allTimePnL.net).toFixed(2)} (${allTimePnL.roi.toFixed(1)}% ROI)`;
      }

      const msg = `
${icon} *MARKET RESOLVED — ${label}*
━━━━━━━━━━━━━━━━━━━━━━

📋 ${entry.market.slice(0, 80)}

🎯 *Your side:* ${entry.tradedOutcome || entry.side}
🏆 *Winner:* ${winningOutcome || "N/A"}
💸 *Trade size:* ${formatUSD(entry.usd)}
📊 *Score:* ${entry.score}/100
⏱ *Resolved:* ${phTime} PHT${pnlSection}${totalPnLLine}

📈 *Win Rate Breakdown:*
24h: ${fmtWindow(h24)}
3d:  ${fmtWindow(d3)}
7d:  ${fmtWindow(d7)}

🔗 [View on Polymarket](${entry.url || "https://polymarket.com"})
━━━━━━━━━━━━━━━━━━━━━━`.trim();

      await bot.sendMessage(CHAT_ID, msg, {
        parse_mode: "Markdown",
        disable_web_page_preview: true,
      });

      console.log(`[RESOLVE] ${label} — ${entry.market.slice(0, 50)}`);
      await new Promise((r) => setTimeout(r, 1000));

    } catch (e) {
      console.log(`[RESOLVE] Error checking ${marketId}: ${e.message}`);
    }
  }
}

// ─── Poll Loop ────────────────────────────────────────────────────────────────

async function pollMarkets() {
  if (isPolling) return;
  isPolling = true;

  try {
    const markets = await fetchTopMarkets();
    lastPollTime = new Date();

    for (const market of markets) {
      const marketId = getMarketId(market);
      if (!marketId) continue;

      const trades = await fetchTrades(market);
      if (!trades.length) continue;

      for (const trade of trades) {
        const tradeId = trade.id || trade.tradeId || trade.transactionHash || `${marketId}-${trade.timestamp}`;
        if (seenTradeIds.has(tradeId)) continue;
        seenTradeIds.add(tradeId);

        const usd = parseFloat(trade.usdcSize || 0) || parseFloat(trade.size || 0) * parseFloat(trade.price || 0);
        const sideRaw = (trade.side || "").toString().toUpperCase();
        const outcomeRaw = (trade.outcome || "").toString().toUpperCase();
        const side = sideRaw === "BUY" || outcomeRaw === "YES" || trade.outcomeIndex === 0 ? "YES" : "NO";

        // Capture the actual outcome name (Paper Rex / T1 / Over / Under / Yes / No)
        // so pyramid grouping uses the real outcome, not a collapsed YES/NO that conflates
        // opposite sides of a same-market binary (e.g. BUY Paper Rex and BUY T1 are NOT the same side).
        const outcomesArr = parseOutcomes(market);
        let outcomeName = trade.outcome || "";
        if (!outcomeName && Array.isArray(outcomesArr) && typeof trade.outcomeIndex === "number") {
          outcomeName = outcomesArr[trade.outcomeIndex] || "";
        }
        if (!outcomeName) outcomeName = side; // last-resort fallback

        const enrichedTrade = { ...trade, usd, side, outcomeName, timestamp: Date.now() };

        if (!recentTrades.has(marketId)) recentTrades.set(marketId, []);
        const stored = recentTrades.get(marketId);
        stored.push(enrichedTrade);
        if (stored.length > 100) stored.shift();

        if (usd < SHARK_THRESHOLD) continue;
        const tier = getTier(usd);
        if (!tier) continue;

        console.log(`[${tier.label}] ${formatUSD(usd)} | ${market.question?.slice(0, 40)}`);

        const { score, signals, prob, category } = scoreConfluence(marketId, enrichedTrade, market);
        console.log(`[SCORE] ${score}/100 | ${category}`);

        if (score < MIN_CONFLUENCE_SCORE) continue;
        if (isTooSimilar(marketId, score, side)) {
          console.log(`[SKIP] Too similar`);
          continue;
        }

        await sendAlert(marketId, enrichedTrade, market, score, signals, prob, category);
      }

      await new Promise((r) => setTimeout(r, 200));
    }
  } catch (e) {
    console.error("[POLL ERROR]", e.message);
  }

  if (seenTradeIds.size > 10000) {
    const arr = [...seenTradeIds];
    arr.slice(0, 5000).forEach((id) => seenTradeIds.delete(id));
  }

  isPolling = false;
}

// ─── Commands ─────────────────────────────────────────────────────────────────

bot.onText(/\/help/, (msg) => {
  bot.sendMessage(msg.chat.id,
    `📖 *PolySignal Commands*\n\n` +
    `/scan — manual market scan now\n` +
    `/status — bot health\n` +
    `/top — top 5 active markets\n` +
    `/results — win rate (24h/3d/7d/all)\n` +
    `/pnl — profit & loss + ROI breakdown\n` +
    `/pyramid — active pyramid positions\n` +
    `/pending — list pending markets (with IDs)\n` +
    `/checkresolve — debug a stuck market: \`/checkresolve <id>\`\n` +
    `/setscore — view or change min score\n` +
    `/export — download all trade data as JSON\n` +
    `/chatid — your chat ID\n` +
    `/help — this menu`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/^\/setscore(?:\s+(\S+))?$/, (msg, match) => {
  const arg = match[1];

  if (!arg) {
    bot.sendMessage(msg.chat.id,
      `🎯 *Min Score Threshold*\n\nCurrent: *${MIN_CONFLUENCE_SCORE}/100*\nDefault: ${DEFAULT_MIN_CONFLUENCE_SCORE}/100\n\nUsage: \`/setscore 45\`\nValid range: 1–100\n\n_In-memory only — resets to ${DEFAULT_MIN_CONFLUENCE_SCORE} on bot restart._`,
      { parse_mode: "Markdown" }
    );
    return;
  }

  const newScore = parseInt(arg, 10);
  if (isNaN(newScore) || newScore < 1 || newScore > 100) {
    bot.sendMessage(msg.chat.id, `❌ Invalid value. Send a number between 1 and 100.\n\nExample: \`/setscore 45\``, { parse_mode: "Markdown" });
    return;
  }

  const old = MIN_CONFLUENCE_SCORE;
  MIN_CONFLUENCE_SCORE = newScore;
  console.log(`[CONFIG] Min score changed: ${old} → ${newScore}`);
  bot.sendMessage(msg.chat.id,
    `✅ *Min score updated*\n\n${old} → *${newScore}*\n\n_New alerts will use this threshold immediately._`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(msg.chat.id,
    `👋 *PolySignal Bot v47 is live!*\n\n🐋 Whale: $2,000+ | 🦈 Shark: $500+\n📊 Odds range: 10%–90%\n💧 Min liquidity: $5,000\n⏱ Markets resolving within 72hrs\n🔀 Pyramid alerts on multi-touch markets (80% WR)\n\nType /help for the full command list.\n*Quick:* /scan /status /top /results`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/scan/, async (msg) => {
  await bot.sendMessage(msg.chat.id, "🔍 Scanning now...");
  await pollMarkets();
  await bot.sendMessage(msg.chat.id, "✅ Done.");
});

bot.onText(/\/status/, (msg) => {
  const lastPoll = lastPollTime ? lastPollTime.toLocaleTimeString() : "Not yet";
  const stats = getStats();
  const statsLine = stats
    ? `\nWin Rate: *${stats.winRate}%* (${stats.wins}W / ${stats.losses}L / ${stats.pending} pending)`
    : "\nNo trades logged yet.";
  bot.sendMessage(msg.chat.id,
    `✅ *Bot Status*\n\nStatus: *RUNNING*\nLast scan: ${lastPoll}\nMarkets tracked: ${recentTrades.size}\nAlerts sent: ${totalAlertsSent}\n🐋 Whale: $${WHALE_THRESHOLD.toLocaleString()}\n🦈 Shark: $${SHARK_THRESHOLD.toLocaleString()}\nOdds filter: ${Math.round(MIN_PROB * 100)}%–${Math.round(MAX_PROB * 100)}%\nMin liquidity: $${MIN_LIQUIDITY.toLocaleString()}\nMin score: ${MIN_CONFLUENCE_SCORE}/100${statsLine}`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/results/, (msg) => {
  const all = getStats();
  if (!all || all.total === 0) {
    bot.sendMessage(msg.chat.id, "No alerts logged yet. Results auto-log when markets resolve.");
    return;
  }

  const allPyramid = getStats(null, isPyramid);
  const allFirst = getStats(null, isFirstAlert);
  const allSplit = getStats(null, isSplitAlert);

  const { h24, d3, d7 } = getWindowStats();

  const tierLabel = (wr) => wr >= 70 ? "🔥 Elite" : wr >= 60 ? "✅ Solid" : wr >= 50 ? "👀 Break-even" : "❌ Review";

  // Format a stat line with WR%, samples, and a "needs more data" hint when small
  const fmt = (s, label) => {
    if (!s || (s.wins + s.losses === 0)) return `${label}: _no resolved trades yet_`;
    const samples = s.wins + s.losses;
    const hint = samples < 10 ? " _(small sample)_" : "";
    return `${label}: *${s.wins}W / ${s.losses}L* — *${s.winRate}% WR*${hint}`;
  };

  const allTimeWR = all.wins + all.losses > 0 ? Math.round((all.wins / (all.wins + all.losses)) * 100) : 0;

  const lines = [
    `📊 *PolySignal Win Rate Report*`,
    ``,
    `*━━━ ALL ALERTS ━━━*`,
    `⏱ 24h: ${h24 && (h24.wins + h24.losses) > 0 ? `${h24.wins}W / ${h24.losses}L — ${h24.winRate}% WR ${tierLabel(h24.winRate)}` : "_no resolved trades yet_"}`,
    `📅 3d:  ${d3 && (d3.wins + d3.losses) > 0 ? `${d3.wins}W / ${d3.losses}L — ${d3.winRate}% WR ${tierLabel(d3.winRate)}` : "_no resolved trades yet_"}`,
    `🗓 7d:  ${d7 && (d7.wins + d7.losses) > 0 ? `${d7.wins}W / ${d7.losses}L — ${d7.winRate}% WR ${tierLabel(d7.winRate)}` : "_no resolved trades yet_"}`,
    `📋 All: ${all.wins + all.losses > 0 ? `${all.wins}W / ${all.losses}L — *${allTimeWR}% WR* ${tierLabel(allTimeWR)}` : "_no resolved trades yet_"}`,
    `       ${all.pending} pending`,
    ``,
    `*━━━ 🔥 PYRAMID ONLY (2+ same-side) ━━━*`,
    fmt(allPyramid, "All time"),
    ``,
    `*━━━ 🟢 FIRST ALERTS ONLY ━━━*`,
    fmt(allFirst, "All time"),
    ``,
    `*━━━ ⚖️ SPLIT ALERTS ━━━*`,
    fmt(allSplit, "All time"),
  ].join("\n");

  bot.sendMessage(msg.chat.id, lines, { parse_mode: "Markdown" });
});

bot.onText(/^\/pnl$/, (msg) => {
  const resolved = tradeLog.filter(t => t.result === "win" || t.result === "loss");
  if (resolved.length === 0) {
    bot.sendMessage(msg.chat.id, "No resolved trades yet. PnL populates after first win/loss.");
    return;
  }

  const all = aggregatePnL(resolved);
  const pyramid = aggregatePnL(resolved.filter(isPyramid));
  const first = aggregatePnL(resolved.filter(isFirstAlert));
  const split = aggregatePnL(resolved.filter(isSplitAlert));

  // Format a $ amount with sign
  const sgn = (n) => (n >= 0 ? `+$${n.toFixed(2)}` : `-$${Math.abs(n).toFixed(2)}`);
  const icon = (n) => (n > 0 ? "🟢" : n < 0 ? "🔴" : "⚪");

  // Format a section. Skips if no data.
  const fmt = (p, label) => {
    if (p.count === 0 && p.skipped === 0) return `${label}: _no resolved trades yet_`;
    if (p.count === 0 && p.skipped > 0) return `${label}: _${p.skipped} resolved but missing entry price_`;
    const wr = p.wins + p.losses > 0 ? Math.round((p.wins / (p.wins + p.losses)) * 100) : 0;
    const hint = p.count < 10 ? " _(small sample)_" : "";
    const skipNote = p.skipped > 0 ? `\n   _(${p.skipped} pre-v47 trades excluded — no entry price)_` : "";
    return `${label}: ${icon(p.net)} *${sgn(p.net)}* (${p.roi.toFixed(1)}% ROI)\n` +
           `   ${p.wins}W / ${p.losses}L · ${wr}% WR · $${p.totalBet.toFixed(0)} in${hint}${skipNote}`;
  };

  const lines = [
    `💰 *PolySignal PnL Report*`,
    ``,
    `Bet sizing: $100 / $100 / $150 / $50+`,
    `Each alert is its own bet at its own entry price.`,
    ``,
    `*━━━ ALL ALERTS ━━━*`,
    fmt(all, "Total"),
    `Returned: $${all.totalReturned.toFixed(2)} on $${all.totalBet.toFixed(2)} invested`,
    ``,
    `*━━━ 🔥 PYRAMID ONLY (2+ same-side) ━━━*`,
    fmt(pyramid, "Total"),
    ``,
    `*━━━ 🟢 FIRST ALERTS ONLY ━━━*`,
    fmt(first, "Total"),
    ``,
    `*━━━ ⚖️ SPLIT ALERTS ━━━*`,
    fmt(split, "Total"),
  ].join("\n");

  bot.sendMessage(msg.chat.id, lines, { parse_mode: "Markdown" });
});

bot.onText(/\/top/, (msg) => {
  const active = [...recentTrades.entries()]
    .map(([id, trades]) => ({ id, totalUSD: trades.reduce((s, t) => s + (t.usd || 0), 0), count: trades.length, market: marketCache.get(id) }))
    .sort((a, b) => b.totalUSD - a.totalUSD).slice(0, 5);
  if (!active.length) { bot.sendMessage(msg.chat.id, "No activity yet."); return; }
  const lines = active.map((a, i) => `${i + 1}. ${(a.market?.question || a.id).slice(0, 50)}...\n   Vol: ${formatUSD(a.totalUSD)} | ${a.count} trades`);
  bot.sendMessage(msg.chat.id, `📊 *Top Active Markets*\n\n${lines.join("\n\n")}`, { parse_mode: "Markdown" });
});

bot.onText(/^\/export$/, async (msg) => {
  try {
    if (!fs.existsSync(PERSIST_FILE)) {
      bot.sendMessage(msg.chat.id, "No data file found yet (no alerts have been logged).");
      return;
    }

    const raw = fs.readFileSync(PERSIST_FILE, "utf8");
    const data = JSON.parse(raw);
    const tradeCount = data.tradeLog?.length || 0;
    const pendingCount = data.pendingResolution?.length || 0;

    // Quick summary first
    const wins = (data.tradeLog || []).filter(t => t.result === "win").length;
    const losses = (data.tradeLog || []).filter(t => t.result === "loss").length;

    await bot.sendMessage(msg.chat.id,
      `📦 *Data Export*\n\n` +
      `Trades: ${tradeCount}\n` +
      `Pending: ${pendingCount}\n` +
      `Wins: ${wins}\n` +
      `Losses: ${losses}\n\n` +
      `Sending file...`,
      { parse_mode: "Markdown" }
    );

    // Send the file as a Telegram document
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `polysignal_${stamp}.json`;

    await bot.sendDocument(msg.chat.id, Buffer.from(raw), {}, {
      filename,
      contentType: "application/json",
    });
  } catch (e) {
    bot.sendMessage(msg.chat.id, `❌ Export failed: ${e.message}`);
    console.error("[EXPORT] Error:", e.message);
  }
});

bot.onText(/\/chatid/, (msg) => {
  bot.sendMessage(msg.chat.id, `Your Chat ID: \`${msg.chat.id}\``, { parse_mode: "Markdown" });
});

bot.onText(/\/pyramid/, (msg) => {
  // Group entries by marketId — show only sides with 2+ alerts (real pyramids)
  const byMarket = new Map(); // marketId → { side → count }
  for (const [key, count] of alertCountByMarket.entries()) {
    const [marketId, side] = key.split("|");
    if (!pendingResolution.has(marketId)) continue;
    if (!byMarket.has(marketId)) byMarket.set(marketId, {});
    byMarket.get(marketId)[side] = count;
  }

  // Flatten into displayable rows where any side has >=2 alerts
  const rows = [];
  for (const [marketId, sides] of byMarket.entries()) {
    const entry = pendingResolution.get(marketId);
    for (const [side, count] of Object.entries(sides)) {
      if (count >= 2) {
        const totalBet = count === 2 ? 100 : count === 3 ? 250 : 250 + 50 * (count - 3);
        rows.push({ marketId, side, count, totalBet, market: entry?.market || marketId });
      }
    }
  }

  rows.sort((a, b) => b.count - a.count);
  const top = rows.slice(0, 10);

  if (top.length === 0) {
    bot.sendMessage(msg.chat.id, "No active pyramid positions right now (need 2+ same-side alerts on a market).");
    return;
  }

  const lines = top.map((r) => {
    const flag = r.count >= 3 ? "🔥🔥" : "🔥";
    return `${flag} ${r.count}x ${r.side} | Suggested total: $${r.totalBet}\n   ${r.market.slice(0, 50)}`;
  });

  bot.sendMessage(msg.chat.id, `📊 *Active Pyramid Positions*\n\n${lines.join("\n\n")}`, { parse_mode: "Markdown" });
});

// Diagnostic: list pending markets with their conditionIds for /checkresolve
bot.onText(/^\/pending$/, (msg) => {
  if (pendingResolution.size === 0) {
    bot.sendMessage(msg.chat.id, "No pending markets right now.");
    return;
  }
  const lines = [...pendingResolution.entries()].slice(0, 15).map(([id, entry], i) => {
    return `${i + 1}. *${(entry.market || id).slice(0, 60)}*\n   Side: ${entry.tradedOutcome || entry.side}\n   ID: \`${id}\``;
  });
  bot.sendMessage(msg.chat.id, `🕐 *Pending markets* (${pendingResolution.size})\n\n${lines.join("\n\n")}\n\n_Use \`/checkresolve <ID>\` to inspect raw API data._`, { parse_mode: "Markdown" });
});

// Diagnostic: dump raw Gamma API response for a market so we can see what the resolver should look at
bot.onText(/^\/checkresolve\s+(\S+)$/, async (msg, match) => {
  const marketId = match[1].trim();
  await bot.sendMessage(msg.chat.id, `🔍 Fetching raw Gamma API data for \`${marketId.slice(0, 20)}...\``, { parse_mode: "Markdown" });

  try {
    const [resClosed, resAny] = await Promise.all([
      axios.get(`${GAMMA_API}/markets?condition_ids=${marketId}&limit=1&closed=true`, { timeout: 8000 }).catch(() => null),
      axios.get(`${GAMMA_API}/markets?condition_ids=${marketId}&limit=1`, { timeout: 8000 }).catch(() => null),
    ]);

    const closedMarket = resClosed?.data?.[0];
    const anyMarket = resAny?.data?.[0];
    const market = closedMarket || anyMarket;

    if (!market) {
      bot.sendMessage(msg.chat.id, `❌ No market found with that conditionId in either query.`);
      return;
    }

    // Pluck every field the resolver might use, including new candidates
    const interesting = {
      question: market.question?.slice(0, 80),
      closed: market.closed,
      active: market.active,
      resolved: market.resolved,
      uma_resolution_status: market.uma_resolution_status,
      umaResolutionStatuses: market.umaResolutionStatuses,
      umaResolutionStatus: market.umaResolutionStatus,
      winner: market.winner,
      winnerIndex: market.winnerIndex,
      winningOutcome: market.winningOutcome,
      outcome: market.outcome,
      outcomes: market.outcomes,
      outcomePrices: market.outcomePrices,
      endDate: market.endDate,
      closedTime: market.closedTime,
      slug: market.slug,
      conditionId: market.conditionId,
      lastTradePrice: market.lastTradePrice,
      foundIn: closedMarket ? "closed=true query" : "default query",
    };

    const allKeys = Object.keys(market).sort();

    let body = "🧪 *Raw Gamma response*\n\n";
    body += "*Resolution-relevant fields:*\n";
    for (const [k, v] of Object.entries(interesting)) {
      if (v === undefined) continue;
      const valStr = typeof v === "object" ? JSON.stringify(v) : String(v);
      body += `• \`${k}\`: ${valStr.slice(0, 200)}\n`;
    }
    body += `\n*All ${allKeys.length} keys:*\n\`${allKeys.join(", ")}\``;

    if (body.length > 3500) body = body.slice(0, 3500) + "\n\n_(truncated)_";
    bot.sendMessage(msg.chat.id, body, { parse_mode: "Markdown" });
  } catch (e) {
    bot.sendMessage(msg.chat.id, `❌ Error: ${e.message}`);
  }
});

// Diagnostic: lookup by slug instead of conditionId
bot.onText(/^\/checkslug\s+(\S+)$/, async (msg, match) => {
  const slug = match[1].trim();
  await bot.sendMessage(msg.chat.id, `🔍 Fetching by slug: \`${slug}\``, { parse_mode: "Markdown" });

  try {
    const res = await axios.get(`${GAMMA_API}/markets?slug=${slug}&limit=1`, { timeout: 8000 });
    const market = res.data?.[0];
    if (!market) {
      bot.sendMessage(msg.chat.id, `❌ No market found with that slug.`);
      return;
    }

    const interesting = {
      question: market.question?.slice(0, 80),
      closed: market.closed,
      active: market.active,
      resolved: market.resolved,
      umaResolutionStatuses: market.umaResolutionStatuses,
      winner: market.winner,
      winnerIndex: market.winnerIndex,
      outcomes: market.outcomes,
      outcomePrices: market.outcomePrices,
      conditionId: market.conditionId,
      slug: market.slug,
    };

    let body = `🧪 *By slug response*\n\n`;
    for (const [k, v] of Object.entries(interesting)) {
      if (v === undefined) continue;
      const valStr = typeof v === "object" ? JSON.stringify(v) : String(v);
      body += `• \`${k}\`: ${valStr.slice(0, 200)}\n`;
    }
    bot.sendMessage(msg.chat.id, body, { parse_mode: "Markdown" });
  } catch (e) {
    bot.sendMessage(msg.chat.id, `❌ Error: ${e.message}`);
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

console.log("PolySignal v47 starting — alert-only");
console.log(`[PERSIST] Storage: ${PERSIST_FILE} ${PERSIST_DIR === "/data" ? "(persistent volume ✅)" : "(/tmp — WILL RESET ON REDEPLOY ⚠️)"}`);
loadTrades();
console.log(`🐋 $${WHALE_THRESHOLD} | 🦈 $${SHARK_THRESHOLD} | Score: ${MIN_CONFLUENCE_SCORE}+ | Odds: ${MIN_PROB * 100}%-${MAX_PROB * 100}% | Min liq: $${MIN_LIQUIDITY}`);

pollMarkets();
setInterval(pollMarkets, POLL_INTERVAL_MS);
checkResolutions(); // check immediately on startup for any pending from before restart
setInterval(checkResolutions, RESOLUTION_CHECK_INTERVAL_MS); // auto-resolve check every 5 mins
