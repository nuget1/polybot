const fs = require("fs");
const path = require("path");

const SIMULATED_STAKES_USD = [100, 100, 150];
const LATER_SIMULATED_STAKE_USD = 50;

function stakeForSignal(repeatCount) {
  return SIMULATED_STAKES_USD[repeatCount - 1] ?? LATER_SIMULATED_STAKE_USD;
}

function cumulativeStake(repeatCount) {
  let total = 0;
  for (let n = 1; n <= repeatCount; n++) total += stakeForSignal(n);
  return total;
}

function simulatedOutcome(alert) {
  if (alert.result !== "win" && alert.result !== "loss") return null;
  if (!(alert.price > 0 && alert.price < 1)) return null;
  const stake = stakeForSignal(alert.repeatCount);
  const returned = alert.result === "win" ? stake / alert.price : 0;
  return { stake, returned, pnl: returned - stake };
}

function summarize(alerts) {
  const summary = { total: alerts.length, wins: 0, losses: 0, pending: 0, staked: 0, returned: 0 };
  for (const alert of alerts) {
    if (alert.result === "win") summary.wins++;
    else if (alert.result === "loss") summary.losses++;
    else summary.pending++;

    const outcome = simulatedOutcome(alert);
    if (outcome) {
      summary.staked += outcome.stake;
      summary.returned += outcome.returned;
    }
  }
  summary.resolved = summary.wins + summary.losses;
  summary.winRate = summary.resolved > 0 ? summary.wins / summary.resolved : null;
  summary.net = summary.returned - summary.staked;
  summary.roi = summary.staked > 0 ? summary.net / summary.staked : null;
  return summary;
}

class AlertStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.alerts = [];
  }

  load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    const data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    this.alerts = Array.isArray(data.alerts) ? data.alerts : [];
  }

  save() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify({ alerts: this.alerts }, null, 2));
    fs.renameSync(tempPath, this.filePath);
  }

  repeatInfo(marketId, outcome) {
    let sameOutcome = 0;
    let otherOutcomes = 0;
    for (const alert of this.alerts) {
      if (alert.marketId !== marketId || alert.result !== "pending") continue;
      if (alert.outcome === outcome) sameOutcome++;
      else otherOutcomes++;
    }
    return { repeatCount: sameOutcome + 1, opposingCount: otherOutcomes };
  }

  add(alert) {
    this.alerts.push(alert);
    this.save();
  }

  pendingMarketIds() {
    return [...new Set(this.alerts.filter((a) => a.result === "pending").map((a) => a.marketId))];
  }

  pendingAlerts() {
    return this.alerts.filter((a) => a.result === "pending");
  }

  resolveMarket(marketId, winningOutcome) {
    const resolved = [];
    for (const alert of this.alerts) {
      if (alert.marketId !== marketId || alert.result !== "pending") continue;
      alert.result = alert.outcome === winningOutcome ? "win" : "loss";
      alert.winningOutcome = winningOutcome;
      alert.resolvedAt = Date.now();
      resolved.push(alert);
    }
    if (resolved.length) this.save();
    return resolved;
  }

  since(timestamp) {
    return this.alerts.filter((a) => a.createdAt >= timestamp);
  }
}

module.exports = { AlertStore, summarize, simulatedOutcome, stakeForSignal, cumulativeStake };
