const CLUSTER_WINDOW_MS = 30 * 60 * 1000;
const THIN_LIQUIDITY_USD = 50000;

function formatUsd(amount) {
  return amount >= 1000 ? `$${Math.round(amount / 1000)}K` : `$${Math.round(amount)}`;
}

function percent(price) {
  return `${Math.round(price * 100)}%`;
}

function tradesInWindow(trigger, recentTrades) {
  return recentTrades.filter((trade) => {
    const age = trigger.timestamp - trade.timestamp;
    return age >= 0 && age <= CLUSTER_WINDOW_MS;
  });
}

function sizeSignal(trade, whaleUsd) {
  if (trade.usd >= 25000) return [35, `🐋 Very large trade (${formatUsd(trade.usd)})`];
  if (trade.usd >= 10000) return [25, `🐋 Large whale trade (${formatUsd(trade.usd)})`];
  if (trade.usd >= whaleUsd) return [18, `🐋 Whale trade (${formatUsd(trade.usd)})`];
  return [10, `🦈 Shark trade (${formatUsd(trade.usd)})`];
}

function clusterSignal(windowTrades) {
  const count = windowTrades.length;
  if (count >= 4) return [30, `📈 ${count} large trades in 30 min`];
  if (count === 3) return [22, "📈 3 large trades in 30 min"];
  if (count === 2) return [15, "📈 2 large trades in 30 min"];
  return null;
}

function escalationSignal(windowTrades) {
  if (windowTrades.length < 2) return null;
  const ordered = [...windowTrades].sort((a, b) => a.timestamp - b.timestamp);
  const escalating = ordered.every((trade, i) => i === 0 || trade.usd >= ordered[i - 1].usd * 0.9);
  return escalating ? [15, "🔼 Trade sizes increasing"] : null;
}

function oddsSignal(market) {
  const leader = market.prices[0] >= (market.prices[1] ?? 1 - market.prices[0]) ? 0 : 1;
  const leaderPrice = market.prices[leader] ?? 1 - market.prices[0];
  const label = `${market.outcomes[leader] || "leading outcome"} at ${percent(leaderPrice)}`;
  const distance = Math.abs(market.prices[0] - 0.5);
  if (distance > 0.25) return [20, `🎯 Strong favourite (${label})`];
  if (distance > 0.15) return [12, `🎯 Clear favourite (${label})`];
  if (distance > 0.08) return [6, `🎯 Slight favourite (${label})`];
  return null;
}

function liquiditySignal(trade, market) {
  if (market.liquidity <= 0) return null;
  if (market.liquidity < THIN_LIQUIDITY_USD) {
    return [15, `💧 Thin market (${formatUsd(market.liquidity)} liquidity)`];
  }
  const share = trade.usd / market.liquidity;
  if (share > 0.05) return [10, `💧 Trade is ${Math.round(share * 100)}% of liquidity`];
  return null;
}

function oneSidedSignal(trade, windowTrades) {
  if (windowTrades.length < 2) return null;
  const sameDirection = windowTrades.every((t) => t.side === "BUY" && t.outcome === trade.outcome);
  return sameDirection ? [15, `🔁 All recent buying is on ${trade.outcome}`] : null;
}

function activitySignal(market) {
  if (market.liquidity <= 0 || market.volume <= 0) return null;
  const ratio = market.volume / market.liquidity;
  if (ratio > 5) return [20, `🔥 Heavy trading (volume ${Math.round(ratio)}x liquidity)`];
  if (ratio > 2) return [10, `📊 Active trading (volume ${Math.round(ratio)}x liquidity)`];
  return null;
}

function contrarianSignal(trade, whaleUsd) {
  if (trade.side !== "BUY" || trade.usd < whaleUsd || trade.price >= 0.5) return null;
  return [20, `🔀 Whale backing the underdog (${trade.outcome} at ${percent(trade.price)})`];
}

function scoreTrade({ trade, recentTrades, market, whaleUsd }) {
  const windowTrades = tradesInWindow(trade, recentTrades);
  const results = [
    sizeSignal(trade, whaleUsd),
    clusterSignal(windowTrades),
    escalationSignal(windowTrades),
    oddsSignal(market),
    liquiditySignal(trade, market),
    oneSidedSignal(trade, windowTrades),
    activitySignal(market),
    contrarianSignal(trade, whaleUsd),
  ].filter(Boolean);

  const total = results.reduce((sum, [points]) => sum + points, 0);
  return {
    score: Math.min(total, 100),
    signals: results.map(([, label]) => label),
  };
}

module.exports = { scoreTrade, formatUsd, percent, CLUSTER_WINDOW_MS };
