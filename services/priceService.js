// services/priceService.js
const { SUPPORTED_TOKENS } = require("../config/tokens");

async function fetchBinancePrice(symbol) {
  const url = `https://data-api.binance.vision/api/v3/ticker/price?symbol=${symbol}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch Binance price for ${symbol}: ${res.status}`);
  }
  const data = await res.json();
  const price = Number(data.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid price received for ${symbol}`);
  }
  return price;
}

async function getLivePrices(neededSymbols) {
  const prices = {};
  if (!Array.isArray(neededSymbols) || neededSymbols.length === 0) {
    return prices;
  }

  for (const symbol of neededSymbols) {
    const tokenInfo = SUPPORTED_TOKENS[symbol];
    if (!tokenInfo) continue;

    try {
      if (tokenInfo.source === "binance_public") {
        prices[symbol] = await fetchBinancePrice(tokenInfo.symbol);
      }
    } catch (err) {
      console.error(`Price fetch error for ${symbol}:`, err.message);
    }
  }

  return prices;
}

module.exports = { fetchBinancePrice, getLivePrices };
