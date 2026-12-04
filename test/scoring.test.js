const test = require("node:test");
const assert = require("node:assert/strict");
const { scoreTrade } = require("../src/scoring");

const MINUTE = 60 * 1000;
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

const market = (overrides = {}) => ({
  id: "0x" + "a".repeat(64),
  question: "Will it rain tomorrow?",
  outcomes: ["Yes", "No"],
  prices: [0.5, 0.5],
  liquidity: 200000,
  volume: 200000,
  ...overrides,
});

const trade = (overrides = {}) => ({
  side: "BUY",
  outcome: "Yes",
  price: 0.5,
  usd: 600,
  timestamp: NOW,
  ...overrides,
});

test("a lone small trade on a quiet, balanced market only earns the size points", () => {
  const t = trade();
  const result = scoreTrade({ trade: t, recentTrades: [t], market: market(), whaleUsd: 2000 });
  assert.equal(result.score, 10);
  assert.equal(result.signals.length, 1);
});

test("trade size tiers award increasing points", () => {
  const score = (usd) => {
    const t = trade({ usd });
    return scoreTrade({ trade: t, recentTrades: [t], market: market({ liquidity: 10000000, volume: 10000000 }), whaleUsd: 2000 }).score;
  };
  assert.deepEqual([score(600), score(2000), score(10000), score(25000)], [10, 18, 25, 35]);
});

test("a cluster of escalating same-outcome buys stacks the cluster, escalation and one-sided signals", () => {
  const recent = [
    trade({ usd: 600, timestamp: NOW - 20 * MINUTE }),
    trade({ usd: 900, timestamp: NOW - 10 * MINUTE }),
    trade({ usd: 1200, timestamp: NOW }),
  ];
  const result = scoreTrade({ trade: recent[2], recentTrades: recent, market: market(), whaleUsd: 2000 });
  assert.equal(result.score, 10 + 22 + 15 + 15);
});

test("trades older than 30 minutes do not count toward the cluster", () => {
  const recent = [trade({ timestamp: NOW - 31 * MINUTE }), trade({ timestamp: NOW })];
  const result = scoreTrade({ trade: recent[1], recentTrades: recent, market: market(), whaleUsd: 2000 });
  assert.equal(result.score, 10);
});

test("buys on different outcomes are not one-sided", () => {
  const recent = [trade({ outcome: "No", timestamp: NOW - MINUTE }), trade({ timestamp: NOW })];
  const result = scoreTrade({ trade: recent[1], recentTrades: recent, market: market(), whaleUsd: 2000 });
  assert.ok(!result.signals.some((s) => s.includes("All recent buying")));
});

test("a whale buying the outcome priced under 50% is flagged as backing the underdog", () => {
  const t = trade({ usd: 5000, price: 0.3, outcome: "No" });
  const result = scoreTrade({ trade: t, recentTrades: [t], market: market({ prices: [0.7, 0.3] }), whaleUsd: 2000 });
  assert.ok(result.signals.some((s) => s.includes("underdog")));
});

test("thin liquidity, lopsided odds and heavy volume all add points", () => {
  const t = trade();
  const result = scoreTrade({
    trade: t,
    recentTrades: [t],
    market: market({ prices: [0.8, 0.2], liquidity: 20000, volume: 200000 }),
    whaleUsd: 2000,
  });
  assert.equal(result.score, 10 + 20 + 15 + 20);
});

test("the score never exceeds 100", () => {
  const recent = [1, 2, 3, 4].map((i) => trade({ usd: 30000 * i, price: 0.2, timestamp: NOW - (4 - i) * MINUTE }));
  const result = scoreTrade({
    trade: recent[3],
    recentTrades: recent,
    market: market({ prices: [0.8, 0.2], liquidity: 20000, volume: 500000 }),
    whaleUsd: 2000,
  });
  assert.equal(result.score, 100);
});

test("the odds signal names the leading outcome, not the first one", () => {
  const t = trade();
  const result = scoreTrade({ trade: t, recentTrades: [t], market: market({ prices: [0.13, 0.87] }), whaleUsd: 2000 });
  assert.ok(result.signals.includes("🎯 Strong favourite (No at 87%)"));
});
