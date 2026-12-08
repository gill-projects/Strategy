// services/priceService.js

const { SUPPORTED_TOKENS } = require("../config/tokens");

const COINGECKO_URL = "https://api.coingecko.com/api/v3/simple/price";
// Same endpoint the original single-user gold bot (bot.js) uses — kept in
// sync on purpose, so both bots see the exact same gold price instead of
// PAX Gold's (CoinGecko) token price, which can drift from real spot gold.
const GOLD_API_URL = "https://api.gold-api.com/price";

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

// Mirrors bot.js's fetchGoldPrice(): one symbol, one request, no batching
// possible (api.gold-api.com only ever returns one price per call).
async function fetchGoldApiPrice(apiSymbol) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(`${GOLD_API_URL}/${apiSymbol}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal
    });

    if (!res.ok) {
      throw new Error(`gold-api request failed: HTTP ${res.status}`);
    }

    const data = await res.json();
    const price = Number(data.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`gold-api: bad price payload: ${JSON.stringify(data)}`);
    }

    return price;
  } finally {
    clearTimeout(timeout);
  }
}

// One retry on failure, same reasoning as fetchCoingeckoPricesWithRetry: a
// single transient network hiccup shouldn't skip gold for the whole tick.
async function fetchGoldApiPriceWithRetry(apiSymbol) {
  try {
    return await fetchGoldApiPrice(apiSymbol);
  } catch (err) {
    console.error("gold-api fetch failed, retrying once:", err.message);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return fetchGoldApiPrice(apiSymbol);
  }
}

async function getLivePrices(neededSymbols) {
  const prices = {};

  if (!Array.isArray(neededSymbols) || neededSymbols.length === 0) {
    return prices;
  }

  const uniqueSymbols = [...new Set(neededSymbols)];

  // Map each of our internal symbols to its CoinGecko id, and remember the
  // reverse mapping so we can translate the response back. Symbols on
  // "gold_api" (currently just XAU) are handled separately below, via the
  // same real spot-gold feed bot.js uses, instead of CoinGecko.
  const idToSymbol = {};
  const coingeckoIds = [];
  const goldApiSymbols = [];

  for (const symbol of uniqueSymbols) {
    const tokenInfo = SUPPORTED_TOKENS[symbol];
    if (!tokenInfo) continue;

    if (tokenInfo.source === "gold_api" && tokenInfo.apiSymbol) {
      goldApiSymbols.push(symbol);
    } else if (tokenInfo.source === "coingecko_public" && tokenInfo.coingeckoId) {
      idToSymbol[tokenInfo.coingeckoId] = symbol;
      coingeckoIds.push(tokenInfo.coingeckoId);
    }
  }

  const [coingeckoResult] = await Promise.all([
    coingeckoIds.length > 0
      ? fetchCoingeckoPricesWithRetry(coingeckoIds).catch((error) => {
          console.error("CoinGecko price fetch error (all CoinGecko symbols skipped this tick):", error.message);
          return {};
        })
      : Promise.resolve({}),
    ...goldApiSymbols.map((symbol) =>
      fetchGoldApiPriceWithRetry(SUPPORTED_TOKENS[symbol].apiSymbol)
        .then((price) => { prices[symbol] = price; })
        .catch((error) => {
          console.error(`gold-api price fetch error for ${symbol} (skipped this tick):`, error.message);
        })
    )
  ]);

  for (const [id, price] of Object.entries(coingeckoResult)) {
    const symbol = idToSymbol[id];
    if (symbol) prices[symbol] = price;
  }

  const missingCoingecko = coingeckoIds.filter((id) => !(id in coingeckoResult));
  if (missingCoingecko.length > 0) {
    console.error("CoinGecko: no price returned for ids:", missingCoingecko.join(", "));
  }

  return prices;
}

module.exports = {
  fetchCoingeckoPrices,
  fetchGoldApiPrice,
  getLivePrices
};
