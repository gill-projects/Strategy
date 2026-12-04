
// services/balanceService.js

function roundMoney(value) {
  const number = Number(value);

  if (!Number.isFinite(number)) {
    return 0;
  }

  return Number(number.toFixed(2));
}

function getUserBalance(userDocData) {
  const rawBalance = userDocData?.balance;
  const numericBalance = Number(rawBalance);

  if (!Number.isFinite(numericBalance) || numericBalance < 0) {
    return 0;
  }

  return roundMoney(numericBalance);
}

function applyPnlToBalance(currentBalance, pnlAmount) {
  const balance = Number(currentBalance);
  const pnl = Number(pnlAmount);

  if (!Number.isFinite(balance) || balance < 0) {
    return 0;
  }

  if (!Number.isFinite(pnl)) {
    return roundMoney(balance);
  }

  const updated = balance + pnl;

  return updated >= 0 ? roundMoney(updated) : 0;
}

module.exports = {
  getUserBalance,
  applyPnlToBalance
};
