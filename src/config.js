const DEFAULTS = {
  MIN_SCORE: 55,
  WHALE_USD: 2000,
  SHARK_USD: 500,
  MIN_LIQUIDITY_USD: 5000,
  MIN_PRICE: 0.1,
  MAX_PRICE: 0.9,
  MARKET_WINDOW_HOURS: 48,
  MAX_TRADE_AGE_MINUTES: 10,
  POLL_INTERVAL_SECONDS: 30,
  RESOLUTION_INTERVAL_MINUTES: 5,
  TIMEZONE: "UTC",
  DATA_DIR: "./data",
};

function readNumber(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === "") return DEFAULTS[name];
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a number, got "${raw}"`);
  }
  return value;
}

function readTimezone(env) {
  const timezone = env.TIMEZONE || DEFAULTS.TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new Error(`TIMEZONE must be an IANA timezone such as "UTC" or "America/New_York", got "${timezone}"`);
  }
  return timezone;
}

function loadConfig(env = process.env, argv = process.argv) {
  const dryRun = argv.includes("--dry-run") || env.DRY_RUN === "true";

  const config = {
    dryRun,
    telegramToken: env.TELEGRAM_BOT_TOKEN || "",
    telegramChatId: env.TELEGRAM_CHAT_ID || "",
    minScore: readNumber(env, "MIN_SCORE"),
    whaleUsd: readNumber(env, "WHALE_USD"),
    sharkUsd: readNumber(env, "SHARK_USD"),
    minLiquidityUsd: readNumber(env, "MIN_LIQUIDITY_USD"),
    minPrice: readNumber(env, "MIN_PRICE"),
    maxPrice: readNumber(env, "MAX_PRICE"),
    marketWindowHours: readNumber(env, "MARKET_WINDOW_HOURS"),
    maxTradeAgeMinutes: readNumber(env, "MAX_TRADE_AGE_MINUTES"),
    pollIntervalSeconds: readNumber(env, "POLL_INTERVAL_SECONDS"),
    resolutionIntervalMinutes: readNumber(env, "RESOLUTION_INTERVAL_MINUTES"),
    timezone: readTimezone(env),
    dataDir: env.DATA_DIR || DEFAULTS.DATA_DIR,
  };

  if (!dryRun) {
    for (const [key, name] of [["telegramToken", "TELEGRAM_BOT_TOKEN"], ["telegramChatId", "TELEGRAM_CHAT_ID"]]) {
      if (!config[key]) {
        throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in, or run with --dry-run.`);
      }
    }
  }

  return config;
}

module.exports = { loadConfig, DEFAULTS };
