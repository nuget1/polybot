const path = require("path");
const { TelegramBot } = require("node-telegram-bot-api");
const { loadConfig } = require("./config");
const { AlertStore } = require("./store");
const { createScanner } = require("./scanner");
const { registerCommands } = require("./commands");

function htmlToText(html) {
  return html
    .replace(/<a href="([^"]+)">([^<]+)<\/a>/g, "$2: $1")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function startTelegram(config) {
  const bot = new TelegramBot(config.telegramToken, { polling: true });
  bot.on("polling_error", (error) => console.error(`[telegram] polling error: ${error.message}`));
  const send = (text) =>
    bot.sendMessage(config.telegramChatId, text, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  return { bot, send };
}

function every(minutes, task) {
  task();
  return setInterval(task, minutes * 60 * 1000);
}

function main() {
  const config = loadConfig();
  const storePath = config.dryRun ? null : path.join(config.dataDir, "alerts.json");
  const store = new AlertStore(storePath);
  store.load();

  const telegram = config.dryRun ? null : startTelegram(config);
  const send = telegram ? telegram.send : async (text) => console.log(`\n${htmlToText(text)}\n`);

  const scanner = createScanner({ config, store, send });
  if (telegram) registerCommands({ bot: telegram.bot, config, store, scanner, storePath });

  console.log(`PolySignal starting${config.dryRun ? " in dry-run mode (alerts print here, nothing is sent or saved)" : ""}`);
  console.log(`Threshold ${config.minScore}/100 · whale $${config.whaleUsd} · shark $${config.sharkUsd} · window ${config.marketWindowHours}h · ${store.alerts.length} alerts loaded`);

  every(config.pollIntervalSeconds / 60, () => scanner.scan());
  every(config.resolutionIntervalMinutes, () => scanner.checkResolutions());
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
