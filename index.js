// index.js
// Runs one "tick" and exits — matches how GitHub Actions executes a job
// (it starts the process, lets it finish, then stops the runner; the
// schedule in .github/workflows/run-bot.yml decides how often that happens).

const { getLivePrices } = require("./services/priceService");
const { runSingleStrategy } = require("./engine/strategyEngine");
const { runMultiUserEngine } = require("./engine/userEngine");
const {
  bootstrapNewUsers,
  ensureAdminClaim,
  fetchAllUserDocs,
  processBalanceRequests,
  processAdminDecisions,
  saveStrategyState,
  cacheLivePrices
} = require("./services/firestoreService");

// Fetches live prices as before, and also caches them publicly in
// goldBot/livePrices so a future app/website can read them without auth.
async function getLivePricesAndCache(neededSymbols) {
  const prices = await getLivePrices(neededSymbols);
  await cacheLivePrices(prices);
  return prices;
}

async function tick() {
  await bootstrapNewUsers();
  await ensureAdminClaim();
  const userDocs = await fetchAllUserDocs();
  await processBalanceRequests(userDocs);
  await processAdminDecisions();
  return runMultiUserEngine(userDocs, getLivePricesAndCache, runSingleStrategy, saveStrategyState);
}

tick()
  .then((results) => {
    console.log("Tick complete:", JSON.stringify(results));
    process.exit(0);
  })
  .catch((err) => {
    console.error("Tick error:", err);
    process.exit(1);
  });
