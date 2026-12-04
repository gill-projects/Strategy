
// services/firestoreService.js

const admin = require("firebase-admin");
const {
  MAX_BALANCE_SET_COUNT,
  MIN_ALLOWED_BALANCE,
  MAX_ALLOWED_BALANCE
} = require("../config/tokens");

const ADMIN_EMAIL = "urduadab666@gmail.com";
const MAX_CLOSED_TRADES = 100;
const MAX_NOTIFICATIONS = 50;
const MAX_ACTIVITY_LOGS = 100;

if (!admin.apps.length) {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing.");
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(raw))
  });
}

const db = admin.firestore();
const FV = admin.firestore.FieldValue;

function toMillis(value) {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  if (value && typeof value.toDate === "function") return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

async function ensureAdminClaim() {
  try {
    const user = await admin.auth().getUserByEmail(ADMIN_EMAIL);
    const claims = user.customClaims || {};
    if (claims.admin !== true) {
      await admin.auth().setCustomUserClaims(user.uid, { ...claims, admin: true });
    }
  } catch (error) {
    if (error.code !== "auth/user-not-found") {
      console.error("Admin claim setup failed:", error.message);
    }
  }
}

async function bootstrapNewUsers() {
  await ensureAdminClaim();

  const existingIds = new Set(
    (await db.collection("userBots").listDocuments()).map((ref) => ref.id)
  );

  let pageToken;
  do {
    const page = await admin.auth().listUsers(1000, pageToken);
    for (const user of page.users) {
      if (!existingIds.has(user.uid)) {
        await db.collection("userBots").doc(user.uid).set({
          email: user.email || "",
          balance: 0,
          balanceSetCount: 0,
          createdAt: FV.serverTimestamp()
        });
      }
    }
    pageToken = page.pageToken;
  } while (pageToken);
}

async function fetchAllUserDocs() {
  const snapshot = await db.collection("userBots").get();
  const result = [];

  for (const userDoc of snapshot.docs) {
    const userId = userDoc.id;
    const userRef = db.collection("userBots").doc(userId);
    const [configs, states] = await Promise.all([
      userRef.collection("config").get(),
      userRef.collection("state").get()
    ]);

    const strategies = configs.docs
      .filter((doc) => doc.id !== "balanceRequest")
      .map((doc) => ({ ...doc.data(), id: doc.id }));

    const balanceRequestDoc = configs.docs.find((doc) => doc.id === "balanceRequest");
    const stateData = {};
    let balanceRequestDecision = null;

    for (const doc of states.docs) {
      stateData[doc.id] = doc.data();
      if (doc.id === "balanceRequest") balanceRequestDecision = doc.data();
    }

    result.push({
      id: userId,
      data: {
        ...(userDoc.data() || {}),
        strategies,
        strategyStates: stateData,
        balanceRequest: balanceRequestDoc ? balanceRequestDoc.data() : null,
        balanceRequestDecision
      }
    });
  }
  return result;
}

function getTradeDocumentId(trade, strategyId) {
  const id = trade.tradeId ||
    `${strategyId}_${trade.closedAt || Date.now()}_${trade.entryPrice || 0}`;
  return String(id).replace(/\//g, "_");
}

async function trimCollection(userRef, collectionName, limit, timeFields) {
  const ref = userRef.collection(collectionName);
  const snapshot = await ref.get();
  if (snapshot.size <= limit) return;

  const docs = snapshot.docs.sort((a, b) => {
    const aData = a.data();
    const bData = b.data();
    const aTime = toMillis(timeFields.map((key) => aData[key]).find(Boolean) || 0);
    const bTime = toMillis(timeFields.map((key) => bData[key]).find(Boolean) || 0);
    return bTime - aTime;
  });

  const remove = docs.slice(limit);
  for (let i = 0; i < remove.length; i += 400) {
    const batch = db.batch();
    remove.slice(i, i + 400).forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }
}

async function trimClosedTrades(userRef) {
  return trimCollection(userRef, "trades", MAX_CLOSED_TRADES,
    ["closedAt", "savedAt", "createdAt"]);
}

async function addNotification(userRef, data) {
  await userRef.collection("notifications").add({
    ...data,
    createdAt: FV.serverTimestamp()
  });
  await trimCollection(userRef, "notifications", MAX_NOTIFICATIONS,
    ["createdAt", "timestamp"]);
}

async function addActivityLog(userRef, data) {
  await userRef.collection("activityLogs").add({
    ...data,
    createdAt: FV.serverTimestamp()
  });
  await trimCollection(userRef, "activityLogs", MAX_ACTIVITY_LOGS,
    ["createdAt"]);
}

async function saveStrategyState(state) {
  const {
    userId, strategyId, balance, openTrades, openTrade, closedTrades, closedTrade
  } = state;

  if (!userId || !strategyId) {
    throw new Error("userId and strategyId are required.");
  }

  const userRef = db.collection("userBots").doc(userId);
  const stateRef = userRef.collection("state").doc(String(strategyId));
  let validOpenTrades = [];

  if (Array.isArray(openTrades)) validOpenTrades = openTrades;
  else if (openTrade && typeof openTrade === "object") validOpenTrades = [openTrade];

  let toSave = Array.isArray(closedTrades) ? closedTrades : [];
  if (!toSave.length && closedTrade) toSave = [closedTrade];

  const unique = new Map();
  for (const trade of toSave) {
    if (!trade || typeof trade !== "object") continue;
    const tradeId = getTradeDocumentId(trade, strategyId);
    unique.set(tradeId, { ...trade, tradeId, strategyId: String(strategyId) });
  }

  const tradesRef = userRef.collection("trades");
  const trades = [...unique.entries()];

  for (let i = 0; i < trades.length; i += 400) {
    const batch = db.batch();
    trades.slice(i, i + 400).forEach(([tradeId, trade]) => {
      batch.set(tradesRef.doc(tradeId), {
        ...trade,
        userId,
        savedAt: FV.serverTimestamp()
      }, { merge: true });
    });
    await batch.commit();
  }

  const latestClosedTrade = trades.length
    ? trades[trades.length - 1][1]
    : (closedTrade || null);

  const batch = db.batch();
  batch.set(userRef, {
    balance: Number(balance) || 0,
    updatedAt: FV.serverTimestamp()
  }, { merge: true });
  batch.set(stateRef, {
    strategyId: String(strategyId),
    balance: Number(balance) || 0,
    openTrades: validOpenTrades,
    openTrade: validOpenTrades[0] || null,
    closedTrade: latestClosedTrade,
    updatedAt: FV.serverTimestamp()
  }, { merge: true });
  await batch.commit();

  if (trades.length) await trimClosedTrades(userRef);
}

async function verifyAdmin(uid) {
  if (!uid) return false;
  try {
    const user = await admin.auth().getUser(uid);
    return user.email === ADMIN_EMAIL &&
      user.customClaims &&
      user.customClaims.admin === true;
  } catch (_) {
    return false;
  }
}

async function processAdminBalanceDecision(userDoc) {
  const decision = userDoc.data.balanceRequestDecision;
  if (!decision || decision.status !== "pending" ||
      !["approve", "reject"].includes(decision.adminDecision)) {
    return;
  }

  const userRef = db.collection("userBots").doc(userDoc.id);
  const requestRef = userRef.collection("state").doc("balanceRequest");

  if (!(await verifyAdmin(decision.adminDecisionBy))) {
    console.error(`Ignoring unauthorized Admin decision for ${userDoc.id}.`);
    await requestRef.set({
      adminDecision: FV.delete(),
      adminDecisionBy: FV.delete(),
      adminDecisionAt: FV.delete(),
      securityNote: "Unauthorized Admin decision ignored."
    }, { merge: true });
    return;
  }

  const amount = Number(decision.requestedAmount);

  if (decision.adminDecision === "reject") {
    const reason = decision.adminReason || "Rejected by Admin.";
    await requestRef.set({
      status: "rejected",
      reason,
      processedAt: Date.now()
    }, { merge: true });

    await addNotification(userRef, {
      type: "balance_request",
      title: "Balance request rejected",
      message: reason,
      status: "rejected"
    });
    await addActivityLog(userRef, {
      type: "balance_request_rejected",
      message: "Balance request rejected by Admin.",
      amount: Number.isFinite(amount) ? amount : null
    });
    return;
  }

  if (!Number.isFinite(amount) ||
      amount < MIN_ALLOWED_BALANCE ||
      amount > MAX_ALLOWED_BALANCE) {
    const reason = `Amount must be between ${MIN_ALLOWED_BALANCE} and ${MAX_ALLOWED_BALANCE}.`;
    await requestRef.set({
      status: "rejected",
      reason,
      processedAt: Date.now()
    }, { merge: true });
    await addNotification(userRef, {
      type: "balance_request",
      title: "Balance request rejected",
      message: reason,
      status: "rejected"
    });
    return;
  }

  const newBalance = Number(amount.toFixed(2));
  const userSnapshot = await userRef.get();
  const newCount = (Number(userSnapshot.data()?.balanceSetCount) || 0) + 1;

  await db.runTransaction(async (transaction) => {
    transaction.set(userRef, {
      balance: newBalance,
      balanceSetCount: newCount,
      updatedAt: FV.serverTimestamp()
    }, { merge: true });
    transaction.set(requestRef, {
      status: "approved",
      newBalance,
      balanceSetCount: newCount,
      processedAt: Date.now()
    }, { merge: true });
  });

  await addNotification(userRef, {
    type: "balance_request",
    title: "Balance request approved",
    message: `Your balance request was approved. New balance: ${newBalance}.`,
    status: "approved",
    amount: newBalance
  });
  await addActivityLog(userRef, {
    type: "balance_request_approved",
    message: "Balance request approved by Admin.",
    amount: newBalance
  });
}

async function processBalanceRequests(userDocs) {
  for (const userDoc of userDocs) {
    const userId = userDoc.id;
    const userRef = db.collection("userBots").doc(userId);

    await processAdminBalanceDecision(userDoc);

    const request = userDoc.data.balanceRequest;
    if (!request) continue;

    const requestRef = userRef.collection("config").doc("balanceRequest");
    const resultRef = userRef.collection("state").doc("balanceRequest");
    const usedCount = Number(userDoc.data.balanceSetCount) || 0;
    const amount = Number(request.requestedAmount);

    if (!Number.isFinite(amount) ||
        amount < MIN_ALLOWED_BALANCE ||
        amount > MAX_ALLOWED_BALANCE) {
      const reason = `Amount must be between ${MIN_ALLOWED_BALANCE} and ${MAX_ALLOWED_BALANCE}.`;
      await resultRef.set({
        status: "rejected",
        requestedAmount: Number.isFinite(amount) ? amount : null,
        reason,
        processedAt: Date.now()
      }, { merge: true });
      await requestRef.delete();
      await addNotification(userRef, {
        type: "balance_request",
        title: "Balance request rejected",
        message: reason,
        status: "rejected"
      });
      await addActivityLog(userRef, {
        type: "balance_request_rejected",
        message: "Balance request rejected because the amount was invalid.",
        amount: Number.isFinite(amount) ? amount : null
      });
      continue;
    }

    if (usedCount >= MAX_BALANCE_SET_COUNT) {
      await resultRef.set({
        status: "pending",
        requestedAmount: Number(amount.toFixed(2)),
        requestedAt: request.requestedAt || Date.now(),
        submittedAt: Date.now(),
        adminDecision: FV.delete(),
        adminDecisionBy: FV.delete(),
        adminDecisionAt: FV.delete(),
        reason: "Waiting for Admin approval."
      }, { merge: true });
      await requestRef.delete();

      await addNotification(userRef, {
        type: "balance_request",
        title: "Balance request pending",
        message: "Your balance request is waiting for Admin approval.",
        status: "pending",
        amount: Number(amount.toFixed(2))
      });
      await addActivityLog(userRef, {
        type: "balance_request_pending",
        message: "Balance request submitted for Admin approval.",
        amount: Number(amount.toFixed(2))
      });
      continue;
    }

    const newBalance = Number(amount.toFixed(2));
    const newCount = usedCount + 1;

    await db.runTransaction(async (transaction) => {
      transaction.set(userRef, {
        balance: newBalance,
        balanceSetCount: newCount,
        updatedAt: FV.serverTimestamp()
      }, { merge: true });
      transaction.set(resultRef, {
        status: "approved",
        newBalance,
        remainingAutomaticSets: Math.max(0, MAX_BALANCE_SET_COUNT - newCount),
        processedAt: Date.now()
      }, { merge: true });
      transaction.delete(requestRef);
    });

    await addNotification(userRef, {
      type: "balance_request",
      title: "Balance request approved",
      message: `Your balance request was approved. New balance: ${newBalance}.`,
      status: "approved",
      amount: newBalance
    });
    await addActivityLog(userRef, {
      type: "balance_request_approved",
      message: "Balance request automatically approved.",
      amount: newBalance
    });
  }
}

async function cacheLivePrices(prices) {
  await db.collection("goldBot").doc("livePrices").set({
    prices,
    updatedAt: FV.serverTimestamp()
  }, { merge: true });
}

module.exports = {
  bootstrapNewUsers,
  fetchAllUserDocs,
  processBalanceRequests,
  saveStrategyState,
  cacheLivePrices
};
