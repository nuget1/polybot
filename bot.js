const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const MIN_TRADE_SIZE_USD = 5000;
const MIN_CONFLUENCE_SCORE = 75;
const POLL_INTERVAL_MS = 30 * 1000; // 30 seconds
const GAMMA_API = "https://gamma-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// ─── State ────────────────────────────────────────────────────────────────────

const marketCache = new Map();       // conditionId → market info
const seenTradeIds = new Set();      // avoid processing same trade twice
const recentTrades = new Map();      // conditionId → recent large trades
const alertTimestamps = new Map();   // conditionId → last alert timestamp
let lastPollTime = null;
let totalAlertssent = 0;
let isPolling = false;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function canAlert(conditionId) {
  const last = alertTimestamps.get(conditionId);
  if (!last) return true;
  return Date.now() - last > 60 * 60 * 1000; // 1hr cooldown per market
}

function formatUSD(n) {
  if (n >= 1000) return `$${Math.round(n / 1000)}K`;
  return `$${Math.round(n)}`;
}

// ─── Fetch Top Markets ────────────────────────────────────────────────────────

async function fetchTopMarkets() {
  const res = await axios.get(
    `${GAMMA_API}/markets?active=true&closed=false&limit=30&order=volume&ascending=false`,
    { timeout: 10000 }
  );
  for (const m of res.data) {
    if (m.condition_id) marketCache.set(m.condition_id, m);
  }
  return res.data;
}

// ─── Fetch Recent Trades from CLOB ───────────────────────────────────────────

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

  // Signal 1: Whale trade size tier
  if (tradeUSD >= 25000) {
    score += 35;
    signals.push(`⚡ Mega Whale (${formatUSD(tradeUSD)})`);
  } else if (tradeUSD >= 10000) {
    score += 25;
    signals.push(`⚡ Whale Trade (${formatUSD(tradeUSD)})`);
  } else {
    score += 15;
    signals.push(`⚡ Large Trade (${formatUSD(tradeUSD)})`);
  }

  // Signal 2: Multiple large trades in last 30 mins
  const windowTrades = trades.filter(
    (t) => t.usd >= 2000 && Date.now() - t.timestamp < 30 * 60 * 1000
  );
  if (windowTrades.length >= 3) {
    score += 25;
    signals.push(`📈 ${windowTrades.length}x Large Trades (30min)`);
  } else if (windowTrades.length === 2) {
    score += 15;
    signals.push(`📈 2x Large Trades (30min)`);
  }

  // Signal 3: Directional momentum
  if (Math.abs(prob - 0.5) > 0.25) {
    score += 20;
    signals.push(`🎯 Strong Momentum (${Math.round(prob * 100)}% YES)`);
  } else if (Math.abs(prob - 0.5) > 0.15) {
    score += 10;
    signals.push(`🎯 Momentum (${Math.round(prob * 100)}% YES)`);
  }

  // Signal 4: Thin book — trade is large relative to liquidity
  if (liquidity > 0 && tradeUSD / liquidity > 0.08) {
    score += 15;
    signals.push(`⚠️ Thin Book (${Math.round((tradeUSD / liquidity) * 100)}% of liquidity)`);
  }

  // Signal 5: Extreme odds
  if (prob > 0.82 || prob < 0.18) {
    score += 10;
    signals.push(`🔴 Extreme Odds`);
  }

  // Signal 6: One-sided buying (all recent trades same direction)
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
  const confidence = score >= 90 ? "🔥 VERY HIGH" : "✅ HIGH";

  const msg = `
━━━━━━━━━━━━━━━━━━━━━━
🎯 *LIVE TRADE ALERT — ${confidence}*
━━━━━━━━━━━━━━━━━━━━━━

📋 *Market:*
${market?.question || conditionId}

💸 *Trigger:* ${formatUSD(trade.usd)} on *${trade.side}*
📊 *YES Price:* ${pct}%  |  *Score:* ${score}/100

*Confluence signals:*
${signals.map((s) => `  • ${s}`).join("\n")}

💰 *Suggested Side:* *${trade.side}*

🔗 [View on Polymarket](https://polymarket.com/event/${market?.slug || conditionId})
━━━━━━━━━━━━━━━━━━━━━━
`.trim();

  await bot.sendMessage(CHAT_ID, msg, {
    parse_mode: "Markdown",
    disable_web_page_preview: true,
  });

  alertTimestamps.set(conditionId, Date.now());
  totalAlertssent++;
  console.log(`[ALERT] ${market?.question?.slice(0, 60)} | Score: ${score} | ${formatUSD(trade.usd)}`);
}

// ─── Main Poll Loop ───────────────────────────────────────────────────────────

async function pollMarkets() {
  if (isPolling) return; // prevent overlap
  isPolling = true;

  try {
    const markets = await fetchTopMarkets();
    lastPollTime = new Date();

    for (const market of markets) {
      const conditionId = market.condition_id;
      if (!conditionId) continue;

      const trades = await fetchRecentTrades(conditionId);
      if (!trades.length) continue;

      // Process each trade we haven't seen yet
      for (const trade of trades) {
        const tradeId = trade.id || trade.trade_id || `${conditionId}-${trade.timestamp}`;
        if (seenTradeIds.has(tradeId)) continue;
        seenTradeIds.add(tradeId);

        // Calculate USD value
        const shares = parseFloat(trade.size || trade.amount || 0);
        const price = parseFloat(trade.price || 0);
        const usd = shares * price;

        const side = trade.side === "BUY" || trade.outcome_index === 0 ? "YES" : "NO";

        const enrichedTrade = { ...trade, usd, side, timestamp: Date.now() };

        // Store for confluence window
        if (!recentTrades.has(conditionId)) recentTrades.set(conditionId, []);
        const stored = recentTrades.get(conditionId);
        stored.push(enrichedTrade);
        if (stored.length > 50) stored.shift();

        // Only score if above $5K
        if (usd < MIN_TRADE_SIZE_USD) continue;
        if (!canAlert(conditionId)) continue;

        console.log(`[TRADE] ${formatUSD(usd)} on ${market.question?.slice(0, 40)}`);

        const { score, signals, prob } = scoreConfluence(conditionId, enrichedTrade, market);
        console.log(`[SCORE] ${score}/100`);

        if (score >= MIN_CONFLUENCE_SCORE) {
          await sendAlert(conditionId, enrichedTrade, market, score, signals, prob);
        }
      }

      // Small delay between markets to respect rate limits
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch (e) {
    console.error("[POLL ERROR]", e.message);
  }

  // Keep seenTradeIds from growing forever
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
    `👋 *PolySignal Bot v3 is live!*\n\n⚡ Scanning Polymarket every *30 seconds* for large trades.\n\n*Trigger:* Single trade ≥ $5,000\n*Alert threshold:* Confluence score ≥ 75/100\n\nCommands:\n/scan — trigger manual scan now\n/status — bot health\n/top — most active markets\n/chatid — your chat ID`,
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
  bot.sendMessage(
    msg.chat.id,
    `✅ *Bot Status*\n\nStatus: *RUNNING*\nLast scan: ${lastPoll}\nMarkets tracked: ${recentTrades.size}\nAlerts sent: ${totalAlertssent}\nMin trade: $${MIN_TRADE_SIZE_USD.toLocaleString()}\nMin score: ${MIN_CONFLUENCE_SCORE}/100\nScan interval: 30 seconds`,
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
  bot.sendMessage(msg.chat.id, `Your Chat ID: \`${msg.chat.id}\``, { parse_mode: "Markdown" });
});

// ─── Start ────────────────────────────────────────────────────────────────────

console.log("PolySignal v3 starting — 30-second polling mode");
console.log(`Min trade: $${MIN_TRADE_SIZE_USD.toLocaleString()} | Min score: ${MIN_CONFLUENCE_SCORE}/100`);

pollMarkets();
setInterval(pollMarkets, POLL_INTERVAL_MS);
