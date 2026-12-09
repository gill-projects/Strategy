// engine/strategyEngine.js
const { MAX_OPEN_TRADES_CAP } = require("../config/tokens");

function todayKey(d) {
  return d.toISOString().slice(0, 10);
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

// strategy.firstEntryTrigger (optional): { enabled, mode, ... }.
//   mode "fixedPrice" (default, back-compat with { enabled, price, direction }):
//     direction "below" -> the 1st entry only opens once currentPrice has
//     fallen to this price or lower. direction "above" -> only once it has
//     risen to this price or higher.
//   mode "cycleHighDrop": { enabled, mode: "cycleHighDrop", dropAmount }.
//     The bot tracks its own running high (cycleHigh, see trackCycleHigh
//     below) while the strategy is flat (no open trades), and the 1st
//     entry only opens once currentPrice has fallen dropAmount $ below
//     that tracked high. The user only sets dropAmount ($40, $45, ...) —
//     the high itself is picked by the bot, not the user.
//   If missing/disabled, the 1st entry opens immediately (the old
//   behaviour) as soon as schedule/balance allow it. This only ever gates
//   the very first entry of a strategy — once it has opened, later grid
//   entries are governed purely by entryGaps (which the user sets
//   manually, e.g. 1% or 2% drop per entry), as before.
function firstEntryConditionMet(strategy, currentPrice, cycleHigh) {
  const trig = strategy.firstEntryTrigger;
  if (!trig || !trig.enabled) return true;

  if (trig.mode === "cycleHighDrop") {
    const dropAmount = Number(trig.dropAmount);
    if (!Number.isFinite(dropAmount) || dropAmount <= 0) return true; // misconfigured -> don't block forever
    const high = Number.isFinite(cycleHigh) ? cycleHigh : currentPrice;
    return currentPrice <= high - dropAmount;
  }

  const triggerPrice = Number(trig.price);
  if (!Number.isFinite(triggerPrice)) return true; // misconfigured -> don't block forever

  return trig.direction === "below" ? currentPrice <= triggerPrice : currentPrice >= triggerPrice;
}

// Keeps cycleHigh up to date while the strategy is flat (no open trades),
// exactly like bot.js did: the high is only tracked/raised while there is
// no position on, so it reflects "the high since the last full close",
// ready to measure firstEntryTrigger's cycleHighDrop from. Once an entry
// is open, the stored value stops moving until the strategy goes flat
// again.
function trackCycleHigh(existingCount, currentPrice, cycleHigh) {
  if (existingCount > 0) return Number.isFinite(cycleHigh) ? cycleHigh : currentPrice;
  return Math.max(Number.isFinite(cycleHigh) ? cycleHigh : currentPrice, currentPrice);
}

// strategy.dailyDropHalt (optional): { enabled, amount }. amount is a flat
// $ drop (user-picked from a dropdown) measured from the day's opening
// price (dayOpenPrice, in the fixed schedule timezone's calendar day). As
// soon as that drop is reached, no further NEW entries open for the rest
// of the day — exactly like bot.js's DAILY_DROP_HALT. It does NOT touch
// trades that are already open: those keep running to their own TP/SL,
// unaffected. The halt clears itself automatically at the next calendar
// day (see rollDailyState below).
function rollDailyState({ dayKey, dayOpenPrice, blockedToday }, currentPrice, now) {
  const currentDayKey = todayKey(now);
  let nextDayKey = dayKey;
  let nextDayOpenPrice = dayOpenPrice;
  let nextBlockedToday = blockedToday === true;

  if (nextDayKey !== currentDayKey) {
    nextDayKey = currentDayKey;
    nextDayOpenPrice = currentPrice;
    nextBlockedToday = false;
  }
  if (!Number.isFinite(nextDayOpenPrice)) nextDayOpenPrice = currentPrice;

  return { dayKey: nextDayKey, dayOpenPrice: nextDayOpenPrice, blockedToday: nextBlockedToday };
}

function dailyDropHaltTriggered(strategy, dayOpenPrice, currentPrice) {
  const halt = strategy.dailyDropHalt;
  if (!halt || !halt.enabled) return false;
  const amount = Number(halt.amount);
  if (!Number.isFinite(amount) || amount <= 0) return false;
  return dayOpenPrice - currentPrice >= amount;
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
    onSaveStrategyState = null,
    allowNewEntries = true,
    cycleHigh = null,
    dayKey = null,
    dayOpenPrice = null,
    blockedToday = false,
    now = new Date()
  } = context;

  const strategyId = strategy.id || "default";
  const tpPercent = Number(strategy.tpPercent) || 0.5;
  const slPercent = Number(strategy.slPercent) || 0.5;
  const maxOpenTrades = Math.max(1, Math.min(MAX_OPEN_TRADES_CAP, Number(strategy.maxOpenTrades) || 1));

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
  const side = strategy.side === "short" ? "short" : "long"; // direction is locked per-strategy

  // Keep the day-rollover / daily-drop-halt state and the cycle-high state
  // current for this tick, regardless of whether this strategy actually
  // uses them (cheap to maintain, and ready the moment the user enables
  // either one).
  const dailyState = rollDailyState({ dayKey, dayOpenPrice, blockedToday }, currentPrice, now);
  if (dailyDropHaltTriggered(strategy, dailyState.dayOpenPrice, currentPrice)) {
    dailyState.blockedToday = true;
  }
  const nextCycleHigh = trackCycleHigh(existingCount, currentPrice, cycleHigh);

  // A trigger in "cycleHighDrop" mode is inherently recurring: the whole
  // point is to track a fresh high after every close and wait for a new
  // pullback from it, cycle after cycle — it must never be retired. A
  // "fixedPrice"/"percent" trigger (or no mode at all, the old shape) is a
  // one-time starting gate instead: once price has reached that level ONE
  // time ever, later re-entries after a full close open right away rather
  // than waiting to see that same starting level again.
  const trig = strategy.firstEntryTrigger;
  const recurringTrigger = !!(trig && trig.enabled && trig.mode === "cycleHighDrop");

  let gapOk = true;
  if (existingCount > 0) {
    const lastEntry = nextOpenTrades[existingCount - 1];
    const gap = getGapForNextEntry(strategy, existingCount);
    gapOk = gapConditionMet(lastEntry, currentPrice, gap);
  } else if (!firstEntryDone || recurringTrigger) {
    gapOk = firstEntryConditionMet(strategy, currentPrice, nextCycleHigh);
  }
  // existingCount === 0 && firstEntryDone === true && !recurringTrigger ->
  // gapOk stays true: a re-entry after a prior full close on a one-time
  // trigger, open right away.

  let nextFirstEntryDone = firstEntryDone;

  if (allowNewEntries && !dailyState.blockedToday && gapOk && existingCount < maxOpenTrades && currentPrice > 0) {
    const tradeSize = getSizeForEntry(strategy, existingCount);

    if (nextBalance >= tradeSize) {
      if (existingCount === 0) nextFirstEntryDone = true;

      const tpPrice =
        side === "long" ? currentPrice * (1 + tpPercent / 100) : currentPrice * (1 - tpPercent / 100);
      const slPrice =
        side === "long" ? currentPrice * (1 - slPercent / 100) : currentPrice * (1 + slPercent / 100);

      nextBalance = Number((nextBalance - tradeSize).toFixed(2));
      nextOpenTrades = [
        ...nextOpenTrades,
        {
          strategyId,
          symbol: strategy.symbol,
          side,
          entryPrice: currentPrice,
          tpPrice,
          slPrice,
          tradeSize,
          openedAt: Date.now()
        }
      ];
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
      cycleHigh: nextCycleHigh,
      dayKey: dailyState.dayKey,
      dayOpenPrice: dailyState.dayOpenPrice,
      blockedToday: dailyState.blockedToday
    });
  }

  return {
    balance: nextBalance,
    openTrades: nextOpenTrades,
    closedTrades,
    firstEntryDone: nextFirstEntryDone,
    cycleHigh: nextCycleHigh,
    dayKey: dailyState.dayKey,
    dayOpenPrice: dailyState.dayOpenPrice,
    blockedToday: dailyState.blockedToday
  };
}

module.exports = {
  runSingleStrategy,
  getGapForNextEntry,
  getSizeForEntry,
  gapConditionMet,
  firstEntryConditionMet,
  trackCycleHigh,
  rollDailyState,
  dailyDropHaltTriggered
};
