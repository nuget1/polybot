const fs = require("fs");
const { resultsMessage, escapeHtml, formatDate } = require("./messages");
const { formatUsd } = require("./scoring");
const { summarize, cumulativeStake } = require("./store");

const HELP = [
  "📖 <b>PolySignal commands</b>",
  "",
  "/status: bot health and current settings",
  "/scan: run a scan now",
  "/top: markets with the most large-trade money in the last 30 min",
  "/results: win rate and simulated P&amp;L",
  "/repeats: open markets with repeat signals",
  "/pending: alerts waiting for their market to resolve",
  "/setscore &lt;1-100&gt;: change the alert threshold until restart",
  "/export: download the alert log as JSON",
  "/chatid: show this chat's ID",
].join("\n");

function registerCommands({ bot, config, store, scanner, storePath }) {
  const ownerChatId = String(config.telegramChatId);
  const reply = (msg, text) =>
    bot.sendMessage(msg.chat.id, text, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });

  function command(name, handler, { public: isPublic = false, args = false } = {}) {
    const pattern = new RegExp(`^/${name}(?:@\\w+)?${args ? "(?:\\s+(.+))?" : ""}$`);
    bot.onText(pattern, async (msg, match) => {
      if (!isPublic && String(msg.chat.id) !== ownerChatId) return;
      try {
        await handler(msg, match);
      } catch (error) {
        console.error(`[command] /${name} failed: ${error.message}`);
      }
    });
  }

  command("start", (msg) => reply(msg, `👋 <b>PolySignal is running.</b>\n\n${HELP}`));
  command("help", (msg) => reply(msg, HELP));
  command("chatid", (msg) => reply(msg, `Chat ID: <code>${msg.chat.id}</code>`), { public: true });

  command("status", (msg) => {
    const s = summarize(store.alerts);
    const lastScan = scanner.state.lastScanAt ? formatDate(scanner.state.lastScanAt, config.timezone) : "not yet";
    return reply(msg, [
      "✅ <b>Status</b>",
      "",
      `Last scan: ${lastScan}`,
      `Markets watched: ${scanner.marketCount()}`,
      `Alerts sent: ${s.total} (${s.pending} pending)`,
      `Alert threshold: ${scanner.state.minScore}/100`,
      `Whale / shark: ${formatUsd(config.whaleUsd)} / ${formatUsd(config.sharkUsd)}`,
      `Markets closing within ${config.marketWindowHours}h, odds ${Math.round(config.minPrice * 100)}–${Math.round(config.maxPrice * 100)}%, liquidity ≥ ${formatUsd(config.minLiquidityUsd)}`,
    ].join("\n"));
  });

  command("scan", async (msg) => {
    await reply(msg, "🔍 Scanning…");
    const ran = await scanner.scan();
    await reply(msg, ran ? "✅ Scan complete." : "⏳ A scan is already running.");
  });

  command("top", (msg) => {
    const rows = scanner.mostActiveMarkets(5);
    if (!rows.length) return reply(msg, "No large trades in the last 30 minutes.");
    const lines = rows.map((row, i) =>
      `${i + 1}. ${escapeHtml(row.market.question.slice(0, 70))}\n   ${formatUsd(row.usd)} across ${row.count} large trades`);
    return reply(msg, `📊 <b>Most active markets (30 min)</b>\n\n${lines.join("\n\n")}`);
  });

  command("results", (msg) => reply(msg, resultsMessage(store)));

  command("repeats", (msg) => {
    const groups = new Map();
    for (const alert of store.pendingAlerts()) {
      const key = `${alert.marketId}|${alert.outcome}`;
      const group = groups.get(key) || { question: alert.question, outcome: alert.outcome, count: 0 };
      group.count++;
      groups.set(key, group);
    }
    const rows = [...groups.values()].filter((g) => g.count >= 2).sort((a, b) => b.count - a.count).slice(0, 10);
    if (!rows.length) return reply(msg, "No open repeat signals (needs 2+ alerts on the same outcome).");
    const lines = rows.map((g) =>
      `🔁 ${g.count}x ${escapeHtml(g.outcome)} · simulated total $${cumulativeStake(g.count)}\n   ${escapeHtml(g.question.slice(0, 70))}`);
    return reply(msg, `<b>Open repeat signals</b>\n\n${lines.join("\n\n")}`);
  });

  command("pending", (msg) => {
    const pending = store.pendingAlerts();
    if (!pending.length) return reply(msg, "No alerts waiting on a result.");
    const lines = pending.slice(-15).map((a) =>
      `• ${escapeHtml(a.question.slice(0, 70))}\n   ${escapeHtml(a.outcome)} · score ${a.score}`);
    return reply(msg, `🕐 <b>Waiting on a result (${pending.length})</b>\n\n${lines.join("\n\n")}`);
  });

  command("setscore", (msg, match) => {
    const value = Number.parseInt(match[1], 10);
    if (!match[1]) {
      return reply(msg, `Alert threshold: <b>${scanner.state.minScore}/100</b> (default ${config.minScore}).\nUsage: <code>/setscore 60</code>`);
    }
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      return reply(msg, "Send a whole number from 1 to 100, for example <code>/setscore 60</code>.");
    }
    const previous = scanner.state.minScore;
    scanner.state.minScore = value;
    console.log(`[config] alert threshold ${previous} -> ${value}`);
    return reply(msg, `✅ Alert threshold ${previous} → <b>${value}</b> until the next restart.`);
  }, { args: true });

  command("export", async (msg) => {
    if (!storePath || !fs.existsSync(storePath)) return reply(msg, "No alerts have been logged yet.");
    const stamp = new Date().toISOString().slice(0, 10);
    await bot.sendDocument(msg.chat.id, fs.readFileSync(storePath), {}, {
      filename: `polysignal-alerts-${stamp}.json`,
      contentType: "application/json",
    });
  });
}

module.exports = { registerCommands };
