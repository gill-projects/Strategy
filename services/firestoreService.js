// services/firestoreService.js
//
// Matches this data model:
//   userBots/{userId}                         -> { balance, balanceSetCount }
//   userBots/{userId}/config/{strategyId}     -> strategy settings (user-editable)
//   userBots/{userId}/state/{strategyId}      -> { openTrades: [...], firstEntryDone } (backend-only write)
//   userBots/{userId}/trades/{tradeId}        -> closed trade log      (backend-only write)
//   (a 3rd+ balance request is parked right on state/balanceRequest as
//   status "pending_admin" — the admin account decides it there directly)
//   goldBot/livePrices                        -> public cache of the latest fetched prices
//
// goldBot never stores anything user-specific — only prices — so its public
// read access in your rules stays safe.

const admin = require("firebase-admin");
const {
  MAX_BALANCE_SET_COUNT,
  MIN_ALLOWED_BALANCE,
  MAX_ALLOWED_BALANCE,
  ADMIN_EMAIL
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

// firestore.rules checks request.auth.token.admin == true (a custom
// claim), not the email directly — claims can't be spoofed by a client,
// unlike anything read from a document. This sets that claim on the one
// admin account the first time it's seen; nothing to do once it's set.
// (Can't do anything until that account has signed in at least once, so
// it exists in Firebase Auth.)
async function ensureAdminClaim() {
  if (!ADMIN_EMAIL) return;

  let userRecord;
  try {
    userRecord = await admin.auth().getUserByEmail(ADMIN_EMAIL);
  } catch (err) {
    if (err.code === "auth/user-not-found") return;
    throw err;
  }

  if (!userRecord.customClaims || userRecord.customClaims.admin !== true) {
    await admin.auth().setCustomUserClaims(userRecord.uid, {
      ...(userRecord.customClaims || {}),
      admin: true
    });
  }
}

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
        // Resolved from the email bootstrapNewUsers() stored on this doc —
        // the one account matching config/tokens.js ADMIN_EMAIL is exempt
        // from the active-strategies cap (userEngine.js) and the
        // auto-approved balance-request quota (processBalanceRequests
        // below). Everyone else keeps the normal limits.
        isAdmin: !!ADMIN_EMAIL && userData.email === ADMIN_EMAIL,
        strategies,
        strategyStates,
        balanceRequest
      }
    });
  }

  return userDocs;
}

// Persists one strategy's latest balance/open trades/firstEntryDone flag
// (plus cycleHigh and the daily-drop-halt bookkeeping — see
// engine/strategyEngine.js), and logs any trades that closed this tick (a
// strategy can close more than one at once, if maxOpenTrades > 1).
async function saveStrategyState({
  userId,
  strategyId,
  balance,
  openTrades,
  closedTrades,
  firstEntryDone,
  cycleHigh,
  dayKey,
  dayOpenPrice,
  blockedToday
}) {
  const userRef = db.collection("userBots").doc(userId);

  await userRef.set({ balance }, { merge: true });
  await userRef
    .collection("state")
    .doc(strategyId)
    .set(
      {
        openTrades: openTrades || [],
        firstEntryDone: firstEntryDone === true,
        cycleHigh: Number.isFinite(cycleHigh) ? cycleHigh : null,
        dayKey: dayKey || null,
        dayOpenPrice: Number.isFinite(dayOpenPrice) ? dayOpenPrice : null,
        blockedToday: blockedToday === true
      },
      { merge: true }
    );

  for (const trade of closedTrades || []) {
    await userRef.collection("trades").add(trade);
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
    const isAdmin = userDoc.data.isAdmin === true;
    const requestedAmount = Number(request.requestedAmount);

    let result;

    if (!isAdmin && usedCount >= MAX_BALANCE_SET_COUNT) {
      // The automatic quota is used up. Instead of rejecting outright,
      // park this as "pending_admin" right on state/balanceRequest — the
      // admin account (via its custom claim) can read and decide it
      // directly there, no separate collection needed. processAdminDecisions()
      // below picks up whatever the admin decides.
      result = {
        status: "pending_admin",
        requestedAmount,
        requestedAt: Date.now(),
        appliedAt: null,
        reason: `Automatic balance-set quota (${MAX_BALANCE_SET_COUNT}) already used — sent to an admin for approval.`,
        processedAt: Date.now()
      };
    } else if (
      !Number.isFinite(requestedAmount) ||
      requestedAmount < MIN_ALLOWED_BALANCE ||
      requestedAmount > MAX_ALLOWED_BALANCE
    ) {
      result = {
        status: "rejected",
        appliedAt: Date.now(),
        reason: `Amount must be between ${MIN_ALLOWED_BALANCE} and ${MAX_ALLOWED_BALANCE}.`,
        processedAt: Date.now()
      };
    } else {
      // Everyone else: each approved request SETS (resets) the demo balance
      // to the requested amount, same as before — that's what makes
      // "Reset balance" meaningful for a normal account.
      // Admin: each approved request ADDS the requested amount to whatever
      // balance they already have, instead of overwriting it — otherwise
      // the $100–$50,000 per-request cap below would also cap their total
      // balance forever, defeating the point of giving admin unlimited
      // requests in the first place.
      const currentBalance = Number(userDoc.data.balance) || 0;
      const newBalance = Number((isAdmin ? currentBalance + requestedAmount : requestedAmount).toFixed(2));
      const newCount = usedCount + 1;

      await userRef.set({ balance: newBalance, balanceSetCount: newCount }, { merge: true });

      // Keep in-memory copy current too, in case this tick's strategies run
      // right after this for the same user.
      userDoc.data.balance = newBalance;
      userDoc.data.balanceSetCount = newCount;

      result = {
        status: "approved",
        newBalance,
        appliedAt: Date.now(),
        remainingSets: MAX_BALANCE_SET_COUNT - newCount,
        processedAt: Date.now()
      };
    }

    await userRef.collection("state").doc("balanceRequest").set(result, { merge: true });
    await userRef.collection("config").doc("balanceRequest").delete();
  }
}

// Applies whatever decision the admin made directly on a
// state/{uid}/balanceRequest doc (the admin account, via its custom
// claim, is the only client allowed to write status there — see
// firestore.rules). This sweeps every user's balanceRequest doc for a
// decision that hasn't been applied yet, actually sets the balance for an
// approval (only the backend can write it), and marks it applied either
// way so it's never reprocessed.
async function processAdminDecisions() {
  const pendingDecisions = await db
    .collectionGroup("state")
    .where("status", "in", ["approved", "rejected"])
    .where("appliedAt", "==", null)
    .get();

  for (const stateDoc of pendingDecisions.docs) {
    if (stateDoc.id !== "balanceRequest") continue; // ignore unrelated per-strategy state docs

    const request = stateDoc.data();
    const userId = stateDoc.ref.parent.parent.id;
    const userRef = db.collection("userBots").doc(userId);

    if (request.status === "approved") {
      const newBalance = Number(Number(request.requestedAmount).toFixed(2));
      await userRef.set({ balance: newBalance }, { merge: true });
      await stateDoc.ref.set({ newBalance, appliedAt: Date.now() }, { merge: true });
    } else {
      await stateDoc.ref.set({ appliedAt: Date.now() }, { merge: true });
    }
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

module.exports = {
  bootstrapNewUsers,
  ensureAdminClaim,
  fetchAllUserDocs,
  saveStrategyState,
  processBalanceRequests,
  processAdminDecisions,
  cacheLivePrices
};
