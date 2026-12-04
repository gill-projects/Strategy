// engine/strategyEngine.js

// Runs one strategy for one tick.
//
// context.openTrades is an array (a strategy can now hold more than one
// concurrent trade, up to strategy.maxOpenTrades). Existing trades are
// always checked for TP/SL, regardless of schedule. A new trade is only
// opened when context.allowNewEntries is true (false outside the
// strategy's configured schedule window) AND the strategy is below its
// maxOpenTrades limit AND there's enough balance.
async function runSingleStrategy(userId, strategy, currentPrice, context = {}) {
  const {
    balance = 0,
    openTrades = [],
    onSaveStrategyState = null,
    allowNewEntries = true
  } = context;

  const strategyId = strategy.id || "default";
  const tpPercent = Number(strategy.tpPercent) || 0.5;
  const slPercent = Number(strategy.slPercent) || 0.5;
  const tradeSize = Number(strategy.tradeSize) || 100;
  const maxOpenTrades = Math.max(1, Math.min(10, Number(strategy.maxOpenTrades) || 1));

  let nextBalance = Number(balance);
  const closedTrades = [];
  const stillOpen = [];

  // 1. Check every existing trade for TP/SL — always, even outside schedule.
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
      stillOpen.push(trade);
    }
  }

  let nextOpenTrades = stillOpen;

  // 2. Maybe open one new trade — only within schedule, under the limit,
  // and with enough balance.
  if (allowNewEntries && nextOpenTrades.length < maxOpenTrades && nextBalance >= tradeSize && currentPrice > 0) {
    const side = strategy.side === "short" ? "short" : "long";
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

  if (typeof onSaveStrategyState === "function") {
    await onSaveStrategyState({
      userId,
      strategyId,
      balance: nextBalance,
      openTrades: nextOpenTrades,
      closedTrades
    });
  }

  return { balance: nextBalance, openTrades: nextOpenTrades, closedTrades };
}

module.exports = { runSingleStrategy };        ...trade,
        exitPrice: price,
        pnl,
        reason: hitTp ? "TP" : "SL",
        closedAt: Date.now()
      });
    }

    nextOpenTrades = remainingTrades;
  }

  // --------------------------------------------------
  // 2. Open one new trade if a slot is available
  // --------------------------------------------------

  const canOpenTrade =
    validPrice &&
    Number.isFinite(tradeSize) &&
    tradeSize > 0 &&
    tpPercent > 0 &&
    slPercent > 0 &&
    nextOpenTrades.length < maxOpenTrades &&
    nextBalance >= tradeSize;

  if (canOpenTrade) {
    const side = strategy.side === "short" ? "short" : "long";

    const tpPrice =
      side === "long"
        ? price * (1 + tpPercent / 100)
        : price * (1 - tpPercent / 100);

    const slPrice =
      side === "long"
        ? price * (1 - slPercent / 100)
        : price * (1 + slPercent / 100);

    const openedAt = Date.now();

    const newTrade = {
      tradeId: `${strategyId}_${openedAt}_${nextOpenTrades.length}`,
      strategyId,
      symbol: strategy.symbol,
      side,
      entryPrice: price,
      tpPrice,
      slPrice,
      tradeSize,
      openedAt
    };

    nextBalance = roundMoney(nextBalance - tradeSize);
    nextOpenTrades.push(newTrade);
  }

  // --------------------------------------------------
  // 3. Save updated strategy state
  // --------------------------------------------------

  const latestClosedTrade =
    closedTrades.length > 0
      ? closedTrades[closedTrades.length - 1]
      : null;

  const state = {
    userId,
    strategyId,
    balance: nextBalance,

    // New multiple-trade format
    openTrades: nextOpenTrades,
    closedTrades,

    // Backward-compatible fields for old integrations
    openTrade: nextOpenTrades[0] || null,
    closedTrade: latestClosedTrade
  };

  if (typeof onSaveStrategyState === "function") {
    await onSaveStrategyState(state);
  }

  // --------------------------------------------------
  // 4. Return updated state
  // --------------------------------------------------

  return {
    balance: nextBalance,
    openTrades: nextOpenTrades,
    closedTrades,

    // Backward compatibility
    openTrade: nextOpenTrades[0] || null,
    closedTrade: latestClosedTrade
  };
}

module.exports = { runSingleStrategy };
