// engine/userEngine.js
const { SUPPORTED_TOKENS, MAX_ACTIVE_STRATEGIES_PER_USER, SCHEDULE_TIMEZONE_OFFSET_HOURS } = require("../config/tokens");
const { getUserBalance } = require("../services/balanceService");

// The admin account (see config/tokens.js ADMIN_EMAIL, resolved onto
// userDocData.isAdmin by services/firestoreService.js) is exempt from the
// per-user active-strategies cap — everyone else keeps the normal limit.
function getAllowedStrategies(userStrategies, isAdmin = false) {
  if (!Array.isArray(userStrategies)) return [];

  const activeOnly = userStrategies.filter((item) => item && item.enabled === true);
  return isAdmin ? activeOnly : activeOnly.slice(0, MAX_ACTIVE_STRATEGIES_PER_USER);
}

// A strategy with no "schedule" field is always active (the old, default
// behaviour). A schedule looks like:
//   { days: [0,1,2,3,4,5,6], startMinutes: 0, endMinutes: 1439 }
// days: 0 = Sunday ... 6 = Saturday. start/endMinutes: minutes since
// midnight, in the fixed schedule timezone (PKT, UTC+5, no DST).
function isWithinSchedule(strategy, now) {
  const schedule = strategy.schedule;
  if (!schedule || !Array.isArray(schedule.days) || schedule.days.length === 0) {
    return true; // no schedule set = always active
  }

  const shifted = new Date(now.getTime() + SCHEDULE_TIMEZONE_OFFSET_HOURS * 60 * 60 * 1000);
  const dayOfWeek = shifted.getUTCDay();
  const minutesNow = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();

  const startMinutes = Number(schedule.startMinutes) || 0;
  const endMinutes = Number(schedule.endMinutes) || 1439;

  return schedule.days.includes(dayOfWeek) && minutesNow >= startMinutes && minutesNow <= endMinutes;
}

async function collectNeededSymbols(userDocs) {
  const needed = new Set();

  for (const userDoc of userDocs) {
    const allowed = getAllowedStrategies(userDoc.data.strategies, userDoc.data.isAdmin === true);
    for (const strategy of allowed) {
      if (strategy && strategy.symbol && SUPPORTED_TOKENS[strategy.symbol]) {
        needed.add(strategy.symbol);
      }
    }
  }

  return Array.from(needed);
}

// A strategy's own "state" used to store a single `openTrade` (object or
// null). It now stores `openTrades` (an array). This reads either shape so
// old data keeps working without a manual migration step.
function readOpenTrades(existingState) {
  if (Array.isArray(existingState.openTrades)) return existingState.openTrades;
  if (existingState.openTrade) return [existingState.openTrade];
  return [];
}

// cycleHigh / dayKey / dayOpenPrice / blockedToday are new fields (see
// strategyEngine.js): firstEntryTrigger's cycleHighDrop mode and
// dailyDropHalt. Reading them with sensible defaults means a strategy
// that has never used either feature keeps working exactly as before.
function readDailyAndCycleState(existingState) {
  return {
    cycleHigh: Number.isFinite(existingState.cycleHigh) ? existingState.cycleHigh : null,
    dayKey: existingState.dayKey || null,
    dayOpenPrice: Number.isFinite(existingState.dayOpenPrice) ? existingState.dayOpenPrice : null,
    blockedToday: existingState.blockedToday === true
  };
}

// Runs every enabled strategy (up to MAX_ACTIVE_STRATEGIES_PER_USER, except
// for the admin account — see getAllowedStrategies above) for one user. A
// single shared balance is used across that user's strategies, so a trade
// opened by strategy #1 reduces the funds available to strategy #2 in the
// same pass. Each strategy's own open trades are tracked separately under
// userDocData.strategyStates[strategyId].
async function processUserStrategies(userId, userDocData, prices, runSingleStrategy, onSaveStrategyState) {
  const rawStrategies = Array.isArray(userDocData.strategies)
    ? userDocData.strategies
    : [];

  const allowedStrategies = getAllowedStrategies(rawStrategies, userDocData.isAdmin === true);
  const strategyStates = userDocData.strategyStates || {};
  const now = new Date();

  let runningBalance = getUserBalance(userDocData);
  const results = [];

  for (const strategy of allowedStrategies) {
    const symbol = strategy.symbol;
    const tokenInfo = SUPPORTED_TOKENS[symbol];
    const currentPrice = prices[symbol];

    if (!tokenInfo || typeof currentPrice !== "number" || Number.isNaN(currentPrice)) {
      continue;
    }

    const strategyId = strategy.id || "default";
    const existingState = strategyStates[strategyId] || {};

    const result = await runSingleStrategy(userId, strategy, currentPrice, {
      balance: runningBalance,
      openTrades: readOpenTrades(existingState),
      // Once a strategy's very first entry has ever opened, its
      // firstEntryTrigger (the "wait for this price to start" gate) is
      // retired for good — it never re-applies after a later close and
      // re-entry, even if every trade closes and the count drops back to
      // zero. See engine/strategyEngine.js.
      firstEntryDone: existingState.firstEntryDone === true,
      allowNewEntries: isWithinSchedule(strategy, now),
      now,
      ...readDailyAndCycleState(existingState),
      onSaveStrategyState
    });

    runningBalance = result.balance;
    results.push({ strategyId, ...result });
  }

  return { userId, balance: runningBalance, results };
}

async function runMultiUserEngine(userDocs, getLivePrices, runSingleStrategy, onSaveStrategyState) {
  const neededSymbols = await collectNeededSymbols(userDocs);
  if (neededSymbols.length === 0) return [];

  const livePrices = await getLivePrices(neededSymbols);

  const allResults = [];
  for (const userDoc of userDocs) {
    const result = await processUserStrategies(
      userDoc.id,
      userDoc.data,
      livePrices,
      runSingleStrategy,
      onSaveStrategyState
    );
    allResults.push(result);
  }
  return allResults;
}

module.exports = {
  getAllowedStrategies,
  isWithinSchedule,
  collectNeededSymbols,
  processUserStrategies,
  runMultiUserEngine
};
