const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");
const WebSocket = require("ws");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const MIN_TRADE_SIZE_USD = 5000;  // $5K minimum single trade to trigger
const MIN_CONFLUENCE_SCORE = 75;  // still need stacked signals
const RTDS_URL = "wss://ws-live-data.polymarket.com/ws";
const GAMMA_API = "https://gamma-api.polymarket.com";

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// ─── State ────────────────────────────────────────────────────────────────────

const marketCache = new Map();        // conditionId → market info
const recentTrades = new Map();       // conditionId → array of recent trades
const alertedMarkets = new Set();     // avoid duplicate alerts within 1hr window
const alertTimestamps = new Map();    // conditionId → last alert time

// ─── Helpers ──────────────────────────────────────────────────────────────────

function usdValue(trade) {
  // shares * price = USDC value
  const shares = parseFloat(trade.size || trade.amount || 0);
  const price = parseFloat(trade.price || 0);
  return shares * price;
}

function timeSince(ts) {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

function canAlert(conditionId) {
  const last = alertTimestamps.get(conditionId);
  if (!last) return true;
  return Date.now() - last > 60 * 60 * 1000; // 1hr cooldown per market
}

// ─── Confluence Scoring ───────────────────────────────────────────────────────

function scoreConfluence(conditionId, triggerTrade, market) {
  let score = 0;
  const signals = [];
  const trades = recentTrades.get(conditionId) || [];

  const tradeUSD = usdValue(triggerTrade);
  const prob = parseFloat(market?.outcomePrices?.[0] ?? 0.5);
  const liquidity = parseFloat(market?.liquidity ?? 0);
  const volume = parseFloat(market?.volume ?? 0);

  // Signal 1: Single large trade (the trigger)
  if (tradeUSD >= 25000) {
    score += 35;
    signals.push(`⚡ Mega Trade ($${Math.round(tradeUSD / 1000)}K)`);
  } else if (tradeUSD >= 10000) {
    score += 25;
    signals.push(`⚡ Whale Trade ($${Math.round(tradeUSD / 1000)}K)`);
  } else if (tradeUSD >= 5000) {
    score += 15;
    signals.push(`⚡ Large Trade ($${Math.round(tradeUSD / 1000)}K)`);
  }

  // Signal 2: Multiple large trades in short window (last 15 mins)
  const recentLarge = trades.filter(
    (t) => usdValue(t) >= 2000 && Date.now() - t.timestamp < 15 * 60 * 1000
  );
  if (recentLarge.length >= 3) {
    score += 25;
    signals.push(`📈 ${recentLarge.length}x Large Trades (15min)`);
  } else if (recentLarge.length === 2) {
    score += 15;
    signals.push(`📈 2x Large Trades (15min)`);
  }

  // Signal 3: Odds far from 50/50 (directional conviction)
  if (Math.abs(prob - 0.5) > 0.25) {
    score += 20;
    signals.push(`🎯 Strong Momentum (${Math.round(prob * 100)}% YES)`);
  } else if (Math.abs(prob - 0.5) > 0.15) {
    score += 10;
    signals.push(`🎯 Momentum (${Math.round(prob * 100)}% YES)`);
  }

  // Signal 4: Thin liquidity — insider money moves odds more visibly
  if (liquidity > 0 && tradeUSD / liquidity > 0.1) {
    score += 15;
    signals.push(`⚠️ Thin Book (trade = ${Math.round((tradeUSD / liquidity) * 100)}% of liq)`);
  }

  // Signal 5: Extreme odds — very high conviction market
  if (prob > 0.82 || prob < 0.18) {
    score += 10;
    signals.push(`🔴 Extreme Odds`);
  }

  // Signal 6: One-sided buying (all recent large trades on same side)
  const sides = recentLarge.map((t) => t.outcome);
  const dominant = sides.filter((s) => s === triggerTrade.outcome).length;
  if (sides.length >= 2 && dominant === sides.length) {
    score += 15;
    signals.push(`🔁 One-Sided Buying (all ${triggerTrade.outcome})`);
  }

  return { score: Math.min(score, 100), signals, prob };
}

// ─── Market Info Fetcher ──────────────────────────────────────────────────────

async function fetchMarketInfo(conditionId) {
  if (marketCache.has(conditionId)) return marketCache.get(conditionId);
  try {
    const res = await axios.get(
      `${GAMMA_API}/markets?condition_id=${conditionId}&limit=1`,
      { timeout: 8000 }
    );
    const market = res.data?.[0] || null;
    if (market) marketCache.set(conditionId, market);
    return market;
  } catch {
    return null;
  }
}

// ─── Format & Send Alert ─────────────────────────────────────────────────────

async function sendAlert(conditionId, triggerTrade, market, score, signals, prob) {
  const tradeUSD = usdValue(triggerTrade);
  const pct = Math.round(prob * 100);
  const confidence = score >= 90 ? "🔥 VERY HIGH" : "✅ HIGH";
  const side = triggerTrade.outcome || (prob < 0.5 ? "YES" : "NO");

  const msg = `
━━━━━━━━━━━━━━━━━━━━━━
🎯 *LIVE TRADE ALERT — ${confidence}*
━━━━━━━━━━━━━━━━━━━━━━

📋 *Market:*
${market?.question || conditionId}

💸 *Trigger Trade:* $${Math.round(tradeUSD).toLocaleString()} on *${side}*
📊 *YES Price:* ${pct}%  |  *Score:* ${score}/100

*Confluence signals:*
${signals.map((s) => `  • ${s}`).join("\n")}

💰 *Suggested Side:* *${side}*

🔗 [View on Polymarket](https://polymarket.com/event/${market?.slug || conditionId})
━━━━━━━━━━━━━━━━━━━━━━
`.trim();

  await bot.sendMessage(CHAT_ID, msg, {
    parse_mode: "Markdown",
    disable_web_page_preview: true,
  });

  alertTimestamps.set(conditionId, Date.now());
  console.log(`[ALERT] ${market?.question || conditionId} | Score: ${score} | $${Math.round(tradeUSD).toLocaleString()}`);
}

// ─── Trade Handler ────────────────────────────────────────────────────────────

async function handleTrade(trade) {
  const conditionId = trade.market || trade.condition_id || trade.conditionId;
  if (!conditionId) return;

  const tradeUSD = usdValue(trade);

  // Store all trades for confluence window analysis
  if (!recentTrades.has(conditionId)) recentTrades.set(conditionId, []);
  const trades = recentTrades.get(conditionId);
  trades.push({ ...trade, timestamp: Date.now(), usd: tradeUSD });

  // Keep only last 30 trades per market
  if (trades.length > 30) trades.shift();

  // Only process if this trade hits $5K minimum
  if (tradeUSD < MIN_TRADE_SIZE_USD) return;

  console.log(`[TRADE] $${Math.round(tradeUSD).toLocaleString()} on ${conditionId}`);

  // Cooldown check
  if (!canAlert(conditionId)) return;

  // Fetch market info
  const market = await fetchMarketInfo(conditionId);

  // Score confluence
  const { score, signals, prob } = scoreConfluence(conditionId, trade, market);

  console.log(`[SCORE] ${conditionId} → ${score}/100`);

  if (score >= MIN_CONFLUENCE_SCORE) {
    await sendAlert(conditionId, trade, market, score, signals, prob);
  }
}

// ─── WebSocket Connection ─────────────────────────────────────────────────────

let ws = null;
let reconnectDelay = 3000;
let pingInterval = null;

function connectWebSocket() {
  console.log("[WS] Connecting to Polymarket RTDS...");

  ws = new WebSocket(RTDS_URL);

  ws.on("open", () => {
    console.log("[WS] Connected ✓");
    reconnectDelay = 3000; // reset on success

    // Subscribe to all trade activity
    ws.send(JSON.stringify({
      type: "subscribe",
      topic: "activity",
      markets: [],
    }));

    // Keepalive ping every 30s
    pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }, 30000);
  });

  ws.on("message", async (data) => {
    try {
      const msg = JSON.parse(data.toString());

      // Handle trade events
      if (msg.type === "trade" || msg.event_type === "trade") {
        await handleTrade(msg);
        return;
      }

      // Handle activity feed with multiple trades
      if (msg.topic === "activity" && Array.isArray(msg.data)) {
        for (const event of msg.data) {
          if (event.type === "trade" || event.event_type === "trade") {
            await handleTrade(event);
          }
        }
        return;
      }

      // Handle single activity event
      if (msg.topic === "activity" && msg.data) {
        const event = msg.data;
        if (event.type === "trade" || event.event_type === "trade") {
          await handleTrade(event);
        }
      }
    } catch (e) {
      // ignore parse errors
    }
  });

  ws.on("error", (err) => {
    console.error("[WS] Error:", err.message);
  });

  ws.on("close", (code, reason) => {
    console.log(`[WS] Disconnected (${code}). Reconnecting in ${reconnectDelay / 1000}s...`);
    clearInterval(pingInterval);
    setTimeout(connectWebSocket, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 60000); // exponential backoff, max 60s
  });
}

// ─── Fallback Polling (every 5 mins as safety net) ───────────────────────────

async function pollTopMarkets() {
  try {
    const res = await axios.get(
      `${GAMMA_API}/markets?active=true&closed=false&limit=30&order=volume&ascending=false`,
      { timeout: 10000 }
    );
    for (const market of res.data) {
      if (market.condition_id) {
        marketCache.set(market.condition_id, market);
      }
    }
    console.log(`[POLL] Refreshed ${res.data.length} market entries in cache`);
  } catch (e) {
    console.error("[POLL] Failed:", e.message);
  }
}

// ─── Bot Commands ─────────────────────────────────────────────────────────────

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `👋 *PolySignal Bot v3 is live!*\n\n🔴 Now running in *real-time mode* — listening to every trade on Polymarket as it happens.\n\n*Trigger:* Single trade ≥ $5,000\n*Alert threshold:* Confluence score ≥ 75/100\n*Signals:* Whale trade size, repeated large trades, momentum, thin book, one-sided buying\n\nCommands:\n/status — bot health\n/chatid — your chat ID\n/top — show top markets being watched`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/status/, (msg) => {
  const wsState = ["CONNECTING", "OPEN", "CLOSING", "CLOSED"][ws?.readyState ?? 3];
  const marketsTracked = recentTrades.size;
  const alertsSent = alertTimestamps.size;

  bot.sendMessage(
    msg.chat.id,
    `✅ *Bot Status*\n\nWebSocket: *${wsState}*\nMarkets w/ activity: ${marketsTracked}\nAlerts sent: ${alertsSent}\nMin trade size: $${MIN_TRADE_SIZE_USD.toLocaleString()}\nMin score: ${MIN_CONFLUENCE_SCORE}/100`,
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

  if (active.length === 0) {
    bot.sendMessage(msg.chat.id, "No trade activity tracked yet. Give it a minute.");
    return;
  }

  const lines = active.map(
    (a, i) =>
      `${i + 1}. ${a.market?.question?.slice(0, 50) || a.id.slice(0, 12)}...\n   Vol: $${Math.round(a.totalUSD).toLocaleString()} | ${a.count} trades`
  );

  bot.sendMessage(
    msg.chat.id,
    `📊 *Top Active Markets (this session)*\n\n${lines.join("\n\n")}`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/chatid/, (msg) => {
  bot.sendMessage(msg.chat.id, `Your Chat ID: \`${msg.chat.id}\``, { parse_mode: "Markdown" });
});

// ─── Start ────────────────────────────────────────────────────────────────────

console.log("PolySignal v3 starting — real-time WebSocket mode");
console.log(`Min trade size: $${MIN_TRADE_SIZE_USD.toLocaleString()} | Min score: ${MIN_CONFLUENCE_SCORE}/100`);

pollTopMarkets(); // initial cache warmup
setInterval(pollTopMarkets, 5 * 60 * 1000); // refresh cache every 5 mins
connectWebSocket(); // main real-time engine
