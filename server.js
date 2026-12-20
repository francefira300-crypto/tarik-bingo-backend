const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const TelegramBot = require("node-telegram-bot-api");

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_USERNAME = process.env.CHANNEL_USERNAME || "@YourChannelUsername";
const WEBAPP_URL = process.env.WEBAPP_URL || "https://francefira300-crypto.github.io/Tarik-Bingo/";
const PORT = process.env.PORT || 3000;

if (!BOT_TOKEN) {
  console.error("BOT_TOKEN missing in environment variables");
  process.exit(1);
}

const app = express();
app.use(cors());
app.use(express.json());

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

// In-memory store (for production, replace with PostgreSQL / SQLite / Redis)
const users = new Map();       // userId -> { id, username, phone, joinedChannel, bonusClaimed, balanceEtb, owned: Set }
const lockedCards = new Map(); // cardId -> { userId, roundId }
let currentRound = 1;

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

// Verify Telegram Mini App initData signature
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

// Bot flow: /start -> Request contact -> Join Channel -> Verify -> 30 ETB bonus -> Play
bot.onText(/\/start/, async (msg) => {
  const u = getOrCreateUser(msg.from);
  await bot.sendMessage(
    msg.chat.id,
    "Baga nagaan dhuftan! Tarik Bingo (1–400) taphachuuf jalqaba lakkoofsa bilbilaa keessan ergaa.",
    {
      reply_markup: {
        keyboard: [[{ text: "📱 Share Contact", request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    }
  );
  if (!u.username) u.username = msg.from.username || "";
});

bot.on("contact", async (msg) => {
  const u = getOrCreateUser(msg.from);
  u.phone = msg.contact.phone_number;

  await bot.sendMessage(
    msg.chat.id,
    `Lakkoofsi galmaa'eera. Amma chaanaala keenya (${CHANNEL_USERNAME}) seeniitii "Verify & Claim 30 ETB" tuqaa.`,
    {
      reply_markup: {
        inline_keyboard: [
          [{ text: "📢 Join Channel", url: `https://t.me/${CHANNEL_USERNAME.replace(/^@/, "")}` }],
          [{ text: "✅ Verify & Claim 30 ETB", callback_data: "verify_bonus" }],
        ],
      },
    }
  );
});

bot.on("callback_query", async (query) => {
  if (query.data !== "verify_bonus") return;
  const u = getOrCreateUser(query.from);
  const isMember = await checkChannelMember(u.id);

  if (!isMember) {
    await bot.answerCallbackQuery(query.id, {
      text: "Dura chaanaala seenaa!",
      show_alert: true,
    });
    return;
  }

  u.joinedChannel = true;
  if (!u.bonusClaimed) {
    u.bonusClaimed = true;
    u.balanceEtb += 30;
  }

  await bot.answerCallbackQuery(query.id, { text: "Mirkaneeffameera!" });
  await bot.sendMessage(
    query.from.id,
    `✅ Mirkanaa'eera! Balance: ${u.balanceEtb} ETB. Amma taphachuu dandeessu.`,
    {
      reply_markup: {
        inline_keyboard: [[{ text: "🎮 Play Tarik Bingo", web_app: { url: WEBAPP_URL } }]],
      },
    }
  );
});

// API: Session state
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

// API: Buy cartella (1-400) with atomic lock
app.post("/api/buy-cartella", async (req, res) => {
  const tgUser = verifyInitData(req.body?.initData);
  if (!tgUser) return res.status(401).json({ error: "Invalid initData" });

  const cardId = Number(req.body?.cardId);
  const stake = 10;

  if (!Number.isInteger(cardId) || cardId < 1 || cardId > 400) {
    return res.status(400).json({ error: "Cartella 1–400 gidduu ta'uu qaba" });
  }

  const u = getOrCreateUser(tgUser);
  const isMember = await checkChannelMember(u.id);
  if (!isMember) {
    return res.status(403).json({ error: "Chaanaala seenuun dirqama" });
  }

  const existing = lockedCards.get(cardId);
  if (existing && existing.roundId === currentRound) {
    if (existing.userId === u.id) {
      return res.json({ ok: true, balanceEtb: u.balanceEtb, owned: [...u.owned] });
    }
    return res.status(409).json({ error: `Cartella #${cardId} nama biraatu biteera` });
  }

  if (u.balanceEtb < stake) {
    return res.status(400).json({ error: "Balance ETB hin gahu" });
  }

  u.balanceEtb -= stake;
  u.owned.add(cardId);
  lockedCards.set(cardId, { userId: u.id, roundId: currentRound });

  res.json({ ok: true, balanceEtb: u.balanceEtb, owned: [...u.owned] });
});

app.listen(PORT, () => {
  console.log(`Tarik Bingo backend running on port ${PORT}`);
});
