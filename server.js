const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { Pool } = require("pg");
const TelegramBot = require("node-telegram-bot-api");

const BOT_TOKEN = process.env.BOT_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;
const rawChannel = (process.env.CHANNEL_USERNAME || "@tarikbingo").trim();
const CHANNEL_USERNAME = rawChannel
  ? (rawChannel.startsWith("@") ? rawChannel : `@${rawChannel}`)
  : "@tarikbingo";
const WEBAPP_URL = process.env.WEBAPP_URL || "https://francefira300-crypto.github.io/Tarik-Bingo/";
const BOT_USERNAME = (process.env.BOT_USERNAME || "TarikBingo_bot").replace(/^@/, "");
const PORT = process.env.PORT || 3000;
const MIN_DEPOSIT_ETB = 50;
const MIN_WITHDRAW_ETB = 50;
const WELCOME_BONUS_ETB = 30;
const REFERRAL_BONUS_ETB = 10;
const STAKE_PER_CARTELLA = 10;
const MAX_CARTELLAS_PER_ROUND = 3;
const LOBBY_SECONDS = 45;
const MAX_CALLS = 30;

const ADMIN_IDS = new Set(
  (process.env.ADMIN_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

if (!BOT_TOKEN) {
  console.error("BOT_TOKEN missing in environment variables");
  process.exit(1);
}
if (!DATABASE_URL) {
  console.error("DATABASE_URL missing in environment variables");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DB_SSL === "false" ? false : { rejectUnauthorized: false },
});

const app = express();
app.use(cors());
app.use(express.json());

const bot = new TelegramBot(BOT_TOKEN, { polling: true });
let currentRound = 1;
let roundStartedAt = Date.now();
let liveBalls = [];
let liveInterval = null;
let winnerClaimed = null;

function isAdmin(userId) {
  return ADMIN_IDS.has(String(userId));
}

function startServerDrawLoop(roundId) {
  if (liveInterval) {
    clearInterval(liveInterval);
    liveInterval = null;
  }
  const poolNums = Array.from({ length: 75 }, (_, i) => i + 1);
  liveBalls = [];
  winnerClaimed = null;

  liveInterval = setInterval(() => {
    if (roundId !== currentRound || winnerClaimed || liveBalls.length >= MAX_CALLS || !poolNums.length) {
      clearInterval(liveInterval);
      liveInterval = null;
      return;
    }
    const n = poolNums.splice(Math.floor(Math.random() * poolNums.length), 1)[0];
    const letter = n <= 15 ? "B" : n <= 30 ? "I" : n <= 45 ? "N" : n <= 60 ? "G" : "O";
    liveBalls.push({ n, label: `${letter}-${n}` });
  }, 2200);
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      joined_channel BOOLEAN DEFAULT FALSE,
      bonus_claimed BOOLEAN DEFAULT FALSE,
      balance_etb INTEGER DEFAULT 0,
      invited_by TEXT DEFAULT '',
      referral_rewarded BOOLEAN DEFAULT FALSE,
      referral_count INTEGER DEFAULT 0,
      referral_earned_etb INTEGER DEFAULT 0,
      created_at BIGINT DEFAULT 0
    );

    ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by TEXT DEFAULT '';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_rewarded BOOLEAN DEFAULT FALSE;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_count INTEGER DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_earned_etb INTEGER DEFAULT 0;

    CREATE TABLE IF NOT EXISTS promo_codes (
      code TEXT PRIMARY KEY,
      reward_etb INTEGER NOT NULL,
      max_uses INTEGER NOT NULL DEFAULT 100,
      used_count INTEGER NOT NULL DEFAULT 0,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS promo_redemptions (
      code TEXT NOT NULL REFERENCES promo_codes(code),
      user_id TEXT NOT NULL REFERENCES users(id),
      redeemed_at BIGINT NOT NULL,
      PRIMARY KEY (code, user_id)
    );

    CREATE TABLE IF NOT EXISTS deposits (
      id SERIAL PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      amount_etb INTEGER NOT NULL,
      ref TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by TEXT DEFAULT '',
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      amount_etb INTEGER NOT NULL,
      provider TEXT NOT NULL,
      full_name TEXT NOT NULL,
      account TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by TEXT DEFAULT '',
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS locked_cards (
      round_id INTEGER NOT NULL,
      card_id INTEGER NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id),
      PRIMARY KEY (round_id, card_id)
    );

    CREATE TABLE IF NOT EXISTS game_state (
      id INTEGER PRIMARY KEY,
      current_round INTEGER NOT NULL DEFAULT 1
    );

    INSERT INTO game_state (id, current_round)
    VALUES (1, 1)
    ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS payment_accounts (
      provider TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      account TEXT NOT NULL
    );

    INSERT INTO payment_accounts (provider, owner, account) VALUES
      ('TeleBirr', 'Tarik Bingo', '0919030679'),
      ('CBE Birr', 'Tarik Bingo', '1000000000000'),
      ('M-PESA',   'Tarik Bingo', '0700000000')
    ON CONFLICT (provider) DO NOTHING;
  `);

  const { rows: gsRows } = await pool.query(`SELECT current_round FROM game_state WHERE id = 1`);
  currentRound = Number(gsRows[0]?.current_round || 1);
  roundStartedAt = Date.now();
}

async function getOrCreateUser(user, referrerId = "") {
  const id = String(user.id);
  const username = user.username || "";
  const cleanRef = String(referrerId || "").trim();
  const validRef = cleanRef && cleanRef !== id ? cleanRef : "";

  await pool.query(
    `INSERT INTO users (id, username, invited_by, created_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE
     SET username = CASE WHEN EXCLUDED.username <> '' THEN EXCLUDED.username ELSE users.username END,
         invited_by = CASE WHEN users.invited_by = '' AND EXCLUDED.invited_by <> '' THEN EXCLUDED.invited_by ELSE users.invited_by END`,
    [id, username, validRef, Date.now()]
  );
  const { rows } = await pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
  return rows[0];
}

async function awardReferralIfEligible(invitedUserId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT id, invited_by, referral_rewarded FROM users WHERE id = $1 FOR UPDATE`,
      [String(invitedUserId)]
    );
    const u = rows[0];
    if (!u || !u.invited_by || u.referral_rewarded || String(u.invited_by) === String(u.id)) {
      await client.query("ROLLBACK");
      return false;
    }
    const { rows: refRows } = await client.query(
      `SELECT id FROM users WHERE id = $1 FOR UPDATE`,
      [String(u.invited_by)]
    );
    if (!refRows.length) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(
      `UPDATE users
       SET balance_etb = balance_etb + $1,
           referral_count = referral_count + 1,
           referral_earned_etb = referral_earned_etb + $1
       WHERE id = $2`,
      [REFERRAL_BONUS_ETB, String(u.invited_by)]
    );
    await client.query(
      `UPDATE users SET referral_rewarded = TRUE WHERE id = $1`,
      [String(u.id)]
    );
    await client.query("COMMIT");

    await bot.sendMessage(
      String(u.invited_by),
      `🎉 Referral Bonus! Your friend joined Tarik Bingo. +${REFERRAL_BONUS_ETB} ETB credited!`
    ).catch(() => {});
    return true;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("awardReferralIfEligible error:", err);
    return false;
  } finally {
    client.release();
  }
}

async function getUserOwnedCards(userId, roundId = currentRound) {
  const { rows } = await pool.query(
    `SELECT card_id FROM locked_cards WHERE user_id = $1 AND round_id = $2 ORDER BY card_id ASC`,
    [String(userId), roundId]
  );
  return rows.map((r) => Number(r.card_id));
}

function verifyInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const computedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  if (computedHash !== hash) return null;

  const userRaw = params.get("user");
  return userRaw ? JSON.parse(userRaw) : null;
}

async function checkChannelMember(userId) {
  try {
    const member = await bot.getChatMember(CHANNEL_USERNAME, Number(userId));
    return ["member", "administrator", "creator"].includes(member.status);
  } catch {
    return false;
  }
}

async function notifyAdminsNewDeposit(dep, user) {
  if (!ADMIN_IDS.size) return;
  const text =
    `💳 New Deposit Request #${dep.id}\n` +
    `User: ${user.username ? "@" + user.username : user.id} (ID: ${user.id})\n` +
    `Amount: ${dep.amount_etb} ETB\n` +
    `Reference: ${dep.ref || "N/A"}`;

  for (const adminId of ADMIN_IDS) {
    try {
      await bot.sendMessage(adminId, text, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Approve", callback_data: `dep_approve_${dep.id}` },
              { text: "❌ Reject", callback_data: `dep_reject_${dep.id}` },
            ],
          ],
        },
      });
    } catch {}
  }
}

async function notifyAdminsNewWithdrawal(wd, user) {
  if (!ADMIN_IDS.size) return;
  const text =
    `🏧 New Withdrawal Request #${wd.id}\n` +
    `User: ${user.username ? "@" + user.username : user.id} (ID: ${user.id})\n` +
    `Amount: ${wd.amount_etb} ETB\n` +
    `Provider: ${wd.provider}\n` +
    `Name: ${wd.full_name}\n` +
    `Account: ${wd.account}`;

  for (const adminId of ADMIN_IDS) {
    try {
      await bot.sendMessage(adminId, text, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Approve", callback_data: `wd_approve_${wd.id}` },
              { text: "❌ Reject & Refund", callback_data: `wd_reject_${wd.id}` },
            ],
          ],
        },
      });
    } catch {}
  }
}

async function resolveDeposit(depId, action, adminId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT * FROM deposits WHERE id = $1 FOR UPDATE`,
      [Number(depId)]
    );
    const dep = rows[0];
    if (!dep) {
      await client.query("ROLLBACK");
      return { ok: false, message: "Deposit not found." };
    }
    if (dep.status !== "pending") {
      await client.query("ROLLBACK");
      return { ok: false, message: `Deposit #${dep.id} is already ${dep.status}.` };
    }

    if (action === "approve") {
      await client.query(
        `UPDATE deposits SET status = 'approved', reviewed_by = $1 WHERE id = $2`,
        [String(adminId), dep.id]
      );
      const { rows: uRows } = await client.query(
        `UPDATE users SET balance_etb = balance_etb + $1 WHERE id = $2 RETURNING balance_etb`,
        [Number(dep.amount_etb), dep.user_id]
      );
      await client.query("COMMIT");

      const newBal = uRows[0]?.balance_etb ?? 0;
      await bot.sendMessage(
        dep.user_id,
        `✅ Your deposit #${dep.id} (${dep.amount_etb} ETB) has been approved! New balance: ${newBal} ETB.`
      ).catch(() => {});
      return { ok: true, message: `Approved #${dep.id} (+${dep.amount_etb} ETB).` };
    }

    await client.query(
      `UPDATE deposits SET status = 'rejected', reviewed_by = $1 WHERE id = $2`,
      [String(adminId), dep.id]
    );
    await client.query("COMMIT");

    await bot.sendMessage(
      dep.user_id,
      `❌ Your deposit #${dep.id} (${dep.amount_etb} ETB) was rejected. Contact admin if needed.`
    ).catch(() => {});
    return { ok: true, message: `Rejected #${dep.id}.` };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("resolveDeposit error:", err);
    return { ok: false, message: "Database error." };
  } finally {
    client.release();
  }
}

async function resolveWithdrawal(wdId, action, adminId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE`,
      [Number(wdId)]
    );
    const wd = rows[0];
    if (!wd) {
      await client.query("ROLLBACK");
      return { ok: false, message: "Withdrawal not found." };
    }
    if (wd.status !== "pending") {
      await client.query("ROLLBACK");
      return { ok: false, message: `Withdrawal #${wd.id} is already ${wd.status}.` };
    }

    if (action === "approve") {
      await client.query(
        `UPDATE withdrawals SET status = 'approved', reviewed_by = $1 WHERE id = $2`,
        [String(adminId), wd.id]
      );
      await client.query("COMMIT");

      await bot.sendMessage(
        wd.user_id,
        `✅ Your withdrawal #${wd.id} (${wd.amount_etb} ETB via ${wd.provider}) has been approved and sent.`
      ).catch(() => {});
      return { ok: true, message: `Approved withdrawal #${wd.id}.` };
    }

    await client.query(
      `UPDATE withdrawals SET status = 'rejected', reviewed_by = $1 WHERE id = $2`,
      [String(adminId), wd.id]
    );
    const { rows: uRows } = await client.query(
      `UPDATE users SET balance_etb = balance_etb + $1 WHERE id = $2 RETURNING balance_etb`,
      [Number(wd.amount_etb), wd.user_id]
    );
    await client.query("COMMIT");

    const newBal = uRows[0]?.balance_etb ?? 0;
    await bot.sendMessage(
      wd.user_id,
      `❌ Your withdrawal #${wd.id} (${wd.amount_etb} ETB) was rejected. Amount refunded. Balance: ${newBal} ETB.`
    ).catch(() => {});
    return { ok: true, message: `Rejected & refunded #${wd.id}.` };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("resolveWithdrawal error:", err);
    return { ok: false, message: "Database error." };
  } finally {
    client.release();
  }
}

bot.onText(/\/start(?:\s+(.+))?/, async (msg, match) => {
  const startParam = String(match?.[1] || "").trim();
  const refId = startParam.startsWith("ref_") ? startParam.slice(4).trim() : "";
  await getOrCreateUser(msg.from, refId);
  await awardReferralIfEligible(msg.from.id);

  const rows = [[{ text: "📱 Share Contact", request_contact: true }]];
  if (isAdmin(msg.from.id)) {
    rows.push([{ text: "🛡️ Admin Panel" }]);
  }

  await bot.sendMessage(
    msg.chat.id,
    `Welcome to Tarik Bingo (1–400)!\n\nStep 1: Share your phone number.\nStep 2: Join ${CHANNEL_USERNAME}.\nStep 3: Verify to claim ${WELCOME_BONUS_ETB} ETB bonus.`,
    {
      reply_markup: {
        keyboard: rows,
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    }
  );
});

bot.onText(/\/createpromo\s+([A-Za-z0-9_-]+)\s+(\d+)(?:\s+(\d+))?/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return bot.sendMessage(msg.chat.id, "Admin only.");
  const code = String(match[1]).trim().toUpperCase().slice(0, 32);
  const reward = Number(match[2]);
  const maxUses = Number(match[3] || 100);
  if (!reward || reward <= 0 || maxUses <= 0) {
    return bot.sendMessage(msg.chat.id, "Usage: /createpromo CODE REWARD_ETB [MAX_USES]");
  }
  await pool.query(
    `INSERT INTO promo_codes (code, reward_etb, max_uses, used_count, active, created_at)
     VALUES ($1, $2, $3, 0, TRUE, $4)
     ON CONFLICT (code) DO UPDATE
     SET reward_etb = EXCLUDED.reward_etb, max_uses = EXCLUDED.max_uses, active = TRUE`,
    [code, reward, maxUses, Date.now()]
  );
  await bot.sendMessage(msg.chat.id, `✅ Promo code ${code} ready: +${reward} ETB (max ${maxUses} uses).`);
});

bot.on("contact", async (msg) => {
  const u = await getOrCreateUser(msg.from);
  if (msg.contact?.user_id && String(msg.contact.user_id) !== String(msg.from.id)) {
    return bot.sendMessage(msg.chat.id, "Please share your own Telegram contact.");
  }

  await pool.query(`UPDATE users SET phone = $1 WHERE id = $2`, [msg.contact.phone_number, u.id]);

  await bot.sendMessage(
    msg.chat.id,
    `Phone number saved! Now join ${CHANNEL_USERNAME} and tap "Verify & Claim ${WELCOME_BONUS_ETB} ETB".`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "📢 Join Channel", url: `https://t.me/${CHANNEL_USERNAME.replace(/^@/, "")}` }],
          [{ text: `✅ Verify & Claim ${WELCOME_BONUS_ETB} ETB`, callback_data: "verify_bonus" }],
        ],
      },
    }
  );
});

bot.onText(/\/deposit(?:\s+(\d+)(?:\s+(.+))?)?/, async (msg, match) => {
  const u = await getOrCreateUser(msg.from);
  const amount = Number(match?.[1] || 0);
  const ref = (match?.[2] || "").trim().slice(0, 80);

  if (!amount || amount < MIN_DEPOSIT_ETB) {
    return bot.sendMessage(
      msg.chat.id,
      `Usage: /deposit <amount_etb> <tx_ref>\nMinimum deposit is ${MIN_DEPOSIT_ETB} ETB.\nExample: /deposit 100 CBE123456`
    );
  }

  const { rows } = await pool.query(
    `INSERT INTO deposits (user_id, amount_etb, ref, status, created_at)
     VALUES ($1, $2, $3, 'pending', $4)
     RETURNING *`,
    [u.id, amount, ref, Date.now()]
  );
  const dep = rows[0];

  await bot.sendMessage(
    msg.chat.id,
    `⏳ Deposit request #${dep.id} (${amount} ETB) submitted. Waiting for admin approval.`
  );
  await notifyAdminsNewDeposit(dep, u);
});

bot.onText(/^🛡️ Admin Panel$|\/admin/, async (msg) => {
  if (!isAdmin(msg.from.id)) {
    return bot.sendMessage(msg.chat.id, "Access denied. Admin only.");
  }

  const { rows: pendingDeps } = await pool.query(
    `SELECT d.*, u.username
     FROM deposits d
     LEFT JOIN users u ON u.id = d.user_id
     WHERE d.status = 'pending'
     ORDER BY d.id ASC
     LIMIT 10`
  );

  const { rows: pendingWds } = await pool.query(
    `SELECT w.*, u.username
     FROM withdrawals w
     LEFT JOIN users u ON u.id = w.user_id
     WHERE w.status = 'pending'
     ORDER BY w.id ASC
     LIMIT 10`
  );

  if (!pendingDeps.length && !pendingWds.length) {
    const { rows: cRows } = await pool.query(`SELECT COUNT(*)::int AS cnt FROM users`);
    return bot.sendMessage(
      msg.chat.id,
      `🛡️ Admin Panel\nPending deposits: 0\nPending withdrawals: 0\nTotal users: ${cRows[0].cnt}\nCurrent round: ${currentRound}`
    );
  }

  for (const dep of pendingDeps) {
    await bot.sendMessage(
      msg.chat.id,
      `💳 Pending Deposit #${dep.id} | User: ${dep.username ? "@" + dep.username : dep.user_id} | ${dep.amount_etb} ETB | Ref: ${dep.ref || "N/A"}`,
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Approve", callback_data: `dep_approve_${dep.id}` },
              { text: "❌ Reject", callback_data: `dep_reject_${dep.id}` },
            ],
          ],
        },
      }
    );
  }

  for (const wd of pendingWds) {
    await bot.sendMessage(
      msg.chat.id,
      `🏧 Pending Withdrawal #${wd.id} | User: ${wd.username ? "@" + wd.username : wd.user_id} | ${wd.amount_etb} ETB | ${wd.provider}: ${wd.account} (${wd.full_name})`,
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Approve", callback_data: `wd_approve_${wd.id}` },
              { text: "❌ Reject & Refund", callback_data: `wd_reject_${wd.id}` },
            ],
          ],
        },
      }
    );
  }
});

bot.onText(/\/approve\s+(\d+)/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return bot.sendMessage(msg.chat.id, "Admin only.");
  const res = await resolveDeposit(Number(match[1]), "approve", msg.from.id);
  await bot.sendMessage(msg.chat.id, res.message);
});

bot.onText(/\/reject\s+(\d+)/, async (msg, match) => {
  if (!isAdmin(msg.from.id)) return bot.sendMessage(msg.chat.id, "Admin only.");
  const res = await resolveDeposit(Number(match[1]), "reject", msg.from.id);
  await bot.sendMessage(msg.chat.id, res.message);
});

bot.on("callback_query", async (query) => {
  const data = query.data || "";

  if (data.startsWith("dep_approve_") || data.startsWith("dep_reject_")) {
    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, { text: "Admin only!", show_alert: true });
    }
    const isApprove = data.startsWith("dep_approve_");
    const depId = Number(data.replace(isApprove ? "dep_approve_" : "dep_reject_", ""));
    const res = await resolveDeposit(depId, isApprove ? "approve" : "reject", query.from.id);
    await bot.answerCallbackQuery(query.id, { text: res.message, show_alert: !res.ok });
    if (res.ok && query.message) {
      await bot.editMessageText(`${query.message.text}\n\nStatus: ${res.message}`, {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
      }).catch(() => {});
    }
    return;
  }

  if (data.startsWith("wd_approve_") || data.startsWith("wd_reject_")) {
    if (!isAdmin(query.from.id)) {
      return bot.answerCallbackQuery(query.id, { text: "Admin only!", show_alert: true });
    }
    const isApprove = data.startsWith("wd_approve_");
    const wdId = Number(data.replace(isApprove ? "wd_approve_" : "wd_reject_", ""));
    const res = await resolveWithdrawal(wdId, isApprove ? "approve" : "reject", query.from.id);
    await bot.answerCallbackQuery(query.id, { text: res.message, show_alert: !res.ok });
    if (res.ok && query.message) {
      await bot.editMessageText(`${query.message.text}\n\nStatus: ${res.message}`, {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
      }).catch(() => {});
    }
    return;
  }

  if (data !== "verify_bonus") return;
  const u = await getOrCreateUser(query.from);

  if (!u.phone) {
    await bot.answerCallbackQuery(query.id, {
      text: "Please share your phone number first!",
      show_alert: true,
    });
    return;
  }

  const isMember = await checkChannelMember(u.id);
  if (!isMember) {
    await bot.answerCallbackQuery(query.id, {
      text: `Please join ${CHANNEL_USERNAME} first!`,
      show_alert: true,
    });
    return;
  }

  const client = await pool.connect();
  let bonusMsg = "";
  let newBal = u.balance_etb;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT * FROM users WHERE id = $1 FOR UPDATE`, [u.id]);
    const cur = rows[0];
    if (!cur.bonus_claimed) {
      const { rows: upd } = await client.query(
        `UPDATE users SET joined_channel = TRUE, bonus_claimed = TRUE, balance_etb = balance_etb + $1 WHERE id = $2 RETURNING balance_etb`,
        [WELCOME_BONUS_ETB, u.id]
      );
      newBal = upd[0].balance_etb;
      bonusMsg = `🎉 ${WELCOME_BONUS_ETB} ETB welcome bonus credited!\n`;
    } else {
      await client.query(`UPDATE users SET joined_channel = TRUE WHERE id = $1`, [u.id]);
      newBal = cur.balance_etb;
    }
    await client.query("COMMIT");
  } catch {
    await client.query("ROLLBACK").catch(() => {});
  } finally {
    client.release();
  }

  await awardReferralIfEligible(u.id);

  await bot.answerCallbackQuery(query.id, { text: "Verified!" });
  await bot.sendMessage(
    query.from.id,
    `✅ Verified!\n${bonusMsg}Balance: ${newBal} ETB. You can start playing now.`,
    {
      reply_markup: {
        inline_keyboard: [[{ text: "🎮 Play Tarik Bingo", web_app: { url: WEBAPP_URL } }]],
      },
    }
  );
});

app.get("/api/payment-accounts", async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT provider, owner, account FROM payment_accounts`);
    const accounts = {};
    for (const r of rows) {
      accounts[r.provider] = { owner: r.owner, account: r.account };
    }
    res.json({ ok: true, accounts });
  } catch (err) {
    console.error("get payment-accounts error:", err);
    res.status(500).json({ error: "Database error" });
  }
});

app.post("/api/admin/payment-accounts", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });
  if (!isAdmin(tgUser.id)) return res.status(403).json({ error: "Admin only" });

  const accounts = req.body?.accounts || {};
  const providers = ["TeleBirr", "CBE Birr", "M-PESA"];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const p of providers) {
      const item = accounts[p];
      if (!item) continue;
      const owner = String(item.owner || "Tarik Bingo").trim().slice(0, 80);
      const account = String(item.account || "").trim().slice(0, 80);
      if (!account) continue;
      await client.query(
        `INSERT INTO payment_accounts (provider, owner, account)
         VALUES ($1, $2, $3)
         ON CONFLICT (provider) DO UPDATE
         SET owner = EXCLUDED.owner, account = EXCLUDED.account`,
        [p, owner, account]
      );
    }
    await client.query("COMMIT");

    const { rows } = await pool.query(`SELECT provider, owner, account FROM payment_accounts`);
    const saved = {};
    for (const r of rows) saved[r.provider] = { owner: r.owner, account: r.account };
    res.json({ ok: true, accounts: saved });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("save payment-accounts error:", err);
    res.status(500).json({ error: "Database error" });
  } finally {
    client.release();
  }
});

app.post("/api/session", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });

  const u = await getOrCreateUser(tgUser);
  const isMember = await checkChannelMember(u.id);
  await pool.query(`UPDATE users SET joined_channel = $1 WHERE id = $2`, [isMember, u.id]);

  const owned = await getUserOwnedCards(u.id, currentRound);
  const { rows: lockRows } = await pool.query(
    `SELECT card_id, user_id FROM locked_cards WHERE round_id = $1`,
    [currentRound]
  );

  res.json({
    roundId: currentRound,
    isAdmin: isAdmin(u.id),
    botUsername: BOT_USERNAME,
    referralBonusEtb: REFERRAL_BONUS_ETB,
    user: {
      id: u.id,
      username: u.username,
      phone: u.phone,
      joinedChannel: isMember,
      bonusClaimed: u.bonus_claimed,
      balanceEtb: u.balance_etb,
      referralCount: Number(u.referral_count || 0),
      referralEarnedEtb: Number(u.referral_earned_etb || 0),
      referralLink: `https://t.me/${BOT_USERNAME}?start=ref_${u.id}`,
      owned,
    },
    locked: lockRows.map((r) => ({ cardId: Number(r.card_id), userId: r.user_id })),
  });
});

app.post("/api/redeem-promo", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });

  const code = String(req.body?.code || "").trim().toUpperCase().slice(0, 32);
  if (!code) return res.status(400).json({ error: "Enter a promo code" });

  const u = await getOrCreateUser(tgUser);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: pRows } = await client.query(
      `SELECT * FROM promo_codes WHERE code = $1 FOR UPDATE`,
      [code]
    );
    const promo = pRows[0];
    if (!promo || !promo.active) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Invalid or inactive promo code" });
    }
    if (Number(promo.used_count) >= Number(promo.max_uses)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Promo code usage limit reached" });
    }

    const { rows: redRows } = await client.query(
      `SELECT 1 FROM promo_redemptions WHERE code = $1 AND user_id = $2`,
      [code, u.id]
    );
    if (redRows.length) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "You already redeemed this promo code" });
    }

    await client.query(
      `INSERT INTO promo_redemptions (code, user_id, redeemed_at) VALUES ($1, $2, $3)`,
      [code, u.id, Date.now()]
    );
    await client.query(
      `UPDATE promo_codes SET used_count = used_count + 1 WHERE code = $1`,
      [code]
    );
    const { rows: uRows } = await client.query(
      `UPDATE users SET balance_etb = balance_etb + $1 WHERE id = $2 RETURNING balance_etb`,
      [Number(promo.reward_etb), u.id]
    );
    await client.query("COMMIT");

    res.json({
      ok: true,
      code,
      rewardEtb: Number(promo.reward_etb),
      balanceEtb: Number(uRows[0].balance_etb),
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("redeem-promo error:", err);
    res.status(500).json({ error: "Database error" });
  } finally {
    client.release();
  }
});

app.get("/api/round-state", async (req, res) => {
  const elapsed = Math.floor((Date.now() - roundStartedAt) / 1000);
  const secondsLeft = Math.max(0, LOBBY_SECONDS - elapsed);
  const phase = secondsLeft > 0 ? "lobby" : "live";

  if (phase === "live" && !liveInterval && liveBalls.length === 0 && !winnerClaimed) {
    startServerDrawLoop(currentRound);
  }

  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS sold FROM locked_cards WHERE round_id = $1`,
    [currentRound]
  );
  const soldCount = Number(rows[0]?.sold || 0);
  const derash = Math.round(soldCount * STAKE_PER_CARTELLA * 0.8);

  res.json({
    roundId: currentRound,
    phase,
    secondsLeft,
    soldCount,
    derash,
    calledBalls: liveBalls,
    winnerClaimed,
  });
});

app.post("/api/deposit-request", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });

  const amountEtb = Number(req.body?.amountEtb || 0);
  const ref = String(req.body?.ref || "").trim().slice(0, 80);
  if (!Number.isFinite(amountEtb) || amountEtb < MIN_DEPOSIT_ETB) {
    return res.status(400).json({ error: `Minimum deposit is ${MIN_DEPOSIT_ETB} ETB` });
  }

  const u = await getOrCreateUser(tgUser);
  const { rows } = await pool.query(
    `INSERT INTO deposits (user_id, amount_etb, ref, status, created_at)
     VALUES ($1, $2, $3, 'pending', $4)
     RETURNING *`,
    [u.id, amountEtb, ref, Date.now()]
  );
  const dep = rows[0];

  await notifyAdminsNewDeposit(dep, u);
  res.json({
    ok: true,
    deposit: {
      id: dep.id,
      userId: dep.user_id,
      amountEtb: dep.amount_etb,
      ref: dep.ref,
      status: dep.status,
      createdAt: dep.created_at,
    },
  });
});

app.post("/api/withdraw-request", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });

  const amountEtb = Number(req.body?.amountEtb || 0);
  const provider = String(req.body?.provider || "CBE").trim().slice(0, 40);
  const fullName = String(req.body?.fullName || "").trim().slice(0, 100);
  const account = String(req.body?.account || "").trim().slice(0, 100);

  if (!Number.isFinite(amountEtb) || amountEtb < MIN_WITHDRAW_ETB) {
    return res.status(400).json({ error: `Minimum withdrawal is ${MIN_WITHDRAW_ETB} ETB` });
  }
  if (!fullName || !account) {
    return res.status(400).json({ error: "Account holder name and account number are required" });
  }

  const u = await getOrCreateUser(tgUser);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: uRows } = await client.query(
      `SELECT balance_etb FROM users WHERE id = $1 FOR UPDATE`,
      [u.id]
    );
    const curBal = Number(uRows[0]?.balance_etb || 0);
    if (curBal < amountEtb) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Insufficient balance" });
    }

    const { rows: upd } = await client.query(
      `UPDATE users SET balance_etb = balance_etb - $1 WHERE id = $2 RETURNING balance_etb`,
      [amountEtb, u.id]
    );
    const { rows: wRows } = await client.query(
      `INSERT INTO withdrawals (user_id, amount_etb, provider, full_name, account, status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6)
       RETURNING *`,
      [u.id, amountEtb, provider, fullName, account, Date.now()]
    );
    await client.query("COMMIT");

    const wd = wRows[0];
    await notifyAdminsNewWithdrawal(wd, u);
    res.json({
      ok: true,
      balanceEtb: Number(upd[0].balance_etb),
      withdrawal: wd,
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("withdraw-request error:", err);
    res.status(500).json({ error: "Database error" });
  } finally {
    client.release();
  }
});

app.get("/api/admin/deposits", async (req, res) => {
  const tgUser = verifyInitData(req.headers["x-init-data"]);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });
  if (!isAdmin(tgUser.id)) return res.status(403).json({ error: "Admin only" });

  const { rows } = await pool.query(`SELECT * FROM deposits ORDER BY id DESC LIMIT 100`);
  res.json({
    deposits: rows.map((d) => ({
      id: d.id,
      userId: d.user_id,
      amountEtb: d.amount_etb,
      ref: d.ref,
      status: d.status,
      createdAt: d.created_at,
    })),
  });
});

app.post("/api/admin/deposits/:id/resolve", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });
  if (!isAdmin(tgUser.id)) return res.status(403).json({ error: "Admin only" });

  const action = req.body?.action === "approve" ? "approve" : "reject";
  const result = await resolveDeposit(Number(req.params.id), action, tgUser.id);
  if (!result.ok) return res.status(400).json({ error: result.message });

  res.json({ ok: true, message: result.message });
});

app.post("/api/buy-cartella", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });

  const cardId = Number(req.body?.cardId);
  if (!Number.isInteger(cardId) || cardId < 1 || cardId > 400) {
    return res.status(400).json({ error: "Cartella must be between 1 and 400" });
  }

  const u = await getOrCreateUser(tgUser);
  const isMember = await checkChannelMember(u.id);
  if (!isMember) {
    return res.status(403).json({ error: "Please join the channel first" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: lockRows } = await client.query(
      `SELECT user_id FROM locked_cards WHERE round_id = $1 AND card_id = $2`,
      [currentRound, cardId]
    );

    if (lockRows.length) {
      await client.query("COMMIT");
      if (String(lockRows[0].user_id) === String(u.id)) {
        const owned = await getUserOwnedCards(u.id, currentRound);
        return res.json({ ok: true, balanceEtb: u.balance_etb, owned });
      }
      return res.status(409).json({ error: `Cartella #${cardId} is already taken by another player` });
    }

    const { rows: cntRows } = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM locked_cards WHERE round_id = $1 AND user_id = $2`,
      [currentRound, u.id]
    );
    if ((cntRows[0]?.cnt || 0) >= MAX_CARTELLAS_PER_ROUND) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: `Maximum ${MAX_CARTELLAS_PER_ROUND} cartellas allowed per round` });
    }

    const { rows: uRows } = await client.query(
      `SELECT balance_etb FROM users WHERE id = $1 FOR UPDATE`,
      [u.id]
    );
    const curBal = Number(uRows[0]?.balance_etb || 0);
    if (curBal < STAKE_PER_CARTELLA) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Insufficient ETB balance" });
    }

    const { rows: updRows } = await client.query(
      `UPDATE users SET balance_etb = balance_etb - $1 WHERE id = $2 RETURNING balance_etb`,
      [STAKE_PER_CARTELLA, u.id]
    );
    await client.query(
      `INSERT INTO locked_cards (round_id, card_id, user_id) VALUES ($1, $2, $3)`,
      [currentRound, cardId, u.id]
    );
    await client.query("COMMIT");

    const owned = await getUserOwnedCards(u.id, currentRound);
    res.json({ ok: true, balanceEtb: Number(updRows[0].balance_etb), owned });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("buy-cartella error:", err);
    res.status(500).json({ error: "Database error" });
  } finally {
    client.release();
  }
});

app.post("/api/claim-bingo", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });

  const cardId = Number(req.body?.cardId);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: lockRows } = await client.query(
      `SELECT user_id FROM locked_cards WHERE round_id = $1 AND card_id = $2`,
      [currentRound, cardId]
    );
    if (!lockRows.length || String(lockRows[0].user_id) !== String(tgUser.id)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "You do not own this cartella in the current round" });
    }
    if (winnerClaimed) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: `Round ${currentRound} already won by #${winnerClaimed.cardId}` });
    }

    const { rows: cntRows } = await client.query(
      `SELECT COUNT(*)::int AS sold FROM locked_cards WHERE round_id = $1`,
      [currentRound]
    );
    const soldCount = Number(cntRows[0]?.sold || 0);
    const payout = Math.round(soldCount * STAKE_PER_CARTELLA * 0.8);

    const { rows: uRows } = await client.query(
      `UPDATE users SET balance_etb = balance_etb + $1 WHERE id = $2 RETURNING balance_etb`,
      [payout, String(tgUser.id)]
    );

    winnerClaimed = { userId: String(tgUser.id), cardId, payout, roundId: currentRound };
    if (liveInterval) {
      clearInterval(liveInterval);
      liveInterval = null;
    }

    const oldRound = currentRound;
    const { rows: gsRows } = await client.query(
      `UPDATE game_state SET current_round = current_round + 1 WHERE id = 1 RETURNING current_round`
    );
    currentRound = Number(gsRows[0].current_round);
    await client.query(`DELETE FROM locked_cards WHERE round_id <= $1`, [oldRound]);
    roundStartedAt = Date.now();
    liveBalls = [];
    winnerClaimed = null;

    await client.query("COMMIT");
    res.json({
      ok: true,
      payout,
      balanceEtb: Number(uRows[0].balance_etb),
      nextRoundId: currentRound,
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("claim-bingo error:", err);
    res.status(500).json({ error: "Database error" });
  } finally {
    client.release();
  }
});

app.post("/api/next-round", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const oldRound = currentRound;
    const { rows } = await client.query(
      `UPDATE game_state SET current_round = current_round + 1 WHERE id = 1 RETURNING current_round`
    );
    currentRound = Number(rows[0].current_round);
    await client.query(`DELETE FROM locked_cards WHERE round_id <= $1`, [oldRound]);
    roundStartedAt = Date.now();
    liveBalls = [];
    winnerClaimed = null;
    if (liveInterval) {
      clearInterval(liveInterval);
      liveInterval = null;
    }
    await client.query("COMMIT");
    res.json({ ok: true, roundId: currentRound });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("next-round error:", err);
    res.status(500).json({ error: "Database error" });
  } finally {
    client.release();
  }
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Tarik Bingo backend (PostgreSQL) running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database:", err);
    process.exit(1);
  });
