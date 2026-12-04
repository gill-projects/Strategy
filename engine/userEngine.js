
// engine/userEngine.js

const {
  SUPPORTED_TOKENS,
  MAX_ACTIVE_STRATEGIES_PER_USER
} = require("../config/tokens");

const { getUserBalance } = require("../services/balanceService");

// --------------------------------------------------
// Basic helpers
// --------------------------------------------------

function getUserId(userDoc) {
  return (
    userDoc?.userId ||
    userDoc?.uid ||
    userDoc?.id ||
    userDoc?.user?.uid ||
    null
  );
}

function getStrategyId(strategy) {
  return strategy?.id || strategy?.strategyId || strategy?.docId || null;
}

function isSupportedSymbol(symbol) {
  if (!symbol || !SUPPORTED_TOKENS) return false;

  if (Array.isArray(SUPPORTED_TOKENS)) {
    return SUPPORTED_TOKENS.includes(symbol);
  }

  return Object.prototype.hasOwnProperty.call(
    SUPPORTED_TOKENS,
    symbol
  );
}

function getStrategyCollection(userDoc) {
  if (Array.isArray(userDoc?.strategies)) {
    return userDoc.strategies;
  }

  if (Array.isArray(userDoc?.config)) {
    return userDoc.config;
  }

  if (Array.isArray(userDoc?.config?.strategies)) {
    return userDoc.config.strategies;
  }

  if (Array.isArray(userDoc?.strategyConfigs)) {
    return userDoc.strategyConfigs;
  }

  if (userDoc?.config && typeof userDoc.config === "object") {
    return Object.entries(userDoc.config)
      .filter(([, value]) => value && typeof value === "object")
      .map(([id, value]) => ({
        id,
        ...value
      }));
  }

  return [];
}

function getStrategyStates(userDoc) {
  return (
    userDoc?.strategyStates ||
    userDoc?.states ||
    userDoc?.state ||
    {}
  );
}

function getOpenTrades(strategyState) {
  if (Array.isArray(strategyState?.openTrades)) {
    return strategyState.openTrades;
  }

  // Backward compatibility with the old single-trade format.
  if (
    strategyState?.openTrade &&
    typeof strategyState.openTrade === "object"
  ) {
    return [strategyState.openTrade];
  }

  return [];
}

// --------------------------------------------------
// Strategy selection
// --------------------------------------------------

function getAllowedStrategies(userDoc) {
  const strategies = getStrategyCollection(userDoc);

  const maxActive = Math.max(
    1,
    Math.floor(
      Number(MAX_ACTIVE_STRATEGIES_PER_USER) || 2
    )
  );

  return strategies
    .filter((strategy) => {
      if (!strategy || typeof strategy !== "object") {
        return false;
      }

      const enabled =
        strategy.enabled === true ||
        strategy.isActive === true;

      const symbol = strategy.symbol;

      return (
        enabled &&
        Boolean(getStrategyId(strategy)) &&
        isSupportedSymbol(symbol)
      );
    })
    .slice(0, maxActive)
    .map((strategy) => ({
      ...strategy,
      id: getStrategyId(strategy),
      maxOpenTrades: Math.max(
        1,
        Math.floor(Number(strategy.maxOpenTrades) || 1)
      )
    }));
}

// --------------------------------------------------
// Collect symbols needed for all users
// --------------------------------------------------

function collectNeededSymbols(userDocs = []) {
  const symbols = new Set();

  for (const userDoc of userDocs) {
    const strategies = getAllowedStrategies(userDoc);

    for (const strategy of strategies) {
      if (strategy.symbol) {
        symbols.add(strategy.symbol);
      }
    }
  }

  return [...symbols];
}

// --------------------------------------------------
// Price helpers
// --------------------------------------------------

function getCurrentPrice(prices, symbol) {
  if (!prices || !symbol) return 0;

  let value;

  if (prices instanceof Map) {
    value = prices.get(symbol);
  } else {
    value = prices[symbol];
  }

  // Support price objects such as { price: 123 }.
  if (value && typeof value === "object") {
    value = value.price ?? value.currentPrice ?? value.lastPrice;
  }

  const price = Number(value);

  return Number.isFinite(price) && price > 0
    ? price
    : 0;
}

// --------------------------------------------------
// Process one user's strategies
// --------------------------------------------------

async function processUserStrategies(
  userDoc,
  prices,
  runSingleStrategy,
  saveStrategyState
) {
  const userId = getUserId(userDoc);

  if (!userId) {
    return {
      userId: null,
      balance: 0,
      results: [],
      error: "Missing user ID"
    };
  }

  if (typeof runSingleStrategy !== "function") {
    throw new Error("runSingleStrategy must be a function");
  }

  if (typeof saveStrategyState !== "function") {
    throw new Error("saveStrategyState must be a function");
  }

  const strategies = getAllowedStrategies(userDoc);
  const strategyStates = getStrategyStates(userDoc);

  let runningBalance = Number(
    await getUserBalance(userDoc)
  );

  if (!Number.isFinite(runningBalance)) {
    runningBalance = Number(
      userDoc?.balance ??
      userDoc?.account?.balance ??
      0
    );
  }

  const results = [];

  // Process sequentially so each strategy receives
  // the updated shared user balance.
  for (const strategy of strategies) {
    const strategyId = strategy.id;

    const strategyState =
      strategyStates[strategyId] || {};

    const openTrades = getOpenTrades(strategyState);

    const currentPrice = getCurrentPrice(
      prices,
      strategy.symbol
    );

    // No valid market price: do not open or modify trades.
    if (!currentPrice) {
      results.push({
        strategyId,
        symbol: strategy.symbol,
        skipped: true,
        reason: "Market price unavailable",
        openTrades
      });

      continue;
    }

    const result = await runSingleStrategy(
      userId,
      strategy,
      currentPrice,
      {
        balance: runningBalance,

        // New multi-trade format
        openTrades,

        // Backward compatibility
        openTrade: openTrades[0] || null,

        // Per-strategy open-trade limit
        maxOpenTrades: strategy.maxOpenTrades,

        // Save updated state through Firestore service
        onSaveStrategyState: saveStrategyState
      }
    );

    if (result && Number.isFinite(Number(result.balance))) {
      runningBalance = Number(result.balance);
    }

    results.push({
      strategyId,
      symbol: strategy.symbol,
      balance: runningBalance,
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
  userDocs = [],
  getLivePricesAndCache,
  runSingleStrategy,
  saveStrategyState
) {
  if (!Array.isArray(userDocs) || userDocs.length === 0) {
    return [];
  }

  if (typeof getLivePricesAndCache !== "function") {
    throw new Error("getLivePricesAndCache must be a function");
  }

  const neededSymbols = collectNeededSymbols(userDocs);

  if (neededSymbols.length === 0) {
    return [];
  }

  // Fetch market prices for all required symbols.
  const priceResult = await getLivePricesAndCache(
    neededSymbols
  );

  const prices =
    priceResult?.prices ||
    priceResult?.data ||
    priceResult;

  const userResults = [];

  // Process users independently.
  for (const userDoc of userDocs) {
    const result = await processUserStrategies(
      userDoc,
      prices,
      runSingleStrategy,
      saveStrategyState
    );

    userResults.push(result);
  }

  return userResults;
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
