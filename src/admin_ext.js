// Расширение админ-панели: свои подарки, управление кейсами и промокодами, статистика, игроки.
const D = require('./db');

D.db.exec(`CREATE TABLE IF NOT EXISTS gifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  price INTEGER NOT NULL,
  img TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
)`);

const GIFT_BASE = 100000; // id своих подарков, чтобы не пересекаться с каталогом
function giftImgUrl(fid) {
  return fid ? `${process.env.PUBLIC_URL || 'https://star-comics-api.onrender.com'}/api/img/${fid}` : null;
}
function loadGifts() {
  for (const g of D.db.prepare('SELECT * FROM gifts WHERE active = 1').all()) {
    if (!D.catalog.find((n) => n.id === GIFT_BASE + g.id)) {
      D.catalog.push({ id: GIFT_BASE + g.id, name: g.name, price: g.price, status: 'Маркет', note: 'свой подарок', img: g.img });
    }
  }
}
function addGift({ name, price, photoFileId }) {
  const r = D.db.prepare('INSERT INTO gifts (name, price, img, created_at) VALUES (?, ?, ?, ?)')
    .run(name, price, giftImgUrl(photoFileId), D.now());
  loadGifts();
  return GIFT_BASE + Number(r.lastInsertRowid);
}
function listGifts() {
  return D.db.prepare('SELECT * FROM gifts ORDER BY id DESC LIMIT 30').all();
}
function setGiftActive(id, v) {
  D.db.prepare('UPDATE gifts SET active = ? WHERE id = ?').run(v ? 1 : 0, id);
  const cat = D.catalog.findIndex((n) => n.id === GIFT_BASE + id);
  if (!v && cat >= 0) D.catalog.splice(cat, 1);
  if (v) loadGifts();
}

function listAllCases() {
  return D.db.prepare('SELECT id, name, price, rtp, active FROM cases ORDER BY id DESC LIMIT 30').all();
}
function toggleCase(id) {
  D.db.prepare('UPDATE cases SET active = 1 - active WHERE id = ?').run(id);
  return D.db.prepare('SELECT active FROM cases WHERE id = ?').get(id);
}

function listPromos() {
  return D.db.prepare('SELECT code, kind, value, max_uses, used FROM promos ORDER BY rowid DESC LIMIT 30').all();
}
function disablePromo(code) {
  D.db.prepare('UPDATE promos SET max_uses = used WHERE code = ?').run(code);
}

function stats() {
  const one = (sql, ...a) => Object.values(D.db.prepare(sql).get(...a))[0] || 0;
  const bets = one("SELECT COALESCE(SUM(bet),0) FROM games WHERE game != 'arena'");
  const payouts = one("SELECT COALESCE(SUM(payout),0) FROM games WHERE game != 'arena'");
  return {
    users: one('SELECT COUNT(*) FROM users'),
    activeDay: one('SELECT COUNT(*) FROM users WHERE created_at > ?', D.now() - 86400000),
    deposits: one('SELECT COALESCE(SUM(amount),0) FROM deposits WHERE credited = 1'),
    withdrawnDone: one("SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status = 'done' AND kind = 'stars'"),
    pendingWd: one("SELECT COUNT(*) FROM withdrawals WHERE status = 'pending'"),
    games: one('SELECT COUNT(*) FROM games'),
    bets, payouts,
    houseProfit: bets - payouts,
  };
}

function userInfo(tgId) {
  const u = D.getUser(tgId);
  if (!u) return null;
  const one = (sql, ...a) => Object.values(D.db.prepare(sql).get(...a))[0] || 0;
  return {
    ...u,
    games: one('SELECT COUNT(*) FROM games WHERE tg_id = ?', tgId),
    deposited: one('SELECT COALESCE(SUM(amount),0) FROM deposits WHERE tg_id = ? AND credited = 1', tgId),
    refs: one('SELECT COUNT(*) FROM users WHERE referrer = ?', tgId),
  };
}
function setBanned(tgId, v) {
  D.db.prepare('UPDATE users SET banned = ? WHERE tg_id = ?').run(v ? 1 : 0, tgId);
}
function adjustStars(tgId, amount, note) {
  if (amount > 0) D.credit(tgId, amount, `admin:${note}`);
  else D.debit(tgId, -amount, `admin:${note}`);
  return D.getBalance(tgId);
}

loadGifts();
module.exports = { addGift, listGifts, setGiftActive, loadGifts, listAllCases, toggleCase, listPromos, disablePromo, stats, userInfo, setBanned, adjustStars, GIFT_BASE };
