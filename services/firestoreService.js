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

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      // GitHub Secrets store the key as one line, so real newlines become
      // the two characters "\" + "n" — this turns them back into real
      // newlines, which the private key needs to parse correctly.
      privateKey: (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n")
    })
  });
}

const db = admin.firestore();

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

    const strategies = configSnapshot.docs.map((doc) => ({
      id: doc.id,
      ...doc.data()
    }));

    const strategyStates = {};
    stateSnapshot.docs.forEach((doc) => {
      strategyStates[doc.id] = doc.data();
    });

    userDocs.push({
      id: userId,
      data: {
        balance: userData.balance,
        strategies,
        strategyStates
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

module.exports = { fetchAllUserDocs, saveStrategyState, cacheLivePrices };
