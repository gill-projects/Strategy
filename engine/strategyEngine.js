// engine/strategyEngine.js

async function runSingleStrategy(userId, strategy, currentPrice, context = {}) {
  const {
    balance = 0,
    openTrade = null,
    onSaveStrategyState = null
  } = context;

  const tpPercent = Number(strategy.tpPercent) || 0.5;
  const slPercent = Number(strategy.slPercent) || 0.5;
  const tradeSize = Number(strategy.tradeSize) || 100;

  let nextBalance = Number(balance);
  let nextOpenTrade = openTrade ? { ...openTrade } : null;
  let closedTrade = null;

  if (!nextOpenTrade) {
    if (nextBalance >= tradeSize && currentPrice > 0) {
      const side = strategy.side === "short" ? "short" : "long";
      const tpPrice =
        side === "long"
          ? currentPrice * (1 + tpPercent / 100)
          : currentPrice * (1 - tpPercent / 100);
      const slPrice =
        side === "long"
          ? currentPrice * (1 - slPercent / 100)
          : currentPrice * (1 + slPercent / 100);

      nextBalance = Number((nextBalance - tradeSize).toFixed(2));
      nextOpenTrade = {
        strategyId: strategy.id || "default",
        symbol: strategy.symbol,
        side,
        entryPrice: currentPrice,
        tpPrice,
        slPrice,
        tradeSize,
        openedAt: Date.now()
      };
    }
  } else {
    const isLong = nextOpenTrade.side !== "short";
    const hitTp = isLong
      ? currentPrice >= nextOpenTrade.tpPrice
      : currentPrice <= nextOpenTrade.tpPrice;
    const hitSl = isLong
      ? currentPrice <= nextOpenTrade.slPrice
      : currentPrice >= nextOpenTrade.slPrice;

    if (hitTp || hitSl) {
      const rawDiff = isLong
        ? (currentPrice - nextOpenTrade.entryPrice) / nextOpenTrade.entryPrice
        : (nextOpenTrade.entryPrice - currentPrice) / nextOpenTrade.entryPrice;
      const pnl = Number((nextOpenTrade.tradeSize * rawDiff).toFixed(2));

      nextBalance = Number(
        (nextBalance + nextOpenTrade.tradeSize + pnl).toFixed(2)
      );
      closedTrade = {
        ...nextOpenTrade,
        exitPrice: currentPrice,
        pnl,
        reason: hitTp ? "TP" : "SL",
        closedAt: Date.now()
      };
      nextOpenTrade = null;
    }
  }

  if (typeof onSaveStrategyState === "function") {
    await onSaveStrategyState({
      userId,
      strategyId: strategy.id || "default",
      balance: nextBalance,
      openTrade: nextOpenTrade,
      closedTrade
    });
  }

  return {
    balance: nextBalance,
    openTrade: nextOpenTrade,
    closedTrade
  };
}

module.exports = { runSingleStrategy };
