import express from "express";
import cors from "cors";
import crypto from "crypto";
import pg from "pg";

const app = express();
app.use(cors());
app.use(express.json());

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

const BOT_TOKEN = process.env.BOT_TOKEN || "";
const ADMIN_IDS = new Set(
  String(process.env.ADMIN_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

const STAKE_PER_CARTELLA = 10;
const MAX_CARTELLAS_PER_ROUND = 3;
const MIN_DEPOSIT_ETB = 50;
const MIN_DEPOSIT_FOR_WITHDRAW = 50;
const MIN_WITHDRAW_ETB = 50;
const MAX_CALLS = 30;
const BUY_SECONDS = 45;
const CALL_INTERVAL_MS = 3000;

const DEFAULT_ACCOUNTS = {
  "TeleBirr": { owner: "Tarik Bingo", account: "0919030679" },
  "CBE Birr": { owner: "Tarik Bingo", account: "1000000000000" },
  "M-PESA": { owner: "Tarik Bingo", account: "0700000000" },
};

const BINGO_COLS = [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75]];
const BINGO_LINES = [
  [0, 1, 2, 3, 4], [5, 6, 7, 8, 9], [10, 11, 12, 13, 14], [15, 16, 17, 18, 19], [20, 21, 22, 23, 24],
  [0, 5, 10, 15, 20], [1, 6, 11, 16, 21], [2, 7, 12, 17, 22], [3, 8, 13, 18, 23], [4, 9, 14, 19, 24],
  [0, 6, 12, 18, 24], [4, 8, 12, 16, 20],
];

async function sendTelegramMessage(chatId, text) {
  if (!BOT_TOKEN || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: String(chatId), text }),
    });
  } catch (e) {
    console.error("Telegram sendMessage error:", e);
  }
}

let roundState = {
  roundId: 1,
  phase: "buying",
  secondsLeft: BUY_SECONDS,
  calledBalls: [],
  availableBalls: [],
  lastCallAt: 0,
  winnerClaimed: null,
  locked: new Map(),
};

function makeShuffledBalls() {
  const arr = [];
  for (let n = 1; n <= 75; n++) {
    let letter = "O";
    if (n <= 15) letter = "B";
    else if (n <= 30) letter = "I";
    else if (n <= 45) letter = "N";
    else if (n <= 60) letter = "G";
    arr.push({ n, label: `${letter}-${n}` });
  }
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function makeCard(seed) {
  let s = (Number(seed) * 9301 + 49297) % 233280;
  const rand = () => (s = (s * 9301 + 49297) % 233280) / 233280;
  const g = Array(25).fill(0);
  for (let c = 0; c < 5; c++) {
    const [min, max] = BINGO_COLS[c];
    const set = new Set();
    while (set.size < 5) set.add(Math.floor(rand() * (max - min + 1)) + min);
    const colArr = [...set];
    for (let r = 0; r < 5; r++) g[r * 5 + c] = colArr[r];
  }
  g[12] = "FREE";
  return g;
}

function startNewRound(nextId) {
  roundState = {
    roundId: nextId,
    phase: "buying",
    secondsLeft: BUY_SECONDS,
    calledBalls: [],
    availableBalls: makeShuffledBalls(),
    lastCallAt: 0,
    winnerClaimed: null,
    locked: new Map(),
  };
}

startNewRound(1);

setInterval(() => {
  if (roundState.phase === "buying") {
    roundState.secondsLeft -= 1;
    if (roundState.secondsLeft <= 0) {
      roundState.secondsLeft = 0;
      roundState.phase = "live";
      roundState.lastCallAt = Date.now() - CALL_INTERVAL_MS;
    }
  } else if (roundState.phase === "live") {
    if (!roundState.winnerClaimed && roundState.calledBalls.length < MAX_CALLS) {
      if (Date.now() - roundState.lastCallAt >= CALL_INTERVAL_MS) {
        roundState.lastCallAt = Date.now();
        const ball = roundState.availableBalls.pop();
        if (ball) roundState.calledBalls.push(ball);
      }
    }
    if (roundState.winnerClaimed || roundState.calledBalls.length >= MAX_CALLS) {
      roundState.phase = "ended";
    }
  }
}, 1000);

function verifyInitData(initData) {
  if (!initData || !BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const computed = crypto.createHmac("sha256", secret).update(checkString).digest("hex");
  if (computed !== hash) return null;
  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

const tableCreatedAtType = new Map();

async function getCreatedAtDataType(tableName) {
  if (tableCreatedAtType.has(tableName)) return tableCreatedAtType.get(tableName);
  const r = await pool.query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'created_at'`,
    [tableName]
  );
  const dt = r.rows[0]?.data_type || "timestamp with time zone";
  tableCreatedAtType.set(tableName, dt);
  return dt;
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT,
      balance_etb NUMERIC(12,2) NOT NULL DEFAULT 0,
      bonus_balance_etb NUMERIC(12,2) NOT NULL DEFAULT 0,
      total_deposited_etb NUMERIC(12,2) NOT NULL DEFAULT 0,
      joined_channel BOOLEAN NOT NULL DEFAULT TRUE,
      bonus_claimed BOOLEAN NOT NULL DEFAULT FALSE,
      referral_count INT NOT NULL DEFAULT 0,
      referral_earned_etb NUMERIC(12,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS balance_etb NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance_etb NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS total_deposited_etb NUMERIC(12,2) NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS joined_channel BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_claimed BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_count INT NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_earned_etb NUMERIC(12,2) NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS deposits (
      id SERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      amount_etb NUMERIC(12,2) NOT NULL,
      ref TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE deposits ADD COLUMN IF NOT EXISTS user_id TEXT;
    ALTER TABLE deposits ADD COLUMN IF NOT EXISTS amount_etb NUMERIC(12,2);
    ALTER TABLE deposits ADD COLUMN IF NOT EXISTS ref TEXT;
    ALTER TABLE deposits ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending';

    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      amount_etb NUMERIC(12,2) NOT NULL,
      provider TEXT NOT NULL,
      full_name TEXT NOT NULL,
      account TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS payment_accounts (
      provider TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      account TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS promo_redemptions (
      user_id TEXT NOT NULL,
      code TEXT NOT NULL,
      reward_etb NUMERIC(12,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, code)
    );
  `);

  for (const tbl of ["users", "deposits", "withdrawals"]) {
    const dt = await getCreatedAtDataType(tbl);
    if (dt === "bigint") {
      await pool.query(`ALTER TABLE ${tbl} ALTER COLUMN created_at SET DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint`);
    } else {
      await pool.query(`ALTER TABLE ${tbl} ALTER COLUMN created_at SET DEFAULT NOW()`);
    }
  }

  for (const [provider, val] of Object.entries(DEFAULT_ACCOUNTS)) {
    await pool.query(
      `INSERT INTO payment_accounts (provider, owner, account)
       VALUES ($1, $2, $3)
       ON CONFLICT (provider) DO NOTHING`,
      [provider, val.owner, val.account]
    );
  }
}

initDb().catch((e) => console.error("DB init error:", e));

async function ensureUser(tgUser) {
  const userId = String(tgUser.id);
  const username = tgUser.username || "";
  const dt = await getCreatedAtDataType("users");
  if (dt === "bigint") {
    await pool.query(
      `INSERT INTO users (id, username, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username`,
      [userId, username, Date.now()]
    );
  } else {
    await pool.query(
      `INSERT INTO users (id, username) VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username`,
      [userId, username]
    );
  }
  const res = await pool.query("SELECT * FROM users WHERE id = $1", [userId]);
  return res.rows[0];
}

async function getApprovedDepositsTotal(client, userId) {
  const depSumRes = await client.query(
    `SELECT COALESCE(SUM(amount_etb), 0) AS total_dep
     FROM deposits WHERE user_id = $1 AND status = 'approved'`,
    [userId]
  );
  return Number(depSumRes.rows[0]?.total_dep || 0);
}

app.get("/", (_req, res) => res.json({ ok: true, service: "tarik-bingo-backend" }));

app.post("/api/session", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser?.id) return res.status(401).json({ error: "Invalid Telegram initData" });

  try {
    const user = await ensureUser(tgUser);
    const userId = String(tgUser.id);
    const approvedFromTable = await getApprovedDepositsTotal(pool, userId);
    const totalDepositedEtb = Math.max(Number(user.total_deposited_etb || 0), approvedFromTable);

    const lockedArr = [];
    const ownedArr = [];
    for (const [cardId, ownerId] of roundState.locked.entries()) {
      lockedArr.push({ cardId, userId: ownerId });
      if (String(ownerId) === userId) ownedArr.push(cardId);
    }

    return res.json({
      roundId: roundState.roundId,
      isAdmin: ADMIN_IDS.has(userId),
      user: {
        id: userId,
        balanceEtb: Number(user.balance_etb || 0),
        bonusBalanceEtb: Number(user.bonus_balance_etb || 0),
        totalDepositedEtb,
        joinedChannel: Boolean(user.joined_channel),
        bonusClaimed: Boolean(user.bonus_claimed),
        referralCount: Number(user.referral_count || 0),
        referralEarnedEtb: Number(user.referral_earned_etb || 0),
        referralLink: `https://t.me/TarikBingo_bot?start=ref_${userId}`,
        owned: ownedArr,
      },
      locked: lockedArr,
    });
  } catch (e) {
    console.error("session error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  }
});

app.get("/api/round-state", (_req, res) => {
  const soldCount = roundState.locked.size;
  const derash = Math.round(soldCount * STAKE_PER_CARTELLA * 0.8);
  return res.json({
    roundId: roundState.roundId,
    phase: roundState.phase,
    secondsLeft: roundState.secondsLeft,
    soldCount,
    derash,
    calledBalls: roundState.calledBalls,
    winnerClaimed: roundState.winnerClaimed,
  });
});

app.post("/api/buy-cartella", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser?.id) return res.status(401).json({ error: "Invalid Telegram initData" });
  const userId = String(tgUser.id);
  const cardId = Number(req.body?.cardId);

  if (!Number.isInteger(cardId) || cardId < 1 || cardId > 400) {
    return res.status(400).json({ error: "Invalid cartella number." });
  }
  if (roundState.phase !== "buying" || roundState.secondsLeft <= 0) {
    return res.status(400).json({ error: "Buying closed for this round." });
  }
  if (roundState.locked.has(cardId)) {
    return res.status(400).json({ error: `Cartella #${cardId} already taken.` });
  }

  let userOwnedCount = 0;
  for (const ownerId of roundState.locked.values()) {
    if (String(ownerId) === userId) userOwnedCount += 1;
  }
  if (userOwnedCount >= MAX_CARTELLAS_PER_ROUND) {
    return res.status(400).json({ error: `Max ${MAX_CARTELLAS_PER_ROUND} cartellas per round.` });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const uRes = await client.query("SELECT * FROM users WHERE id = $1 FOR UPDATE", [userId]);
    const user = uRes.rows[0];
    if (!user || Number(user.balance_etb) < STAKE_PER_CARTELLA) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Insufficient balance." });
    }

    const newBal = Number(user.balance_etb) - STAKE_PER_CARTELLA;
    const bonusBal = Number(user.bonus_balance_etb || 0);
    const newBonus = Math.max(0, bonusBal - STAKE_PER_CARTELLA);

    await client.query(
      "UPDATE users SET balance_etb = $1, bonus_balance_etb = $2 WHERE id = $3",
      [newBal, newBonus, userId]
    );
    await client.query("COMMIT");

    roundState.locked.set(cardId, userId);
    const owned = [];
    for (const [cid, oid] of roundState.locked.entries()) {
      if (String(oid) === userId) owned.push(cid);
    }
    return res.json({ ok: true, balanceEtb: newBal, bonusBalanceEtb: newBonus, owned });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("buy-cartella error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  } finally {
    client.release();
  }
});

app.post("/api/claim-bingo", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser?.id) return res.status(401).json({ error: "Invalid Telegram initData" });
  const userId = String(tgUser.id);
  const cardId = Number(req.body?.cardId);

  if (roundState.winnerClaimed) {
    return res.status(400).json({ error: "Winner already claimed this round." });
  }
  if (String(roundState.locked.get(cardId)) !== userId) {
    return res.status(400).json({ error: "You do not own this cartella." });
  }

  const calledSet = new Set(roundState.calledBalls.map((b) => Number(b.n)));
  const card = makeCard(cardId);
  const hasLine = BINGO_LINES.some((line) =>
    line.every((idx) => idx === 12 || calledSet.has(Number(card[idx])))
  );
  if (!hasLine) {
    return res.status(400).json({ error: "No valid BINGO line yet." });
  }

  const soldCount = roundState.locked.size;
  const payout = Math.round(soldCount * STAKE_PER_CARTELLA * 0.8);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const uRes = await client.query(
      `UPDATE users SET balance_etb = COALESCE(balance_etb, 0) + $1
       WHERE id = $2 RETURNING balance_etb`,
      [payout, userId]
    );
    await client.query("COMMIT");

    roundState.winnerClaimed = { roundId: roundState.roundId, cardId, userId, payout };
    roundState.phase = "ended";

    return res.json({ ok: true, payout, balanceEtb: Number(uRes.rows[0]?.balance_etb || 0) });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("claim-bingo error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  } finally {
    client.release();
  }
});

app.post("/api/next-round", (_req, res) => {
  if (roundState.phase === "ended") startNewRound(roundState.roundId + 1);
  return res.json({ ok: true, roundId: roundState.roundId });
});

app.get("/api/payment-accounts", async (_req, res) => {
  try {
    const r = await pool.query("SELECT provider, owner, account FROM payment_accounts");
    const accounts = {};
    for (const row of r.rows) accounts[row.provider] = { owner: row.owner, account: row.account };
    return res.json({ ok: true, accounts });
  } catch {
    return res.json({ ok: true, accounts: DEFAULT_ACCOUNTS });
  }
});

app.post("/api/admin/payment-accounts", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser?.id || !ADMIN_IDS.has(String(tgUser.id))) return res.status(403).json({ error: "Admin only" });
  const accounts = req.body?.accounts || {};
  try {
    for (const p of ["TeleBirr", "CBE Birr", "M-PESA"]) {
      if (accounts[p]) {
        await pool.query(
          `INSERT INTO payment_accounts (provider, owner, account)
           VALUES ($1, $2, $3)
           ON CONFLICT (provider) DO UPDATE SET owner = EXCLUDED.owner, account = EXCLUDED.account`,
          [p, String(accounts[p].owner || "Tarik Bingo"), String(accounts[p].account || "")]
        );
      }
    }
    return res.json({ ok: true });
  } catch (e) {
    console.error("admin/payment-accounts error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  }
});

app.post("/api/deposit-request", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser?.id) return res.status(401).json({ error: "Invalid Telegram initData" });
  const userId = String(tgUser.id);
  const amountEtb = Number(req.body?.amountEtb || 0);
  const ref = String(req.body?.ref || "").slice(0, 120);

  if (!Number.isFinite(amountEtb) || amountEtb < MIN_DEPOSIT_ETB) {
    return res.status(400).json({ error: `Minimum deposit is ${MIN_DEPOSIT_ETB} ETB.` });
  }

  try {
    await ensureUser(tgUser);
    const dt = await getCreatedAtDataType("deposits");
    const dRes = dt === "bigint"
      ? await pool.query(
          `INSERT INTO deposits (user_id, amount_etb, ref, status, created_at)
           VALUES ($1, $2, $3, 'pending', $4) RETURNING *`,
          [userId, amountEtb, ref, Date.now()]
        )
      : await pool.query(
          `INSERT INTO deposits (user_id, amount_etb, ref, status, created_at)
           VALUES ($1, $2, $3, 'pending', NOW()) RETURNING *`,
          [userId, amountEtb, ref]
        );

    const dep = dRes.rows[0];
    for (const adminId of ADMIN_IDS) {
      await sendTelegramMessage(
        adminId,
        `📥 New Deposit #${dep.id}\nUser: ${userId}\nAmount: ${amountEtb} ETB\nRef/SMS: ${ref || "N/A"}`
      );
    }
    await sendTelegramMessage(
      userId,
      `⏳ Your deposit #${dep.id} (${amountEtb} ETB) is pending admin approval.`
    );

    return res.json({ ok: true, deposit: dep });
  } catch (e) {
    console.error("deposit-request error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  }
});

app.get("/api/admin/deposits", async (req, res) => {
  const initData = req.headers["x-init-data"] || "";
  const tgUser = verifyInitData(String(initData));
  if (!tgUser?.id || !ADMIN_IDS.has(String(tgUser.id))) return res.status(403).json({ error: "Admin only" });
  try {
    const r = await pool.query("SELECT * FROM deposits ORDER BY id DESC LIMIT 100");
    const deposits = r.rows.map((d) => ({
      id: d.id,
      userId: d.user_id,
      amountEtb: Number(d.amount_etb),
      ref: d.ref,
      status: d.status,
    }));
    return res.json({ ok: true, deposits });
  } catch (e) {
    console.error("admin/deposits error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  }
});

app.post("/api/admin/deposits/:id/resolve", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser?.id || !ADMIN_IDS.has(String(tgUser.id))) return res.status(403).json({ error: "Admin only" });
  const depId = Number(req.params.id);
  const action = req.body?.action;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const dRes = await client.query("SELECT * FROM deposits WHERE id = $1 FOR UPDATE", [depId]);
    const dep = dRes.rows[0];
    if (!dep) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Deposit not found" }); }
    if (dep.status !== "pending") { await client.query("ROLLBACK"); return res.status(400).json({ error: "Already resolved" }); }

    let newBal = null;
    if (action === "approve") {
      const amt = Number(dep.amount_etb);
      await client.query("UPDATE deposits SET status = 'approved' WHERE id = $1", [depId]);
      const uRes = await client.query(
        `UPDATE users
         SET balance_etb = COALESCE(balance_etb, 0) + $1,
             total_deposited_etb = COALESCE(total_deposited_etb, 0) + $1
         WHERE id = $2 RETURNING balance_etb`,
        [amt, String(dep.user_id)]
      );
      newBal = Number(uRes.rows[0]?.balance_etb || 0);
    } else if (action === "reject") {
      await client.query("UPDATE deposits SET status = 'rejected' WHERE id = $1", [depId]);
    } else {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Invalid action" });
    }

    await client.query("COMMIT");

    if (action === "approve") {
      await sendTelegramMessage(
        dep.user_id,
        `✅ Your deposit #${depId} (${Number(dep.amount_etb)} ETB) has been approved! New balance: ${newBal} ETB.`
      );
    } else {
      await sendTelegramMessage(
        dep.user_id,
        `❌ Your deposit #${depId} (${Number(dep.amount_etb)} ETB) was rejected.`
      );
    }

    return res.json({ ok: true, status: action === "approve" ? "approved" : "rejected" });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("admin/deposits resolve error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  } finally {
    client.release();
  }
});

app.post("/api/withdraw-request", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser?.id) return res.status(401).json({ error: "Invalid Telegram initData" });
  const userId = String(tgUser.id);

  const amountEtb = Number(req.body?.amountEtb || 0);
  const provider = String(req.body?.provider || "").trim();
  const fullName = String(req.body?.fullName || "").trim();
  const account = String(req.body?.account || "").trim();

  if (!Number.isFinite(amountEtb) || amountEtb < MIN_WITHDRAW_ETB) {
    return res.status(400).json({ error: `Minimum withdrawal is ${MIN_WITHDRAW_ETB} ETB.` });
  }
  if (!provider || !fullName || !account) return res.status(400).json({ error: "Missing withdrawal details." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const uRes = await client.query("SELECT * FROM users WHERE id = $1 FOR UPDATE", [userId]);
    const user = uRes.rows[0];
    if (!user) { await client.query("ROLLBACK"); return res.status(404).json({ error: "User not found" }); }

    const approvedFromTable = await getApprovedDepositsTotal(client, userId);
    const totalDepositedEtb = Math.max(Number(user.total_deposited_etb || 0), approvedFromTable);

    if (totalDepositedEtb < MIN_DEPOSIT_FOR_WITHDRAW) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: `First deposit required (min ${MIN_DEPOSIT_FOR_WITHDRAW} ETB) before withdrawing.`,
      });
    }

    const balanceEtb = Number(user.balance_etb || 0);
    const bonusEtb = Math.max(0, Math.min(Number(user.bonus_balance_etb || 0), balanceEtb));
    const mainBalanceEtb = Math.max(0, balanceEtb - bonusEtb);

    if (amountEtb > mainBalanceEtb) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: `Insufficient Main Balance (${mainBalanceEtb.toFixed(2)} ETB). Bonus balance cannot be withdrawn.`,
      });
    }

    const newBalance = balanceEtb - amountEtb;
    await client.query("UPDATE users SET balance_etb = $1 WHERE id = $2", [newBalance, userId]);

    const dt = await getCreatedAtDataType("withdrawals");
    const wRes = dt === "bigint"
      ? await client.query(
          `INSERT INTO withdrawals (user_id, amount_etb, provider, full_name, account, status, created_at)
           VALUES ($1, $2, $3, $4, $5, 'pending', $6) RETURNING *`,
          [userId, amountEtb, provider, fullName, account, Date.now()]
        )
      : await client.query(
          `INSERT INTO withdrawals (user_id, amount_etb, provider, full_name, account, status, created_at)
           VALUES ($1, $2, $3, $4, $5, 'pending', NOW()) RETURNING *`,
          [userId, amountEtb, provider, fullName, account]
        );

    await client.query("COMMIT");

    const wd = wRes.rows[0];
    for (const adminId of ADMIN_IDS) {
      await sendTelegramMessage(
        adminId,
        `💸 New Withdrawal #${wd.id}\nUser: ${userId}\nAmount: ${amountEtb} ETB\n${provider} • ${fullName} • ${account}`
      );
    }
    await sendTelegramMessage(
      userId,
      `⏳ Your withdrawal #${wd.id} (${amountEtb} ETB via ${provider}) is pending admin approval.`
    );

    return res.json({ ok: true, balanceEtb: newBalance, withdrawal: wd });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("withdraw-request error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  } finally {
    client.release();
  }
});

app.get("/api/admin/withdrawals", async (req, res) => {
  const initData = req.headers["x-init-data"] || "";
  const tgUser = verifyInitData(String(initData));
  if (!tgUser?.id || !ADMIN_IDS.has(String(tgUser.id))) {
    return res.status(403).json({ error: "Admin only" });
  }
  try {
    const r = await pool.query("SELECT * FROM withdrawals ORDER BY id DESC LIMIT 100");
    const withdrawals = r.rows.map((w) => ({
      id: w.id,
      userId: w.user_id,
      amountEtb: Number(w.amount_etb),
      provider: w.provider,
      fullName: w.full_name,
      account: w.account,
      status: w.status,
    }));
    return res.json({ ok: true, withdrawals });
  } catch (e) {
    console.error("admin/withdrawals error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  }
});

app.post("/api/admin/withdrawals/:id/resolve", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser?.id || !ADMIN_IDS.has(String(tgUser.id))) {
    return res.status(403).json({ error: "Admin only" });
  }
  const wdId = Number(req.params.id);
  const action = req.body?.action;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const wRes = await client.query("SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE", [wdId]);
    const wd = wRes.rows[0];
    if (!wd) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Withdrawal not found" });
    }
    if (wd.status !== "pending") {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Already resolved" });
    }

    let refundedBal = null;
    if (action === "approve") {
      await client.query("UPDATE withdrawals SET status = 'approved' WHERE id = $1", [wdId]);
    } else if (action === "reject") {
      const amt = Number(wd.amount_etb);
      await client.query("UPDATE withdrawals SET status = 'rejected' WHERE id = $1", [wdId]);
      const uRes = await client.query(
        "UPDATE users SET balance_etb = COALESCE(balance_etb, 0) + $1 WHERE id = $2 RETURNING balance_etb",
        [amt, String(wd.user_id)]
      );
      refundedBal = Number(uRes.rows[0]?.balance_etb || 0);
    } else {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Invalid action" });
    }

    await client.query("COMMIT");

    if (action === "approve") {
      await sendTelegramMessage(
        wd.user_id,
        `✅ Your withdrawal #${wdId} (${Number(wd.amount_etb)} ETB via ${wd.provider}) has been approved and sent.`
      );
    } else {
      await sendTelegramMessage(
        wd.user_id,
        `❌ Your withdrawal #${wdId} (${Number(wd.amount_etb)} ETB) was rejected. Amount refunded. Balance: ${refundedBal} ETB.`
      );
    }

    return res.json({ ok: true, status: action === "approve" ? "approved" : "rejected" });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("admin/withdrawals resolve error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  } finally {
    client.release();
  }
});

const PROMO_CODES = { TARIK20: 20, WELCOME30: 30 };

app.post("/api/redeem-promo", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser?.id) return res.status(401).json({ error: "Invalid Telegram initData" });
  const userId = String(tgUser.id);
  const code = String(req.body?.code || "").trim().toUpperCase();
  const reward = PROMO_CODES[code];
  if (!reward) return res.status(400).json({ error: "Invalid promo code." });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const chk = await client.query("SELECT 1 FROM promo_redemptions WHERE user_id = $1 AND code = $2", [userId, code]);
    if (chk.rowCount > 0) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Promo code already redeemed." }); }

    await client.query("INSERT INTO promo_redemptions (user_id, code, reward_etb) VALUES ($1, $2, $3)", [userId, code, reward]);
    const uRes = await client.query(
      `UPDATE users
       SET balance_etb = COALESCE(balance_etb, 0) + $1,
           bonus_balance_etb = COALESCE(bonus_balance_etb, 0) + $1
       WHERE id = $2 RETURNING balance_etb, bonus_balance_etb`,
      [reward, userId]
    );
    await client.query("COMMIT");
    return res.json({
      ok: true,
      rewardEtb: reward,
      balanceEtb: Number(uRes.rows[0]?.balance_etb || 0),
      bonusBalanceEtb: Number(uRes.rows[0]?.bonus_balance_etb || 0),
    });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("redeem-promo error:", e);
    return res.status(500).json({ error: `Server error: ${e.message || "DB error"}` });
  } finally {
    client.release();
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Tarik Bingo backend running on ${PORT}`));
