
// services/firestoreService.js

const admin = require("firebase-admin");

const {
  MAX_BALANCE_SET_COUNT,
  MIN_ALLOWED_BALANCE,
  MAX_ALLOWED_BALANCE
} = require("../config/tokens");

if (!admin.apps.length) {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (!serviceAccountJson) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing.");
  }

  const serviceAccount = JSON.parse(serviceAccountJson);

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

const MAX_CLOSED_TRADES = 100;

// --------------------------------------------------
// CREATE DEFAULT RECORDS FOR NEW USERS
// --------------------------------------------------

async function bootstrapNewUsers() {
  const existingIds = new Set(
    (
      await db.collection("userBots").listDocuments()
    ).map((ref) => ref.id)
  );

  let pageToken;

  do {
    const page = await admin.auth().listUsers(1000, pageToken);

    for (const userRecord of page.users) {
      if (!existingIds.has(userRecord.uid)) {
        await db.collection("userBots").doc(userRecord.uid).set({
          email: userRecord.email || "",
          balance: 0,
          balanceSetCount: 0,
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        });
      }
    }

    pageToken = page.pageToken;
  } while (pageToken);
}

// --------------------------------------------------
// FETCH USERS, STRATEGIES AND STRATEGY STATES
// --------------------------------------------------

async function fetchAllUserDocs() {
  const userBotsSnapshot = await db.collection("userBots").get();
  const userDocs = [];

  for (const userBotDoc of userBotsSnapshot.docs) {
    const userId = userBotDoc.id;
    const userData = userBotDoc.data() || {};

    const userRef = db.collection("userBots").doc(userId);

    const [configSnapshot, stateSnapshot] = await Promise.all([
      userRef.collection("config").get(),
      userRef.collection("state").get()
    ]);

    const strategies = configSnapshot.docs
      .filter((doc) => doc.id !== "balanceRequest")
      .map((doc) => ({
        ...doc.data(),
        id: doc.id
      }));

    const balanceRequestDoc = configSnapshot.docs.find(
      (doc) => doc.id === "balanceRequest"
    );

    const balanceRequest = balanceRequestDoc
      ? balanceRequestDoc.data()
      : null;

    const strategyStates = {};

    for (const doc of stateSnapshot.docs) {
      strategyStates[doc.id] = doc.data();
    }

    userDocs.push({
      id: userId,
      data: {
        ...userData,
        strategies,
        strategyStates,
        balanceRequest
      }
    });
  }

  return userDocs;
}

// --------------------------------------------------
// GENERATE A SAFE CLOSED-TRADE DOCUMENT ID
// --------------------------------------------------

function getTradeDocumentId(trade, strategyId) {
  const originalId =
    trade.tradeId ||
    `${strategyId}_${trade.closedAt || Date.now()}_${trade.entryPrice || 0}`;

  return String(originalId).replace(/\//g, "_");
}

// --------------------------------------------------
// KEEP ONLY THE LATEST 100 CLOSED TRADES
// --------------------------------------------------

async function trimClosedTrades(userRef) {
  const tradesRef = userRef.collection("trades");
  const snapshot = await tradesRef.get();

  if (snapshot.size <= MAX_CLOSED_TRADES) {
    return;
  }

  const sortedDocs = snapshot.docs.sort((a, b) => {
    const aData = a.data();
    const bData = b.data();

    const aTime = Number(aData.closedAt || aData.createdAt || 0);
    const bTime = Number(bData.closedAt || bData.createdAt || 0);

    return bTime - aTime;
  });

  const docsToDelete = sortedDocs.slice(MAX_CLOSED_TRADES);

  for (let i = 0; i < docsToDelete.length; i += 400) {
    const batch = db.batch();

    docsToDelete.slice(i, i + 400).forEach((doc) => {
      batch.delete(doc.ref);
    });

    await batch.commit();
  }
}

// --------------------------------------------------
// SAVE STRATEGY STATE AND CLOSED TRADES
// --------------------------------------------------

async function saveStrategyState(state) {
  const {
    userId,
    strategyId,
    balance,
    openTrades,
    openTrade,
    closedTrades,
    closedTrade
  } = state;

  if (!userId || !strategyId) {
    throw new Error("userId and strategyId are required.");
  }

  const userRef = db.collection("userBots").doc(userId);

  const stateRef = userRef
    .collection("state")
    .doc(String(strategyId));

  // Support both the new openTrades array and old openTrade format.
  let validOpenTrades = [];

  if (Array.isArray(openTrades)) {
    validOpenTrades = openTrades;
  } else if (openTrade && typeof openTrade === "object") {
    validOpenTrades = [openTrade];
  }

  // Save every newly closed trade separately.
  let tradesToSave = Array.isArray(closedTrades)
    ? closedTrades
    : [];

  // Backward compatibility with older engine output.
  if (tradesToSave.length === 0 && closedTrade) {
    tradesToSave = [closedTrade];
  }

  const uniqueTrades = new Map();

  for (const trade of tradesToSave) {
    if (!trade || typeof trade !== "object") continue;

    const tradeId = getTradeDocumentId(trade, strategyId);

    uniqueTrades.set(tradeId, {
      ...trade,
      tradeId,
      strategyId: String(strategyId)
    });
  }

  const tradesRef = userRef.collection("trades");
  const trades = Array.from(uniqueTrades.entries());

  // Write closed trades in safe batch sizes.
  for (let i = 0; i < trades.length; i += 400) {
    const batch = db.batch();

    trades.slice(i, i + 400).forEach(([tradeId, trade]) => {
      batch.set(
        tradesRef.doc(tradeId),
        {
          ...trade,
          userId,
          savedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    });

    await batch.commit();
  }

  const latestClosedTrade =
    trades.length > 0
      ? trades[trades.length - 1][1]
      : closedTrade || null;

  // Save the latest balance and strategy state.
  const batch = db.batch();

  batch.set(
    userRef,
    {
      balance: Number(balance) || 0,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );

  batch.set(
    stateRef,
    {
      strategyId: String(strategyId),
      balance: Number(balance) || 0,

      // New multi-trade format.
      openTrades: validOpenTrades,

      // Legacy compatibility.
      openTrade: validOpenTrades[0] || null,

      // Latest closed trade for compatibility and display.
      closedTrade: latestClosedTrade,

      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );

  await batch.commit();

  // Keep only the latest 100 closed trades per user.
  if (trades.length > 0) {
    await trimClosedTrades(userRef);
  }
}

// --------------------------------------------------
// PROCESS BALANCE REQUESTS
// --------------------------------------------------

async function processBalanceRequests(userDocs) {
  for (const userDoc of userDocs) {
    const request = userDoc.data.balanceRequest;

    if (!request) continue;

    const userId = userDoc.id;
    const userRef = db.collection("userBots").doc(userId);

    const usedCount = Number(userDoc.data.balanceSetCount) || 0;
    const requestedAmount = Number(request.requestedAmount);

    let result;

    if (usedCount >= MAX_BALANCE_SET_COUNT) {
      result = {
        status: "rejected",
        reason: `Balance-set quota (${MAX_BALANCE_SET_COUNT}) already used.`,
        processedAt: Date.now()
      };
    } else if (
      !Number.isFinite(requestedAmount) ||
      requestedAmount < MIN_ALLOWED_BALANCE ||
      requestedAmount > MAX_ALLOWED_BALANCE
    ) {
      result = {
        status: "rejected",
        reason: `Amount must be between ${MIN_ALLOWED_BALANCE} and ${MAX_ALLOWED_BALANCE}.`,
        processedAt: Date.now()
      };
    } else {
      const newBalance = Number(requestedAmount.toFixed(2));
      const newCount = usedCount + 1;

      await userRef.set(
        {
          balance: newBalance,
          balanceSetCount: newCount
        },
        { merge: true }
      );

      userDoc.data.balance = newBalance;
      userDoc.data.balanceSetCount = newCount;

      result = {
        status: "approved",
        newBalance,
        remainingSets: MAX_BALANCE_SET_COUNT - newCount,
        processedAt: Date.now()
      };
    }

    await userRef.collection("state")
      .doc("balanceRequest")
      .set(result, { merge: true });

    await userRef.collection("config")
      .doc("balanceRequest")
      .delete();
  }
}

// --------------------------------------------------
// CACHE LIVE PRICES
// --------------------------------------------------

async function cacheLivePrices(prices) {
  await db.collection("goldBot").doc("livePrices").set(
    {
      prices,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  bootstrapNewUsers,
  fetchAllUserDocs,
  processBalanceRequests,
  saveStrategyState,
  cacheLivePrices
};
