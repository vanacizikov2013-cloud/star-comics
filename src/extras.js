// Достижения и открытые титулы, таблица лидеров, раздачи, призы за неделю, аватарки, защита от автокликера.
const D = require('./db');
const db = D.db;

db.exec(`
CREATE TABLE IF NOT EXISTS user_achievements (tg_id INTEGER, code TEXT, unlocked_at INTEGER, PRIMARY KEY (tg_id, code));
CREATE TABLE IF NOT EXISTS giveaways (id INTEGER PRIMARY KEY AUTOINCREMENT, amount INTEGER NOT NULL, winners INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS giveaway_claims (gid INTEGER, tg_id INTEGER, PRIMARY KEY (gid, tg_id));
`);
try { db.exec('ALTER TABLE users ADD COLUMN avatar TEXT'); } catch (e) { /* уже есть */ }

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_TITLE = 'Звёздный новичок';

// ---------- достижения (титулы открываются только здесь) ----------
const ACHIEVEMENTS = [
  { code: 'first_deposit', name: 'Первое пополнение', reward: 10, title: 'Инвестор', check: (u) => u.deposits >= 1 },
  { code: 'first_win', name: 'Первая победа', reward: 5, title: 'Удачливый', check: (u) => u.wins >= 1 },
  { code: 'games_10', name: 'Десять игр', reward: 10, title: 'Игрок', check: (u) => u.games >= 10 },
  { code: 'games_100', name: 'Сотня игр', reward: 50, title: 'Ветеран', check: (u) => u.games >= 100 },
  { code: 'refs_3', name: 'Три друга', reward: 20, title: 'Амбассадор', check: (u) => u.friends >= 3 },
  { code: 'nft_owned', name: 'Первый НФТ', reward: 15, title: 'Коллекционер', check: (u) => u.nfts >= 1 },
];

function userStats(tgId) {
  const one = (sql, ...a) => db.prepare(sql).get(...a).n;
  return {
    games: one('SELECT COUNT(*) AS n FROM games WHERE tg_id = ?', tgId),
    wins: one('SELECT COUNT(*) AS n FROM games WHERE tg_id = ? AND payout > 0', tgId),
    deposits: one("SELECT COUNT(*) AS n FROM ledger WHERE tg_id = ? AND reason LIKE 'deposit:%'", tgId),
    friends: D.referralStats(tgId).friends,
    nfts: one("SELECT COUNT(*) AS n FROM inventory WHERE tg_id = ?", tgId),
  };
}

// Проверяет условия и выдаёт награды за новые достижения. Возвращает список новых.
function checkAchievements(tgId) {
  const stats = userStats(tgId);
  const got = new Set(db.prepare('SELECT code FROM user_achievements WHERE tg_id = ?').all(tgId).map((r) => r.code));
  const unlocked = [];
  for (const a of ACHIEVEMENTS) {
    if (got.has(a.code) || !a.check(stats)) continue;
    D.tx(() => {
      db.prepare('INSERT INTO user_achievements (tg_id, code, unlocked_at) VALUES (?, ?, ?)').run(tgId, a.code, D.now());
      if (a.reward > 0) D.credit(tgId, a.reward, `ach:${a.code}`);
    });
    unlocked.push(a);
  }
  return unlocked;
}

function titlesOf(tgId) {
  const got = new Set(db.prepare('SELECT code FROM user_achievements WHERE tg_id = ?').all(tgId).map((r) => r.code));
  return [DEFAULT_TITLE, ...ACHIEVEMENTS.filter((a) => got.has(a.code)).map((a) => a.title)];
}

function setTitle(tgId, title) {
  if (!titlesOf(tgId).includes(title)) throw new Error('Этот титул ещё не открыт');
  db.prepare('UPDATE users SET title = ? WHERE tg_id = ?').run(title, tgId);
  return title;
}

// ---------- профиль ----------
function profile(tgId) {
  checkAchievements(tgId);
  const u = D.getUser(tgId);
  const got = new Set(db.prepare('SELECT code FROM user_achievements WHERE tg_id = ?').all(tgId).map((r) => r.code));
  const stats = userStats(tgId);
  return {
    id: tgId,
    name: u.first_name || u.username || 'Игрок',
    username: u.username || null,
    avatar: u.avatar || null,
    title: u.title,
    titles: titlesOf(tgId),
    achievements: ACHIEVEMENTS.map((a) => ({ code: a.code, name: a.name, reward: a.reward, title: a.title, unlocked: got.has(a.code) })),
    stats: { games: stats.games, wins: stats.wins, winrate: stats.games ? Math.round((stats.wins / stats.games) * 100) : 0 },
  };
}

// ---------- таблица лидеров: кто выиграл больше всего звёзд ----------
function leaderboard(period = 'week', limit = 20) {
  const since = period === 'all' ? 0 : Date.now() - WEEK_MS;
  return db.prepare(`
    SELECT g.tg_id AS id, u.first_name AS name, u.username, u.avatar, u.title, SUM(g.payout) AS won
    FROM games g JOIN users u ON u.tg_id = g.tg_id
    WHERE g.created_at >= ? AND g.payout > 0 AND u.banned = 0
    GROUP BY g.tg_id ORDER BY won DESC LIMIT ?`).all(since, limit)
    .map((r, i) => ({ place: i + 1, ...r, name: r.name || r.username || 'Игрок' }));
}

// ---------- призы за топ-3 недели (задаёт админ в боте) ----------
function getPrizes() {
  try { return JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'lb_prizes'").get() || {}).value || '[]'); } catch (e) { return []; }
}
function setPrizes(arr) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('lb_prizes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(arr));
}
// Выплата за текущую неделю один раз. Возвращает список выплат.
function payWeeklyPrizes() {
  const wk = String(Math.floor(Date.now() / WEEK_MS));
  const paid = (db.prepare("SELECT value FROM settings WHERE key = 'lb_paid_week'").get() || {}).value;
  if (paid === wk) throw new Error('Призы за эту неделю уже выплачены');
  const prizes = getPrizes();
  const top = leaderboard('week', 3);
  const payouts = [];
  D.tx(() => {
    top.forEach((row, i) => {
      const amount = Number(prizes[i] || 0);
      if (amount > 0) { D.credit(row.id, amount, `lb_prize:${wk}:${i + 1}`); payouts.push({ place: i + 1, id: row.id, name: row.name, amount }); }
    });
    db.prepare("INSERT INTO settings (key, value) VALUES ('lb_paid_week', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(wk);
  });
  return payouts;
}

// ---------- раздачи: первые N нажавших получают по amount ★ ----------
function createGiveaway(amount, winners) {
  return db.prepare('INSERT INTO giveaways (amount, winners, created_at) VALUES (?, ?, ?)').run(amount, winners, D.now()).lastInsertRowid;
}
function claimGiveaway(gid, tgId) {
  return D.tx(() => {
    const g = db.prepare('SELECT * FROM giveaways WHERE id = ?').get(gid);
    if (!g) throw new Error('Раздача не найдена');
    if (db.prepare('SELECT 1 FROM giveaway_claims WHERE gid = ? AND tg_id = ?').get(gid, tgId)) throw new Error('Ты уже забрал');
    if (g.claimed >= g.winners) throw new Error('Раздача закрыта, все места заняты');
    db.prepare('INSERT INTO giveaway_claims (gid, tg_id) VALUES (?, ?)').run(gid, tgId);
    db.prepare('UPDATE giveaways SET claimed = claimed + 1 WHERE id = ?').run(gid);
    D.credit(tgId, g.amount, `giveaway:${gid}`);
    return g.amount;
  });
}

// ---------- защита от автокликера: не чаще одного действия в 300 мс ----------
const lastAction = new Map();
function rateOk(tgId) {
  const t = Date.now();
  const prev = lastAction.get(tgId) || 0;
  if (t - prev < 300) return false;
  lastAction.set(tgId, t);
  return true;
}

module.exports = {
  ACHIEVEMENTS, checkAchievements, titlesOf, setTitle, profile,
  leaderboard, getPrizes, setPrizes, payWeeklyPrizes,
  createGiveaway, claimGiveaway, rateOk,
};
