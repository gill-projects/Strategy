
// engine/strategyEngine.js

function roundMoney(value) {
  return Number(Number(value).toFixed(2));
}

function getValidOpenTrades(context) {
  // New format: multiple open trades
  if (Array.isArray(context.openTrades)) {
    return context.openTrades.map((trade) => ({ ...trade }));
  }

  // Backward compatibility: old format with one openTrade
  if (context.openTrade && typeof context.openTrade === "object") {
    return [{ ...context.openTrade }];
  }

  return [];
}

function getTradeLimit(strategy, context) {
  const configuredLimit =
    strategy.maxOpenTrades ?? context.maxOpenTrades ?? 1;

  const limit = Math.floor(Number(configuredLimit));

  return Number.isFinite(limit) && limit >= 1 ? limit : 1;
}

async function runSingleStrategy(userId, strategy, currentPrice, context = {}) {
  const {
    balance = 0,
    onSaveStrategyState = null
  } = context;

  const price = Number(currentPrice);
  const tpPercent = Number(strategy.tpPercent) || 0.5;
  const slPercent = Number(strategy.slPercent) || 0.5;
  const tradeSize = Number(strategy.tradeSize) || 100;
  const maxOpenTrades = getTradeLimit(strategy, context);

  let nextBalance = roundMoney(Number(balance) || 0);
  let nextOpenTrades = getValidOpenTrades(context);
  const closedTrades = [];

  const strategyId = strategy.id || "default";
  const validPrice = Number.isFinite(price) && price > 0;

  // --------------------------------------------------
  // 1. Check all existing trades for TP / SL
  // --------------------------------------------------

  if (validPrice) {
    const remainingTrades = [];

    for (const trade of nextOpenTrades) {
      const entryPrice = Number(trade.entryPrice);
      const tpPrice = Number(trade.tpPrice);
      const slPrice = Number(trade.slPrice);
      const reservedSize = Number(trade.tradeSize);

      // Keep malformed legacy records untouched.
      if (
        !Number.isFinite(entryPrice) ||
        entryPrice <= 0 ||
        !Number.isFinite(tpPrice) ||
        !Number.isFinite(slPrice) ||
        !Number.isFinite(reservedSize) ||
        reservedSize <= 0
      ) {
        remainingTrades.push(trade);
        continue;
      }

      const isLong = trade.side !== "short";

      const hitTp = isLong
        ? price >= tpPrice
        : price <= tpPrice;

      const hitSl = isLong
        ? price <= slPrice
        : price >= slPrice;

      if (!hitTp && !hitSl) {
        remainingTrades.push(trade);
        continue;
      }

      const rawDiff = isLong
        ? (price - entryPrice) / entryPrice
        : (entryPrice - price) / entryPrice;

      const pnl = roundMoney(reservedSize * rawDiff);

      nextBalance = roundMoney(
        nextBalance + reservedSize + pnl
      );

      closedTrades.push({
        ...trade,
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
