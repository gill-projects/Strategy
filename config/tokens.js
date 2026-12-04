
// config/tokens.js

// Supported trading symbols and their live price sources.
// XAU uses PAXGUSDT as its gold-backed market price reference.

const SUPPORTED_TOKENS = {
  XAU: {
    source: "binance_public",
    symbol: "PAXGUSDT"
  },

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

// Maximum enabled strategies per user.
const MAX_ACTIVE_STRATEGIES_PER_USER = 2;

// Default maximum open trades for a strategy.
// Users can configure their own strategy limit.
const DEFAULT_MAX_OPEN_TRADES_PER_STRATEGY = 1;

// Automatic balance requests allowed per user.
const MAX_BALANCE_SET_COUNT = 2;

// Allowed demo balance range.
const MIN_ALLOWED_BALANCE = 100;
const MAX_ALLOWED_BALANCE = 50000;

module.exports = {
  SUPPORTED_TOKENS,
  MAX_ACTIVE_STRATEGIES_PER_USER,
  DEFAULT_MAX_OPEN_TRADES_PER_STRATEGY,
  MAX_BALANCE_SET_COUNT,
  MIN_ALLOWED_BALANCE,
  MAX_ALLOWED_BALANCE
};
