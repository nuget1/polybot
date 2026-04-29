const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const MIN_TRADE_SIZE_USD = 2000;
const MIN_CONFLUENCE_SCORE = 60;
const POLL_INTERVAL_MS = 30 * 1000;
const GAMMA_API = "https://gamma-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// ─── State ────────────────────────────────────────────────────────────────────

const marketCache = new Map();
const seenTradeIds = new Set();
const recentTrades = new Map();
const alertTimestamps = new Map();
let lastPollTime = null;
let totalAlertsSent = 0;
let isPolling = false;

// ─── Win/Loss Tracker ─────────────────────────────────────────────────────────

const tradeLog = []; // { id, market, side, score, usd, result, timestamp }
let pendingResult = null; // last alert waiting for win/loss input

// ─── Helpers ──────────────────────────────────────────────────────────────────

function canAlert(conditionId) {
  const last = alertTimestamps.get(conditionId);
  if (!last) return true;
  return Date.now() - last > 60 * 60 * 1000;
}

function formatUSD(n) {
  if (n >= 1000) return `$${Math.round(n / 1000)}K`;
  return `$${Math.round(n)}`;
}

function getStats() {
  const total = tradeLog.length;
  if (total === 0) return null;
  const wins = tradeLog.filter((t) => t.result === "win").length;
  const losses = tradeLog.filter((t) => t.result === "loss").length;
  const pending = tradeLog.filter((t) => t.result === "pending").length;
  const winRate = total - pending > 0
    ? Math.round((wins / (wins + losses)) * 100)
    : 0;
  return { total, wins, losses, pending, winRate };
}

// ─── Fetch Markets ────────────────────────────────────────────────────────────

async function fetchTopMarkets() {
  try {
    const highVolRes = await axios.get(
      `${GAMMA_API}/markets?active=true&closed=false&limit=50&order=volume&ascending=false`,
      { timeout: 10000 }
    );
    const lowLiqRes = await axios.get(
      `${GAMMA_API}/markets?active=true&closed=false&limit=50&order=liquidity&ascending=true`,
      { timeout: 10000 }
    );

    const all = [...(highVolRes.data || []), ...(lowLiqRes.data || [])];
    const seen = new Set();
    const merged = [];
    for (const m of all) {
      if (m.condition_id && !seen.has(m.condition_id)) {
        seen.add(m.condition_id);
        merged.push(m);
        marketCache.set(m.condition_id, m);
      }
    }

    console.log(`[MARKETS] Loaded ${merged.length} markets`);
    return merged;
  } catch (e) {
    console.error("[MARKETS] Fetch failed:", e.message);
    return [];
  }
}

// ─── Fetch Trades ─────────────────────────────────────────────────────────────

async function fetchRecentTrades(conditionId) {
  try {
    const res = await axios.get(
      `${CLOB_API}/trades?market=${conditionId}&limit=20`,
      { timeout: 8000 }
    );
    return res.data?.data || res.data || [];
  } catch {
    return [];
  }
}

// ─── Confluence Scoring ───────────────────────────────────────────────────────

function scoreConfluence(conditionId, triggerTrade, market) {
  let score = 0;
  const signals = [];
  const trades = recentTrades.get(conditionId) || [];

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
  } else if (tradeUSD >= 5000) {
    score += 18;
    signals.push(`⚡ Large Trade (${formatUSD(tradeUSD)})`);
  } else {
    score += 10;
    signals.push(`⚡ Notable Trade (${formatUSD(tradeUSD)})`);
  }

  // Signal 2: Multiple large trades in 30 min window
  const windowTrades = trades.filter(
    (t) => t.usd >= 1000 && Date.now() - t.timestamp < 30 * 60 * 1000
  );
  if (windowTrades.length >= 3) {
    score += 25;
    signals.push(`📈 ${windowTrades.length}x Trades (30min)`);
  } else if (windowTrades.length === 2) {
    score += 15;
    signals.push(`📈 2x Trades (30min)`);
  }

  // Signal 3: Directional momentum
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

  // Signal 4: Thin book
  if (liquidity > 0 && liquidity < 50000) {
    score += 15;
    signals.push(`⚠️ Thin Market ($${Math.round(liquidity / 1000)}K liq)`);
  } else if (liquidity > 0 && tradeUSD / liquidity > 0.05) {
    score += 10;
    signals.push(`⚠️ Thin Book (${Math.round((tradeUSD / liquidity) * 100)}% of liq)`);
  }

  // Signal 5: Extreme odds
  if (prob > 0.82 || prob < 0.18) {
    score += 10;
    signals.push(`🔴 Extreme Odds`);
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

  return { score: Math.min(score, 100), signals, prob };
}

// ─── Send Alert ───────────────────────────────────────────────────────────────

async function sendAlert(conditionId, trade, market, score, signals, prob) {
  const pct = Math.round(prob * 100);
  const confidence =
    score >= 85 ? "🔥 VERY HIGH" : score >= 70 ? "✅ HIGH" : "👀 MODERATE";

  const tradeEntry = {
    id: `trade-${Date.now()}`,
    market: market?.question || conditionId,
    side: trade.side,
    score,
    usd: trade.usd,
    result: "pending",
    timestamp: Date.now(),
  };
  tradeLog.push(tradeEntry);
  pendingResult = tradeEntry;

  const stats = getStats();
  const statsLine = stats && stats.total > 0
    ? `\n📊 *Session:* ${stats.wins}W / ${stats.losses}L (${stats.winRate}% WR)`
    : "";

  const msg = `
━━━━━━━━━━━━━━━━━━━━━━
🎯 *CONFLUENCE ALERT — ${confidence}*
━━━━━━━━━━━━━━━━━━━━━━

📋 *Market:*
${market?.question || conditionId}

💸 *Trigger:* ${formatUSD(trade.usd)} on *${trade.side}*
📊 *YES Price:* ${pct}%  |  *Score:* ${score}/100

*Signals stacking:*
${signals.map((s) => `  • ${s}`).join("\n")}

💰 *Suggested Side:* *${trade.side}*
${statsLine}
📝 _After betting, log result with /win or /loss_

🔗 [View on Polymarket](https://polymarket.com/event/${market?.slug || conditionId})
━━━━━━━━━━━━━━━━━━━━━━
`.trim();

  await bot.sendMessage(CHAT_ID, msg, {
    parse_mode: "Markdown",
    disable_web_page_preview: true,
  });

  alertTimestamps.set(conditionId, Date.now());
  totalAlertsSent++;
  console.log(`[ALERT] Score:${score} | ${formatUSD(trade.usd)} | ${market?.question?.slice(0, 50)}`);
}

// ─── Poll Loop ────────────────────────────────────────────────────────────────

async function pollMarkets() {
  if (isPolling) return;
  isPolling = true;

  try {
    const markets = await fetchTopMarkets();
    lastPollTime = new Date();

    for (const market of markets) {
      const conditionId = market.condition_id;
      if (!conditionId) continue;

      const trades = await fetchRecentTrades(conditionId);
      if (!trades.length) continue;

      for (const trade of trades) {
        const tradeId = trade.id || trade.trade_id || `${conditionId}-${trade.timestamp}`;
        if (seenTradeIds.has(tradeId)) continue;
        seenTradeIds.add(tradeId);

        const shares = parseFloat(trade.size || trade.amount || 0);
        const price = parseFloat(trade.price || 0);
        const usd = shares * price;
        const side = trade.side === "BUY" || trade.outcome_index === 0 ? "YES" : "NO";

        const enrichedTrade = { ...trade, usd, side, timestamp: Date.now() };

        if (!recentTrades.has(conditionId)) recentTrades.set(conditionId, []);
        const stored = recentTrades.get(conditionId);
        stored.push(enrichedTrade);
        if (stored.length > 50) stored.shift();

        if (usd < MIN_TRADE_SIZE_USD) continue;
        if (!canAlert(conditionId)) continue;

        console.log(`[TRADE] ${formatUSD(usd)} on ${market.question?.slice(0, 40)}`);

        const { score, signals, prob } = scoreConfluence(conditionId, enrichedTrade, market);
        console.log(`[SCORE] ${score}/100`);

        if (score >= MIN_CONFLUENCE_SCORE) {
          await sendAlert(conditionId, enrichedTrade, market, score, signals, prob);
        }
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

// ─── Bot Commands ─────────────────────────────────────────────────────────────

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `👋 *PolySignal Bot v5 is live!*\n\n⚡ Scanning *100 markets* every *30 seconds*.\n\n*Trigger:* Trade ≥ $2,000\n*Alert threshold:* Score ≥ 60/100\n\nCommands:\n/scan — manual scan now\n/status — bot health\n/top — most active markets\n/win — log last alert as a win ✅\n/loss — log last alert as a loss ❌\n/results — view your win rate & history\n/chatid — your chat ID`,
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

  bot.sendMessage(
    msg.chat.id,
    `✅ *Bot Status*\n\nStatus: *RUNNING*\nLast scan: ${lastPoll}\nMarkets tracked: ${recentTrades.size}\nAlerts sent: ${totalAlertsSent}\nMin trade: $${MIN_TRADE_SIZE_USD.toLocaleString()}\nMin score: ${MIN_CONFLUENCE_SCORE}/100${statsLine}`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/win/, (msg) => {
  if (!pendingResult) {
    bot.sendMessage(msg.chat.id, "No recent alert to log. Wait for the next signal.");
    return;
  }
  pendingResult.result = "win";
  const stats = getStats();
  bot.sendMessage(
    msg.chat.id,
    `✅ *Win logged!*\n\n${pendingResult.market.slice(0, 60)}\n\n📊 *Record: ${stats.wins}W / ${stats.losses}L — ${stats.winRate}% Win Rate*`,
    { parse_mode: "Markdown" }
  );
  pendingResult = null;
});

bot.onText(/\/loss/, (msg) => {
  if (!pendingResult) {
    bot.sendMessage(msg.chat.id, "No recent alert to log. Wait for the next signal.");
    return;
  }
  pendingResult.result = "loss";
  const stats = getStats();
  bot.sendMessage(
    msg.chat.id,
    `❌ *Loss logged.*\n\n${pendingResult.market.slice(0, 60)}\n\n📊 *Record: ${stats.wins}W / ${stats.losses}L — ${stats.winRate}% Win Rate*`,
    { parse_mode: "Markdown" }
  );
  pendingResult = null;
});

bot.onText(/\/results/, (msg) => {
  const stats = getStats();
  if (!stats || stats.total === 0) {
    bot.sendMessage(msg.chat.id, "No trades logged yet. Use /win or /loss after each alert.");
    return;
  }

  const recent = tradeLog
    .slice(-10)
    .reverse()
    .map((t, i) => {
      const icon = t.result === "win" ? "✅" : t.result === "loss" ? "❌" : "⏳";
      return `${icon} ${t.market.slice(0, 40)}... | ${t.side} | Score:${t.score}`;
    })
    .join("\n");

  const tier =
    stats.winRate >= 70 ? "🔥 Elite"
    : stats.winRate >= 60 ? "✅ Solid"
    : stats.winRate >= 50 ? "👀 Break-even"
    : "❌ Review signals";

  bot.sendMessage(
    msg.chat.id,
    `📊 *PolySignal Results*\n\n*Total:* ${stats.total} trades\n*Wins:* ${stats.wins}\n*Losses:* ${stats.losses}\n*Pending:* ${stats.pending}\n*Win Rate:* ${stats.winRate}% — ${tier}\n\n*Last 10 alerts:*\n${recent}`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/top/, (msg) => {
  const active = [...recentTrades.entries()]
    .map(([id, trades]) => ({
      id,
      totalUSD: trades.reduce((s, t) => s + (t.usd || 0), 0),
      count: trades.length,
      market: marketCache.get(id),
    }))
    .sort((a, b) => b.totalUSD - a.totalUSD)
    .slice(0, 5);

  if (!active.length) {
    bot.sendMessage(msg.chat.id, "No activity yet — give it a minute.");
    return;
  }

  const lines = active.map(
    (a, i) =>
      `${i + 1}. ${(a.market?.question || a.id).slice(0, 50)}...\n   Vol: ${formatUSD(a.totalUSD)} | ${a.count} trades`
  );

  bot.sendMessage(
    msg.chat.id,
    `📊 *Top Active Markets*\n\n${lines.join("\n\n")}`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/chatid/, (msg) => {
  bot.sendMessage(msg.chat.id, `Your Chat ID: \`${msg.chat.id}\``, {
    parse_mode: "Markdown",
  });
});

// ─── Start ────────────────────────────────────────────────────────────────────

console.log("PolySignal v5 starting");
console.log(`Scanning 100 markets | Min trade: $${MIN_TRADE_SIZE_USD.toLocaleString()} | Min score: ${MIN_CONFLUENCE_SCORE}/100`);

pollMarkets();
setInterval(pollMarkets, POLL_INTERVAL_MS);
