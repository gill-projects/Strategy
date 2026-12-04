
// index.js

const { getLivePrices } = require("./services/priceService");

const { runSingleStrategy } = require("./engine/strategyEngine");

const { runMultiUserEngine } = require("./engine/userEngine");

const {
  bootstrapNewUsers,
  fetchAllUserDocs,
  processBalanceRequests,
  saveStrategyState,
  cacheLivePrices
} = require("./services/firestoreService");

// Fetch prices and cache them.
// A cache failure must not stop the trading engine.
async function getLivePricesAndCache(neededSymbols) {
  const prices = await getLivePrices(neededSymbols);

  try {
    await cacheLivePrices(prices);
  } catch (error) {
    console.error(
      "Live price cache error:",
      error.message
    );
  }

  return prices;
}

// Run one complete trading cycle.
async function tick() {
  console.log("Starting Bullion Desk trading engine...");

  // Create missing user records.
  await bootstrapNewUsers();

  // Load users, strategies and existing trade states.
  const userDocs = await fetchAllUserDocs();

  console.log(`Loaded ${userDocs.length} users.`);

  // Process pending balance requests before trading.
  await processBalanceRequests(userDocs);

  // Run all permitted active strategies.
  const results = await runMultiUserEngine(
    userDocs,
    getLivePricesAndCache,
    runSingleStrategy,
    saveStrategyState
  );

  console.log("Trading cycle completed.");

  return results;
}

// Main execution.
async function main() {
  try {
    const results = await tick();

    console.log(
      "Tick complete:",
      JSON.stringify(results)
    );

    process.exit(0);
  } catch (error) {
    console.error("Tick error:", error);

    process.exit(1);
  }
}

// Execute only when this file is run directly.
if (require.main === module) {
  main();
}

module.exports = {
  tick,
  getLivePricesAndCache
};
