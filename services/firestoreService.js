// services/firestoreService.js
//
// Matches this data model (matches your security rules):
//   userBots/{userId}                         -> { balance }
//   userBots/{userId}/config/{strategyId}     -> strategy settings (user-editable)
//   userBots/{userId}/state/{strategyId}      -> { openTrade }      (backend-only write)
//   userBots/{userId}/trades/{tradeId}        -> closed trade log  (backend-only write)
//   goldBot/livePrices                        -> public cache of the latest fetched prices
//
// goldBot never stores anything user-specific — only prices — so its public
// read access in your rules stays safe.

const admin = require("firebase-admin");
const {
  MAX_BALANCE_SET_COUNT,
  MIN_ALLOWED_BALANCE,
  MAX_ALLOWED_BALANCE
} = require("../config/tokens");

if (!admin.apps.length) {
  // The whole service account JSON file goes into one secret
  // (FIREBASE_SERVICE_ACCOUNT_JSON), pasted exactly as downloaded from
  // Firebase. This avoids manually splitting it into three separate
  // fields, which is easy to get wrong (missing characters, broken
  // private key formatting, etc).
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

// The frontend can never create userBots/{uid} itself (the rules block all
// client writes to that doc, on purpose). So the backend creates a default
// record for any signed-up Firebase Auth user who doesn't have one yet.
async function bootstrapNewUsers() {
  const existingIds = new Set((await db.collection("userBots").listDocuments()).map((ref) => ref.id));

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

// Reads every user's top-level balance plus their config and state
// subcollections, and reshapes them into the { id, data: { balance,
// strategies, strategyStates } } shape that engine/userEngine.js expects.
async function fetchAllUserDocs() {
  const userBotsSnapshot = await db.collection("userBots").get();
  const userDocs = [];

  for (const userBotDoc of userBotsSnapshot.docs) {
    const userId = userBotDoc.id;
    const userData = userBotDoc.data() || {};

    const [configSnapshot, stateSnapshot] = await Promise.all([
      db.collection("userBots").doc(userId).collection("config").get(),
      db.collection("userBots").doc(userId).collection("state").get()
    ]);

    // "balanceRequest" is a reserved config-doc id: the user writes a
    // desired demo balance there (their config subcollection is
    // user-writable), and processBalanceRequests() below actually applies
    // it after checking the quota/limits. It's never treated as a strategy.
    const strategies = configSnapshot.docs
      .filter((doc) => doc.id !== "balanceRequest")
      .map((doc) => ({ id: doc.id, ...doc.data() }));

    const balanceRequestDoc = configSnapshot.docs.find((doc) => doc.id === "balanceRequest");
    const balanceRequest = balanceRequestDoc ? balanceRequestDoc.data() : null;

    const strategyStates = {};
    stateSnapshot.docs.forEach((doc) => {
      strategyStates[doc.id] = doc.data();
    });

    userDocs.push({
      id: userId,
      data: {
        balance: userData.balance,
        balanceSetCount: userData.balanceSetCount,
        strategies,
        strategyStates,
        balanceRequest
      }
    });
  }

  return userDocs;
}

// Persists one strategy's latest balance/open trade, and logs any closed trade.
async function saveStrategyState({ userId, strategyId, balance, openTrade, closedTrade }) {
  const userRef = db.collection("userBots").doc(userId);

  await userRef.set({ balance }, { merge: true });
  await userRef.collection("state").doc(strategyId).set({ openTrade }, { merge: true });

  if (closedTrade) {
    await userRef.collection("trades").add(closedTrade);
  }
}

// Checks every user's pending balance request (written by the frontend to
// config/balanceRequest, which users are allowed to write) and either
// applies it (updating balance + balanceSetCount on the user's top-level
// doc, which only the backend can write) or rejects it — enforcing the
// quota and min/max limits server-side, since the frontend's own checks
// can always be bypassed. The outcome is written to state/balanceRequest
// (user-readable, backend-only-writable) so the frontend can show it.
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

      await userRef.set({ balance: newBalance, balanceSetCount: newCount }, { merge: true });

      // Keep in-memory copy current too, in case this tick's strategies run
      // right after this for the same user.
      userDoc.data.balance = newBalance;
      userDoc.data.balanceSetCount = newCount;

      result = { status: "approved", newBalance, remainingSets: MAX_BALANCE_SET_COUNT - newCount, processedAt: Date.now() };
    }

    await userRef.collection("state").doc("balanceRequest").set(result, { merge: true });
    await userRef.collection("config").doc("balanceRequest").delete();
  }
}

// Caches the latest fetched prices somewhere public, so a future app/website
// can show live prices without needing to log in.
async function cacheLivePrices(prices) {
  await db.collection("goldBot").doc("livePrices").set(
    {
      prices,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
}

module.exports = { bootstrapNewUsers, fetchAllUserDocs, processBalanceRequests, saveStrategyState, cacheLivePrices };
