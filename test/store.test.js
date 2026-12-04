const test = require("node:test");
const assert = require("node:assert/strict");
const { AlertStore, summarize, cumulativeStake } = require("../src/store");

const alert = (overrides = {}) => ({
  marketId: "m1",
  outcome: "Yes",
  price: 0.25,
  repeatCount: 1,
  result: "pending",
  createdAt: 0,
  ...overrides,
});

test("repeat signals count earlier pending alerts on the same outcome", () => {
  const store = new AlertStore(null);
  store.add(alert());
  store.add(alert({ repeatCount: 2 }));
  store.add(alert({ outcome: "No" }));
  assert.deepEqual(store.repeatInfo("m1", "Yes"), { repeatCount: 3, opposingCount: 1 });
  assert.deepEqual(store.repeatInfo("m2", "Yes"), { repeatCount: 1, opposingCount: 0 });
});

test("resolving a market marks every pending alert on it and resets repeat counting", () => {
  const store = new AlertStore(null);
  store.add(alert());
  store.add(alert({ outcome: "No" }));
  const resolved = store.resolveMarket("m1", "Yes");
  assert.deepEqual(resolved.map((a) => a.result), ["win", "loss"]);
  assert.deepEqual(store.pendingMarketIds(), []);
  assert.deepEqual(store.repeatInfo("m1", "Yes"), { repeatCount: 1, opposingCount: 0 });
});

test("simulated P&L buys at the alert price with the stake for that signal number", () => {
  const s = summarize([
    alert({ result: "win", price: 0.25 }),
    alert({ result: "loss", price: 0.5, repeatCount: 3 }),
    alert({ result: "pending" }),
  ]);
  assert.equal(s.wins, 1);
  assert.equal(s.losses, 1);
  assert.equal(s.pending, 1);
  assert.equal(s.staked, 250);
  assert.equal(s.returned, 400);
  assert.equal(s.net, 150);
  assert.equal(s.winRate, 0.5);
});

test("running stake totals match the per-signal stakes", () => {
  assert.deepEqual([1, 2, 3, 4, 5].map(cumulativeStake), [100, 200, 350, 400, 450]);
});
