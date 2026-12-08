// config/tokens.js
// All tradable symbols are fetched live from CoinGecko's free public
// (no-API-key) endpoint. Switched away from Binance because Binance
// blocks requests from many cloud/datacenter IPs (including GitHub
// Actions runners), which was causing intermittent price-fetch failures,
// stale cached prices, and skipped order checks.
//
// XAU (gold) is the one exception: it uses the same real spot-gold feed
// (api.gold-api.com) as the original single-user gold bot (bot.js),
// instead of PAX Gold's own token price on CoinGecko — PAX Gold tracks
// gold closely but can still drift from the real spot price, which was
// making the two bots show different gold prices. Every other symbol
// stays on CoinGecko as before.

const SUPPORTED_TOKENS = {
  XAU: { source: "gold_api", apiSymbol: "XAU" },

  BTCUSDT: { source: "coingecko_public", coingeckoId: "bitcoin" },
  ETHUSDT: { source: "coingecko_public", coingeckoId: "ethereum" },
  SOLUSDT: { source: "coingecko_public", coingeckoId: "solana" },
  BNBUSDT: { source: "coingecko_public", coingeckoId: "binancecoin" },
  XRPUSDT: { source: "coingecko_public", coingeckoId: "ripple" },
  AVAXUSDT: { source: "coingecko_public", coingeckoId: "avalanche-2" },
  LINKUSDT: { source: "coingecko_public", coingeckoId: "chainlink" },
  DOTUSDT: { source: "coingecko_public", coingeckoId: "polkadot" },
  LTCUSDT: { source: "coingecko_public", coingeckoId: "litecoin" },
  ALTUSDT: { source: "coingecko_public", coingeckoId: "altlayer" },
  AAVEUSDT: { source: "coingecko_public", coingeckoId: "aave" },
  BCHUSDT: { source: "coingecko_public", coingeckoId: "bitcoin-cash" }
};

// A user may run at most this many enabled strategies at the same time.
const MAX_ACTIVE_STRATEGIES_PER_USER = 2;

// A user may set/reset their demo balance at most this many times, ever.
// Enforced here (backend) since the frontend can never write balance
// directly — see firestore.rules ("userBots/{userId}" write: false).
const MAX_BALANCE_SET_COUNT = 2;
const MIN_ALLOWED_BALANCE = 100;
const MAX_ALLOWED_BALANCE = 50000;

// A strategy's own "Max Open Trades" is user-set but capped here so nobody
// can set an absurd number by mistake.
const MAX_OPEN_TRADES_CAP = 20;

// Per-strategy schedules (optional days/time window) are evaluated in this
// fixed timezone, Pakistan Standard Time — no daylight saving to worry
// about. Keep this in sync with the frontend.
const SCHEDULE_TIMEZONE_OFFSET_HOURS = 5;

// The one Firebase Auth account allowed to see/approve admin requests
// (third+ balance-set requests). Keep this in sync with firestore.rules
// and the frontend.
const ADMIN_EMAIL = "urduadab666@gmail.com";

module.exports = {
  SUPPORTED_TOKENS,
  MAX_ACTIVE_STRATEGIES_PER_USER,
  MAX_BALANCE_SET_COUNT,
  MIN_ALLOWED_BALANCE,
  MAX_ALLOWED_BALANCE,
  MAX_OPEN_TRADES_CAP,
  SCHEDULE_TIMEZONE_OFFSET_HOURS,
  ADMIN_EMAIL
};
