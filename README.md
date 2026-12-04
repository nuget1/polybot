# PolySignal

A Telegram bot that watches a betting market for unusually large bets and alerts you when several warning signs line up at once.

<img src="docs/screenshots/pending_markets.png" alt="The bot's command list and a list of alerts waiting for their markets to resolve" width="480">

<sub>Screenshots in this README come from the earlier version of the bot that ran in May–June 2026. Message wording has changed since.</sub>

## What it does

[Polymarket](https://polymarket.com) is a prediction market: people buy shares in the outcome of a real-world event ("Will it rain in London tomorrow?", "Who wins tonight's match?"). Each share pays $1 if its outcome happens and $0 if not, so its price, between 1¢ and 99¢, works as the crowd's estimate of the probability.

PolySignal looks for moments when someone puts a lot of money on one outcome, and scores how unusual that bet is in context. When the score clears a threshold it sends a Telegram alert, then later records whether the alerted outcome actually won.

## How it works

**1. Scanning markets.** Every 30 seconds the bot asks Polymarket for the 100 markets with the most trading in the last 24 hours that close within the next 48 hours. It then drops markets that:
- have less than $5,000 of liquidity (money available to trade against),
- are nearly decided (first outcome priced below 10% or above 90%), or
- are sports spreads, totals or player-stat markets, whose prices are hard to interpret.

**2. Finding large trades.** For the remaining markets it fetches every trade of $500 or more. Trades of $500 or more are "sharks"; $2,000 or more are "whales". Only buys from the last 10 minutes can trigger an alert. Sells are ignored as triggers because they may just be someone taking profit.

**3. Scoring.** Each large buy gets a score from 0 to 100 by adding up these signals:

| Signal | What it means | Points |
|---|---|---|
| Trade size | Shark / whale / $10K+ / $25K+ | 10 / 18 / 25 / 35 |
| Cluster | 2 / 3 / 4+ large trades on this market in 30 minutes | 15 / 22 / 30 |
| Escalation | Trade sizes in the cluster keep growing (each within 10% of the last, or larger) | 15 |
| Clear favourite | The market leans away from 50/50 by 8 / 15 / 25+ points | 6 / 12 / 20 |
| Thin market | Liquidity under $50K, or the trade is over 5% of liquidity | 15 / 10 |
| One-sided | Every large trade in the cluster bought the same outcome | 15 |
| Heavy trading | Total volume is 2x / 5x+ the market's liquidity | 10 / 20 |
| Backing the underdog | A whale buys an outcome priced under 50% | 20 |

**4. Alert threshold.** An alert is sent when the score is **55 or more**. You can change the threshold with `MIN_SCORE`, or with `/setscore` in Telegram until the next restart. Alerts are labelled moderate (55+), high (70+) or very high (85+). The same market and outcome won't alert twice within 5 minutes unless the new score is higher.

**5. Repeat signals.** If a market already has an open alert on the same outcome, the new alert is marked **Repeat signal #2, #3, …**. If earlier alerts backed a different outcome of the same market, the alert says so, because money is flowing both ways.

**6. Tracking results.** Every alert is saved to disk. Every 5 minutes the bot checks whether alerted markets have resolved, marks each alert as a win or loss, and posts the outcome. `/results` reports win rate and a simulated profit and loss: it assumes $100, $100, $150, then $50 for each further repeat signal, bought at the price of the trade that triggered the alert. The simulation ignores fees and slippage, and the bot never places trades.

## Architecture

```mermaid
flowchart LR
    G["Polymarket Gamma API<br/>markets closing soon"] --> S["Scanner<br/>filters markets, finds trades of $500 or more"]
    D["Polymarket Data API<br/>recent trades"] --> S
    S --> C["Scoring<br/>8 signals → 0–100"]
    C -->|score ≥ threshold| T["Telegram alert"]
    T --> F[("alerts.json")]
    F --> R["Resolution checker<br/>every 5 min"]
    G --> R
    R -->|win / loss| T
```

```
src/
  index.js        starts the bot and the two timers
  config.js       reads and validates environment variables
  polymarket.js   Polymarket API client
  scanner.js      scan loop, duplicate filtering, resolution checks
  scoring.js      the eight signals
  store.js        alert log, repeat detection, simulated P&L
  messages.js     Telegram message formatting
  commands.js     Telegram commands
test/             unit tests for scoring, storage and formatting
```

## Tech stack

- **Node.js 22+**, using its built-in `fetch` and `node:test`
- **[node-telegram-bot-api](https://github.com/yagop/node-telegram-bot-api)**, the only runtime dependency
- **Polymarket public APIs**: [Gamma](https://docs.polymarket.com/api-reference/markets/list-markets) for markets and [Data API v2](https://docs.polymarket.com/api-reference/data-api/overview) for trades. No API key is needed.
- **Railway** for hosting, with a volume for the alert log

## Setup

### Try it without Telegram

```bash
npm install
npm run dry-run
```

Dry-run mode scans the live markets and prints alerts to the terminal. It doesn't send or save anything.

### Run it with Telegram

1. In Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token it gives you.
2. Copy `.env.example` to `.env` and set `TELEGRAM_BOT_TOKEN`.
3. Set `TELEGRAM_CHAT_ID` to any number for now and run `npm run dev`. Send `/chatid` to your bot, put the ID it replies with in `.env`, and restart.

Run the tests with `npm test`.

### Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Yes (unless dry run) | | Bot token from @BotFather |
| `TELEGRAM_CHAT_ID` | Yes (unless dry run) | | Chat that receives alerts and is allowed to use commands |
| `MIN_SCORE` | No | `55` | Score needed to send an alert (1–100) |
| `WHALE_USD` | No | `2000` | Trade size counted as a whale |
| `SHARK_USD` | No | `500` | Smallest trade the bot looks at |
| `MIN_LIQUIDITY_USD` | No | `5000` | Skip markets with less liquidity than this |
| `MIN_PRICE` / `MAX_PRICE` | No | `0.10` / `0.90` | Skip markets whose first outcome is priced outside this range |
| `MARKET_WINDOW_HOURS` | No | `48` | Only watch markets that close within this many hours |
| `MAX_TRADE_AGE_MINUTES` | No | `10` | Ignore trades older than this as alert triggers |
| `POLL_INTERVAL_SECONDS` | No | `30` | How often to scan |
| `RESOLUTION_INTERVAL_MINUTES` | No | `5` | How often to check alerted markets for results |
| `TIMEZONE` | No | `UTC` | IANA timezone for times in messages, e.g. `America/New_York` |
| `DATA_DIR` | No | `./data` | Folder for `alerts.json` |
| `DRY_RUN` | No | `false` | `true` prints alerts instead of sending them (same as `--dry-run`) |

### Telegram commands

Only the chat set in `TELEGRAM_CHAT_ID` can use these, except `/chatid`.

| Command | What it does |
|---|---|
| `/status` | Last scan time, alert counts and current settings |
| `/scan` | Run a scan now |
| `/top` | Markets with the most large-trade money in the last 30 minutes |
| `/results` | Win rate and simulated P&L: overall, last 7 days, first vs repeat signals |
| `/repeats` | Open markets with repeat signals |
| `/pending` | Alerts waiting for their market to resolve |
| `/setscore <1-100>` | Change the alert threshold until restart |
| `/export` | Download the alert log as JSON |
| `/chatid` | Show the current chat's ID |

### Deploy on Railway

1. Create a project on [Railway](https://railway.com) and choose **Deploy from GitHub repo**.
2. Under **Variables**, add `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` and `DATA_DIR=/data`.
3. Add a **Volume** to the service, mounted at `/data`. Without a volume the alert log is lost on every redeploy.
4. Deploy. `railway.toml` starts the bot with `npm start` and restarts it if it crashes.

Keep the service at one replica. Telegram allows only one process to receive a bot's updates at a time.

## Results

The earlier version ran on Railway from at least May to mid-June 2026. The figures below come from its own `/pnl` report, captured in the screenshots. The raw alert log no longer exists, so they can't be re-checked. That version also had a bug, fixed in this rewrite, that treated some "No" buys as "Yes", so the figures describe the old scoring rather than the current code.

| Group | Resolved alerts | Win rate | Simulated P&L |
|---|---|---|---|
| All alerts | 174 (103 W / 71 L) | 59% | −$948.65 on $17,850 (−5.3%) |
| First signals | 129 (75 W / 54 L) | 58% | −$703.56 (−5.5%) |
| Repeat signals | 45 (28 W / 17 L), small sample | 62% | −$245.08 (−5.0%) |
| Alerts with opposing signals | 24 (11 W / 13 L), small sample | 46% | −$25.35 (−1.0%) |

**What this shows:** alerts picked the winning outcome more often than not, but the simulated P&L was still negative. Many alerts bought favourites at high prices, where a win pays little and a loss costs the whole stake. On 12 June the same report showed 143 resolved alerts, a 61% win rate and −0.8%. A few days later it showed −5.3%, so the result was not stable. 59 early alerts were saved without an entry price and are left out of the P&L. Fees and slippage are ignored.

<p>
  <img src="docs/screenshots/results-1.png" alt="Simulated P&L report from mid-June 2026: 103 wins, 71 losses, -5.3% ROI" width="300">
  <img src="docs/screenshots/results-2.png" alt="Simulated P&L report from 12 June 2026: 87 wins, 56 losses, -0.8% ROI" width="300">
</p>

<img src="docs/screenshots/start.png" alt="Welcome message and two resolved-market reports" width="420">

<sub>The "80% WR" in this old welcome message was an early figure that the later data didn't support: repeat signals finished at 62% over 45 resolved alerts. The claim has been removed from the bot.</sub>

**Other checks**

- **Code check.** 16 unit tests cover the scoring, repeat detection, simulated P&L and message formatting.
- **Live dry run.** On 4 December 2026, a dry run against the live APIs found 621 trades of $500 or more across 50 markets on its first scan. Scoring the buys from the previous 10 minutes at the default threshold produced 25 alerts. Later scans picked up only new trades. This was a single snapshot, not a performance measure.

## Disclaimer

This is a personal project for learning and research, not financial advice.
