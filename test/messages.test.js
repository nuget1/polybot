const test = require("node:test");
const assert = require("node:assert/strict");
const { alertMessage, escapeHtml } = require("../src/messages");

test("market text is escaped so titles with < > & cannot break Telegram HTML", () => {
  assert.equal(escapeHtml('A < B & "C" > D'), "A &lt; B &amp; &quot;C&quot; &gt; D");
});

test("alert message includes the trigger, score, signals and a repeat banner", () => {
  const text = alertMessage({
    trade: { usd: 4200, price: 0.34, outcome: "Yes", eventSlug: "rain-tomorrow" },
    market: { question: "Will it rain <tomorrow>?", outcomes: ["Yes", "No"], endDate: null, slug: "" },
    score: 72,
    signals: ["🐋 Whale trade ($4K)"],
    repeatCount: 2,
    opposingCount: 0,
    whaleUsd: 2000,
    timezone: "UTC",
  });
  assert.match(text, /REPEAT SIGNAL #2/);
  assert.match(text, /\$4K bought <b>Yes<\/b> at 34%/);
  assert.match(text, /72\/100/);
  assert.match(text, /Will it rain &lt;tomorrow&gt;\?/);
  assert.match(text, /polymarket\.com\/event\/rain-tomorrow/);
});

test("esports matches are categorised as sports, not military", () => {
  const { categoryOf } = require("../src/messages");
  assert.equal(categoryOf("Counter-Strike: FURIA vs THE ONE (BO3)"), "🏆 Sports");
  assert.equal(categoryOf("Will the US strike Iran by Friday?"), "🎖️ Military");
});
