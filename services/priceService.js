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

// TODO: plug in your existing gold price source here.
async function getExistingGoldPrice() {
  throw new Error("getExistingGoldPrice() is not implemented yet — wire up your existing gold price getter.");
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
      } else if (tokenInfo.source === "gold_existing") {
        const goldPrice = await getExistingGoldPrice();
        const numericGold = Number(goldPrice);
        if (Number.isFinite(numericGold) && numericGold > 0) {
          prices[symbol] = numericGold;
        }
      }
    } catch (err) {
      console.error(`Price fetch error for ${symbol}:`, err.message);
    }
  }

  return prices;
}

module.exports = { fetchBinancePrice, getExistingGoldPrice, getLivePrices };
