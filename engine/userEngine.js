
// engine/userEngine.js

const {
  SUPPORTED_TOKENS,
  MAX_ACTIVE_STRATEGIES_PER_USER
} = require("../config/tokens");

const { getUserBalance } = require("../services/balanceService");

// --------------------------------------------------
// Allowed strategies
// --------------------------------------------------

function getAllowedStrategies(userStrategies) {
  if (!Array.isArray(userStrategies)) return [];

  const maxActive = Math.max(
    1,
    Math.floor(Number(MAX_ACTIVE_STRATEGIES_PER_USER) || 2)
  );

  return userStrategies
    .filter((strategy) => {
      return (
        strategy &&
        strategy.enabled === true &&
        strategy.id &&
        strategy.symbol &&
        SUPPORTED_TOKENS[strategy.symbol]
      );
    })
    .slice(0, maxActive)
    .map((strategy) => ({
      ...strategy,
      maxOpenTrades: Math.max(
        1,
        Math.floor(Number(strategy.maxOpenTrades) || 1)
      )
    }));
}

// --------------------------------------------------
// Collect required symbols
// --------------------------------------------------

async function collectNeededSymbols(userDocs = []) {
  const needed = new Set();

  for (const userDoc of userDocs) {
    const userData = userDoc?.data || {};
    const allowed = getAllowedStrategies(userData.strategies);

    for (const strategy of allowed) {
      needed.add(strategy.symbol);
    }
  }

  return Array.from(needed);
}

// --------------------------------------------------
// Read multiple open trades
// --------------------------------------------------

function getOpenTrades(existingState) {
  if (Array.isArray(existingState?.openTrades)) {
    return existingState.openTrades;
  }

  // Old format compatibility
  if (
    existingState?.openTrade &&
    typeof existingState.openTrade === "object"
  ) {
    return [existingState.openTrade];
  }

  return [];
}

// --------------------------------------------------
// Process strategies for one user
// --------------------------------------------------

async function processUserStrategies(
  userId,
  userDocData,
  prices,
  runSingleStrategy,
  onSaveStrategyState
) {
  const rawStrategies = Array.isArray(userDocData?.strategies)
    ? userDocData.strategies
    : [];

  const allowedStrategies = getAllowedStrategies(rawStrategies);

  const strategyStates = userDocData?.strategyStates || {};

  let runningBalance = Number(getUserBalance(userDocData)) || 0;

  const results = [];

  for (const strategy of allowedStrategies) {
    const symbol = strategy.symbol;
    const tokenInfo = SUPPORTED_TOKENS[symbol];

    const currentPrice = Number(prices?.[symbol]);

    if (
      !tokenInfo ||
      !Number.isFinite(currentPrice) ||
      currentPrice <= 0
    ) {
      continue;
    }

    const strategyId = strategy.id;
    const existingState = strategyStates[strategyId] || {};

    const openTrades = getOpenTrades(existingState);

    const result = await runSingleStrategy(
      userId,
      strategy,
      currentPrice,
      {
        balance: runningBalance,

        // Multiple trade support
        openTrades,

        // Backward compatibility
        openTrade: openTrades[0] || null,

        // Individual strategy limit
        maxOpenTrades: strategy.maxOpenTrades,

        onSaveStrategyState
      }
    );

    if (result && Number.isFinite(Number(result.balance))) {
      runningBalance = Number(result.balance);
    }

    results.push({
      strategyId,
      symbol,
      balance: runningBalance,

      // New format
      openTrades: result?.openTrades || [],
      closedTrades: result?.closedTrades || [],

      // Backward compatibility
      openTrade: result?.openTrade || null,
      closedTrade: result?.closedTrade || null
    });
  }

  return {
    userId,
    balance: runningBalance,
    results
  };
}

// --------------------------------------------------
// Main multi-user engine
// --------------------------------------------------

async function runMultiUserEngine(
  userDocs,
  getLivePrices,
  runSingleStrategy,
  onSaveStrategyState
) {
  if (!Array.isArray(userDocs) || userDocs.length === 0) {
    return [];
  }

  if (typeof getLivePrices !== "function") {
    throw new Error("getLivePrices must be a function");
  }

  const neededSymbols = await collectNeededSymbols(userDocs);

  if (neededSymbols.length === 0) {
    return [];
  }

  const livePrices = await getLivePrices(neededSymbols);

  const allResults = [];

  for (const userDoc of userDocs) {
    const userId = userDoc.id;
    const userData = userDoc.data || {};

    const result = await processUserStrategies(
      userId,
      userData,
      livePrices,
      runSingleStrategy,
      onSaveStrategyState
    );

    allResults.push(result);
  }

  return allResults;
}

// --------------------------------------------------
// Exports
// --------------------------------------------------

module.exports = {
  getAllowedStrategies,
  collectNeededSymbols,
  processUserStrategies,
  runMultiUserEngine
};
