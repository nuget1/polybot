# PolySignal Bot 🎯

Scans Polymarket every 15 minutes and sends high-conviction trade calls to your Telegram based on insider confluence signals.

## What it detects
- ⚡ **Sharp Move** — odds far from 50/50 with real volume behind it
- 📈 **Volume Spike** — high volume relative to available liquidity
- 🎯 **Momentum** — sustained directional pressure
- ⚠️ **Thin Book** — low liquidity (insider money moves odds more visibly)
- 🔴 **Extreme Odds** — market at >80% or <20%

Only sends alerts when confluence score hits **75+/100**.

---

## Setup (5 minutes)

### Step 1 — Create your Telegram bot
1. Open Telegram and search for **@BotFather**
2. Send `/newbot` and follow the prompts
3. Copy the **bot token** it gives you

### Step 2 — Get your Chat ID
1. Start a conversation with your new bot
2. Send any message to it
3. Visit: `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates`
4. Find `"chat":{"id":XXXXXXXXX}` — that number is your Chat ID
> Alternatively, after deploying, send `/chatid` to your bot

### Step 3 — Deploy to Railway
1. Go to [railway.app](https://railway.app) and create a new project
2. Choose **"Deploy from GitHub repo"** (push this folder to a GitHub repo first)
   - Or use **"Empty project" → Add service → GitHub**
3. In Railway, go to your service → **Variables** tab
4. Add these three environment variables:

| Variable | Value |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token from BotFather |
| `ANTHROPIC_API_KEY` | Your Anthropic API key |
| `TELEGRAM_CHAT_ID` | Your chat ID from Step 2 |

5. Railway will auto-deploy. Your bot is live. ✅

---

## Bot Commands
| Command | What it does |
|---|---|
| `/start` | Welcome message + info |
| `/scan` | Trigger a manual scan right now |
| `/status` | Check bot is alive + stats |
| `/chatid` | Get your chat ID |

---

## Example Alert
```
━━━━━━━━━━━━━━━━━━━━━━
🎯 TRADE CALL — ✅ HIGH
━━━━━━━━━━━━━━━━━━━━━━

📋 Market:
Will the Fed cut rates in March 2025?

📊 YES Price: 34%  |  Score: 82/100

Signals stacking:
  • ⚡ Sharp Move
  • 📈 Volume Spike
  • 🎯 Momentum

💰 Suggested Side: YES

🤖 Claude's Read:
Smart money moved this from 22% to 34% in 2hrs
on thin liquidity — classic informed positioning.
Recommend YES at current price with the momentum.
Key risk: macro data drop tomorrow could reverse this fast.

🔗 View on Polymarket
━━━━━━━━━━━━━━━━━━━━━━
```

---

## Notes
- The bot resets its "already sent" list on restart — so it won't re-alert the same markets within a session, but will after a restart
- Scans run every 15 minutes automatically
- Railway's free tier should cover the usage; the bot is lightweight
