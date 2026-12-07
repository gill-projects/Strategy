// services/priceService.js

const { SUPPORTED_TOKENS } = require("../config/tokens");

const COINGECKO_URL = "https://api.coingecko.com/api/v3/simple/price";

// One batched request for every needed coin, instead of one request per
// symbol — fewer calls, less chance of hitting CoinGecko's free-tier rate
// limit, and a single point of failure/retry instead of many.
async function fetchCoingeckoPrices(coingeckoIds) {
  if (!Array.isArray(coingeckoIds) || coingeckoIds.length === 0) {
    return {};
  }

  const url = `${COINGECKO_URL}?ids=${encodeURIComponent(coingeckoIds.join(","))}&vs_currencies=usd`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal
    });

    if (!res.ok) {
      throw new Error(`CoinGecko request failed: HTTP ${res.status}`);
    }

    const data = await res.json();
    const result = {};

    for (const id of coingeckoIds) {
      const entry = data[id];
      const price = entry ? Number(entry.usd) : NaN;
      if (Number.isFinite(price) && price > 0) {
        result[id] = price;
      }
    }

    return result;
  } finally {
    clearTimeout(timeout);
  }
}

// One retry on failure — a single transient network hiccup should not make
// an entire tick skip every strategy that needs a price.
async function fetchCoingeckoPricesWithRetry(coingeckoIds) {
  try {
    return await fetchCoingeckoPrices(coingeckoIds);
  } catch (err) {
    console.error("CoinGecko fetch failed, retrying once:", err.message);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return fetchCoingeckoPrices(coingeckoIds);
  }
}

async function getLivePrices(neededSymbols) {
  const prices = {};

  if (!Array.isArray(neededSymbols) || neededSymbols.length === 0) {
    return prices;
  }

  const uniqueSymbols = [...new Set(neededSymbols)];

  // Map each of our internal symbols to its CoinGecko id, and remember the
  // reverse mapping so we can translate the response back.
  const idToSymbol = {};
  const coingeckoIds = [];

  for (const symbol of uniqueSymbols) {
    const tokenInfo = SUPPORTED_TOKENS[symbol];
    if (!tokenInfo || tokenInfo.source !== "coingecko_public" || !tokenInfo.coingeckoId) {
      continue;
    }
    idToSymbol[tokenInfo.coingeckoId] = symbol;
    coingeckoIds.push(tokenInfo.coingeckoId);
  }

  if (coingeckoIds.length === 0) {
    return prices;
  }

  try {
    const idPrices = await fetchCoingeckoPricesWithRetry(coingeckoIds);
    for (const [id, price] of Object.entries(idPrices)) {
      const symbol = idToSymbol[id];
      if (symbol) prices[symbol] = price;
    }

    const missing = coingeckoIds.filter((id) => !(id in idPrices));
    if (missing.length > 0) {
      console.error("CoinGecko: no price returned for ids:", missing.join(", "));
    }
  } catch (error) {
    console.error("CoinGecko price fetch error (all symbols skipped this tick):", error.message);
  }

  return prices;
}

module.exports = {
  fetchCoingeckoPrices,
  getLivePrices
};
