const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const TelegramBot = require("node-telegram-bot-api");

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_USERNAME = process.env.CHANNEL_USERNAME || "@tar826dvnsk750";
const WEBAPP_URL = process.env.WEBAPP_URL || "https://francefira300-crypto.github.io/Tarik-Bingo/";
const PORT = process.env.PORT || 3000;
const MIN_DEPOSIT_ETB = 50;
const WELCOME_BONUS_ETB = 30;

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

const app = express();
app.use(cors());
app.use(express.json());

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

const users = new Map();
const lockedCards = new Map();
const deposits = new Map();
let nextDepositId = 1;
let currentRound = 1;

function isAdmin(userId) {
  return ADMIN_IDS.has(String(userId));
}

function getOrCreateUser(user) {
  const id = String(user.id);
  if (!users.has(id)) {
    users.set(id, {
      id,
      username: user.username || "",
      phone: "",
      joinedChannel: false,
      bonusClaimed: false,
      balanceEtb: 0,
      owned: new Set(),
    });
  }
  const u = users.get(id);
  if (user.username) u.username = user.username;
  return u;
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
    `Amount: ${dep.amountEtb} ETB\n` +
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

async function resolveDeposit(depId, action, adminId) {
  const dep = deposits.get(Number(depId));
  if (!dep) return { ok: false, message: "Deposit not found." };
  if (dep.status !== "pending") {
    return { ok: false, message: `Deposit #${dep.id} is already ${dep.status}.` };
  }

  const u = users.get(String(dep.userId));
  if (!u) return { ok: false, message: "User not found." };

  if (action === "approve") {
    dep.status = "approved";
    dep.reviewedBy = String(adminId);
    u.balanceEtb += Number(dep.amountEtb);
    await bot.sendMessage(
      u.id,
      `✅ Your deposit #${dep.id} (${dep.amountEtb} ETB) has been approved! New balance: ${u.balanceEtb} ETB.`
    ).catch(() => {});
    return { ok: true, message: `Approved #${dep.id} (+${dep.amountEtb} ETB).` };
  }

  dep.status = "rejected";
  dep.reviewedBy = String(adminId);
  await bot.sendMessage(
    u.id,
    `❌ Your deposit #${dep.id} (${dep.amountEtb} ETB) was rejected. Contact admin if needed.`
  ).catch(() => {});
  return { ok: true, message: `Rejected #${dep.id}.` };
}

// Step 1: /start -> request contact
bot.onText(/\/start/, async (msg) => {
  const u = getOrCreateUser(msg.from);
  if (!u.username) u.username = msg.from.username || "";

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

// Step 2: Contact shared -> prompt channel join & verify
bot.on("contact", async (msg) => {
  const u = getOrCreateUser(msg.from);
  if (msg.contact?.user_id && String(msg.contact.user_id) !== String(msg.from.id)) {
    return bot.sendMessage(msg.chat.id, "Please share your own Telegram contact.");
  }

  u.phone = msg.contact.phone_number;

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
  const u = getOrCreateUser(msg.from);
  const amount = Number(match?.[1] || 0);
  const ref = (match?.[2] || "").trim();

  if (!amount || amount < MIN_DEPOSIT_ETB) {
    return bot.sendMessage(
      msg.chat.id,
      `Usage: /deposit <amount_etb> <tx_ref>\nMinimum deposit is ${MIN_DEPOSIT_ETB} ETB.\nExample: /deposit 100 CBE123456`
    );
  }

  const dep = {
    id: nextDepositId++,
    userId: u.id,
    amountEtb: amount,
    ref,
    status: "pending",
    createdAt: Date.now(),
  };
  deposits.set(dep.id, dep);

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

  const pending = [...deposits.values()].filter((d) => d.status === "pending");
  if (!pending.length) {
    return bot.sendMessage(
      msg.chat.id,
      `🛡️ Admin Panel\nPending deposits: 0\nTotal users: ${users.size}\nCurrent round: ${currentRound}`
    );
  }

  for (const dep of pending.slice(0, 10)) {
    const u = users.get(String(dep.userId));
    await bot.sendMessage(
      msg.chat.id,
      `⏳ Pending #${dep.id} | User: ${u?.username ? "@" + u.username : dep.userId} | ${dep.amountEtb} ETB | Ref: ${dep.ref || "N/A"}`,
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

// Step 3: Verify channel membership & credit 30 ETB bonus once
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

  if (data !== "verify_bonus") return;
  const u = getOrCreateUser(query.from);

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

  u.joinedChannel = true;
  let bonusMsg = "";
  if (!u.bonusClaimed) {
    u.bonusClaimed = true;
    u.balanceEtb += WELCOME_BONUS_ETB;
    bonusMsg = `🎉 ${WELCOME_BONUS_ETB} ETB welcome bonus credited!\n`;
  }

  await bot.answerCallbackQuery(query.id, { text: "Verified!" });
  await bot.sendMessage(
    query.from.id,
    `✅ Verified!\n${bonusMsg}Balance: ${u.balanceEtb} ETB. You can start playing now.`,
    {
      reply_markup: {
        inline_keyboard: [[{ text: "🎮 Play Tarik Bingo", web_app: { url: WEBAPP_URL } }]],
      },
    }
  );
});

app.post("/api/session", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });

  const u = getOrCreateUser(tgUser);
  const isMember = await checkChannelMember(u.id);
  u.joinedChannel = isMember;

  const locked = [...lockedCards.entries()]
    .filter(([, v]) => v.roundId === currentRound)
    .map(([cardId, v]) => ({ cardId: Number(cardId), userId: v.userId }));

  res.json({
    roundId: currentRound,
    isAdmin: isAdmin(u.id),
    user: {
      id: u.id,
      username: u.username,
      phone: u.phone,
      joinedChannel: u.joinedChannel,
      bonusClaimed: u.bonusClaimed,
      balanceEtb: u.balanceEtb,
      owned: [...u.owned],
    },
    locked,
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

  const u = getOrCreateUser(tgUser);
  const dep = {
    id: nextDepositId++,
    userId: u.id,
    amountEtb,
    ref,
    status: "pending",
    createdAt: Date.now(),
  };
  deposits.set(dep.id, dep);

  await notifyAdminsNewDeposit(dep, u);
  res.json({ ok: true, deposit: dep });
});

app.get("/api/admin/deposits", (req, res) => {
  const tgUser = verifyInitData(req.headers["x-init-data"]);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });
  if (!isAdmin(tgUser.id)) return res.status(403).json({ error: "Admin only" });

  const list = [...deposits.values()].sort((a, b) => b.id - a.id);
  res.json({ deposits: list });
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
  const stake = 10;

  if (!Number.isInteger(cardId) || cardId < 1 || cardId > 400) {
    return res.status(400).json({ error: "Cartella must be between 1 and 400" });
  }

  const u = getOrCreateUser(tgUser);
  const isMember = await checkChannelMember(u.id);
  if (!isMember) {
    return res.status(403).json({ error: "Please join the channel first" });
  }

  const existing = lockedCards.get(cardId);
  if (existing && existing.roundId === currentRound) {
    if (existing.userId === u.id) {
      return res.json({ ok: true, balanceEtb: u.balanceEtb, owned: [...u.owned] });
    }
    return res.status(409).json({ error: `Cartella #${cardId} is already taken by another player` });
  }

  if (u.balanceEtb < stake) {
    return res.status(400).json({ error: "Insufficient ETB balance" });
  }

  u.balanceEtb -= stake;
  u.owned.add(cardId);
  lockedCards.set(cardId, { userId: u.id, roundId: currentRound });

  res.json({ ok: true, balanceEtb: u.balanceEtb, owned: [...u.owned] });
});

app.listen(PORT, () => {
  console.log(`Tarik Bingo backend running on port ${PORT}`);
});
