const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const WHALE_THRESHOLD = 2000;
const SHARK_THRESHOLD = 500;
const MIN_CONFLUENCE_SCORE = 60;
const POLL_INTERVAL_MS = 30 * 1000;
const GAMMA_API = "https://gamma-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// ─── State ────────────────────────────────────────────────────────────────────

const marketCache = new Map();
const seenTradeIds = new Set();
const recentTrades = new Map();
const lastAlertState = new Map();
const tradeLog = [];
let pendingResult = null;
let lastPollTime = null;
let totalAlertsSent = 0;
let isPolling = false;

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

// Extract the best available ID from a market object
function getMarketId(market) {
  return (
    market.conditionId ||
    market.condition_id ||
    market.id ||
    market.marketId ||
    market.market_id ||
    null
  );
}

// Extract the best available slug from a market object
function getMarketSlug(market) {
  return market.slug || market.marketSlug || market.market_slug || getMarketId(market);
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

function getStats() {
  const total = tradeLog.length;
  if (total === 0) return null;
  const wins = tradeLog.filter((t) => t.result === "win").length;
  const losses = tradeLog.filter((t) => t.result === "loss").length;
  const pending = tradeLog.filter((t) => t.result === "pending").length;
  const winRate = wins + losses > 0 ? Math.round((wins / (wins + losses)) * 100) : 0;
  return { total, wins, losses, pending, winRate };
}

// ─── Fetch Markets ────────────────────────────────────────────────────────────

async function fetchTopMarkets() {
  try {
    const [highVolRes, lowLiqRes] = await Promise.all([
      axios.get(`${GAMMA_API}/markets?active=true&closed=false&limit=50&order=volume&ascending=false`, { timeout: 10000 }),
      axios.get(`${GAMMA_API}/markets?active=true&closed=false&limit=50&order=liquidity&ascending=true`, { timeout: 10000 }),
    ]);

    const all = [...(highVolRes.data || []), ...(lowLiqRes.data || [])];
    const seen = new Set();
    const merged = [];

    for (const m of all) {
      const id = getMarketId(m);
      if (id && !seen.has(id)) {
        seen.add(id);
        merged.push(m);
        marketCache.set(id, m);
      }
    }

    console.log(`[MARKETS] Loaded ${merged.length} markets`);
    if (merged.length > 0) {
      const sample = merged[0];
      console.log(`[MARKETS] Sample ID fields: conditionId=${sample.conditionId} id=${sample.id} condition_id=${sample.condition_id}`);
    }
    return merged;
  } catch (e) {
    console.error("[MARKETS] Fetch failed:", e.message);
    return [];
  }
}

// ─── Fetch Trades — tries multiple endpoints ──────────────────────────────────

async function fetchTrades(market) {
  const id = getMarketId(market);
  if (!id) return [];

  const endpoints = [
    `${CLOB_API}/trades?market=${id}&limit=20`,
    `${CLOB_API}/trades?condition_id=${id}&limit=20`,
    `${GAMMA_API}/trades?market=${id}&limit=20`,
    `${GAMMA_API}/trades?conditionId=${id}&limit=20`,
  ];

  for (const url of endpoints) {
    try {
      const res = await axios.get(url, { timeout: 8000 });
      const data = res.data;
      const trades = data?.data || (Array.isArray(data) ? data : []);
      if (trades.length > 0) {
        console.log(`[TRADES] Got ${trades.length} trades from ${url.includes("clob") ? "CLOB" : "Gamma"}`);
        return trades;
      }
    } catch {
      // try next endpoint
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
  const prob = parseFloat(market?.outcomePrices?.[0] ?? 0.5);
  const liquidity = parseFloat(market?.liquidity ?? 0);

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

  // Signal 6: Extreme odds
  if (prob > 0.82 || prob < 0.18) {
    score += 10;
    signals.push(`🔴 Extreme Odds`);
  }

  // Signal 7: One-sided buying
  if (windowTrades.length >= 2) {
    const sides = windowTrades.map((t) => t.side);
    const dominant = sides.filter((s) => s === triggerTrade.side).length;
    if (dominant === sides.length) {
      score += 15;
      signals.push(`🔁 One-Sided (all ${triggerTrade.side})`);
    }
  }

  return { score: Math.min(score, 100), signals, prob };
}

// ─── Send Alert ───────────────────────────────────────────────────────────────

async function sendAlert(marketId, trade, market, score, signals, prob) {
  const pct = Math.round(prob * 100);
  const tier = getTier(trade.usd);
  const confidence = score >= 85 ? "🔥 VERY HIGH" : score >= 70 ? "✅ HIGH" : "👀 MODERATE";
  const slug = getMarketSlug(market);

  const tradeEntry = {
    id: `trade-${Date.now()}`,
    market: market?.question || marketId,
    side: trade.side,
    score,
    usd: trade.usd,
    result: "pending",
    timestamp: Date.now(),
  };
  tradeLog.push(tradeEntry);
  pendingResult = tradeEntry;

  const stats = getStats();
  const statsLine = stats && stats.total > 1
    ? `\n📊 *Session:* ${stats.wins}W / ${stats.losses}L (${stats.winRate}% WR)`
    : "";

  const msg = `
━━━━━━━━━━━━━━━━━━━━━━
${tier.icon} *${tier.label} ALERT — ${confidence}*
━━━━━━━━━━━━━━━━━━━━━━

📋 *Market:*
${market?.question || marketId}

💸 *Trigger:* ${formatUSD(trade.usd)} on *${trade.side}*
📊 *YES Price:* ${pct}%  |  *Score:* ${score}/100

*Confluence signals:*
${signals.map((s) => `  • ${s}`).join("\n")}

💰 *Suggested Side:* *${trade.side}*
${statsLine}
📝 _Log result: /win or /loss_

🔗 [View on Polymarket](https://polymarket.com/event/${slug})
━━━━━━━━━━━━━━━━━━━━━━
`.trim();

  await bot.sendMessage(CHAT_ID, msg, {
    parse_mode: "Markdown",
    disable_web_page_preview: true,
  });

  recordAlert(marketId, score, trade.side);
  totalAlertsSent++;
  console.log(`[ALERT] ${tier.label} | Score:${score} | ${formatUSD(trade.usd)} | ${market?.question?.slice(0, 50)}`);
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
        const tradeId = trade.id || trade.trade_id || trade.tradeId || `${marketId}-${trade.timestamp || trade.createdAt}`;
        if (seenTradeIds.has(tradeId)) continue;
        seenTradeIds.add(tradeId);

        // Try multiple field names for size and price
        const shares = parseFloat(trade.size || trade.amount || trade.shares || trade.quantity || 0);
        const price = parseFloat(trade.price || trade.avgPrice || trade.avg_price || 0);
        const usd = shares * price;

        // Try multiple field names for side
        const sideRaw = trade.side || trade.outcome || trade.type || "";
        const side = sideRaw === "BUY" || sideRaw === "YES" || trade.outcome_index === 0 ? "YES" : "NO";

        const enrichedTrade = { ...trade, usd, side, timestamp: Date.now() };

        if (!recentTrades.has(marketId)) recentTrades.set(marketId, []);
        const stored = recentTrades.get(marketId);
        stored.push(enrichedTrade);
        if (stored.length > 100) stored.shift();

        if (usd < SHARK_THRESHOLD) continue;
        const tier = getTier(usd);
        if (!tier) continue;

        console.log(`[${tier.label}] ${formatUSD(usd)} | ${market.question?.slice(0, 40)}`);

        const { score, signals, prob } = scoreConfluence(marketId, enrichedTrade, market);
        console.log(`[SCORE] ${score}/100`);

        if (score < MIN_CONFLUENCE_SCORE) continue;
        if (isTooSimilar(marketId, score, side)) {
          console.log(`[SKIP] Too similar`);
          continue;
        }

        await sendAlert(marketId, enrichedTrade, market, score, signals, prob);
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

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(msg.chat.id,
    `👋 *PolySignal Bot v7 is live!*\n\n🐋 Whale: $2,000+\n🦈 Shark: $500–$1,999\n\nScanning 100 markets every 30 seconds.\n\nCommands:\n/scan — manual scan\n/status — bot health\n/top — most active markets\n/win — log win ✅\n/loss — log loss ❌\n/results — win rate\n/chatid — your chat ID`,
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
    `✅ *Bot Status*\n\nStatus: *RUNNING*\nLast scan: ${lastPoll}\nMarkets tracked: ${recentTrades.size}\nAlerts sent: ${totalAlertsSent}\n🐋 Whale: $${WHALE_THRESHOLD.toLocaleString()}\n🦈 Shark: $${SHARK_THRESHOLD.toLocaleString()}\nMin score: ${MIN_CONFLUENCE_SCORE}/100${statsLine}`,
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
  const stats = getStats();
  if (!stats || stats.total === 0) { bot.sendMessage(msg.chat.id, "No trades logged yet."); return; }
  const recent = tradeLog.slice(-10).reverse().map((t) => {
    const icon = t.result === "win" ? "✅" : t.result === "loss" ? "❌" : "⏳";
    const tier = getTier(t.usd);
    return `${icon} ${tier?.icon || ""} ${t.market.slice(0, 35)}... | ${t.side} | Score:${t.score}`;
  }).join("\n");
  const tierLabel = stats.winRate >= 70 ? "🔥 Elite" : stats.winRate >= 60 ? "✅ Solid" : stats.winRate >= 50 ? "👀 Break-even" : "❌ Review signals";
  bot.sendMessage(msg.chat.id,
    `📊 *Results*\n\nTotal: ${stats.total} | W: ${stats.wins} | L: ${stats.losses}\nWin Rate: ${stats.winRate}% — ${tierLabel}\n\n*Last 10:*\n${recent}`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/top/, (msg) => {
  const active = [...recentTrades.entries()]
    .map(([id, trades]) => ({ id, totalUSD: trades.reduce((s, t) => s + (t.usd || 0), 0), count: trades.length, market: marketCache.get(id) }))
    .sort((a, b) => b.totalUSD - a.totalUSD).slice(0, 5);
  if (!active.length) { bot.sendMessage(msg.chat.id, "No activity yet."); return; }
  const lines = active.map((a, i) => `${i + 1}. ${(a.market?.question || a.id).slice(0, 50)}...\n   Vol: ${formatUSD(a.totalUSD)} | ${a.count} trades`);
  bot.sendMessage(msg.chat.id, `📊 *Top Active Markets*\n\n${lines.join("\n\n")}`, { parse_mode: "Markdown" });
});

bot.onText(/\/chatid/, (msg) => {
  bot.sendMessage(msg.chat.id, `Your Chat ID: \`${msg.chat.id}\``, { parse_mode: "Markdown" });
});

// ─── Start ────────────────────────────────────────────────────────────────────

console.log("PolySignal v7 starting");
console.log(`🐋 $${WHALE_THRESHOLD} | 🦈 $${SHARK_THRESHOLD} | Min score: ${MIN_CONFLUENCE_SCORE}/100`);

pollMarkets();
setInterval(pollMarkets, POLL_INTERVAL_MS);
