const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

// Polymarket V2 SDK + viem for wallet signing
let ClobClient, OrderType, Side, Chain;
let createWalletClient, http, privateKeyToAccount;
let SDK_AVAILABLE = false;
try {
  const clobLib = require("@polymarket/clob-client-v2");

  try {
    const pkg = require("@polymarket/clob-client-v2/package.json");
    console.log(`[INIT] @polymarket/clob-client-v2 version: ${pkg.version}`);
    } catch (e) {
    console.log("[INIT] Could not read clob-client-v2 version:", e.message);
  }

  ClobClient = clobLib.ClobClient;
  OrderType = clobLib.OrderType;
  Side = clobLib.Side;
  Chain = clobLib.Chain;
  const viem = require("viem");
  createWalletClient = viem.createWalletClient;
  http = viem.http;
  const viemAccounts = require("viem/accounts");
  privateKeyToAccount = viemAccounts.privateKeyToAccount;
  SDK_AVAILABLE = true;
  console.log("[INIT] V2 SDK + viem loaded");
} catch (e) {
  console.error("[INIT] SDK load failed:", e.message);
}

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const WHALE_THRESHOLD = 2000;
const SHARK_THRESHOLD = 500;
const MIN_CONFLUENCE_SCORE = 55;
const MIN_LIQUIDITY = 5000;          // must have at least $5K liquidity to exit
const MAX_PROB = 0.90;               // exclude near-certain markets (>90%)
const MIN_PROB = 0.10;               // exclude near-certain markets (<10%)
const POLL_INTERVAL_MS = 30 * 1000;
const RESOLUTION_CHECK_INTERVAL_MS = 5 * 60 * 1000;

const BET_PYRAMID_2 = 100;
const BET_PYRAMID_3 = 150;
const BET_PYRAMID_4_PLUS = 50;
const MAX_BET_PER_ORDER = 200;

const POLY_PRIVATE_KEY = process.env.POLYMARKET_PRIVATE_KEY || "";
const POLY_FUNDER = process.env.POLYMARKET_FUNDER_ADDRESS || "";
const CLOB_HOST = "https://clob.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com";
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
let alertCountByMarket = new Map();
let autoBettingEnabled = true;
let clobClient = null;
let clobReady = false;
let totalBetsPlaced = 0;
let totalBetFailures = 0;
let totalDeployed = 0;
let lastKnownBalance = null;
let pendingResult = null;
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
      totalBetsPlaced,
      totalBetFailures,
      totalDeployed,
    };
    fs.writeFileSync(PERSIST_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error("[PERSIST] Save failed:", e.message);
  }
}

function loadTrades() {
  try {
    if (!fs.existsSync(PERSIST_FILE)) {
      console.log(`[PERSIST] No save at ${PERSIST_FILE} — fresh start`);
      return;
    }
    const data = JSON.parse(fs.readFileSync(PERSIST_FILE, "utf8"));
    if (data.tradeLog) tradeLog.push(...data.tradeLog);
    if (data.pendingResolution) for (const [k, v] of data.pendingResolution) pendingResolution.set(k, v);
    if (data.alertCountByMarket) for (const [k, v] of data.alertCountByMarket) alertCountByMarket.set(k, v);
    if (data.totalAlertsSent) totalAlertsSent = data.totalAlertsSent;
    if (data.totalBetsPlaced) totalBetsPlaced = data.totalBetsPlaced;
    if (data.totalBetFailures) totalBetFailures = data.totalBetFailures;
    if (data.totalDeployed) totalDeployed = data.totalDeployed;
    console.log(`[PERSIST] Loaded from ${PERSIST_FILE}: ${tradeLog.length} trades, ${pendingResolution.size} pending, $${totalDeployed} deployed`);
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
  return market.conditionId || market.condition_id || market.id || market.marketId || null;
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

function getStats(windowMs = null) {
  const now = Date.now();
  const filtered = windowMs
    ? tradeLog.filter((t) => now - t.timestamp <= windowMs)
    : tradeLog;
  const total = filtered.length;
  if (total === 0) return null;
  const wins = filtered.filter((t) => t.result === "win").length;
  const losses = filtered.filter((t) => t.result === "loss").length;
  const pending = filtered.filter((t) => t.result === "pending").length;
  const winRate = wins + losses > 0 ? Math.round((wins / (wins + losses)) * 100) : 0;
  return { total, wins, losses, pending, winRate };
}

function getWindowStats() {
  const h24 = getStats(24 * 60 * 60 * 1000);
  const d3  = getStats(3 * 24 * 60 * 60 * 1000);
  const d7  = getStats(7 * 24 * 60 * 60 * 1000);
  return { h24, d3, d7 };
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

  // Signal 9: Category bonus
  if (category === "MILITARY") {
    score += 20;
    signals.push(`🎖️ Military Market (52% win rate on long-shots)`);
  } else if (category === "POLITICS" || category === "GEOPOLITICS") {
    score += 10;
    signals.push(`🏛️ ${category === "POLITICS" ? "Politics" : "Geopolitics"} Market (high insider activity)`);
  } else if (category === "CRYPTO" && /up or down|higher|lower/.test((market.question || "").toLowerCase())) {
    score -= 15; // penalize crypto up/down scalp markets (worst ROI category)
    signals.push(`⚠️ Crypto Scalp Market (lower edge)`);
  }

  return { score: Math.min(Math.max(score, 0), 100), signals, prob, category };
}

// ─── Send Alert ───────────────────────────────────────────────────────────────

async function sendAlert(marketId, trade, market, score, signals, prob, category) {
  const tier = getTier(trade.usd);
  const confidence = score >= 85 ? "🔥 VERY HIGH" : score >= 70 ? "✅ HIGH" : "👀 MODERATE";

  const outcomes = parseOutcomes(market);
  const isMultiOption = outcomes.length > 2;

  const tradedOutcome = trade.outcome || (trade.outcomeIndex === 0 ? outcomes[0] : outcomes[1]) || trade.side;

  // Use live price from trade object directly (most accurate, real-time)
  // trade.price = price per share at time of trade (e.g. 0.28 = 28%)
  const livePrice = parseFloat(trade.price || 0);
  // Validate price is in realistic range (0.10 to 0.90 matches our odds filter)
  const pct = (livePrice >= 0.01 && livePrice <= 0.99) ? `${Math.round(livePrice * 100)}%` : "N/A";

  // Pyramid scaling — track alert count per market and assign bet size
  const alertCount = (alertCountByMarket.get(marketId) || 0) + 1;
  alertCountByMarket.set(marketId, alertCount);

  let pyramidLine = "";
  let suggestedBet = 100;
  if (alertCount === 1) {
    suggestedBet = 100;
    pyramidLine = `🟢 *FIRST ALERT* — Suggested bet: *$100* (probe)`;
  } else if (alertCount === 2) {
    suggestedBet = 150;
    pyramidLine = `🔥 *PYRAMID — 2nd ALERT* — Add *$150* (running total: $250)`;
  } else if (alertCount >= 3) {
    suggestedBet = 200;
    pyramidLine = `🔥🔥 *PYRAMID — ${alertCount}${alertCount === 3 ? "rd" : (alertCount === 4 ? "th" : "th")} ALERT* — Add *$200* (running total: $${100 + 150 + 200 * (alertCount - 2)})`;
  }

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
    usd: trade.usd || 0,
    entryPrice: parseFloat(trade.price) || 0,
    shares: 0,
    autoBetPlaced: false,
    result: "pending",
    timestamp: Date.now(),
    endDate,
    url,
    resolveChecked: false,
  };
  tradeLog.push(tradeEntry);
  pendingResult = tradeEntry;
  if (endDate) pendingResolution.set(marketId, tradeEntry);
  saveTrades();

  const stats = getStats();
  const statsLine = stats && stats.total > 1
    ? `\n📊 *Session:* ${stats.wins}W / ${stats.losses}L (${stats.winRate}% WR)`
    : "";

  const msg = `
*${confidence} CONFLUENCE — ${tier.icon} ${tier.label}*
━━━━━━━━━━━━━━━━━━━━━━

📋 *Market:*
${market?.question || marketId}
${marketTypeLine}  |  ${categoryLabel}
${resolutionLine}

${pyramidLine}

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
        `${GAMMA_API}/markets?conditionId=${marketId}&limit=1&closed=true`,
        { timeout: 8000 }
      );

      // Also try without closed filter in case it's still indexed as active
      const res2 = await axios.get(
        `${GAMMA_API}/markets?conditionId=${marketId}&limit=1`,
        { timeout: 8000 }
      );

      const market = res.data?.[0] || res2.data?.[0];
      if (!market) continue;

      console.log(`[RESOLVE] Market state: closed=${market.closed} resolved=${market.resolved} uma_status=${market.uma_resolution_status} winner=${market.winner} winnerIndex=${market.winnerIndex}`);

      // Correct resolution check using uma_resolution_status per Polymarket docs
      const umaStatus = (market.uma_resolution_status || "").toLowerCase();
      const isResolved = 
        umaStatus === "resolved" ||
        market.resolved === true ||
        (market.closed === true && market.winner != null) ||
        market.winnerIndex != null;

      if (!isResolved) continue;

      // Determine winner — try all possible field names
      const winnerRaw = market.winner || market.winningOutcome || market.winnerIndex;
      let winnerStr = "";
      
      if (winnerRaw === 0 || winnerRaw === "0") winnerStr = "yes";
      else if (winnerRaw === 1 || winnerRaw === "1") winnerStr = "no";
      else winnerStr = (winnerRaw || "").toString().toLowerCase();

      const tradedStr = (entry.tradedOutcome || entry.side || "").toString().toLowerCase();

      if (!winnerStr || winnerStr === "unknown") continue;

      let result;
      const tradedYes = tradedStr === "yes" || tradedStr === "1";
      const tradedNo = tradedStr === "no" || tradedStr === "0";
      const wonYes = winnerStr === "yes" || winnerStr === "0";
      const wonNo = winnerStr === "no" || winnerStr === "1";

      if ((tradedYes && wonYes) || (tradedNo && wonNo) || winnerStr === tradedStr) {
        result = "win";
      } else {
        result = "loss";
      }

      entry.result = result;
      entry.resolveChecked = true;
      pendingResolution.delete(marketId);
      alertCountByMarket.delete(marketId);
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

      const msg = `
${icon} *MARKET RESOLVED — ${label}*
━━━━━━━━━━━━━━━━━━━━━━

📋 ${entry.market.slice(0, 80)}

🎯 *Your side:* ${entry.tradedOutcome || entry.side}
🏆 *Winner:* ${market.winner || "N/A"}
💸 *Trade size:* ${formatUSD(entry.usd)}
📊 *Score:* ${entry.score}/100
⏱ *Resolved:* ${phTime} PHT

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

        const enrichedTrade = { ...trade, usd, side, timestamp: Date.now() };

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


// ─── Polymarket V2 Auto-Trader ────────────────────────────────────────────────

async function initClobClient() {
  if (!SDK_AVAILABLE) {
    console.log("[CLOB] SDK not loaded");
    return;
  }

  if (!POLY_PRIVATE_KEY || !POLY_FUNDER) {
    console.log("[CLOB] Missing env vars");
    return;
  }

  try {
    const pk = POLY_PRIVATE_KEY.startsWith("0x")
      ? POLY_PRIVATE_KEY
      : "0x" + POLY_PRIVATE_KEY;

    const account = privateKeyToAccount(pk);

    console.log(`[CLOB] Signer EOA: ${account.address}`);
    console.log(`[CLOB] Funder/Proxy: ${POLY_FUNDER}`);
    console.log(`[CLOB] Signature type: 0`);

    const POLYGON_RPC =
      process.env.POLYGON_RPC_URL || "https://polygon-rpc.com";

    const walletClient = createWalletClient({
      account,
      transport: http(POLYGON_RPC),
    });

    // IMPORTANT:
    // Create FIRST client using proper signature type + funder
    const tempClient = new ClobClient({
      host: CLOB_HOST,
      chain: Chain.POLYGON,
      signer: walletClient,
      signatureType: 0,
      funderAddress: POLY_FUNDER,
    });

    console.log("[CLOB] Deriving API credentials...");

    const creds = await tempClient.createOrDeriveApiKey();

    console.log(`[CLOB] Creds derived: ${creds.key.slice(0, 8)}...`);

    // MAIN CLIENT
    clobClient = new ClobClient({
      host: CLOB_HOST,
      chain: Chain.POLYGON,
      signer: walletClient,
      creds,
      signatureType: 0,
      funderAddress: POLY_FUNDER,
    });

    clobReady = true;

    console.log(`[CLOB] ✅ READY`);

  } catch (e) {
    console.error("[CLOB] Init failed:", e);
    clobReady = false;
    clobClient = null;
  }
}

async function fetchCashBalance() {
  if (!clobReady || !clobClient || !POLY_FUNDER) {
    return null;
  }

  try {
    const result = await clobClient.getBalanceAllowance({
      asset_type: "COLLATERAL",
      signature_type: 0,
      funder: POLY_FUNDER,
    });

    console.log(
      "[BAL] Result:",
      JSON.stringify(result).slice(0, 300)
    );

    if (result?.balance != null) {
      const raw = parseFloat(result.balance);

      if (!isNaN(raw)) {
        // convert micro-USDC to USDC
        const bal = raw > 1000 ? raw / 1e6 : raw;

        lastKnownBalance = bal;

        return bal;
      }
    }

    return null;

  } catch (e) {
    console.log("[BAL] Failed:", e.message);
    return null;
  }
}

async function fetchPositionsValue() {
  if (!POLY_FUNDER) return null;
  try {
    const res = await axios.get(
      `https://data-api.polymarket.com/value?user=${POLY_FUNDER}`,
      { timeout: 5000 }
    );
    const bal = parseFloat(res.data?.[0]?.value || res.data?.value || 0);
    return isNaN(bal) ? null : bal;
  } catch (e) {
    return null;
  }
}

async function fetchPositions() {
  if (!POLY_FUNDER) return [];
  try {
    const res = await axios.get(
      `https://data-api.polymarket.com/positions?user=${POLY_FUNDER}&sizeThreshold=0.01&limit=20`,
      { timeout: 8000 }
    );
    return Array.isArray(res.data) ? res.data : [];
  } catch (e) {
    console.log("[POS] Fetch failed:", e.message);
    return [];
  }
}

// Backwards-compat wrapper
async function fetchWalletBalance() {
  const cash = await fetchCashBalance();
  if (cash != null) return cash;
  const pos = await fetchPositionsValue();
  if (pos != null) lastKnownBalance = pos;
  return pos;
}

function getPyramidBetSize(alertCount) {
  if (alertCount < 2) return 0;
  if (alertCount === 2) return BET_PYRAMID_2;
  if (alertCount === 3) return BET_PYRAMID_3;
  return BET_PYRAMID_4_PLUS;
}

async function placeAutoBet(trade, market, alertCount) {
  // GUARD: only allow trading if auto-betting enabled AND CLOB ready
  if (!autoBettingEnabled) return { skipped: true, reason: "auto-betting OFF (/betstop)" };
  if (alertCount < 2) return { skipped: true, reason: "1st alert — no bet" };
  if (!clobReady || !clobClient) return { skipped: true, reason: "CLOB not connected (alert-only mode)" };

  let betUSD = getPyramidBetSize(alertCount);
  if (betUSD > MAX_BET_PER_ORDER) betUSD = MAX_BET_PER_ORDER;

  const tokenId = trade.asset || trade.tokenId || trade.token_id;
  if (!tokenId) return { skipped: true, reason: "no token ID" };

  const price = parseFloat(trade.price || 0);
  if (price <= 0 || price >= 1) return { skipped: true, reason: `invalid price ${price}` };

  const shares = parseFloat((betUSD / price).toFixed(2));
  console.log(`[BET] FOK order: ${shares} shares @ ${price} (~$${betUSD})`);

  try {
    const orderArgs = { tokenID: tokenId, price, side: Side.BUY, size: shares };
    const response = await clobClient.createAndPostOrder(
      orderArgs,
      { tickSize: "0.01", negRisk: false },
      OrderType.FOK
    );
    console.log("[BET] Response:", JSON.stringify(response).slice(0, 200));
    
    if (response?.success || response?.orderID || response?.status === "matched") {
      totalBetsPlaced++;
      totalDeployed += betUSD;
      saveTrades();
      return { placed: true, orderId: response.orderID || "matched", betUSD, shares, price };
    } else {
      totalBetFailures++;
      saveTrades();
      return { skipped: true, reason: `rejected: ${response?.errorMsg || JSON.stringify(response).slice(0, 100)}` };
    }
  } catch (e) {
    totalBetFailures++;
    saveTrades();
    return { skipped: true, reason: `error: ${e.message.slice(0, 120)}` };
  }
}

function calculatePnL() {
  let totalIn = 0;
  let totalOut = 0;
  let wins = 0;
  let losses = 0;
  for (const t of tradeLog) {
    if (t.result === "win") {
      const invested = t.usd || 0;
      const shares = invested / (t.entryPrice || 0.5);
      totalIn += invested;
      totalOut += shares;
      wins++;
    } else if (t.result === "loss") {
      totalIn += t.usd || 0;
      losses++;
    }
  }
  const net = totalOut - totalIn;
  const roi = totalIn > 0 ? (net / totalIn) * 100 : 0;
  return { totalIn, totalOut, net, roi, wins, losses };
}

// ─── Commands ─────────────────────────────────────────────────────────────────


bot.onText(/\/help/, (msg) => {
  bot.sendMessage(msg.chat.id,
    `📖 *PolySignal Commands*\n\n` +
    `*🔍 Discovery*\n` +
    `/scan — manual market scan now\n` +
    `/top — top 5 most active markets\n` +
    `/pyramid — active pyramid positions\n\n` +
    `*📊 Stats & Performance*\n` +
    `/status — bot health, last scan, alerts\n` +
    `/results — win rate (24h/3d/7d/all)\n` +
    `/pnl — profit & loss + ROI\n\n` +
    `*💰 Auto-Betting*\n` +
    `/balance — wallet balance\n` +
    `/positions — active positions\n` +
    `/approve — trigger CLOB allowance update\n` +
    `/testbet — place \$1 test bet (validates trading)\n` +
    `/betstart — enable auto-betting\n` +
    `/betstop — disable auto-betting\n` +
    `/betstatus — auto-bet stats & config\n\n` +
    `*✏️ Manual Logging*\n` +
    `/win — log last alert as win ✅\n` +
    `/loss — log last alert as loss ❌\n\n` +
    `*⚙️ Misc*\n` +
    `/start — welcome screen\n` +
    `/help — this menu\n` +
    `/chatid — your chat ID`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(msg.chat.id,
    `👋 *PolySignal Bot v27 is live!*\n\n🐋 Whale: $2,000+ | 🦈 Shark: $500+\n📊 Odds range: 10%–90% only\n💧 Min liquidity: $5,000\n⏱ Focus: Markets resolving within 72hrs\n🎖️ Category bonuses: Military +20, Politics/Geo +10\n🔀 Contrarian whale detection active\n\nCommands:\n/scan — manual scan\n/status — bot health\n/top — most active markets\n/win — log win ✅\n/loss — log loss ❌\nType /help for the full command list.\n\n*Quick:* /status /pnl /balance /scan`,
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

bot.onText(/\/win/, (msg) => {
  if (!pendingResult) { bot.sendMessage(msg.chat.id, "No recent alert to log."); return; }
  pendingResult.result = "win";
  const stats = getStats();
  bot.sendMessage(msg.chat.id, `✅ *Win logged!*\n\n${pendingResult.market.slice(0, 60)}\n\n📊 *${stats.wins}W / ${stats.losses}L — ${stats.winRate}% WR*`, { parse_mode: "Markdown" });
  pendingResult = null;
});

bot.onText(/\/loss/, (msg) => {
  if (!pendingResult) { bot.sendMessage(msg.chat.id, "No recent alert to log."); return; }
  pendingResult.result = "loss";
  const stats = getStats();
  bot.sendMessage(msg.chat.id, `❌ *Loss logged.*\n\n${pendingResult.market.slice(0, 60)}\n\n📊 *${stats.wins}W / ${stats.losses}L — ${stats.winRate}% WR*`, { parse_mode: "Markdown" });
  pendingResult = null;
});

bot.onText(/\/results/, (msg) => {
  const all = getStats();
  const { h24, d3, d7 } = getWindowStats();

  if (!all || all.total === 0) { bot.sendMessage(msg.chat.id, "No trades resolved yet. Results auto-log when markets resolve."); return; }

  const tierLabel = (wr) => wr >= 70 ? "🔥 Elite" : wr >= 60 ? "✅ Solid" : wr >= 50 ? "👀 Break-even" : "❌ Review";

  const recent = tradeLog.slice(-10).reverse().map((t) => {
    const icon = t.result === "win" ? "✅" : t.result === "loss" ? "❌" : "⏳";
    const tier = getTier(t.usd);
    return `${icon} ${tier?.icon || ""} ${t.market.slice(0, 32)}... | Score:${t.score}`;
  }).join("\n");

  const lines = [
    `📊 *PolySignal Win Rate Report*`,
    ``,
    `⏱ *24 Hours:*  ${h24 ? `${h24.wins}W / ${h24.losses}L — ${h24.winRate}% WR ${tierLabel(h24.winRate)}` : "No resolved trades yet"}`,
    `📅 *3 Days:*    ${d3 ? `${d3.wins}W / ${d3.losses}L — ${d3.winRate}% WR ${tierLabel(d3.winRate)}` : "No resolved trades yet"}`,
    `🗓 *7 Days:*    ${d7 ? `${d7.wins}W / ${d7.losses}L — ${d7.winRate}% WR ${tierLabel(d7.winRate)}` : "No resolved trades yet"}`,
    ``,
    `📋 *All Time:* ${all.wins}W / ${all.losses}L / ${all.pending} pending`,
    ``,
    `*Last 10 alerts:*`,
    recent,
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


bot.onText(/\/positions/, async (msg) => {
  const positions = await fetchPositions();
  if (!positions.length) {
    bot.sendMessage(msg.chat.id, "📭 No active positions");
    return;
  }
  
  const lines = [`📊 *Active Positions* (${positions.length})\n`];
  let totalValue = 0;
  let totalPnL = 0;
  
  for (const p of positions.slice(0, 15)) {
    const title = (p.title || p.eventSlug || "Unknown").slice(0, 50);
    const outcome = p.outcome || "?";
    const size = parseFloat(p.size || 0);
    const avgPrice = parseFloat(p.avgPrice || 0);
    const curPrice = parseFloat(p.curPrice || 0);
    const currentValue = parseFloat(p.currentValue || (size * curPrice));
    const initialValue = parseFloat(p.initialValue || (size * avgPrice));
    const pnl = currentValue - initialValue;
    const pnlPct = initialValue > 0 ? (pnl / initialValue * 100) : 0;
    const pnlIcon = pnl >= 0 ? "🟢" : "🔴";
    
    totalValue += currentValue;
    totalPnL += pnl;
    
    lines.push(
      `${pnlIcon} *${title}*\n` +
      `   ${outcome} | ${size.toFixed(2)} sh @ ${(avgPrice * 100).toFixed(0)}¢ → ${(curPrice * 100).toFixed(0)}¢\n` +
      `   Value: $${currentValue.toFixed(2)} | P&L: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} (${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%)`
    );
  }
  
  if (positions.length > 15) lines.push(`\n_...and ${positions.length - 15} more_`);
  
  const totalIcon = totalPnL >= 0 ? "🟢" : "🔴";
  lines.push(`\n${totalIcon} *Total Value: $${totalValue.toFixed(2)}*`);
  lines.push(`Unrealized P&L: ${totalPnL >= 0 ? "+" : ""}$${totalPnL.toFixed(2)}`);
  
  bot.sendMessage(msg.chat.id, lines.join("\n"), { parse_mode: "Markdown" });
});



bot.onText(/\/testbet/, async (msg) => {
  if (!clobReady || !clobClient) {
    bot.sendMessage(msg.chat.id, "❌ CLOB not connected — check Railway logs");
    return;
  }
  
  await bot.sendMessage(msg.chat.id, "🧪 *Test Bet*\n\nFetching a market directly from Gamma API...", { parse_mode: "Markdown" });
  
  // Just grab ANY active market with tokens — don't be picky
  let testMarket = null;
  let testToken = null;
  let testPrice = null;
  
  // Try cache first (anything resolvable)
  for (const market of marketCache.values()) {
    const tokens = market.clobTokenIds ? (typeof market.clobTokenIds === "string" ? JSON.parse(market.clobTokenIds) : market.clobTokenIds) : null;
    if (!tokens || !Array.isArray(tokens) || tokens.length < 2) continue;
    const prices = parseOutcomePrices(market);
    const p = prices[0] ?? 0.5;
    if (p > 0.02 && p < 0.98) {
      testMarket = market;
      testToken = tokens[0];
      testPrice = p;
      break;
    }
  }
  
  // If still nothing, fetch fresh from Gamma
  if (!testMarket) {
    try {
      const res = await axios.get(
        `${GAMMA_API}/markets?active=true&closed=false&limit=20&order=volume&ascending=false`,
        { timeout: 10000 }
      );
      const markets = res.data || [];
      for (const market of markets) {
        const tokens = market.clobTokenIds ? (typeof market.clobTokenIds === "string" ? JSON.parse(market.clobTokenIds) : market.clobTokenIds) : null;
        if (!tokens || !Array.isArray(tokens) || tokens.length < 2) continue;
        const prices = parseOutcomePrices(market);
        const p = prices[0] ?? 0.5;
        if (p > 0.02 && p < 0.98) {
          testMarket = market;
          testToken = tokens[0];
          testPrice = p;
          break;
        }
      }
    } catch (e) {
      console.log("[TESTBET] Gamma fetch failed:", e.message);
    }
  }
  
  if (!testMarket || !testToken) {
    bot.sendMessage(msg.chat.id, "❌ Could not find any market at all. Try /scan first.");
    return;
  }
  
  const betUSD = 1.00;
  const shares = parseFloat((betUSD / testPrice).toFixed(2));
  
  await bot.sendMessage(msg.chat.id,
    `📋 Market: ${(testMarket.question || "").slice(0, 80)}\n` +
    `💵 Bet: $${betUSD} @ ${(testPrice * 100).toFixed(0)}% = ${shares} shares\n` +
    `🪙 Token: \`${testToken.slice(0, 20)}...\`\n\n` +
    `⏳ Submitting order...`,
    { parse_mode: "Markdown" }
  );
  
  try {
    const orderArgs = {
      tokenID: testToken,
      price: testPrice,
      side: Side.BUY,
      size: shares,
    };
    
    console.log("[TESTBET] Submitting:", JSON.stringify(orderArgs));
    
    const response = await clobClient.createAndPostOrder(
      orderArgs,
      { tickSize: "0.01", negRisk: false },
      OrderType.FOK
    );
    
    console.log("[TESTBET] Response:", JSON.stringify(response));
    
    const responseText = JSON.stringify(response).slice(0, 400);
    
    if (response?.success || response?.orderID || response?.status === "matched") {
      bot.sendMessage(msg.chat.id,
        `✅ *TEST BET PLACED*\n\n` +
        `Order ID: \`${response.orderID || "matched"}\`\n` +
        `Status: ${response.status || "unknown"}\n\n` +
        `Check Polymarket → Positions to verify it appeared.`,
        { parse_mode: "Markdown" }
      );
    } else {
      bot.sendMessage(msg.chat.id,
        `⚠️ *Order rejected by Polymarket*\n\n` +
        `Response:\n\`\`\`\n${responseText}\n\`\`\``,
        { parse_mode: "Markdown" }
      );
    }
  } catch (e) {
    console.error("[TESTBET] Error:", e.message);
    bot.sendMessage(msg.chat.id,
      `❌ *Order failed*\n\n` +
      `Error: \`${e.message.slice(0, 300)}\``,
      { parse_mode: "Markdown" }
    );
  }
});

bot.onText(/\/approve/, async (msg) => {
  if (!clobReady || !clobClient) {
    bot.sendMessage(msg.chat.id, "❌ CLOB not connected");
    return;
  }
  
  await bot.sendMessage(msg.chat.id, "⏳ Triggering allowance update...");
  
  try {
    const result = await clobClient.updateBalanceAllowance({
    asset_type: "COLLATERAL",
    signature_type: 0,
    funder: POLY_FUNDER,
    });
    console.log("[APPROVE] updateBalanceAllowance result:", JSON.stringify(result));
    
    // Re-check balance after update
    const after = await clobClient.getBalanceAllowance({
    asset_type: "COLLATERAL",
    signature_type: 0,
    funder: POLY_FUNDER,
    });
    console.log("[APPROVE] New balance state:", JSON.stringify(after));
    
    const bal = parseFloat(after?.balance || 0);
    const balUSD = bal > 1000 ? (bal / 1e6).toFixed(2) : bal.toFixed(2);
    
    const allowances = after?.allowances || {};
    const allowanceLines = Object.entries(allowances).map(([addr, val]) => {
      const v = parseFloat(val);
      const status = v > 0 ? "✅" : "❌";
      return `${status} ${addr.slice(0, 10)}...: ${v > 1000 ? (v/1e6).toFixed(0) : v}`;
    }).join("\n");
    
    bot.sendMessage(msg.chat.id,
      `🔐 *Allowance Update Result*\n\n` +
      `Balance: $${balUSD}\n\n` +
      `*Allowances:*\n${allowanceLines || "_none_"}\n\n` +
      `_If allowances still 0, place 1 manual trade on Polymarket UI to approve._`,
      { parse_mode: "Markdown" }
    );
  } catch (e) {
    console.error("[APPROVE] Failed:", e.message);
    bot.sendMessage(msg.chat.id, `❌ Approval failed: ${e.message.slice(0, 200)}`);
  }
});

bot.onText(/\/betstart/, (msg) => {
  autoBettingEnabled = true;
  bot.sendMessage(msg.chat.id, "✅ Auto-betting *ENABLED*", { parse_mode: "Markdown" });
});

bot.onText(/\/betstop/, (msg) => {
  autoBettingEnabled = false;
  bot.sendMessage(msg.chat.id, "⛔ Auto-betting *DISABLED*", { parse_mode: "Markdown" });
});

bot.onText(/\/betstatus/, async (msg) => {
  const state = autoBettingEnabled ? "✅ ENABLED" : "⛔ DISABLED";
  const ready = clobReady ? "🟢 Connected" : "🔴 Not connected";
  const bal = await fetchWalletBalance();
  const balLine = bal != null ? `Balance: *$${bal.toFixed(2)}*` : "Balance: unknown";
  bot.sendMessage(msg.chat.id,
    `🤖 *Auto-Betting Status*\n\nState: *${state}*\nCLOB: ${ready}\n${balLine}\nFunder: \`${POLY_FUNDER ? POLY_FUNDER.slice(0,10)+'...' : 'NOT SET'}\`\n\n📊 Lifetime:\nPlaced: ${totalBetsPlaced} | Failed: ${totalBetFailures}\nDeployed: $${totalDeployed}\n\n💰 Bet sizes: $${BET_PYRAMID_2} / $${BET_PYRAMID_3} / $${BET_PYRAMID_4_PLUS}+`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/balance/, async (msg) => {
  const cash = await fetchCashBalance();
  const positions = await fetchPositionsValue();
  
  if (cash == null && positions == null) {
    bot.sendMessage(msg.chat.id, "❌ Could not fetch balance — check Railway logs for [BAL] entries");
    return;
  }
  
  const lines = ["💼 *Wallet*"];
  if (cash != null) lines.push(`💵 Cash (USDC): *$${cash.toFixed(2)}*`);
  else lines.push(`💵 Cash: _unable to read_`);
  if (positions != null) lines.push(`📊 Positions: *$${positions.toFixed(2)}*`);
  if (cash != null && positions != null) {
    lines.push(`\n💰 *Total: $${(cash + positions).toFixed(2)}*`);
  }
  bot.sendMessage(msg.chat.id, lines.join("\n"), { parse_mode: "Markdown" });
});

bot.onText(/\/pnl/, (msg) => {
  const pnl = calculatePnL();
  if (pnl.wins + pnl.losses === 0) {
    bot.sendMessage(msg.chat.id, "No resolved trades yet — P&L populates after first win/loss");
    return;
  }
  const sign = pnl.net >= 0 ? "🟢" : "🔴";
  const verb = pnl.net >= 0 ? "+" : "";
  const wr = pnl.wins+pnl.losses > 0 ? Math.round(pnl.wins/(pnl.wins+pnl.losses)*100) : 0;
  bot.sendMessage(msg.chat.id,
    `📈 *P&L*\n\n${sign} Net: *${verb}$${pnl.net.toFixed(2)}*\n📊 ROI: *${verb}${pnl.roi.toFixed(1)}%*\n\n💸 In: $${pnl.totalIn.toFixed(2)}\n💰 Out: $${pnl.totalOut.toFixed(2)}\n\n✅ ${pnl.wins}W / ❌ ${pnl.losses}L (${wr}% WR)`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/chatid/, (msg) => {
  bot.sendMessage(msg.chat.id, `Your Chat ID: \`${msg.chat.id}\``, { parse_mode: "Markdown" });
});

bot.onText(/\/pyramid/, (msg) => {
  const open = [...alertCountByMarket.entries()]
    .filter(([id]) => pendingResolution.has(id))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);

  if (open.length === 0) {
    bot.sendMessage(msg.chat.id, "No active pyramid positions right now.");
    return;
  }

  const lines = open.map(([id, count]) => {
    const entry = pendingResolution.get(id);
    const totalBet = count === 1 ? 100 : count === 2 ? 250 : 250 + 200 * (count - 2);
    const flag = count >= 2 ? "🔥" : "🟢";
    return `${flag} ${count}x alerts | Suggested total: $${totalBet}\n   ${(entry?.market || id).slice(0, 50)}`;
  });

  bot.sendMessage(msg.chat.id, `📊 *Active Pyramid Positions*\n\n${lines.join("\n\n")}`, { parse_mode: "Markdown" });
});

bot.onText(/\/debugbal/, async (msg) => {
  if (!clobReady || !clobClient || !POLY_FUNDER) {
    bot.sendMessage(msg.chat.id, "❌ CLOB not ready");
    return;
  }

  const tests = [
    {
      label: "EOA type 0 / signer as funder",
      params: {
        asset_type: "COLLATERAL",
        signature_type: 0,
        funder: "0x553E063939c4dC7753Fcd45Ee75Dc01e604bf8d8",
      },
    },
    {
      label: "POLY_PROXY type 1 / Polymarket proxy",
      params: {
        asset_type: "COLLATERAL",
        signature_type: 1,
        funder: POLY_FUNDER,
      },
    },
    {
      label: "GNOSIS_SAFE type 2 / Polymarket proxy",
      params: {
        asset_type: "COLLATERAL",
        signature_type: 2,
        funder: POLY_FUNDER,
      },
    },
  ];

  const lines = ["🧪 *CLOB Balance Debug*\n"];

  for (const test of tests) {
    try {
      const result = await clobClient.getBalanceAllowance(test.params);

      console.log(`[DEBUGBAL] ${test.label}:`, JSON.stringify(result));

      const raw = parseFloat(result?.balance || 0);
      const bal = raw > 1000 ? raw / 1e6 : raw;

      const allowances = result?.allowances || {};
      const allowanceSummary = Object.entries(allowances)
        .map(([addr, val]) => {
          const v = parseFloat(val || 0);
          return `${addr.slice(0, 10)}...=${v > 1000 ? (v / 1e6).toFixed(2) : v}`;
        })
        .join(", ");

      lines.push(
        `*${test.label}*\n` +
        `Balance: $${bal.toFixed(2)}\n` +
        `Allowances: ${allowanceSummary || "none"}\n`
      );
    } catch (e) {
      console.log(`[DEBUGBAL] ${test.label} failed:`, e.message);
      lines.push(`*${test.label}*\nError: \`${e.message.slice(0, 120)}\`\n`);
    }
  }

  bot.sendMessage(msg.chat.id, lines.join("\n"), { parse_mode: "Markdown" });
});

// ─── Start ────────────────────────────────────────────────────────────────────

console.log("PolySignal v27 starting — V2 SDK auto-trader");
loadTrades();

(async () => {
  try {
    await initClobClient();
  } catch (e) {
    console.error("[CLOB] Startup init crashed — alert-only mode:", e.message);
  }
})();
console.log(`🐋 $${WHALE_THRESHOLD} | 🦈 $${SHARK_THRESHOLD} | Score: ${MIN_CONFLUENCE_SCORE}+ | Odds: ${MIN_PROB * 100}%-${MAX_PROB * 100}% | Min liq: $${MIN_LIQUIDITY}`);

pollMarkets();
setInterval(pollMarkets, POLL_INTERVAL_MS);
checkResolutions(); // check immediately on startup for any pending from before restart
setInterval(checkResolutions, RESOLUTION_CHECK_INTERVAL_MS); // auto-resolve check every 5 mins
