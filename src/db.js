// База данных (SQLite) и все операции с балансом. Вся денежная логика только здесь.
const { DatabaseSync } = require('node:sqlite'); // встроенный SQLite, Node 22.13+
const path = require('path');
const fs = require('fs');

const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'casino.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

// Восстановление из бэкапа: бот кладёт файл <база>.restore и перезапускает процесс.
// Здесь, до открытия базы, файл подменяет текущую базу.
const RESTORE_PATH = dbPath + '.restore';
let restored = false;
if (fs.existsSync(RESTORE_PATH)) {
  for (const suffix of ['-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  fs.renameSync(RESTORE_PATH, dbPath);
  restored = true;
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  tg_id INTEGER PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  balance INTEGER NOT NULL DEFAULT 0,
  deposit_bonus INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT 'Звёздный новичок',
  skins TEXT NOT NULL DEFAULT '["classic"]',
  banned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inventory (
  uid TEXT PRIMARY KEY,
  tg_id INTEGER NOT NULL,
  nft_id INTEGER NOT NULL,
  source TEXT,
  won_at INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'held'
);
CREATE INDEX IF NOT EXISTS inv_user ON inventory(tg_id, status);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER, delta INTEGER, reason TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  kind TEXT NOT NULL,            -- 'stars' | 'nft'
  amount INTEGER,
  nft_uid TEXT,
  nft_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | done | rejected
  created_at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE TABLE IF NOT EXISTS deposits (
  payload TEXT PRIMARY KEY,
  tg_id INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  credited INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  game TEXT NOT NULL,
  bet INTEGER NOT NULL,
  state TEXT,
  payout INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  price INTEGER NOT NULL,
  rtp REAL NOT NULL DEFAULT 0.6,
  img TEXT,
  items TEXT NOT NULL,           -- JSON: [{type:'stars',amount,weight}|{type:'nft',nftId,weight}]
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS promos (
  code TEXT PRIMARY KEY,
  kind TEXT NOT NULL,            -- 'percent' | 'stars' | 'mickey'
  value TEXT NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1,
  used INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS promo_uses (code TEXT, tg_id INTEGER, PRIMARY KEY (code, tg_id));
CREATE TABLE IF NOT EXISTS advent (
  tg_id INTEGER, day INTEGER, reward TEXT, opened_at INTEGER,
  PRIMARY KEY (tg_id, day)
);
CREATE TABLE IF NOT EXISTS music (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  file_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS crash_rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  crash_point REAL NOT NULL,
  created_at INTEGER NOT NULL
);
`);

// задания и рефералы
db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  reward INTEGER NOT NULL,
  url TEXT NOT NULL,
  chat TEXT,                      -- @username канала для проверки подписки, либо NULL
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_claims (task_id INTEGER, tg_id INTEGER, PRIMARY KEY (task_id, tg_id));
`);
try { db.exec('ALTER TABLE users ADD COLUMN referrer INTEGER'); } catch (e) { /* колонка уже есть */ }

const REF_JOIN_BONUS = 5;   // ★ рефереру за регистрацию друга
const REF_PCT = 10;         // % от пополнений друга рефереру

const now = () => Date.now();
// транзакции с поддержкой вложенности (SAVEPOINT)
let txDepth = 0;
function tx(fn) {
  const sp = `sp${txDepth}`;
  db.exec(txDepth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
  txDepth++;
  try {
    const r = fn();
    txDepth--;
    db.exec(txDepth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
    return r;
  } catch (e) {
    txDepth--;
    db.exec(txDepth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
    throw e;
  }
}

// ---------- настройки и RTP ----------
const DEFAULT_RTP = 0.6; // 60%
const GAMES_WITH_RTP = ['mines', 'rocket', 'case', 'advent', 'upgrade', 'coin', 'eggs', 'wheel', 'chicken', 'penalty', 'pvp', 'scratch', 'poker', 'trade', 'tirage', 'aviator'];

function getSetting(key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}
function getRtp(game) {
  return Number(getSetting(`rtp:${game}`, DEFAULT_RTP));
}
function setRtp(game, value) {
  if (!GAMES_WITH_RTP.includes(game)) throw new Error('Неизвестная игра');
  const v = Number(value);
  if (!(v > 0 && v <= 1)) throw new Error('RTP должен быть от 0 до 1');
  setSetting(`rtp:${game}`, v);
}
const getMinWithdraw = () => Number(getSetting('min_withdraw_stars', 100));

// ---------- пользователи и баланс ----------
function upsertUser(tgUser) {
  const t = now();
  db.prepare(`INSERT INTO users (tg_id, username, first_name, created_at) VALUES (?, ?, ?, ?)
              ON CONFLICT(tg_id) DO UPDATE SET username = excluded.username, first_name = excluded.first_name`)
    .run(tgUser.id, tgUser.username || null, tgUser.first_name || null, t);
  return getUser(tgUser.id);
}
function getUser(tgId) {
  const u = db.prepare('SELECT * FROM users WHERE tg_id = ?').get(tgId);
  if (u) u.skins = JSON.parse(u.skins);
  return u;
}
function addLedger(tgId, delta, reason) {
  db.prepare('INSERT INTO ledger (tg_id, delta, reason, created_at) VALUES (?, ?, ?, ?)').run(tgId, delta, reason, now());
}
// Списание: кидает ошибку, если денег не хватает. Всегда вызывать внутри tx().
function debit(tgId, amount, reason) {
  amount = Math.floor(amount);
  if (!(amount > 0)) throw new Error('Некорректная сумма');
  const r = db.prepare('UPDATE users SET balance = balance - ? WHERE tg_id = ? AND balance >= ? AND banned = 0')
    .run(amount, tgId, amount);
  if (r.changes === 0) throw new Error('Недостаточно звёзд');
  addLedger(tgId, -amount, reason);
}
function credit(tgId, amount, reason) {
  amount = Math.floor(amount);
  if (amount <= 0) return;
  db.prepare('UPDATE users SET balance = balance + ? WHERE tg_id = ?').run(amount, tgId);
  addLedger(tgId, amount, reason);
}
function getBalance(tgId) {
  return getUser(tgId).balance;
}

// ---------- NFT и инвентарь ----------
const catalog = require('./nft_catalog.json');
const nftById = (id) => catalog.find((n) => n.id === id) || null;
const HOLD_MS = 20 * 60 * 1000;

function addNft(tgId, nftId, source, holdMs = HOLD_MS) {
  const uid = 'inv-' + require('crypto').randomBytes(8).toString('hex');
  const t = now();
  db.prepare(`INSERT INTO inventory (uid, tg_id, nft_id, source, won_at, available_at, status)
              VALUES (?, ?, ?, ?, ?, ?, 'held')`).run(uid, tgId, nftId, source, t, t + holdMs);
  return uid;
}
function listInventory(tgId) {
  return db.prepare("SELECT uid, nft_id, available_at, status FROM inventory WHERE tg_id = ? AND status IN ('held','withdraw_requested') ORDER BY won_at DESC")
    .all(tgId)
    .map((r) => ({ ...r, nft: nftById(r.nft_id), holdLeftMs: Math.max(0, r.available_at - now()) }));
}
function getInventoryItem(tgId, uid) {
  return db.prepare('SELECT * FROM inventory WHERE uid = ? AND tg_id = ?').get(uid, tgId);
}
// NFT для ставки: переводим в статус in_bet, из инвентаря не выдаём
function lockNftForBet(tgId, uid) {
  const item = getInventoryItem(tgId, uid);
  if (!item || item.status !== 'held') throw new Error('NFT недоступен');
  db.prepare("UPDATE inventory SET status = 'in_bet' WHERE uid = ?").run(uid);
  return item;
}
function sellNft(tgId, uid) {
  return tx(() => {
    const item = getInventoryItem(tgId, uid);
    if (!item || item.status !== 'held') throw new Error('NFT нельзя продать');
    const nft = nftById(item.nft_id);
    if (!nft || nft.price == null) throw new Error('У NFT нет цены');
    db.prepare("UPDATE inventory SET status = 'sold' WHERE uid = ?").run(uid);
    credit(tgId, nft.price, `sell_nft:${item.nft_id}`);
    return nft.price;
  });
}
function requestNftWithdraw(tgId, uid) {
  return tx(() => {
    const item = getInventoryItem(tgId, uid);
    if (!item || item.status !== 'held') throw new Error('NFT недоступен для вывода');
    if (item.available_at > now()) throw new Error('NFT ещё на холде');
    db.prepare("UPDATE inventory SET status = 'withdraw_requested' WHERE uid = ?").run(uid);
    db.prepare("INSERT INTO withdrawals (tg_id, kind, nft_uid, nft_id, created_at) VALUES (?, 'nft', ?, ?, ?)")
      .run(tgId, uid, item.nft_id, now());
    return true;
  });
}
function requestStarsWithdraw(tgId, amount) {
  amount = Math.floor(Number(amount));
  if (!(amount >= getMinWithdraw())) throw new Error(`Минимум ${getMinWithdraw()} ★`);
  return tx(() => {
    debit(tgId, amount, 'withdraw_stars_request');
    db.prepare("INSERT INTO withdrawals (tg_id, kind, amount, created_at) VALUES (?, 'stars', ?, ?)")
      .run(tgId, amount, now());
    return getBalance(tgId);
  });
}
// Админ: отметить заявку выполненной или отклонить (при отклонении вернуть звёзды/NFT)
function resolveWithdrawal(id, ok) {
  return tx(() => {
    const w = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
    if (!w || w.status !== 'pending') throw new Error('Заявка уже обработана или не найдена');
    if (ok) {
      db.prepare("UPDATE withdrawals SET status = 'done', done_at = ? WHERE id = ?").run(now(), id);
      if (w.kind === 'nft') db.prepare("UPDATE inventory SET status = 'withdrawn' WHERE uid = ?").run(w.nft_uid);
    } else {
      db.prepare("UPDATE withdrawals SET status = 'rejected', done_at = ? WHERE id = ?").run(now(), id);
      if (w.kind === 'stars') credit(w.tg_id, w.amount, `withdraw_rejected:${id}`);
      if (w.kind === 'nft') db.prepare("UPDATE inventory SET status = 'held' WHERE uid = ?").run(w.nft_uid);
    }
    return w;
  });
}
function pendingWithdrawals() {
  return db.prepare("SELECT * FROM withdrawals WHERE status = 'pending' ORDER BY created_at ASC").all();
}

// ---------- пополнение звёздами ----------
function createDeposit(tgId, amount) {
  const payload = `dep:${tgId}:${require('crypto').randomBytes(6).toString('hex')}`;
  db.prepare('INSERT INTO deposits (payload, tg_id, amount, created_at) VALUES (?, ?, ?, ?)').run(payload, tgId, amount, now());
  return payload;
}
// Вызывает бот после successful_payment. Применяет процент пополнения, если он был выдан (адвент/промо).
function creditDeposit(payload, telegramChargeId) {
  return tx(() => {
    const d = db.prepare('SELECT * FROM deposits WHERE payload = ?').get(payload);
    if (!d) throw new Error('Неизвестный платёж');
    if (d.credited) return { already: true };
    db.prepare('UPDATE deposits SET credited = 1 WHERE payload = ?').run(payload);
    const user = getUser(d.tg_id);
    const bonusPct = user.deposit_bonus || 0;
    const bonus = Math.floor((d.amount * bonusPct) / 100);
    if (bonusPct) db.prepare('UPDATE users SET deposit_bonus = 0 WHERE tg_id = ?').run(d.tg_id);
    credit(d.tg_id, d.amount, `deposit:${telegramChargeId || payload}`);
    if (bonus > 0) credit(d.tg_id, bonus, `deposit_bonus:${bonusPct}%`);
    payReferralCut(d.tg_id, d.amount);
    return { amount: d.amount, bonus, tgId: d.tg_id };
  });
}

// ---------- кейсы ----------
function listCases() {
  return db.prepare('SELECT * FROM cases WHERE active = 1 ORDER BY price ASC').all()
    .map((c) => ({ ...c, items: JSON.parse(c.items) }));
}
function getCase(id) {
  const c = db.prepare('SELECT * FROM cases WHERE id = ? AND active = 1').get(id);
  return c ? { ...c, items: JSON.parse(c.items) } : null;
}
function createCase({ name, price, rtp, img, items }) {
  const r = db.prepare('INSERT INTO cases (name, price, rtp, img, items, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, price, rtp, img || null, JSON.stringify(items), now());
  return r.lastInsertRowid;
}

// ---------- промокоды ----------
function redeemPromo(tgId, code) {
  code = String(code || '').trim().toUpperCase();
  return tx(() => {
    const p = db.prepare('SELECT * FROM promos WHERE code = ?').get(code);
    if (!p) throw new Error('Промокод не найден');
    if (p.expires_at && p.expires_at < now()) throw new Error('Промокод истёк');
    if (p.used >= p.max_uses) throw new Error('Промокод закончился');
    if (db.prepare('SELECT 1 FROM promo_uses WHERE code = ? AND tg_id = ?').get(code, tgId)) throw new Error('Ты уже активировал этот код');
    db.prepare('INSERT INTO promo_uses (code, tg_id) VALUES (?, ?)').run(code, tgId);
    db.prepare('UPDATE promos SET used = used + 1 WHERE code = ?').run(code);
    let msg;
    if (p.kind === 'stars') {
      credit(tgId, Number(p.value), `promo:${code}`);
      msg = `+${p.value} ★ на баланс`;
    } else if (p.kind === 'percent') {
      // +X% к следующему пополнению (суммируется, максимум 50%)
      db.prepare('UPDATE users SET deposit_bonus = MIN(50, deposit_bonus + ?) WHERE tg_id = ?').run(Number(p.value), tgId);
      msg = `+${p.value}% к следующему пополнению`;
    } else if (p.kind === 'mickey') {
      const u = getUser(tgId);
      if (!u.skins.includes(p.value)) u.skins.push(p.value);
      db.prepare('UPDATE users SET skins = ? WHERE tg_id = ?').run(JSON.stringify(u.skins), tgId);
      msg = `Скин Микки «${p.value}» получен`;
    }
    return msg;
  });
}
function createPromo({ code, kind, value, maxUses = 1, expiresAt = null }) {
  db.prepare('INSERT INTO promos (code, kind, value, max_uses, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(String(code).toUpperCase(), kind, String(value), maxUses, expiresAt);
}

// ---------- адвент ----------
function lastAdventOpen(tgId) {
  const r = db.prepare('SELECT MAX(opened_at) AS t FROM advent WHERE tg_id = ?').get(tgId);
  return r && r.t ? r.t : 0;
}
function adventOpened(tgId) {
  return db.prepare('SELECT day, reward FROM advent WHERE tg_id = ?').all(tgId)
    .reduce((acc, r) => { acc[r.day] = JSON.parse(r.reward); return acc; }, {});
}

// ---------- рефералы ----------
// Вызывается только для нового пользователя, который пришёл по ссылке ref_<id>
function setReferrer(tgId, refId) {
  return tx(() => {
    const me = getUser(tgId);
    if (!me || me.referrer || refId === tgId) return false;
    if (!getUser(refId)) return false;
    db.prepare('UPDATE users SET referrer = ? WHERE tg_id = ?').run(refId, tgId);
    credit(refId, REF_JOIN_BONUS, `ref_join:${tgId}`);
    return true;
  });
}
// Процент от пополнения друга уходит рефереру
function payReferralCut(tgId, amount) {
  const u = getUser(tgId);
  if (!u || !u.referrer) return 0;
  const cut = Math.floor((amount * REF_PCT) / 100);
  if (cut > 0) credit(u.referrer, cut, `ref_cut:${tgId}`);
  return cut;
}
function referralStats(tgId) {
  const friends = db.prepare('SELECT COUNT(*) AS n FROM users WHERE referrer = ?').get(tgId).n;
  const income = db.prepare("SELECT COALESCE(SUM(delta), 0) AS s FROM ledger WHERE tg_id = ? AND reason LIKE 'ref_%'").get(tgId).s;
  return { friends, income, joinBonus: REF_JOIN_BONUS, pct: REF_PCT };
}

// ---------- задания ----------
function createTask({ title, reward, url, chat }) {
  return db.prepare('INSERT INTO tasks (title, reward, url, chat, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(title, reward, url, chat || null, now()).lastInsertRowid;
}
function listTasks(tgId) {
  return db.prepare(`SELECT t.id, t.title, t.reward, t.url, t.chat,
                       (SELECT 1 FROM task_claims c WHERE c.task_id = t.id AND c.tg_id = ?) AS done
                     FROM tasks t WHERE t.active = 1 ORDER BY t.id`)
    .all(tgId).map((t) => ({ ...t, done: !!t.done }));
}
function getTask(id) {
  return db.prepare('SELECT * FROM tasks WHERE id = ? AND active = 1').get(id) || null;
}
// Награда выдаётся один раз. Проверку подписки делает вызывающий код до этого вызова.
function claimTask(tgId, taskId) {
  return tx(() => {
    const t = getTask(taskId);
    if (!t) throw new Error('Задание не найдено');
    if (db.prepare('SELECT 1 FROM task_claims WHERE task_id = ? AND tg_id = ?').get(taskId, tgId)) throw new Error('Награда уже получена');
    db.prepare('INSERT INTO task_claims (task_id, tg_id) VALUES (?, ?)').run(taskId, tgId);
    credit(tgId, t.reward, `task:${taskId}`);
    return t.reward;
  });
}

module.exports = {
  dbPath, restored,
  db, tx, now,
  setReferrer, payReferralCut, referralStats,
  createTask, listTasks, getTask, claimTask,
  DEFAULT_RTP, GAMES_WITH_RTP, getSetting, setSetting, getRtp, setRtp, getMinWithdraw,
  upsertUser, getUser, debit, credit, getBalance, addLedger,
  nftById, catalog, HOLD_MS, addNft, listInventory, getInventoryItem, lockNftForBet, sellNft,
  requestNftWithdraw, requestStarsWithdraw, resolveWithdrawal, pendingWithdrawals,
  createDeposit, creditDeposit,
  listCases, getCase, createCase,
  redeemPromo, createPromo,
  lastAdventOpen, adventOpened,
  addMusic: (title, fileId) => db.prepare('INSERT INTO music (title, file_id, created_at) VALUES (?, ?, ?)').run(title, fileId, now()),
  listMusic: () => db.prepare('SELECT id, title FROM music ORDER BY id ASC').all(),
  getMusic: (id) => db.prepare('SELECT id, title, file_id FROM music WHERE id = ?').get(id) || null,
  allUserIds: () => db.prepare('SELECT tg_id FROM users WHERE banned = 0').all().map((r) => r.tg_id),
  getWithdrawal: (id) => db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id),
  getDeposit: (payload) => db.prepare('SELECT * FROM deposits WHERE payload = ?').get(payload),
};
