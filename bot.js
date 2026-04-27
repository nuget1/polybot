const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const SCAN_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const MIN_SCORE = 75;

const bot = new TelegramBot(BOT_TOKEN, { polling: true });
const sentMarketIds = new Set();

// ─── Confluence Scoring ───────────────────────────────────────────────────────

function scoreConfluence(market) {
  let score = 0;
  const signals = [];

  const prob = parseFloat(market.outcomePrices?.[0] ?? 0.5);
  const volume = parseFloat(market.volume ?? 0);
  const liquidity = parseFloat(market.liquidity ?? 0);

  if (Math.abs(prob - 0.5) > 0.15 && volume > 5000) {
    score += 30;
    signals.push("⚡ Sharp Move");
  }

  if (volume > 0 && liquidity > 0 && volume / liquidity > 0.5) {
    score += 25;
    signals.push("📈 Volume Spike");
  }

  if (Math.abs(prob - 0.5) > 0.2) {
    score += 20;
    signals.push("🎯 Momentum");
  }

  if (liquidity < 15000 && volume > 1000) {
    score += 15;
    signals.push("⚠️ Thin Book");
  }

  if (prob > 0.8 || prob < 0.2) {
    score += 10;
    signals.push("🔴 Extreme Odds");
  }

  return { score: Math.min(score, 100), signals, prob, volume, liquidity };
}

// ─── Polymarket Fetch ─────────────────────────────────────────────────────────

async function fetchMarkets() {
  const res = await axios.get(
    "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=50&order=volume&ascending=false",
    { timeout: 10000 }
  );
  return res.data;
}

// ─── Format Alert ─────────────────────────────────────────────────────────────

function formatAlert(market, score, signals, prob) {
  const pct = Math.round(prob * 100);
  const confidence = score >= 90 ? "🔥 VERY HIGH" : "✅ HIGH";
  const suggestedSide = prob < 0.5 ? "YES" : "NO";

  return `
━━━━━━━━━━━━━━━━━━━━━━
🎯 *CONFLUENCE ALERT — ${confidence}*
━━━━━━━━━━━━━━━━━━━━━━

📋 *Market:*
${market.question}

📊 *YES Price:* ${pct}%  |  *Score:* ${score}/100

*Signals stacking:*
${signals.map((s) => `  • ${s}`).join("\n")}

💰 *Suggested Side:* *${suggestedSide}*

🔗 [View on Polymarket](https://polymarket.com/event/${market.slug || market.id})
━━━━━━━━━━━━━━━━━━━━━━
`.trim();
}

// ─── Scan Loop ────────────────────────────────────────────────────────────────

async function scanAndAlert() {
  console.log(`[${new Date().toISOString()}] Scanning Polymarket...`);

  let markets;
  try {
    markets = await fetchMarkets();
  } catch (e) {
    console.error("Failed to fetch markets:", e.message);
    return;
  }

  let found = 0;

  for (const market of markets) {
    const { score, signals, prob } = scoreConfluence(market);

    if (score >= MIN_SCORE && !sentMarketIds.has(market.id)) {
      try {
        const message = formatAlert(market, score, signals, prob);
        await bot.sendMessage(CHAT_ID, message, {
          parse_mode: "Markdown",
          disable_web_page_preview: true,
        });
        sentMarketIds.add(market.id);
        found++;
        console.log(`Alert sent: ${market.question} (score: ${score})`);
        await new Promise((r) => setTimeout(r, 1500));
      } catch (e) {
        console.error(`Failed to send alert:`, e.message);
      }
    }
  }

  if (found === 0) {
    console.log("No high-confidence markets found this scan.");
  } else {
    console.log(`Sent ${found} alert(s).`);
  }
}

// ─── Commands ─────────────────────────────────────────────────────────────────

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `👋 *PolySignal Bot is live!*\n\nScans Polymarket every 15 mins and alerts you when confluence signals stack up.\n\n*Score threshold:* 75+/100\n*Signals:* Sharp Move, Volume Spike, Momentum, Thin Book, Extreme Odds\n\nCommands:\n/scan — manual scan now\n/status — bot status\n/chatid — get your chat ID`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/scan/, async (msg) => {
  await bot.sendMessage(msg.chat.id, "🔍 Scanning now...");
  await scanAndAlert();
  await bot.sendMessage(msg.chat.id, "✅ Done.");
});

bot.onText(/\/status/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `✅ *Bot is running*\n\nInterval: every 15 mins\nMin score: ${MIN_SCORE}/100\nAlerts this session: ${sentMarketIds.size}`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/chatid/, (msg) => {
  bot.sendMessage(msg.chat.id, `Your Chat ID: \`${msg.chat.id}\``, { parse_mode: "Markdown" });
});

// ─── Start ────────────────────────────────────────────────────────────────────

console.log("PolySignal bot starting...");
scanAndAlert();
setInterval(scanAndAlert, SCAN_INTERVAL_MS);
