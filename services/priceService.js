
// services/priceService.js

const { SUPPORTED_TOKENS } = require("../config/tokens");

async function fetchBinancePrice(symbol) {
  if (typeof symbol !== "string" || !symbol.trim()) {
    throw new Error("Invalid Binance symbol.");
  }

  const url =
    `https://data-api.binance.vision/api/v3/ticker/price?symbol=${encodeURIComponent(symbol)}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json"
      },
      signal: controller.signal
    });

    if (!res.ok) {
      throw new Error(
        `Binance request failed for ${symbol}: HTTP ${res.status}`
      );
    }

    const data = await res.json();
    const price = Number(data.price);

    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`Invalid price received for ${symbol}`);
    }

    return price;
  } finally {
    clearTimeout(timeout);
  }
}

async function getLivePrices(neededSymbols) {
  const prices = {};

  if (!Array.isArray(neededSymbols) || neededSymbols.length === 0) {
    return prices;
  }

  const uniqueSymbols = [...new Set(neededSymbols)];

  const requests = uniqueSymbols.map(async (symbol) => {
    const tokenInfo = SUPPORTED_TOKENS[symbol];

    if (!tokenInfo || tokenInfo.source !== "binance_public") {
      return;
    }

    try {
      const price = await fetchBinancePrice(tokenInfo.symbol);
      prices[symbol] = price;
    } catch (error) {
      console.error(
        `Price fetch error for ${symbol}:`,
        error.message
      );
    }
  });

  await Promise.all(requests);

  return prices;
}

module.exports = {
  fetchBinancePrice,
  getLivePrices
};
