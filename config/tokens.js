// config/tokens.js
// All tradable symbols. "binance_public" symbols are fetched live from
// Binance's public (no-API-key) endpoint. "gold_existing" means you plug in
// your own existing gold-price function (see services/priceService.js).

const SUPPORTED_TOKENS = {
  XAU: { source: "gold_existing" },

  BTCUSDT: { source: "binance_public", symbol: "BTCUSDT" },
  ETHUSDT: { source: "binance_public", symbol: "ETHUSDT" },
  SOLUSDT: { source: "binance_public", symbol: "SOLUSDT" },
  BNBUSDT: { source: "binance_public", symbol: "BNBUSDT" },
  XRPUSDT: { source: "binance_public", symbol: "XRPUSDT" },
  AVAXUSDT: { source: "binance_public", symbol: "AVAXUSDT" },
  LINKUSDT: { source: "binance_public", symbol: "LINKUSDT" },
  DOTUSDT: { source: "binance_public", symbol: "DOTUSDT" },
  LTCUSDT: { source: "binance_public", symbol: "LTCUSDT" },
  ALTUSDT: { source: "binance_public", symbol: "ALTUSDT" },
  AAVEUSDT: { source: "binance_public", symbol: "AAVEUSDT" },
  BCHUSDT: { source: "binance_public", symbol: "BCHUSDT" }
};

// A user may run at most this many enabled strategies at the same time.
const MAX_ACTIVE_STRATEGIES_PER_USER = 2;

module.exports = { SUPPORTED_TOKENS, MAX_ACTIVE_STRATEGIES_PER_USER };
