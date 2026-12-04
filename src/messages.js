const { formatUsd, percent } = require("./scoring");
const { cumulativeStake, stakeForSignal, simulatedOutcome, summarize } = require("./store");

const DIVIDER = "━━━━━━━━━━━━━━━━━━━━━━";
const SMALL_SAMPLE = 30;

const CATEGORIES = [
  ["🏆 Sports", /\b(nba|nfl|mlb|nhl|ufc|soccer|football|basketball|tennis|golf|match|game|tournament|championship|win on|vs\.?|counter-strike|dota|valorant|league of legends|esports|bo[1-5])\b/],
  ["🎖️ Military", /\b(military|war|troops|strike|missile|attack|invasion|nato|bomb|nuclear|weapon|army|airstrike)/],
  ["🏛️ Politics", /\b(election|president|congress|senate|vote|poll|democrat|republican|minister|government)/],
  ["🌍 Geopolitics", /\b(sanction|treaty|diplomat|united nations|territory|border|ceasefire)/],
  ["🪙 Crypto", /\b(bitcoin|ethereum|crypto|btc|eth|solana|token|defi|blockchain|nft)\b/],
  ["📉 Economy", /\b(fed|gdp|inflation|recession|interest rate|economy|stock|nasdaq|s&p|oil|gold)\b/],
];

function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function categoryOf(question) {
  const text = question.toLowerCase();
  const match = CATEGORIES.find(([, pattern]) => pattern.test(text));
  return match ? match[0] : "📋 Other";
}

function formatDate(timestamp, timezone) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(timestamp));
}

function timeUntil(timestamp) {
  const hours = (timestamp - Date.now()) / (60 * 60 * 1000);
  if (hours < 1) return "under 1h";
  return `~${Math.round(hours)}h`;
}

function marketUrl(trade, market) {
  const slug = trade.eventSlug || market.eventSlug || market.slug;
  return slug ? `https://polymarket.com/event/${slug}` : "https://polymarket.com";
}

function confidenceLabel(score) {
  if (score >= 85) return "🔥 VERY HIGH";
  if (score >= 70) return "✅ HIGH";
  return "👀 MODERATE";
}

function signedUsd(amount) {
  const sign = amount >= 0 ? "+" : "-";
  return `${sign}$${Math.abs(amount).toFixed(2)}`;
}

function alertMessage({ trade, market, score, signals, repeatCount, opposingCount, whaleUsd, timezone }) {
  const tier = trade.usd >= whaleUsd ? "🐋 WHALE" : "🦈 SHARK";
  const outcome = escapeHtml(trade.outcome);
  const lines = [];

  if (repeatCount >= 2) {
    lines.push(`🔁 <b>REPEAT SIGNAL #${repeatCount} · ${outcome}</b>`);
  }
  lines.push(`<b>${confidenceLabel(score)} CONFIDENCE · ${tier}</b>`, DIVIDER, "");
  lines.push(`<b>${escapeHtml(market.question)}</b>`);
  lines.push(`${market.outcomes.length > 2 ? `${market.outcomes.length}-option market` : "Two-outcome market"} · ${categoryOf(market.question)}`);

  const end = Date.parse(market.endDate);
  if (Number.isFinite(end)) {
    lines.push(`⏰ Resolves ${formatDate(end, timezone)} (${timeUntil(end)})`);
  }
  if (opposingCount > 0) {
    lines.push("", `⚖️ <i>${opposingCount} earlier alert(s) on a different outcome of this market</i>`);
  }

  lines.push(
    "",
    `💸 <b>Trigger:</b> ${formatUsd(trade.usd)} bought <b>${outcome}</b> at ${percent(trade.price)}`,
    `📊 <b>Score:</b> ${score}/100`,
    "",
    "<b>Signals</b>",
    ...signals.map((signal) => `• ${escapeHtml(signal)}`),
    "",
    `🧪 Simulated stake: $${stakeForSignal(repeatCount)} (running total $${cumulativeStake(repeatCount)})`,
    `<a href="${escapeHtml(marketUrl(trade, market))}">View on Polymarket</a>`,
    DIVIDER,
  );
  return lines.join("\n");
}

function resolutionMessage({ question, winningOutcome, alerts, allAlerts, timezone }) {
  const lines = [`🏁 <b>MARKET RESOLVED</b>`, DIVIDER, "", `<b>${escapeHtml(question)}</b>`, `Winner: <b>${escapeHtml(winningOutcome)}</b>`, ""];

  for (const alert of alerts) {
    const icon = alert.result === "win" ? "✅" : "❌";
    const outcome = simulatedOutcome(alert);
    const pnl = outcome ? ` · simulated ${signedUsd(outcome.pnl)}` : "";
    lines.push(`${icon} Signal #${alert.repeatCount} on ${escapeHtml(alert.outcome)} at ${percent(alert.price)}${pnl}`);
  }

  const total = summarize(allAlerts);
  lines.push("", `📈 All-time: ${total.wins}W / ${total.losses}L${sampleNote(total.resolved)}`, `⏱ ${formatDate(Date.now(), timezone)}`);
  return lines.join("\n");
}

function sampleNote(resolved) {
  return resolved < SMALL_SAMPLE ? ` <i>(small sample: ${resolved} resolved)</i>` : "";
}

function summaryLine(label, alerts) {
  const s = summarize(alerts);
  if (s.resolved === 0) return `${label}: <i>no resolved alerts yet</i> (${s.pending} pending)`;
  const winRate = Math.round(s.winRate * 100);
  const roi = s.roi === null ? "" : ` · simulated ${signedUsd(s.net)} (${(s.roi * 100).toFixed(1)}% ROI)`;
  return `${label}: ${s.wins}W / ${s.losses}L · ${winRate}% win rate${roi}${sampleNote(s.resolved)}`;
}

function resultsMessage(store) {
  const all = store.alerts;
  const lastWeek = store.since(Date.now() - 7 * 24 * 60 * 60 * 1000);
  return [
    "📊 <b>Results</b>",
    "",
    summaryLine("All alerts", all),
    summaryLine("Last 7 days", lastWeek),
    "",
    summaryLine("First signals", all.filter((a) => a.repeatCount === 1)),
    summaryLine("Repeat signals", all.filter((a) => a.repeatCount >= 2)),
    summaryLine("With opposing alerts", all.filter((a) => a.opposingCount > 0)),
    "",
    "<i>Simulated stakes: $100, $100, $150, then $50 per repeat signal, bought at the triggering trade's price. Fees and slippage are ignored.</i>",
  ].join("\n");
}

module.exports = {
  alertMessage,
  resolutionMessage,
  resultsMessage,
  escapeHtml,
  categoryOf,
  formatDate,
  marketUrl,
};
