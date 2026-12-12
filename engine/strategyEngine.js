// engine/strategyEngine.js
const { MAX_OPEN_TRADES_CAP, SCHEDULE_TIMEZONE_OFFSET_HOURS } = require("../config/tokens");

// Same day boundary as the schedule feature (fixed PKT, no DST), so
// "today" means the same thing everywhere in the system.
function getDayKey(now, offsetHours) {
  const shifted = new Date(now.getTime() + offsetHours * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

// --- Grid helpers -----------------------------------------------------
//
// strategy.entryGaps: array of { value: number, type: "percent" | "fixed" }.
//   - entryGaps[0] = gap required (from the 1st entry) before the 2nd
//     entry can open; entryGaps[1] = gap required (from the 2nd entry)
//     before the 3rd; and so on.
//   - "Set for All": give a single-item array, e.g. [{ value: 2, type:
//     "percent" }] — it's reused for every later entry.
//   - "Per-Trade Override": give more items, one per entry; once the
//     array runs out, the LAST item keeps being reused.
//   - type "percent": gap is value% of the previous entry's price.
//     type "fixed": gap is a flat $ amount.
// There is no gap needed for the very first entry — the user opens that
// one directly by enabling/configuring the strategy.
function getGapForNextEntry(strategy, existingEntryCount) {
  const gaps = Array.isArray(strategy.entryGaps) && strategy.entryGaps.length > 0
    ? strategy.entryGaps
    : [{ value: 1, type: "percent" }]; // safe default if nothing configured

  // existingEntryCount = 1 means we're deciding whether to open the 2nd
  // entry, which uses gaps[0]; existingEntryCount = 2 -> gaps[1]; etc.
  const idx = Math.min(existingEntryCount - 1, gaps.length - 1);
  const gap = gaps[idx] || gaps[gaps.length - 1];

  return {
    value: Number(gap.value) || 0,
    type: gap.type === "fixed" ? "fixed" : "percent"
  };
}

// strategy.tradeSizes: array of $ amounts, same "set for all / per-trade
// override" shape as entryGaps. Falls back to strategy.tradeSize (the
// old single-value field) if tradeSizes isn't set, so existing strategies
// keep working unchanged.
function getSizeForEntry(strategy, entryIndex) {
  const fallback = Number(strategy.tradeSize) || 100;
  const sizes = Array.isArray(strategy.tradeSizes) && strategy.tradeSizes.length > 0
    ? strategy.tradeSizes
    : [fallback];

  const idx = Math.min(entryIndex, sizes.length - 1);
  return Number(sizes[idx]) || fallback;
}

// strategy.reentryGap (optional): { value, type }. Used only AFTER the
// strategy's very first entry has ever opened (firstEntryDone === true).
// From then on, every re-entry (after a full close, count back to 0) is
// gated not by firstEntryTrigger (that's retired for good) but by an
// auto-tracked cycle high (for LONG) / cycle low (for SHORT) — see
// cycleExtreme below — pulling back by this much. Defaults to 1% if the
// user hasn't set one.
function getReentryGap(strategy) {
  const gap = strategy.reentryGap;
  if (gap && Number.isFinite(Number(gap.value)) && Number(gap.value) > 0) {
    return { value: Number(gap.value), type: gap.type === "fixed" ? "fixed" : "percent" };
  }
  return { value: 1, type: "percent" };
}

// strategy.autoPause (optional): { enabled, price, direction }. A manual
// kill-switch the user sets directly: once currentPrice reaches this price
// (direction "above" -> currentPrice >= price; "below" -> currentPrice <=
// price), no NEW entry opens for this strategy ever again — existing
// trades still get checked for TP/SL as normal. It stays paused forever,
// UNLESS the user edits the pause price or direction (a different price
// counts as a fresh instruction, so it resets and is evaluated again from
// scratch) or turns the toggle off. This is independent of, and in
// addition to, dailyHaltAmount (which auto-resets every day) and the
// firstEntryTrigger/reentryGap gates above.
function checkAutoPause(strategy, currentPrice, pauseState) {
  const ap = strategy.autoPause;
  if (!ap || !ap.enabled) return { blocked: false, nextPauseState: {} };

  const price = Number(ap.price);
  const direction = ap.direction === "above" ? "above" : "below";
  const key = `${price}_${direction}`;

  let savedKey = pauseState && pauseState.key;
  let triggered = pauseState && pauseState.triggered === true;

  if (savedKey !== key) {
    // The user changed the pause price/direction (or this is the first
    // time it's been configured) — treat as a fresh instruction.
    savedKey = key;
    triggered = false;
  }

  if (!triggered && Number.isFinite(price)) {
    triggered = direction === "above" ? currentPrice >= price : currentPrice <= price;
  }

  return { blocked: triggered, nextPauseState: { key: savedKey, triggered } };
}

// strategy.firstEntryTrigger (optional): { enabled, price, direction }.
//   direction "below" -> the 1st entry only opens once currentPrice has
//   fallen to this price or lower. direction "above" -> only once it has
//   risen to this price or higher. If missing/disabled, the 1st entry
//   opens immediately (the old behaviour) as soon as schedule/balance
//   allow it. This only ever gates the very first entry of a strategy —
//   once it has opened, later grid entries are governed purely by
//   entryGaps, as before.
function firstEntryConditionMet(strategy, currentPrice) {
  const trig = strategy.firstEntryTrigger;
  if (!trig || !trig.enabled) return true;

  const triggerPrice = Number(trig.price);
  if (!Number.isFinite(triggerPrice)) return true; // misconfigured -> don't block forever

  return trig.direction === "below" ? currentPrice <= triggerPrice : currentPrice >= triggerPrice;
}

// Is the market far enough past the last entry, in the adverse direction,
// to allow the next grid entry? (Long -> price must have dropped by the
// gap; Short -> price must have risen by the gap.)
function gapConditionMet(lastEntry, currentPrice, gap) {
  const required = gap.type === "percent"
    ? lastEntry.entryPrice * (gap.value / 100)
    : gap.value;

  if (required <= 0) return true; // no gap configured = no restriction

  if (lastEntry.side === "short") {
    return currentPrice >= lastEntry.entryPrice + required;
  }
  return currentPrice <= lastEntry.entryPrice - required;
}

// Runs one strategy for one tick.
//
// context.openTrades is an array (a strategy can now hold more than one
// concurrent trade, up to strategy.maxOpenTrades, capped at
// MAX_OPEN_TRADES_CAP). Existing trades are always checked for TP/SL,
// regardless of schedule — each trade's TP/SL is fully independent of
// every other trade's. A new (grid) trade is only opened when:
//   1. context.allowNewEntries is true (schedule window), AND
//   2. the strategy is below its maxOpenTrades limit, AND
//   3. there's enough balance, AND
//   4. (if this isn't the very first entry) price has moved past the
//      last entry by that entry's configured gap, in the direction
//      opposite the strategy's side.
async function runSingleStrategy(userId, strategy, currentPrice, context = {}) {
  const {
    balance = 0,
    openTrades = [],
    firstEntryDone = false,
    cycleExtreme = null,
    dailyState = {},
    pauseState = {},
    now = new Date(),
    userEmail = null,
    onSaveStrategyState = null,
    allowNewEntries = true
  } = context;

  const strategyId = strategy.id || "default";
  const tpPercent = Number(strategy.tpPercent) || 0.5;
  const slPercent = Number(strategy.slPercent) || 0.5;
  const maxOpenTrades = Math.max(1, Math.min(MAX_OPEN_TRADES_CAP, Number(strategy.maxOpenTrades) || 1));
  const side = strategy.side === "short" ? "short" : "long"; // direction is locked per-strategy

  // strategy.dailyHaltAmount (optional, $): a manual, user-set circuit
  // breaker. If the market has moved against this strategy's direction by
  // at least this much since the start of "today" (fixed PKT day
  // boundary), no NEW entry opens for the rest of that day. Existing
  // trades still get checked for TP/SL as normal — this only blocks new
  // entries. Off by default; the user turns it on by setting an amount.
  const dayKey = getDayKey(now, SCHEDULE_TIMEZONE_OFFSET_HOURS);
  let { dayKey: savedDayKey, dayOpenPrice, blockedToday } = dailyState;
  if (savedDayKey !== dayKey) {
    savedDayKey = dayKey;
    dayOpenPrice = currentPrice;
    blockedToday = false;
  }
  if (typeof dayOpenPrice !== "number" || !Number.isFinite(dayOpenPrice)) dayOpenPrice = currentPrice;

  const haltAmount = Number(strategy.dailyHaltAmount) || 0;
  if (haltAmount > 0 && !blockedToday) {
    const adverseMove = side === "long" ? dayOpenPrice - currentPrice : currentPrice - dayOpenPrice;
    if (adverseMove >= haltAmount) blockedToday = true;
  }
  const nextDailyState = { dayKey: savedDayKey, dayOpenPrice, blockedToday };

  let nextBalance = Number(balance);
  const closedTrades = [];
  const stillOpen = [];

  // 1. Check every existing trade for TP/SL — always, even outside schedule.
  // TP/SL stays per-trade and independent; closing one trade never affects
  // any other trade's TP/SL.
  for (const trade of openTrades) {
    const isLong = trade.side !== "short";
    const hitTp = isLong ? currentPrice >= trade.tpPrice : currentPrice <= trade.tpPrice;
    const hitSl = isLong ? currentPrice <= trade.slPrice : currentPrice >= trade.slPrice;

    if (hitTp || hitSl) {
      const rawDiff = isLong
        ? (currentPrice - trade.entryPrice) / trade.entryPrice
        : (trade.entryPrice - currentPrice) / trade.entryPrice;
      const pnl = Number((trade.tradeSize * rawDiff).toFixed(2));

      nextBalance = Number((nextBalance + trade.tradeSize + pnl).toFixed(2));
      closedTrades.push({
        ...trade,
        exitPrice: currentPrice,
        pnl,
        reason: hitTp ? "TP" : "SL",
        closedAt: Date.now()
      });
    } else {
      stillOpen.push(trade); // order preserved -> last item is the most recent entry
    }
  }

  let nextOpenTrades = stillOpen;

  // 2. Maybe open one new (grid) trade.
  const existingCount = nextOpenTrades.length;

  // cycleExtreme: an auto-tracked reference price, only updated while this
  // strategy is fully flat (existingCount === 0) — the highest price seen
  // since the last full close, for LONG; the lowest, for SHORT. It freezes
  // the moment a trade opens, and resumes extending from wherever it last
  // was once the strategy goes flat again. This mirrors the old
  // auto-bot's cycleHigh tracking exactly.
  let nextCycleExtreme = cycleExtreme;
  if (existingCount === 0) {
    // openTrades (the state coming INTO this tick, before TP/SL closures
    // above) had something open, but existingCount (AFTER those closures)
    // is 0 — so this is the exact tick the strategy just went flat. Start
    // the reference fresh from right here, rather than carrying forward
    // a high/low from possibly long ago and far away, which would make
    // the very next re-entry fire almost immediately instead of waiting
    // for a genuine new pullback.
    const justBecameFlat = openTrades.length > 0;
    if (justBecameFlat || !Number.isFinite(nextCycleExtreme)) {
      nextCycleExtreme = currentPrice;
    } else {
      // Already flat on a previous tick too: keep ratcheting toward the
      // best price seen during this flat stretch.
      nextCycleExtreme = side === "long" ? Math.max(nextCycleExtreme, currentPrice) : Math.min(nextCycleExtreme, currentPrice);
    }
  }

  let gapOk = true;
  if (existingCount > 0) {
    const lastEntry = nextOpenTrades[existingCount - 1];
    const gap = getGapForNextEntry(strategy, existingCount);
    gapOk = gapConditionMet(lastEntry, currentPrice, gap);
  } else if (!firstEntryDone) {
    // This strategy has never opened a single entry yet: no price gap
    // applies, but an optional firstEntryTrigger can still hold it back
    // until price reaches a level the user chose, same as always.
    gapOk = firstEntryConditionMet(strategy, currentPrice);
  } else {
    // firstEntryTrigger is retired for good once firstEntryDone is true.
    // Every later re-entry (after a full close) is instead gated by the
    // auto-tracked cycleExtreme pulling back by the user's reentryGap —
    // no manual price needed, the bot decides this on its own from here.
    const gap = getReentryGap(strategy);
    const required = gap.type === "percent" ? nextCycleExtreme * (gap.value / 100) : gap.value;
    gapOk = required <= 0
      ? true
      : side === "long"
        ? currentPrice <= nextCycleExtreme - required
        : currentPrice >= nextCycleExtreme + required;
  }

  const { blocked: autoPaused, nextPauseState } = checkAutoPause(strategy, currentPrice, pauseState);

  let nextFirstEntryDone = firstEntryDone;
  let newlyOpenedTrade = null;

  if (allowNewEntries && gapOk && !blockedToday && !autoPaused && existingCount < maxOpenTrades && currentPrice > 0) {
    const tradeSize = getSizeForEntry(strategy, existingCount);

    if (nextBalance >= tradeSize) {
      if (existingCount === 0) nextFirstEntryDone = true;

      const tpPrice =
        side === "long" ? currentPrice * (1 + tpPercent / 100) : currentPrice * (1 - tpPercent / 100);
      const slPrice =
        side === "long" ? currentPrice * (1 - slPercent / 100) : currentPrice * (1 + slPercent / 100);

      nextBalance = Number((nextBalance - tradeSize).toFixed(2));
      newlyOpenedTrade = {
        strategyId,
        symbol: strategy.symbol,
        side,
        entryPrice: currentPrice,
        tpPrice,
        slPrice,
        tradeSize,
        openedAt: Date.now()
      };
      nextOpenTrades = [...nextOpenTrades, newlyOpenedTrade];
    }
  }

  if (typeof onSaveStrategyState === "function") {
    await onSaveStrategyState({
      userId,
      strategyId,
      balance: nextBalance,
      openTrades: nextOpenTrades,
      closedTrades,
      firstEntryDone: nextFirstEntryDone,
      cycleExtreme: nextCycleExtreme,
      dailyState: nextDailyState,
      pauseState: nextPauseState,
      newlyOpenedTrade,
      userEmail,
      symbol: strategy.symbol,
      side
    });
  }

  return {
    balance: nextBalance,
    openTrades: nextOpenTrades,
    closedTrades,
    firstEntryDone: nextFirstEntryDone,
    cycleExtreme: nextCycleExtreme,
    dailyState: nextDailyState,
    pauseState: nextPauseState,
    newlyOpenedTrade
  };
}

module.exports = { runSingleStrategy, getGapForNextEntry, getSizeForEntry, gapConditionMet, firstEntryConditionMet, getReentryGap, checkAutoPause };
