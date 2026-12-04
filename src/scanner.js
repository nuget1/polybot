const { fetchCandidateMarkets, fetchLargeTrades, fetchWinningOutcome } = require("./polymarket");
const { scoreTrade, CLUSTER_WINDOW_MS } = require("./scoring");
const { alertMessage, resolutionMessage, marketUrl } = require("./messages");

const DUPLICATE_WINDOW_MS = 5 * 60 * 1000;
const MAX_SEEN_TRADE_IDS = 20000;

function createScanner({ config, store, send }) {
  const seenTradeIds = new Set();
  const recentByMarket = new Map();
  const lastAlertByMarket = new Map();
  const marketsById = new Map();
  const state = { minScore: config.minScore, lastScanAt: null, scanning: false };

  function remember(trade) {
    const cutoff = Date.now() - CLUSTER_WINDOW_MS;
    const recent = (recentByMarket.get(trade.marketId) || []).filter((t) => t.timestamp >= cutoff);
    recent.push(trade);
    recentByMarket.set(trade.marketId, recent);
    return recent;
  }

  function isFresh(trade) {
    return Date.now() - trade.timestamp <= config.maxTradeAgeMinutes * 60 * 1000;
  }

  function isDuplicate(trade, score) {
    const last = lastAlertByMarket.get(trade.marketId);
    if (!last) return false;
    return Date.now() - last.at < DUPLICATE_WINDOW_MS && last.outcome === trade.outcome && score <= last.score;
  }

  function pruneSeen() {
    if (seenTradeIds.size <= MAX_SEEN_TRADE_IDS) return;
    const excess = seenTradeIds.size - MAX_SEEN_TRADE_IDS / 2;
    let removed = 0;
    for (const id of seenTradeIds) {
      if (removed++ >= excess) break;
      seenTradeIds.delete(id);
    }
  }

  async function alert(trade, market, score, signals) {
    const { repeatCount, opposingCount } = store.repeatInfo(market.id, trade.outcome);
    const message = alertMessage({
      trade, market, score, signals, repeatCount, opposingCount,
      whaleUsd: config.whaleUsd, timezone: config.timezone,
    });

    try {
      await send(message);
    } catch (error) {
      console.error(`[alert] Telegram send failed for ${market.id.slice(0, 10)}: ${error.message}`);
      return false;
    }

    store.add({
      id: trade.id,
      marketId: market.id,
      question: market.question,
      outcome: trade.outcome,
      price: trade.price,
      usd: trade.usd,
      score,
      repeatCount,
      opposingCount,
      result: "pending",
      createdAt: Date.now(),
      endDate: market.endDate,
      url: marketUrl(trade, market),
    });
    lastAlertByMarket.set(market.id, { outcome: trade.outcome, score, at: Date.now() });
    console.log(`[alert] score ${score} | $${Math.round(trade.usd)} on ${trade.outcome} | ${market.question.slice(0, 60)}`);
    return true;
  }

  async function scan() {
    if (state.scanning) return false;
    state.scanning = true;
    let newTrades = 0;
    let alerts = 0;

    try {
      const markets = await fetchCandidateMarkets(config);
      marketsById.clear();
      for (const market of markets) marketsById.set(market.id, market);

      const trades = await fetchLargeTrades([...marketsById.keys()], config.sharkUsd);
      trades.sort((a, b) => a.timestamp - b.timestamp);

      for (const trade of trades) {
        if (seenTradeIds.has(trade.id)) continue;
        seenTradeIds.add(trade.id);
        newTrades++;

        const market = marketsById.get(trade.marketId);
        if (!market) continue;
        const recent = remember(trade);

        if (trade.side !== "BUY" || !isFresh(trade)) continue;

        const { score, signals } = scoreTrade({ trade, recentTrades: recent, market, whaleUsd: config.whaleUsd });
        if (score < state.minScore || isDuplicate(trade, score)) continue;

        if (await alert(trade, market, score, signals)) alerts++;
      }

      state.lastScanAt = new Date();
      console.log(`[scan] ${markets.length} markets, ${newTrades} new large trades, ${alerts} alerts`);
    } catch (error) {
      console.error(`[scan] failed: ${error.message}`);
    } finally {
      pruneSeen();
      state.scanning = false;
    }
    return true;
  }

  async function checkResolutions() {
    for (const marketId of store.pendingMarketIds()) {
      try {
        const winningOutcome = await fetchWinningOutcome(marketId);
        if (!winningOutcome) continue;

        const resolved = store.resolveMarket(marketId, winningOutcome);
        if (!resolved.length) continue;

        console.log(`[resolve] ${resolved[0].question.slice(0, 60)} -> ${winningOutcome}`);
        await send(resolutionMessage({
          question: resolved[0].question,
          winningOutcome,
          alerts: resolved,
          allAlerts: store.alerts,
          timezone: config.timezone,
        }));
      } catch (error) {
        console.error(`[resolve] ${marketId.slice(0, 10)} failed: ${error.message}`);
      }
    }
  }

  function mostActiveMarkets(limit) {
    const cutoff = Date.now() - CLUSTER_WINDOW_MS;
    return [...recentByMarket.entries()]
      .map(([id, trades]) => {
        const live = trades.filter((t) => t.timestamp >= cutoff);
        return { market: marketsById.get(id), count: live.length, usd: live.reduce((sum, t) => sum + t.usd, 0) };
      })
      .filter((row) => row.market && row.count > 0)
      .sort((a, b) => b.usd - a.usd)
      .slice(0, limit);
  }

  return { scan, checkResolutions, mostActiveMarkets, state, marketCount: () => marketsById.size };
}

module.exports = { createScanner };
