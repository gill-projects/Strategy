# gold-trade-bot

Multi-symbol (gold + crypto) paper-trading strategy bot, running on a
schedule via GitHub Actions, backed by Firestore.

## How it runs

GitHub Actions does **not** keep a process alive 24/7 — it starts the job,
runs it once, then stops the runner. `.github/workflows/run-bot.yml` is set
to trigger that job every 5 minutes (GitHub's minimum reliable interval),
and `index.js` runs exactly one "tick" per trigger, then exits.

## Firestore data model

Matches `firestore.rules` (included in this repo for reference):
