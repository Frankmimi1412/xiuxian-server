const express = require("express");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const WORLD_WIDTH = 10000;
const WORLD_HEIGHT = 10000;
const ZONE_SIZE = 200;
const ZONE_COLS = WORLD_WIDTH / ZONE_SIZE; // 50
const ZONE_ROWS = WORLD_HEIGHT / ZONE_SIZE; // 50
const MAX_MONSTERS_PER_ZONE = 3;
const PLAYER_MOVE_SPEED = 12.5; // 5 倍移速（原 2.5）

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function getZoneCoords(x, y) {
  const zx = clamp(Math.floor(x / ZONE_SIZE), 0, ZONE_COLS - 1);
  const zy = clamp(Math.floor(y / ZONE_SIZE), 0, ZONE_ROWS - 1);
  return { zx, zy, key: `${zx}_${zy}` };
}

function getZonePlayerCount(zx, zy, onlinePlayers, accounts) {
  let count = 0;
  for (const [, op] of onlinePlayers.entries()) {
    const acc = accounts.get(op.playerId);
    if (!acc || acc.isDead || acc.isBanned) continue;
    const z = getZoneCoords(acc.x, acc.y);
    if (z.zx === zx && z.zy === zy) count++;
  }
  return count;
}

function getMonsterProbabilitiesByPlayerCount(playerCount) {
  if (playerCount <= 1) return [0.03, 0.37, 0.6, 4, 95];
  if (playerCount === 2) return [0.06, 0.74, 1.2, 8, 90];
  if (playerCount === 3) return [0.12, 1.48, 2.4, 16, 80];
  if (playerCount === 4) return [0.24, 2.96, 4.8, 32, 60];
  if (playerCount === 5) return [0.48, 5.92, 9.6, 64, 20];
  if (playerCount === 6) return [1, 10, 20, 69, 0];
  if (playerCount === 7) return [5, 15, 25, 50, 0];
  if (playerCount === 8) return [10, 40, 50, 0, 0];
  if (playerCount === 9) return [20, 70, 10, 0, 0];
  if (playerCount === 10) return [50, 50, 0, 0, 0];
  return [100, 0, 0, 0, 0];
}

function respawnPlayerRandomly(acc, usePhoenixCard = false) {
  if (!usePhoenixCard) {
    acc.realm = "凡人";
    acc.attack = 1;
    acc.playerClass = null;
    acc.maxHp = 150;
  }
  acc.hp = acc.maxHp;
  acc.x = randomInt(100, WORLD_WIDTH - 100);
  acc.y = randomInt(120, WORLD_HEIGHT - 100);
  acc.isDead = false;
}

function tickWorld({ onlinePlayers, accounts, monsters, spawnMonsterInZone, tickCounter }) {
  // 1. 玩家移動（5 倍速）
  for (const [, op] of onlinePlayers.entries()) {
    const acc = accounts.get(op.playerId);
    if (!acc || acc.isDead || acc.isBanned) continue;
    acc.x = clamp(acc.x + op.inputDx * PLAYER_MOVE_SPEED, 20, WORLD_WIDTH - 20);
    acc.y = clamp(acc.y + op.inputDy * PLAYER_MOVE_SPEED, 95, WORLD_HEIGHT - 20);
  }

  // 2. 每 10 秒（50ms * 200）檢查 2500 區域並補怪至上限 3
  if (tickCounter % 200 === 0) {
    const zoneCounts = new Map();
    for (const m of monsters) {
      const z = getZoneCoords(m.x, m.y);
      zoneCounts.set(z.key, (zoneCounts.get(z.key) || 0) + 1);
    }
    for (let zy = 0; zy < ZONE_ROWS; zy++) {
      for (let zx = 0; zx < ZONE_COLS; zx++) {
        const key = `${zx}_${zy}`;
        const cur = zoneCounts.get(key) || 0;
        if (cur < MAX_MONSTERS_PER_ZONE) {
          monsters.push(spawnMonsterInZone(zx, zy));
          zoneCounts.set(key, cur + 1);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 管理員帳號密碼與 Token 設定
// 預設帳號：frankmimi1412@gmail.com（可透過環境變數 ADMIN_EMAIL / ADMIN_PASSWORD 覆蓋）
// ---------------------------------------------------------------------------
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "frankmimi1412@gmail.com").trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "Admin@123456";
const adminSessions = new Map(); // token -> { email, createdAt }
const auditLogs = [];

function addAuditLog(adminEmail, action, detail) {
  auditLogs.unshift({
    id: "log_" + crypto.randomBytes(4).toString("hex"),
    time: new Date().toISOString(),
    adminEmail,
    action,
    detail,
  });
  if (auditLogs.length > 200) {
    auditLogs.length = 200;
  }
}

function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const session = token ? adminSessions.get(token) : null;
  if (!session) {
    return res.status(401).json({ ok: false, error: "未通過管理員驗證，請先登入後臺" });
  }
  req.admin = session;
  next();
}

// ---------------------------------------------------------------------------
// 1. 遊戲數值與規則設定
// ---------------------------------------------------------------------------
const INITIAL_MAX_HP = 150;
const INITIAL_ATTACK = 1;
const INITIAL_GOLD = 0;

const CARD_NAMES = [
  "練氣卡",
  "築基卡",
  "金丹卡",
  "元嬰卡",
  "化神卡",
  "煉虛卡",
  "九轉鳳凰卡",
];

function createEmptyInventory() {
  return {
    "練氣卡": 0,
    "築基卡": 0,
    "金丹卡": 0,
    "元嬰卡": 0,
    "化神卡": 0,
    "煉虛卡": 0,
    "九轉鳳凰卡": 0,
  };
}

function getAttackCap(realm) {
  switch (realm) {
    case "凡人":
      return 10;
    case "練氣期":
      return 100;
    case "築基期(劍修)":
    case "築基期(體修)":
      return 1000;
    case "金丹期":
      return 10000;
    case "元嬰期":
      return 100000;
    case "化神期":
      return 1000000;
    default:
      return null;
  }
}

function getRequiredCard(realm) {
  switch (realm) {
    case "凡人":
      return "練氣卡";
    case "練氣期":
      return "築基卡";
    case "築基期(劍修)":
    case "築基期(體修)":
      return "金丹卡";
    case "金丹期":
      return "元嬰卡";
    case "元嬰期":
      return "化神卡";
    case "化神期":
      return "煉虛卡";
    default:
      return null;
  }
}

function rollMonsterTier() {
  const r = Math.random() * 100;
  if (r < 0.01) {
    const dmg = randomInt(1000000, 10000000);
    return { rank: "妖王", damage: dmg, maxHp: dmg * 100, gold: 1000000 };
  } else if (r < 0.1) {
    const dmg = randomInt(100000, 1000000);
    return { rank: "大統領", damage: dmg, maxHp: dmg * 100, gold: 100000 };
  } else if (r < 1.0) {
    const dmg = randomInt(1000, 100000);
    return { rank: "妖將", damage: dmg, maxHp: dmg * 100, gold: 10000 };
  } else if (r < 10.0) {
    const dmg = randomInt(10, 1000);
    return { rank: "妖兵", damage: dmg, maxHp: dmg * 100, gold: 100 };
  } else {
    const dmg = 1;
    return { rank: "野獸", damage: dmg, maxHp: dmg * 100, gold: 1 };
  }
}

function rollCardDrop() {
  const rollPct = Math.random() * 100;
  if (rollPct < 0.0001) return "九轉鳳凰卡";
  if (rollPct < 0.0011) return "煉虛卡";
  if (rollPct < 0.0061) return "化神卡";
  if (rollPct < 0.0161) return "元嬰卡";
  if (rollPct < 0.1161) return "金丹卡";
  if (rollPct < 1.1161) return "築基卡";
  if (rollPct < 11.1161) return "練氣卡";
  return null;
}


// ---------------------------------------------------------------------------
// 2. 記憶體狀態與玩家/交易所儲存
// ---------------------------------------------------------------------------
const accounts = new Map();
const onlinePlayers = new Map();
const socketToPlayerId = new Map();
const marketListings = new Map();
const monsters = [];

function createAccount(playerId, name) {
  const cleanName = String(name || "無名道友").trim().slice(0, 16) || "無名道友";
  const acc = {
    playerId,
    name: cleanName,
    x: 5000,
    y: 5000,
    hp: INITIAL_MAX_HP,
    maxHp: INITIAL_MAX_HP,
    attack: INITIAL_ATTACK,
    gold: INITIAL_GOLD,
    realm: "凡人",
    playerClass: null,
    hpRegenRate: 1 / 60,
    inventory: createEmptyInventory(),
    isDead: false,
    pvpEnabled: true,
    isBanned: false,
    lastAttackAt: 0,
  };
  accounts.set(playerId, acc);
  return acc;
}

function getOrCreateAccount(playerId, name) {
  let cleanId = String(playerId || "").trim();
  if (!cleanId) {
    cleanId = "p_" + crypto.randomBytes(6).toString("hex");
  }
  let acc = accounts.get(cleanId);
  if (!acc) {
    acc = createAccount(cleanId, name);
  } else if (name && String(name).trim()) {
    acc.name = String(name).trim().slice(0, 16);
  }
  return acc;
}

// 建立初始範例玩家與掛單方便測試後臺管理
const demoPlayer1 = createAccount("p_demo_001", "青雲劍客");
demoPlayer1.realm = "練氣期";
demoPlayer1.attack = 45;
demoPlayer1.gold = 2500;
demoPlayer1.inventory["築基卡"] = 2;
demoPlayer1.inventory["練氣卡"] = 3;

const demoPlayer2 = createAccount("p_demo_002", "玄冥散人");
demoPlayer2.realm = "築基期(體修)";
demoPlayer2.playerClass = "體修";
demoPlayer2.maxHp = 900;
demoPlayer2.hp = 900;
demoPlayer2.attack = 180;
demoPlayer2.gold = 12000;
demoPlayer2.inventory["金丹卡"] = 1;

function seedDemoListing(seller, itemName, price) {
  if ((seller.inventory[itemName] || 0) > 0) {
    seller.inventory[itemName] -= 1;
    const listingId = "lst_" + crypto.randomBytes(5).toString("hex");
    marketListings.set(listingId, {
      listingId,
      sellerId: seller.playerId,
      sellerName: seller.name,
      itemName,
      price,
      status: "ACTIVE",
      createdAt: Date.now(),
    });
  }
}
seedDemoListing(demoPlayer1, "築基卡", 1500);
seedDemoListing(demoPlayer2, "金丹卡", 12000);

function spawnMonster(index, avoidX = null, avoidY = null) {
  let x = randomInt(500, WORLD_WIDTH - 500);
  let y = randomInt(500, WORLD_HEIGHT - 500);

  if (avoidX !== null && avoidY !== null) {
    let guard = 0;
    while (Math.hypot(x - avoidX, y - avoidY) < 300 && guard < 50) {
      x = randomInt(200, WORLD_WIDTH - 200);
      y = randomInt(200, WORLD_HEIGHT - 200);
      guard++;
    }
  }

  const tier = rollMonsterTier();
  return {
    id: "m_" + index,
    x,
    y,
    hp: tier.maxHp,
    maxHp: tier.maxHp,
    speed: 2.5,
    rank: tier.rank,
    damage: tier.damage,
    gold: tier.gold,
    wanderTimer: 0,
    dx: 0,
    dy: 0,
  };
}

function spawnMonsterInZone(zx, zy) {
  const minX = Math.max(25, zx * ZONE_SIZE + 10);
  const maxX = Math.min(WORLD_WIDTH - 25, (zx + 1) * ZONE_SIZE - 10);
  const minY = Math.max(100, zy * ZONE_SIZE + 10);
  const maxY = Math.min(WORLD_HEIGHT - 25, (zy + 1) * ZONE_SIZE - 10);
  const x = randomInt(minX, Math.max(minX, maxX));
  const y = randomInt(minY, Math.max(minY, maxY));
  const playerCount = getZonePlayerCount(zx, zy, onlinePlayers, accounts);
  const [pKing, pPres, pGen, pSoldier] = getMonsterProbabilitiesByPlayerCount(playerCount);
  const r = Math.random() * 100;
  let tier;
  if (r < pKing) {
    const dmg = randomInt(1000000, 10000000);
    tier = { rank: "妖王", damage: dmg, maxHp: dmg * 100, gold: 1000000 };
  } else if (r < pKing + pPres) {
    const dmg = randomInt(100000, 1000000);
    tier = { rank: "大統領", damage: dmg, maxHp: dmg * 100, gold: 100000 };
  } else if (r < pKing + pPres + pGen) {
    const dmg = randomInt(1000, 100000);
    tier = { rank: "妖將", damage: dmg, maxHp: dmg * 100, gold: 10000 };
  } else if (r < pKing + pPres + pGen + pSoldier) {
    const dmg = randomInt(10, 1000);
    tier = { rank: "妖兵", damage: dmg, maxHp: dmg * 100, gold: 100 };
  } else {
    tier = { rank: "野獸", damage: 1, maxHp: 100, gold: 1 };
  }
  return {
    id: "m_" + (monsters.length + Math.floor(Math.random() * 100000)),
    x,
    y,
    hp: tier.maxHp,
    maxHp: tier.maxHp,
    speed: 2.5,
    rank: tier.rank,
    damage: tier.damage,
    gold: tier.gold,
    wanderTimer: 0,
    dx: 0,
    dy: 0,
  };
}

const MONSTER_COUNT = ZONE_COLS * ZONE_ROWS * 2;
for (let zy = 0; zy < ZONE_ROWS; zy++) {
  for (let zx = 0; zx < ZONE_COLS; zx++) {
    const cnt = randomInt(1, MAX_MONSTERS_PER_ZONE);
    for (let k = 0; k < cnt; k++) {
      monsters.push(spawnMonsterInZone(zx, zy));
    }
  }
}

// ---------------------------------------------------------------------------
// 3. 交易所核心邏輯
// ---------------------------------------------------------------------------
function getActiveListingsSorted() {
  return Array.from(marketListings.values())
    .filter((item) => item.status === "ACTIVE")
    .sort((a, b) => a.price - b.price || a.createdAt - b.createdAt);
}

function getAllListingsSorted() {
  return Array.from(marketListings.values()).sort((a, b) => b.createdAt - a.createdAt);
}

function createListing(sellerId, itemName, price) {
  const seller = accounts.get(sellerId);
  if (!seller) return { ok: false, error: "找不到賣家帳號" };
  if (seller.isBanned) return { ok: false, error: "帳號已被封鎖，無法上架" };
  if (!CARD_NAMES.includes(itemName)) return { ok: false, error: "僅支援突破卡與九轉鳳凰卡上架" };
  const numPrice = Math.floor(Number(price));
  if (!Number.isFinite(numPrice) || numPrice <= 0 || numPrice > 1000000000000) {
    return { ok: false, error: "售價必須為正整數" };
  }
  if ((seller.inventory[itemName] || 0) <= 0) {
    return { ok: false, error: `背包中沒有【${itemName}】可上架` };
  }

  seller.inventory[itemName] -= 1;
  const listingId = "lst_" + crypto.randomBytes(6).toString("hex");
  const listing = {
    listingId,
    sellerId: seller.playerId,
    sellerName: seller.name,
    itemName,
    price: numPrice,
    status: "ACTIVE",
    createdAt: Date.now(),
  };
  marketListings.set(listingId, listing);

  return { ok: true, listing };
}

function cancelListing(sellerId, listingId, isAdminOverride = false) {
  const listing = marketListings.get(listingId);
  if (!listing) return { ok: false, error: "找不到該筆掛單" };
  if (!isAdminOverride && listing.sellerId !== sellerId) {
    return { ok: false, error: "只能下架自己的掛單" };
  }
  if (listing.status !== "ACTIVE") {
    return { ok: false, error: "該掛單已售出或已下架" };
  }

  listing.status = "CANCELLED";
  const seller = accounts.get(listing.sellerId);
  if (seller) {
    seller.inventory[listing.itemName] = (seller.inventory[listing.itemName] || 0) + 1;
  }

  return { ok: true, listing };
}

const buyingLocks = new Set();

function buyListing(buyerId, listingId) {
  if (buyingLocks.has(listingId)) {
    return { ok: false, error: "此商品正在交易中，請稍後再試" };
  }
  buyingLocks.add(listingId);

  try {
    const buyer = accounts.get(buyerId);
    const listing = marketListings.get(listingId);

    if (!buyer) return { ok: false, error: "找不到買家帳號" };
    if (buyer.isBanned) return { ok: false, error: "帳號已被封鎖，無法購買" };
    if (!listing || listing.status !== "ACTIVE") return { ok: false, error: "該商品已售出或已下架" };
    if (listing.sellerId === buyerId) return { ok: false, error: "不能購買自己上架的商品" };
    if (buyer.gold < listing.price) return { ok: false, error: `金幣不足！需要 ${listing.price} 金幣` };

    buyer.gold -= listing.price;
    buyer.inventory[listing.itemName] = (buyer.inventory[listing.itemName] || 0) + 1;
    listing.status = "SOLD";
    listing.buyerId = buyer.playerId;
    listing.buyerName = buyer.name;
    listing.soldAt = Date.now();

    const seller = accounts.get(listing.sellerId);
    let sellerOnlineSocketId = null;
    if (seller) {
      seller.gold += listing.price;
      for (const [sid, pId] of socketToPlayerId.entries()) {
        if (pId === seller.playerId) {
          sellerOnlineSocketId = sid;
          break;
        }
      }
    }

    return {
      ok: true,
      listing,
      sellerId: listing.sellerId,
      sellerOnlineSocketId,
    };
  } finally {
    buyingLocks.delete(listingId);
  }
}

// ---------------------------------------------------------------------------
// 4. 管理員登入與後臺管理 API
// ---------------------------------------------------------------------------
app.post("/api/admin/login", (req, res) => {
  const email = String((req.body && req.body.email) || "").trim().toLowerCase();
  const password = String((req.body && req.body.password) || "");

  if (email !== ADMIN_EMAIL || password !== ADMIN_PASSWORD) {
    return res.status(401).json({ ok: false, error: "管理員帳號或密碼錯誤" });
  }

  const token = crypto.randomBytes(24).toString("hex");
  adminSessions.set(token, { email, createdAt: Date.now() });
  addAuditLog(email, "登入後臺", "管理員成功登入");

  return res.json({
    ok: true,
    token,
    admin: { email },
  });
});

app.post("/api/admin/logout", requireAdmin, (req, res) => {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.slice(7).trim();
  adminSessions.delete(token);
  addAuditLog(req.admin.email, "登出後臺", "管理員登出");
  return res.json({ ok: true });
});

app.get("/api/admin/overview", requireAdmin, (req, res) => {
  const playerList = Array.from(accounts.values()).map((acc) => {
    const isOnline = Array.from(socketToPlayerId.values()).includes(acc.playerId);
    return {
      playerId: acc.playerId,
      name: acc.name,
      realm: acc.realm,
      playerClass: acc.playerClass,
      attack: acc.attack,
      hp: Math.round(acc.hp),
      maxHp: Math.round(acc.maxHp),
      gold: acc.gold,
      x: Math.round(acc.x),
      y: Math.round(acc.y),
      isOnline,
      isDead: acc.isDead,
      isBanned: acc.isBanned,
      inventory: { ...acc.inventory },
    };
  });

  return res.json({
    ok: true,
    stats: {
      totalAccounts: accounts.size,
      onlinePlayers: onlinePlayers.size,
      activeListings: getActiveListingsSorted().length,
      totalListings: marketListings.size,
    },
    players: playerList,
    listings: getAllListingsSorted(),
    logs: auditLogs,
  });
});

// 後臺修改玩家金幣、攻擊力、境界或封鎖狀態
app.post("/api/admin/player/update", requireAdmin, (req, res) => {
  const { playerId, goldDelta, attackSet, realmSet, isBanned } = req.body || {};
  const acc = accounts.get(playerId);
  if (!acc) {
    return res.status(404).json({ ok: false, error: "找不到該玩家" });
  }

  const changes = [];
  if (typeof goldDelta === "number" && Number.isFinite(goldDelta)) {
    acc.gold = Math.max(0, Math.floor(acc.gold + goldDelta));
    changes.push(`金幣變動 ${goldDelta >= 0 ? "+" : ""}${goldDelta} (現有 ${acc.gold})`);
  }
  if (typeof attackSet === "number" && Number.isFinite(attackSet) && attackSet >= 1) {
    acc.attack = Math.floor(attackSet);
    changes.push(`攻擊力設為 ${acc.attack}`);
  }
  if (typeof realmSet === "string" && realmSet.trim()) {
    acc.realm = realmSet.trim();
    changes.push(`境界設為 ${acc.realm}`);
  }
  if (typeof isBanned === "boolean") {
    acc.isBanned = isBanned;
    changes.push(isBanned ? "封鎖帳號" : "解除封鎖");
    if (isBanned) {
      for (const [sid, pId] of socketToPlayerId.entries()) {
        if (pId === acc.playerId) {
          io.to(sid).emit("game:notify", { text: "⛔ 你的帳號已被管理員停權" });
          io.sockets.sockets.get(sid)?.disconnect(true);
        }
      }
    }
  }

  for (const [sid, pId] of socketToPlayerId.entries()) {
    if (pId === acc.playerId) {
      io.to(sid).emit("player:state", { player: serializePrivateState(acc) });
    }
  }

  const detail = `玩家 ${acc.name} (${acc.playerId})：${changes.join("、") || "無變更"}`;
  addAuditLog(req.admin.email, "修改玩家", detail);
  return res.json({ ok: true, detail });
});

// 後臺發放或調整玩家卡牌
app.post("/api/admin/player/card", requireAdmin, (req, res) => {
  const { playerId, cardName, delta } = req.body || {};
  const acc = accounts.get(playerId);
  if (!acc) return res.status(404).json({ ok: false, error: "找不到該玩家" });
  if (!CARD_NAMES.includes(cardName)) return res.status(400).json({ ok: false, error: "無效的卡牌名稱" });

  const d = Math.floor(Number(delta));
  if (!Number.isFinite(d) || d === 0) return res.status(400).json({ ok: false, error: "數量變動不可為 0" });

  acc.inventory[cardName] = Math.max(0, (acc.inventory[cardName] || 0) + d);

  for (const [sid, pId] of socketToPlayerId.entries()) {
    if (pId === acc.playerId) {
      io.to(sid).emit("player:state", { player: serializePrivateState(acc) });
      io.to(sid).emit("game:notify", {
        text: `🎁 管理員調整你的【${cardName}】${d > 0 ? "+" + d : d} 張`,
      });
    }
  }

  const detail = `玩家 ${acc.name} (${acc.playerId})【${cardName}】${d > 0 ? "+" + d : d}（現有 ${acc.inventory[cardName]}）`;
  addAuditLog(req.admin.email, "調整卡牌", detail);
  return res.json({ ok: true, detail });
});

// 後臺強制下架交易所掛單
app.post("/api/admin/market/force_cancel", requireAdmin, (req, res) => {
  const { listingId } = req.body || {};
  const listing = marketListings.get(listingId);
  const result = cancelListing(listing ? listing.sellerId : null, listingId, true);
  if (!result.ok) {
    return res.status(400).json(result);
  }

  const seller = accounts.get(result.listing.sellerId);
  if (seller) {
    for (const [sid, pId] of socketToPlayerId.entries()) {
      if (pId === seller.playerId) {
        io.to(sid).emit("player:state", { player: serializePrivateState(seller) });
        io.to(sid).emit("game:notify", {
          text: `⚠️ 你上架的【${result.listing.itemName}】已被管理員下架並退回背包`,
        });
      }
    }
  }

  io.emit("market:updated", { listings: getActiveListingsSorted() });
  const detail = `強制下架掛單 ${listingId}（${result.listing.itemName}，賣家 ${result.listing.sellerName}）`;
  addAuditLog(req.admin.email, "下架掛單", detail);
  return res.json({ ok: true, detail });
});

// 後臺動態設定場上怪物總數（可增加或減少）
app.post("/api/admin/monsters/set", requireAdmin, (req, res) => {
  const targetCount = Math.floor(Number((req.body && req.body.count) ?? MONSTER_COUNT));
  if (!Number.isFinite(targetCount) || targetCount < 0 || targetCount > 7500) {
    return res.status(400).json({ ok: false, error: "怪物數量需介於 0 到 7500 之間" });
  }

  while (monsters.length < targetCount) {
    monsters.push(spawnMonster(monsters.length));
  }

  if (monsters.length > targetCount) {
    monsters.length = targetCount;
  }

  // 重新整理 id 避免重複
  monsters.forEach((m, idx) => {
    m.id = "m_" + idx;
  });

  io.emit("world:state", {
    players: Array.from(onlinePlayers.values())
      .map((op) => {
        const acc = accounts.get(op.playerId);
        return acc ? serializePublicPlayer(acc, op.socketId) : null;
      })
      .filter(Boolean),
    monsters: monsters.map(serializePublicMonster),
    onlineCount: onlinePlayers.size,
  });

  const detail = `將場上怪物總數調整為 ${monsters.length} 隻`;
  addAuditLog(req.admin.email, "調整怪物數量", detail);
  return res.json({ ok: true, count: monsters.length, detail });
});

// ---------------------------------------------------------------------------
// 5. 玩家端交易所 REST API
// ---------------------------------------------------------------------------
app.get("/api/market", (req, res) => {
  const { itemName } = req.query;
  let list = getActiveListingsSorted();
  if (itemName && CARD_NAMES.includes(String(itemName))) {
    list = list.filter((l) => l.itemName === String(itemName));
  }
  res.json({ ok: true, listings: list });
});

app.post("/api/market/list", (req, res) => {
  const { playerId, itemName, price } = req.body || {};
  const result = createListing(playerId, itemName, price);
  if (!result.ok) return res.status(400).json(result);
  io.emit("market:updated", { listings: getActiveListingsSorted() });
  return res.json(result);
});

app.post("/api/market/buy", (req, res) => {
  const { playerId, listingId } = req.body || {};
  const result = buyListing(playerId, listingId);
  if (!result.ok) return res.status(400).json(result);
  io.emit("market:updated", { listings: getActiveListingsSorted() });
  return res.json(result);
});

// ---------------------------------------------------------------------------
// 5.5 靜態檔案服務（放在 /admin、/play 路由之前，讓 /Home%20Screen.jpg 可被讀取）
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
app.use(express.static(__dirname));

// ---------------------------------------------------------------------------
// 6. Socket.io 即時多人連線與走動/PvP
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] },
});

function serializePublicPlayer(acc, socketId) {
  return {
    socketId,
    playerId: acc.playerId,
    name: acc.name,
    x: acc.x,
    y: acc.y,
    hp: Math.round(acc.hp),
    maxHp: Math.round(acc.maxHp),
    attack: acc.attack,
    realm: acc.realm,
    playerClass: acc.playerClass,
    isDead: acc.isDead,
    pvpEnabled: acc.pvpEnabled,
  };
}

function serializePrivateState(acc) {
  return {
    playerId: acc.playerId,
    name: acc.name,
    x: acc.x,
    y: acc.y,
    hp: acc.hp,
    maxHp: acc.maxHp,
    attack: acc.attack,
    gold: acc.gold,
    realm: acc.realm,
    playerClass: acc.playerClass,
    inventory: { ...acc.inventory },
    isDead: acc.isDead,
    pvpEnabled: acc.pvpEnabled,
  };
}

function serializePublicMonster(m) {
  const ratio = m.maxHp > 0 ? clamp(m.hp / m.maxHp, 0, 1) : 0;
  return {
    id: m.id,
    x: m.x,
    y: m.y,
    hpRatio: Number(ratio.toFixed(4)),
  };
}

function handlePlayerDeath(acc, socketId, killerName = null) {
  if (acc.isDead) return;
  acc.hp = 0;
  acc.isDead = true;
  io.to(socketId).emit("player:died", {
    killerName,
    hasPhoenixCard: (acc.inventory["九轉鳳凰卡"] || 0) > 0,
    state: serializePrivateState(acc),
  });
}

io.on("connection", (socket) => {
  socket.on("player:join", (payload = {}) => {
    const acc = getOrCreateAccount(payload.playerId, payload.name);
    if (acc.isBanned) {
      socket.emit("game:notify", { text: "⛔ 你的帳號已被停權，無法進入修仙界" });
      socket.disconnect(true);
      return;
    }

    socketToPlayerId.set(socket.id, acc.playerId);
    onlinePlayers.set(socket.id, {
      socketId: socket.id,
      playerId: acc.playerId,
      inputDx: 0,
      inputDy: 0,
    });

    socket.emit("game:init", {
      socketId: socket.id,
      world: { width: WORLD_WIDTH, height: WORLD_HEIGHT },
      player: serializePrivateState(acc),
      players: Array.from(onlinePlayers.values())
        .map((op) => {
          const a = accounts.get(op.playerId);
          return a ? serializePublicPlayer(a, op.socketId) : null;
        })
        .filter(Boolean),
      monsters: monsters.map(serializePublicMonster),
      listings: getActiveListingsSorted(),
    });

    socket.broadcast.emit("player:joined", {
      player: serializePublicPlayer(acc, socket.id),
      onlineCount: onlinePlayers.size,
    });
  });

  socket.on("player:move", (data = {}) => {
    const playerId = socketToPlayerId.get(socket.id);
    const acc = playerId ? accounts.get(playerId) : null;
    const op = onlinePlayers.get(socket.id);
    if (!acc || !op || acc.isDead || acc.isBanned) return;

    if (typeof data.dx === "number" && typeof data.dy === "number") {
      const mag = Math.hypot(data.dx, data.dy);
      if (mag > 0.001) {
        op.inputDx = clamp(data.dx / mag, -1, 1);
        op.inputDy = clamp(data.dy / mag, -1, 1);
      } else {
        op.inputDx = 0;
        op.inputDy = 0;
      }
    }
  });

  socket.on("player:toggle_pvp", (data = {}) => {
    const playerId = socketToPlayerId.get(socket.id);
    const acc = playerId ? accounts.get(playerId) : null;
    if (!acc) return;
    acc.pvpEnabled = Boolean(data.enabled);
    socket.emit("player:state", { player: serializePrivateState(acc) });
  });

  socket.on("pvp:attack", (data = {}) => {
    const attackerId = socketToPlayerId.get(socket.id);
    const attacker = attackerId ? accounts.get(attackerId) : null;
    if (!attacker || attacker.isDead || attacker.isBanned || !attacker.pvpEnabled) return;

    const now = Date.now();
    if (now - attacker.lastAttackAt < 250) return;

    const targetSocketId = data.targetSocketId;
    const targetPlayerId = socketToPlayerId.get(targetSocketId);
    const target = targetPlayerId ? accounts.get(targetPlayerId) : null;
    if (!target || target.isDead || target.playerId === attacker.playerId) return;
    if (!target.pvpEnabled) {
      socket.emit("game:notify", { text: `🛡️ 【${target.name}】未開啟互相攻擊模式` });
      return;
    }

    const dist = Math.hypot(attacker.x - target.x, attacker.y - target.y);
    if (dist > (data.isSword ? 130 : 95)) return;

    attacker.lastAttackAt = now;
    const dmg = data.isSword
      ? Math.max(1, Math.floor(attacker.attack * 0.5))
      : attacker.attack;
    target.hp = Math.max(0, target.hp - dmg);

    io.emit("pvp:hit", {
      attackerName: attacker.name,
      targetSocketId,
      targetName: target.name,
      damage: dmg,
      targetHp: Math.round(target.hp),
      targetMaxHp: Math.round(target.maxHp),
    });

    if (Math.round(target.hp) <= 0) {
      handlePlayerDeath(target, targetSocketId, attacker.name);
      io.emit("game:notify", {
        text: `⚔️ 道友【${attacker.name}】擊敗了【${target.name}】！`,
      });
    }
  });

  socket.on("market:list", (data = {}) => {
    const playerId = socketToPlayerId.get(socket.id);
    const result = createListing(playerId, data.itemName, data.price);
    if (!result.ok) {
      socket.emit("game:notify", { text: `❌ ${result.error}` });
      return;
    }
    const acc = accounts.get(playerId);
    socket.emit("player:state", { player: serializePrivateState(acc) });
    socket.emit("game:notify", {
      text: `📦 已上架【${result.listing.itemName}】，售價 ${result.listing.price} 金幣`,
    });
    io.emit("market:updated", { listings: getActiveListingsSorted() });
  });

  socket.on("market:cancel", (data = {}) => {
    const playerId = socketToPlayerId.get(socket.id);
    const result = cancelListing(playerId, data.listingId, false);
    if (!result.ok) {
      socket.emit("game:notify", { text: `❌ ${result.error}` });
      return;
    }
    const acc = accounts.get(playerId);
    socket.emit("player:state", { player: serializePrivateState(acc) });
    socket.emit("game:notify", {
      text: `↩️ 已下架【${result.listing.itemName}】，卡牌已退回背包`,
    });
    io.emit("market:updated", { listings: getActiveListingsSorted() });
  });

  socket.on("market:buy", (data = {}) => {
    const buyerId = socketToPlayerId.get(socket.id);
    const result = buyListing(buyerId, data.listingId);
    if (!result.ok) {
      socket.emit("game:notify", { text: `❌ ${result.error}` });
      return;
    }
    const buyerAcc = accounts.get(buyerId);
    socket.emit("player:state", { player: serializePrivateState(buyerAcc) });
    socket.emit("game:notify", {
      text: `🛒 成功購入【${result.listing.itemName}】(-${result.listing.price}金)`,
    });
    if (result.sellerOnlineSocketId) {
      const sellerAcc = accounts.get(result.sellerId);
      io.to(result.sellerOnlineSocketId).emit("player:state", {
        player: serializePrivateState(sellerAcc),
      });
      io.to(result.sellerOnlineSocketId).emit("game:notify", {
        text: `💰 交易所捷報！你上架的【${result.listing.itemName}】已售出 (+${result.listing.price}金)`,
      });
    }
    io.emit("market:updated", { listings: getActiveListingsSorted() });
  });

  socket.on("player:revive", (data = {}) => {
    const playerId = socketToPlayerId.get(socket.id);
    const acc = playerId ? accounts.get(playerId) : null;
    if (!acc || !acc.isDead) return;

    if (data.usePhoenixCard) {
      if ((acc.inventory["九轉鳳凰卡"] || 0) <= 0) {
        socket.emit("game:notify", { text: "❌ 您沒有九轉鳳凰卡！" });
        return;
      }
      acc.inventory["九轉鳳凰卡"] -= 1;
      acc.hp = acc.maxHp;
      acc.x = randomInt(100, WORLD_WIDTH - 100);
      acc.y = randomInt(120, WORLD_HEIGHT - 100);
      acc.isDead = false;
    } else {
      acc.realm = "凡人";
      acc.attack = INITIAL_ATTACK;
      acc.playerClass = null;
      acc.maxHp = INITIAL_MAX_HP;
      acc.hp = INITIAL_MAX_HP;
      acc.hpRegenRate = 1 / 60;
      acc.x = randomInt(100, WORLD_WIDTH - 100);
      acc.y = randomInt(120, WORLD_HEIGHT - 100);
      acc.isDead = false;
    }
    socket.emit("player:state", { player: serializePrivateState(acc) });
  });

  socket.on("player:breakthrough", () => {
    const playerId = socketToPlayerId.get(socket.id);
    const acc = playerId ? accounts.get(playerId) : null;
    if (!acc || acc.isDead) return;

    const reqCard = getRequiredCard(acc.realm);
    const cap = getAttackCap(acc.realm);
    if (!reqCard || cap === null || acc.attack < cap || (acc.inventory[reqCard] || 0) <= 0) {
      socket.emit("game:notify", { text: "❌ 尚未符合突破條件或缺少突破卡！" });
      return;
    }

    acc.inventory[reqCard] -= 1;
    if (acc.realm === "凡人") {
      acc.realm = "練氣期";
      acc.maxHp *= 2.0;
      acc.hp = acc.maxHp;
      acc.hpRegenRate *= 2.0;
    } else if (acc.realm === "練氣期") {
      acc.maxHp = 600.0;
      acc.hp = acc.maxHp;
      acc.hpRegenRate *= 1.5;
      socket.emit("player:choose_class", { player: serializePrivateState(acc) });
      return;
    } else if (acc.realm === "築基期(劍修)" || acc.realm === "築基期(體修)") {
      acc.realm = "金丹期";
      acc.maxHp *= 2.0;
      acc.hp = acc.maxHp;
      acc.hpRegenRate *= 2.0;
    } else if (acc.realm === "金丹期") {
      acc.realm = "元嬰期";
      acc.maxHp *= 2.0;
      acc.hp = acc.maxHp;
      acc.hpRegenRate *= 2.0;
    } else if (acc.realm === "元嬰期") {
      acc.realm = "化神期";
      acc.maxHp *= 2.5;
      acc.hp = acc.maxHp;
      acc.hpRegenRate *= 2.5;
    } else if (acc.realm === "化神期") {
      acc.realm = "煉虛期";
      acc.maxHp *= 3.0;
      acc.hp = acc.maxHp;
      acc.hpRegenRate *= 3.0;
    }
    socket.emit("player:state", { player: serializePrivateState(acc) });
    socket.emit("game:notify", { text: `🎉 突破成功！目前境界：【${acc.realm}】` });
  });

  socket.on("player:select_class", (data = {}) => {
    const playerId = socketToPlayerId.get(socket.id);
    const acc = playerId ? accounts.get(playerId) : null;
    if (!acc || acc.isDead) return;

    if (data.chosenClass === "劍修") {
      acc.playerClass = "劍修";
      acc.realm = "築基期(劍修)";
    } else if (data.chosenClass === "體修") {
      acc.playerClass = "體修";
      acc.realm = "築基期(體修)";
      acc.maxHp = 900;
      acc.hp = 900;
    }
    socket.emit("player:state", { player: serializePrivateState(acc) });
  });

  socket.on("disconnect", () => {
    socketToPlayerId.delete(socket.id);
    onlinePlayers.delete(socket.id);
    io.emit("player:left", {
      socketId: socket.id,
      onlineCount: onlinePlayers.size,
    });
  });
});

// ---------------------------------------------------------------------------
// 7. 伺服器主迴圈
// ---------------------------------------------------------------------------
const TICK_MS = 50;
let tickCounter = 0;

setInterval(() => {
  tickCounter++;
  const speed = PLAYER_MOVE_SPEED;

  for (const [, op] of onlinePlayers.entries()) {
    const acc = accounts.get(op.playerId);
    if (!acc || acc.isDead || acc.isBanned) continue;

    if (acc.hp < acc.maxHp) {
      acc.hp = Math.min(acc.maxHp, acc.hp + acc.hpRegenRate * 3);
    }
    acc.x = clamp(acc.x + op.inputDx * speed, 20, WORLD_WIDTH - 20);
    acc.y = clamp(acc.y + op.inputDy * speed, 95, WORLD_HEIGHT - 20);
  }

  for (let i = 0; i < monsters.length; i++) {
    const m = monsters[i];
    let nearestPlayer = null;
    let nearestOp = null;
    let nearestDist = Infinity;

    for (const [, op] of onlinePlayers.entries()) {
      const acc = accounts.get(op.playerId);
      if (!acc || acc.isDead || acc.isBanned) continue;
      const d = Math.hypot(acc.x - m.x, acc.y - m.y);
      if (d < nearestDist) {
        nearestDist = d;
        nearestPlayer = acc;
        nearestOp = op;
      }
    }

    if (nearestPlayer && nearestDist < 400) {
      if (nearestDist > 1) {
        m.x += ((nearestPlayer.x - m.x) / nearestDist) * m.speed;
        m.y += ((nearestPlayer.y - m.y) / nearestDist) * m.speed;
      }
      m.wanderTimer = 0;
    } else {
      if (m.wanderTimer <= 0) {
        const dirs = [-1, 0, 1];
        m.dx = dirs[randomInt(0, 2)] * m.speed;
        m.dy = dirs[randomInt(0, 2)] * m.speed;
        m.wanderTimer = 40;
      }
      m.x += m.dx;
      m.y += m.dy;
      m.wanderTimer--;
    }

    m.x = clamp(m.x, 20, WORLD_WIDTH - 20);
    m.y = clamp(m.y, 95, WORLD_HEIGHT - 20);

    if (nearestPlayer && nearestOp && nearestDist <= 42) {
      m.hp -= nearestPlayer.attack;
      nearestPlayer.hp = Math.max(0, nearestPlayer.hp - m.damage);

      if (Math.round(nearestPlayer.hp) <= 0) {
        handlePlayerDeath(nearestPlayer, nearestOp.socketId, m.rank);
      }

      if (m.hp <= 0) {
        nearestPlayer.gold += m.gold;
        const droppedCard = rollCardDrop();
        if (droppedCard) {
          nearestPlayer.inventory[droppedCard] = (nearestPlayer.inventory[droppedCard] || 0) + 1;
        }

        const cap = getAttackCap(nearestPlayer.realm);
        const reqCard = getRequiredCard(nearestPlayer.realm);
        const isCapped = cap !== null && nearestPlayer.attack >= cap;

        let notifyMsg = "";
        if (isCapped) {
          notifyMsg = `💰+${m.gold}金 | ⚠️ 攻達${cap}！請用【${reqCard}】突破`;
        } else {
          nearestPlayer.attack += 1;
          notifyMsg = droppedCard
            ? `🎉 獲得【${droppedCard}】！(金幣+${m.gold})`
            : `⚔️ 妖獸伏誅！攻:${nearestPlayer.attack} 金幣+${m.gold}`;
        }

        io.to(nearestOp.socketId).emit("game:notify", { text: notifyMsg });
        io.to(nearestOp.socketId).emit("player:state", {
          player: serializePrivateState(nearestPlayer),
        });
        const z = getZoneCoords(m.x, m.y);
        monsters[i] = spawnMonsterInZone(z.zx, z.zy);
      }
    }
  }
 
  if (tickCounter % 200 === 0) {
    tickWorld({ onlinePlayers, accounts, monsters, spawnMonsterInZone, tickCounter });
  }

  if (tickCounter % 2 === 0) {
    const publicPlayers = Array.from(onlinePlayers.values())
      .map((op) => {
        const acc = accounts.get(op.playerId);
        return acc ? serializePublicPlayer(acc, op.socketId) : null;
      })
      .filter(Boolean);

    io.emit("world:state", {
      players: publicPlayers,
      monsters: monsters.map(serializePublicMonster),
      onlineCount: onlinePlayers.size,
    });
  }
}, TICK_MS);

// 提供簡易後臺管理網頁
app.get("/admin", (req, res) => {
  res.sendFile(path.join(__dirname, "admin.html"));
});

// 提供玩家端遊玩網頁
app.get("/play", (req, res) => {
  res.sendFile(path.join(__dirname, "play.html"));
});

server.listen(PORT, () => {
  console.log(`🚀 伺服器已啟動：http://localhost:${PORT}`);
  console.log(`🛡️ 後臺管理網頁：http://localhost:${PORT}/admin`);
  console.log(`🔑 預設管理員信箱：${ADMIN_EMAIL}`);
});