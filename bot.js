const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const SCAN_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const MIN_SCORE = 75;

const bot = new TelegramBot(BOT_TOKEN, { polling: true });
const sentMarketIds = new Set(); // avoid duplicate alerts per session

// ─── Confluence Scoring ───────────────────────────────────────────────────────

function scoreConfluence(market) {
  let score = 0;
  const signals = [];

  const prob = parseFloat(market.outcomePrices?.[0] ?? 0.5);
  const volume = parseFloat(market.volume ?? 0);
  const liquidity = parseFloat(market.liquidity ?? 0);

  // Sharp move — odds far from 50/50 with real volume
  if (Math.abs(prob - 0.5) > 0.15 && volume > 5000) {
    score += 30;
    signals.push("⚡ Sharp Move");
  }

  // Volume spike — high volume relative to liquidity
  if (volume > 0 && liquidity > 0 && volume / liquidity > 0.5) {
    score += 25;
    signals.push("📈 Volume Spike");
  }

  // Momentum — strong directional lean
  if (Math.abs(prob - 0.5) > 0.2) {
    score += 20;
    signals.push("🎯 Momentum");
  }

  // Thin book — insider money moves odds more visibly
  if (liquidity < 15000 && volume > 1000) {
    score += 15;
    signals.push("⚠️ Thin Book");
  }

  // Extreme lean — very high or very low probability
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

// ─── Claude Analysis ──────────────────────────────────────────────────────────

async function analyzeWithClaude(market, score, signals, prob) {
  const prompt = `You are a sharp prediction market analyst. A user is looking for high-conviction trade calls on Polymarket based on insider confluence signals.

Market: "${market.question}"
Current YES probability: ${Math.round(prob * 100)}%
Volume: $${Number(market.volume || 0).toLocaleString()}
Liquidity: $${Number(market.liquidity || 0).toLocaleString()}
Confluence score: ${score}/100
Active signals: ${signals.join(", ")}

Give a trade call in this exact format (be direct, no fluff):
LINE 1: One sentence on what the signal stack suggests about who is betting and why.
LINE 2: Recommended side (YES or NO) and why, considering the current probability.
LINE 3: Key risk to this trade in one sentence.

Keep total response under 60 words.`;

  const res = await axios.post(
    "https://api.anthropic.com/v1/messages",
    {
      model: "claude-sonnet-4-20250514",
      max_tokens: 1000,
      messages: [{ role: "user", content: prompt }],
    },
    {
      headers: {
        "Content-Type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      timeout: 20000,
    }
  );

  return res.data.content?.[0]?.text ?? "Analysis unavailable.";
}

// ─── Format Telegram Message ──────────────────────────────────────────────────

function formatAlert(market, score, signals, prob, analysis) {
  const pct = Math.round(prob * 100);
  const side = prob < 0.5 ? "YES" : "NO"; // contrarian lean based on momentum signal
  const confidence = score >= 90 ? "🔥 VERY HIGH" : score >= 75 ? "✅ HIGH" : "👀 MODERATE";

  return `
━━━━━━━━━━━━━━━━━━━━━━
🎯 *TRADE CALL — ${confidence}*
━━━━━━━━━━━━━━━━━━━━━━

📋 *Market:*
${market.question}

📊 *YES Price:* ${pct}%  |  *Score:* ${score}/100

*Signals stacking:*
${signals.map((s) => `  • ${s}`).join("\n")}

💰 *Suggested Side:* *${side}*

🤖 *Claude's Read:*
_${analysis}_

🔗 [View on Polymarket](https://polymarket.com/event/${market.slug || market.id})
━━━━━━━━━━━━━━━━━━━━━━
`.trim();
}

// ─── Core Scan Loop ───────────────────────────────────────────────────────────

async function scanAndAlert() {
  console.log(`[${new Date().toISOString()}] Scanning Polymarket...`);

  let markets;
  try {
    markets = await fetchMarkets();
  } catch (e) {
    console.error("Failed to fetch markets:", e.message);
    return;
  }

  const hotMarkets = [];

  for (const market of markets) {
    const { score, signals, prob, volume, liquidity } = scoreConfluence(market);
    if (score >= MIN_SCORE && !sentMarketIds.has(market.id)) {
      hotMarkets.push({ market, score, signals, prob, volume, liquidity });
    }
  }

  console.log(`Found ${hotMarkets.length} high-confidence markets.`);

  for (const { market, score, signals, prob } of hotMarkets) {
    try {
      const analysis = await analyzeWithClaude(market, score, signals, prob);
      const message = formatAlert(market, score, signals, prob, analysis);

      await bot.sendMessage(CHAT_ID, message, {
        parse_mode: "Markdown",
        disable_web_page_preview: true,
      });

      sentMarketIds.add(market.id);
      console.log(`Alert sent: ${market.question}`);

      // Rate limit between messages
      await new Promise((r) => setTimeout(r, 2000));
    } catch (e) {
      console.error(`Failed to process market ${market.id}:`, e.message);
    }
  }

  if (hotMarkets.length === 0) {
    console.log("No high-confidence markets found this scan.");
  }
}

// ─── Bot Commands ─────────────────────────────────────────────────────────────

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `👋 *PolySignal Bot is live!*\n\nI scan Polymarket every 15 minutes and send you high-conviction trade calls based on insider confluence signals.\n\n*Score threshold:* 75+/100\n*Scan interval:* Every 15 mins\n\nCommands:\n/scan — trigger a manual scan now\n/status — check bot status\n/chatid — get your chat ID`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/scan/, async (msg) => {
  bot.sendMessage(msg.chat.id, "🔍 Manual scan triggered...");
  await scanAndAlert();
  bot.sendMessage(msg.chat.id, "✅ Scan complete.");
});

bot.onText(/\/status/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `✅ *Bot is running*\n\nScan interval: every 15 mins\nMin score: ${MIN_SCORE}/100\nAlerts sent this session: ${sentMarketIds.size}`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/chatid/, (msg) => {
  bot.sendMessage(msg.chat.id, `Your Chat ID: \`${msg.chat.id}\``, { parse_mode: "Markdown" });
});

// ─── Start ────────────────────────────────────────────────────────────────────

console.log("PolySignal bot starting...");
scanAndAlert(); // run immediately on start
setInterval(scanAndAlert, SCAN_INTERVAL_MS);
console.log(`Scanning every 15 minutes. Min confluence score: ${MIN_SCORE}`);
