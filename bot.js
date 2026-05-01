const TelegramBot = require("node-telegram-bot-api");
const axios = require("axios");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const GAMMA_API = "https://gamma-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// ─── /debug — runs a full diagnostic and sends results to Telegram ────────────

bot.onText(/\/debug/, async (msg) => {
  const chatId = msg.chat.id;
  await bot.sendMessage(chatId, "🔍 Running full diagnostic...");

  // STEP 1: Fetch top markets
  let markets = [];
  try {
    const res = await axios.get(
      `${GAMMA_API}/markets?active=true&closed=false&limit=5&order=volume&ascending=false`,
      { timeout: 10000 }
    );
    markets = res.data || [];
    await bot.sendMessage(chatId,
      `✅ *Step 1 — Gamma API*\nFetched ${markets.length} markets\n\nSample market:\n\`\`\`\n${JSON.stringify({
        question: markets[0]?.question,
        condition_id: markets[0]?.condition_id,
        volume: markets[0]?.volume,
        liquidity: markets[0]?.liquidity,
        outcomePrices: markets[0]?.outcomePrices,
      }, null, 2)}\`\`\``,
      { parse_mode: "Markdown" }
    );
  } catch (e) {
    await bot.sendMessage(chatId, `❌ *Step 1 FAILED — Gamma API*\n${e.message}`, { parse_mode: "Markdown" });
    return;
  }

  // STEP 2: Fetch trades for top market
  const testMarket = markets[0];
  const conditionId = testMarket?.condition_id;

  if (!conditionId) {
    await bot.sendMessage(chatId, "❌ No condition_id found on top market. API response structure may have changed.");
    return;
  }

  let trades = [];
  try {
    const res = await axios.get(
      `${CLOB_API}/trades?market=${conditionId}&limit=5`,
      { timeout: 10000 }
    );
    const raw = res.data;

    await bot.sendMessage(chatId,
      `✅ *Step 2 — CLOB Trades API*\nRaw response type: \`${typeof raw}\`\nIs array: \`${Array.isArray(raw)}\`\nHas .data: \`${!!raw?.data}\`\nKeys: \`${Object.keys(raw || {}).join(", ")}\``,
      { parse_mode: "Markdown" }
    );

    trades = raw?.data || (Array.isArray(raw) ? raw : []);

    if (trades.length > 0) {
      const sample = trades[0];
      await bot.sendMessage(chatId,
        `📦 *Sample Trade Object:*\n\`\`\`\n${JSON.stringify(sample, null, 2).slice(0, 800)}\`\`\``,
        { parse_mode: "Markdown" }
      );

      // Check USD calculation
      const shares = parseFloat(sample.size || sample.amount || 0);
      const price = parseFloat(sample.price || 0);
      const usd = shares * price;
      await bot.sendMessage(chatId,
        `💰 *USD Calculation Test:*\nsize/amount: \`${sample.size || sample.amount}\`\nprice: \`${sample.price}\`\nCalculated USD: \`$${usd.toFixed(2)}\`\nside field: \`${sample.side}\`\noutcome_index: \`${sample.outcome_index}\``,
        { parse_mode: "Markdown" }
      );
    } else {
      await bot.sendMessage(chatId, `⚠️ *Step 2 — No trades returned*\nThe CLOB API returned 0 trades for condition_id: \`${conditionId}\``, { parse_mode: "Markdown" });
    }
  } catch (e) {
    await bot.sendMessage(chatId,
      `❌ *Step 2 FAILED — CLOB Trades API*\nError: ${e.message}\nURL tried: ${CLOB_API}/trades?market=${conditionId}&limit=5`,
      { parse_mode: "Markdown" }
    );
  }

  // STEP 3: Try alternative CLOB endpoints
  await bot.sendMessage(chatId, "🔄 *Step 3 — Testing alternative endpoints...*", { parse_mode: "Markdown" });

  const altEndpoints = [
    `${CLOB_API}/trades?market=${conditionId}&limit=5`,
    `${CLOB_API}/trades?condition_id=${conditionId}&limit=5`,
    `${GAMMA_API}/trades?market=${conditionId}&limit=5`,
    `${GAMMA_API}/trades?conditionId=${conditionId}&limit=5`,
  ];

  for (const url of altEndpoints) {
    try {
      const res = await axios.get(url, { timeout: 8000 });
      const data = res.data;
      const count = Array.isArray(data) ? data.length : (data?.data?.length || data?.count || "?");
      await bot.sendMessage(chatId, `✅ \`${url.replace(CLOB_API, "CLOB").replace(GAMMA_API, "GAMMA")}\`\nReturned: ${count} items`, { parse_mode: "Markdown" });
    } catch (e) {
      await bot.sendMessage(chatId, `❌ \`${url.replace(CLOB_API, "CLOB").replace(GAMMA_API, "GAMMA")}\`\n${e.message}`, { parse_mode: "Markdown" });
    }
  }

  await bot.sendMessage(chatId, "✅ *Diagnostic complete.* Send me the results above so we can fix the issue.");
});

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(msg.chat.id, "🔧 *Debug Mode*\n\nSend /debug to run full diagnostic.", { parse_mode: "Markdown" });
});

bot.onText(/\/chatid/, (msg) => {
  bot.sendMessage(msg.chat.id, `Your Chat ID: \`${msg.chat.id}\``, { parse_mode: "Markdown" });
});

console.log("PolySignal DEBUG mode started. Send /debug to your bot.");
