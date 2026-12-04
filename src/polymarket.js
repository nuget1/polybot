const GAMMA_API = "https://gamma-api.polymarket.com";
const DATA_API = "https://data-api.polymarket.com/v2";
const MARKETS_PER_SCAN = 100;
const CONDITIONS_PER_TRADE_REQUEST = 20;
const TRADES_PER_REQUEST = 500;
const CONDITION_ID = /^0x[a-fA-F0-9]{64}$/;
const UNSUPPORTED_MARKET = /spread|\+\d\.5|-\d\.5|over\/under|totals|1st half|2nd half|assists|rebounds|points scored/i;

async function getJson(url, timeoutMs = 10000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${new URL(url).host}${new URL(url).pathname}`);
  }
  return response.json();
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeMarket(raw) {
  return {
    id: raw.conditionId,
    question: raw.question || "",
    slug: raw.slug || "",
    eventSlug: raw.events?.[0]?.slug || "",
    outcomes: parseJsonArray(raw.outcomes).map(String),
    prices: parseJsonArray(raw.outcomePrices).map(Number),
    liquidity: Number(raw.liquidityNum ?? raw.liquidity ?? 0),
    volume: Number(raw.volumeNum ?? raw.volume ?? 0),
    endDate: raw.endDate || null,
    resolutionStatus: String(raw.umaResolutionStatus || "").toLowerCase(),
  };
}

function normalizeTrade(raw) {
  const shares = Number(raw.size) || 0;
  const price = Number(raw.price) || 0;
  return {
    id: `${raw.transaction_hash}:${raw.proxy_wallet}:${raw.token_id}:${shares}`,
    marketId: raw.condition_id,
    side: String(raw.side || "").toUpperCase(),
    outcome: String(raw.outcome || ""),
    price,
    usd: shares * price,
    timestamp: Number(raw.timestamp) * 1000,
    eventSlug: raw.event_slug || "",
  };
}

function isEligibleMarket(market, config, windowEnd) {
  if (!CONDITION_ID.test(market.id || "")) return false;
  if (market.liquidity < config.minLiquidityUsd) return false;
  if (UNSUPPORTED_MARKET.test(market.question)) return false;

  const price = market.prices[0];
  if (!Number.isFinite(price) || price < config.minPrice || price > config.maxPrice) return false;

  const end = Date.parse(market.endDate);
  return Number.isFinite(end) && end > Date.now() && end <= windowEnd.getTime();
}

async function fetchCandidateMarkets(config) {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + config.marketWindowHours * 60 * 60 * 1000);
  const params = new URLSearchParams({
    active: "true",
    closed: "false",
    limit: String(MARKETS_PER_SCAN),
    order: "volume24hr",
    ascending: "false",
    end_date_min: now.toISOString(),
    end_date_max: windowEnd.toISOString(),
    liquidity_num_min: String(config.minLiquidityUsd),
  });

  const rows = await getJson(`${GAMMA_API}/markets?${params}`);
  return rows.map(normalizeMarket).filter((market) => isEligibleMarket(market, config, windowEnd));
}

async function fetchLargeTrades(marketIds, minUsd) {
  const trades = [];
  for (let i = 0; i < marketIds.length; i += CONDITIONS_PER_TRADE_REQUEST) {
    const batch = marketIds.slice(i, i + CONDITIONS_PER_TRADE_REQUEST);
    const params = new URLSearchParams({
      condition: batch.join(","),
      filter_type: "CASH",
      filter_amount: String(minUsd),
      limit: String(TRADES_PER_REQUEST),
    });
    try {
      const body = await getJson(`${DATA_API}/trades?${params}`);
      trades.push(...(body.data || []).map(normalizeTrade));
    } catch (error) {
      console.error(`[polymarket] trade batch ${i / CONDITIONS_PER_TRADE_REQUEST + 1} failed: ${error.message}`);
    }
  }
  return trades;
}

async function fetchWinningOutcome(marketId) {
  const params = new URLSearchParams({ condition_ids: marketId, closed: "true", limit: "1" });
  const rows = await getJson(`${GAMMA_API}/markets?${params}`);
  if (!rows.length) return null;

  const market = normalizeMarket(rows[0]);
  if (market.resolutionStatus !== "resolved") return null;

  const winnerIndex = market.prices.findIndex((price) => price > 0.99);
  return winnerIndex === -1 ? null : market.outcomes[winnerIndex] ?? null;
}

module.exports = {
  fetchCandidateMarkets,
  fetchLargeTrades,
  fetchWinningOutcome,
  normalizeMarket,
  normalizeTrade,
  isEligibleMarket,
};
