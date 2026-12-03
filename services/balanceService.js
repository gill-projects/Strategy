// services/balanceService.js

function getUserBalance(userDocData) {
  const rawBalance = userDocData && userDocData.balance;
  const numericBalance = Number(rawBalance);
  return Number.isFinite(numericBalance) && numericBalance >= 0 ? numericBalance : 0;
}

function applyPnlToBalance(currentBalance, pnlAmount) {
  const updated = Number(currentBalance) + Number(pnlAmount);
  return Number.isFinite(updated) && updated >= 0 ? Number(updated.toFixed(2)) : 0;
}

module.exports = { getUserBalance, applyPnlToBalance };
