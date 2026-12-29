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
    WHERE g.created_at >= ? AND g.payout > 0
    GROUP BY g.tg_id ORDER BY won DESC LIMIT ?`).all(since, limit)
    .map((r, i) => ({ place: i + 1, ...r, name: r.name || r.username || 'Игрок' }));
}

// ---------- топы недели: депозиты, рефералы, ставки ----------
const TOP_KINDS = ['deposit', 'refs', 'bets', 'bonus'];
const TOP_TITLES = { deposit: 'Топ по депозитам', refs: 'Топ по рефералам', bets: 'Топ по ставкам', bonus: 'Топ по бонусным ставкам' };
// Киевское время: неделя с понедельника 00:00 до воскресенья 23:59
function kyivParts(t) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' });
  const p = {};
  for (const x of f.formatToParts(new Date(t))) p[x.type] = x.value;
  return p;
}
function kyivOffsetMs(t) {
  const p = kyivParts(t);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - (t - (t % 60000));
}
const WD = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
function weekBounds(t = Date.now()) {
  const p = kyivParts(t);
  const dIdx = WD[p.weekday];
  const midnightUtc = Date.UTC(+p.year, +p.month - 1, +p.day - dIdx);
  const start = midnightUtc - kyivOffsetMs(t);
  const sp = kyivParts(start);
  const key = `${sp.year}-${sp.month}-${sp.day}`;
  return { start, end: start + WEEK_MS, key };
}
// Запрос по каждой категории: возвращает (id, value) за период
function topSql(kind) {
  if (kind === 'deposit') return "SELECT x.id AS id, SUM(x.value) AS value FROM (SELECT l.tg_id AS id, l.delta AS value, l.created_at AS at FROM ledger l WHERE l.reason LIKE 'deposit:%' UNION ALL SELECT g.tg_id AS id, g.amount AS value, g.created_at AS at FROM deposit_grants g) x WHERE x.at >= ? AND x.at < ? GROUP BY x.id";
  if (kind === 'bets') return "SELECT l.tg_id AS id, SUM(-l.delta) AS value FROM ledger l WHERE l.reason LIKE 'bet:%' AND l.delta < 0 AND l.created_at >= ? AND l.created_at < ? GROUP BY l.tg_id";
  if (kind === 'bonus') return "SELECT l.tg_id AS id, SUM(-l.delta) AS value FROM ledger l WHERE l.reason LIKE 'bonus-bet:%' AND l.delta < 0 AND l.created_at >= ? AND l.created_at < ? GROUP BY l.tg_id";
  if (kind === 'refs') return "SELECT u.referrer AS id, COUNT(*) AS value FROM users u WHERE u.referrer IS NOT NULL AND u.created_at >= ? AND u.created_at < ? GROUP BY u.referrer";
  throw new Error('Неизвестный топ');
}
function topsFor(kind, limit = 10, period = 'week') {
  if (!TOP_KINDS.includes(kind)) throw new Error('Неизвестный топ');
  const w = weekBounds();
  const from = period === 'all' ? 0 : w.start;
  const to = period === 'all' ? 9e15 : w.end;
  return db.prepare(`
    SELECT t.id, t.value, x.first_name AS name, x.username, x.avatar
    FROM (${topSql(kind)}) t JOIN users x ON x.tg_id = t.id
    WHERE x.banned = 0 AND t.value > 0
    ORDER BY t.value DESC LIMIT ?`).all(from, to, limit)
    .map((r, i) => ({ place: i + 1, id: r.id, name: r.name || r.username || 'Игрок', username: r.username, avatar: r.avatar, value: Math.round(r.value) }));
}
// Для совместимости со старым вызовом: топ по ставкам за неделю
function leaderboard(period = 'week', limit = 20) {
  return topsFor('bets', limit, period);
}

// Призы: { deposit: [1м, 2м, 3м], refs: [...], bets: [...] } в ★ (задаёт админ в боте)
function getPrizes() {
  try {
    const v = JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'prizes_v2'").get() || {}).value || '{}');
    return { deposit: v.deposit || [], refs: v.refs || [], bets: v.bets || [], bonus: v.bonus || [] };
  } catch (e) { return { deposit: [], refs: [], bets: [], bonus: [] }; }
}
function setPrizes(kind, arr) {
  if (!TOP_KINDS.includes(kind)) throw new Error('Неизвестный топ');
  const all = getPrizes();
  all[kind] = arr.slice(0, 3).map((x) => Math.max(0, Math.floor(Number(x) || 0)));
  db.prepare("INSERT INTO settings (key, value) VALUES ('prizes_v2', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(all));
}
// Выплата за неделю: один раз на каждую неделю. force=true — вручную, даже если неделя ещё идёт.
function payWeekly(force = false) {
  const w = weekBounds();
  const paid = (db.prepare("SELECT value FROM settings WHERE key = 'prizes_paid_key'").get() || {}).value;
  if (paid === w.key) { if (force) throw new Error('Призы за эту неделю уже выплачены'); return []; }
  const prizes = getPrizes();
  const payouts = [];
  D.tx(() => {
    for (const kind of TOP_KINDS) {
      const top = topsFor(kind, 3, 'week');
      top.forEach((row, i) => {
        const amount = Number(prizes[kind][i] || 0);
        if (amount > 0) {
          D.credit(row.id, amount, `prize:${kind}:${w.key}:${i + 1}`);
          payouts.push({ kind, place: i + 1, id: row.id, name: row.name, amount });
        }
      });
    }
    db.prepare("INSERT INTO settings (key, value) VALUES ('prizes_paid_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(w.key);
  });
  return payouts;
}
// Автовыплата: в воскресенье 23:59 по Киеву. Вызывается таймером бота.
function payDue(now = Date.now()) {
  const w = weekBounds(now);
  if (now < w.end - 60000) return [];
  return payWeekly(false);
}
// Данные для экрана «Топ» в приложении
function topView(kind) {
  const w = weekBounds();
  return { kind, title: TOP_TITLES[kind], rows: topsFor(kind, 10, 'week'), prizes: getPrizes()[kind], endsAt: w.end };
}

// ---------- обязательная подписка: каналы, без которых бот не работает ----------
function getChannels() {
  try { return JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'mandatory_channels'").get() || {}).value || '[]'); } catch (e) { return []; }
}
function saveChannels(arr) {
  db.prepare("INSERT INTO settings (key, value) VALUES ('mandatory_channels', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(arr));
}
function addChannel(ch) {
  const list = getChannels();
  if (list.some((c) => String(c.chat) === String(ch.chat))) throw new Error('Этот канал уже в списке');
  list.push(ch);
  saveChannels(list);
}
function removeChannel(index) {
  const list = getChannels();
  if (!list[index]) throw new Error('Канал не найден');
  const [removed] = list.splice(index, 1);
  saveChannels(list);
  return removed;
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

// статистика игр за период (реальный кошелёк): ставки, выплаты, фактический возврат; бонусные ставки отдельно
function gameStats(sinceMs) {
  const bets = db.prepare("SELECT substr(reason, 5) AS g, SUM(-delta) AS s FROM ledger WHERE reason LIKE 'bet:%' AND delta < 0 AND created_at >= ? GROUP BY g").all(sinceMs);
  const wins = db.prepare("SELECT substr(reason, 5) AS g, SUM(delta) AS s FROM ledger WHERE reason LIKE 'win:%' AND delta > 0 AND created_at >= ? GROUP BY g").all(sinceMs);
  const map = {};
  for (const r of bets) map[r.g] = { game: r.g, bets: r.s, wins: 0 };
  for (const r of wins) { map[r.g] = map[r.g] || { game: r.g, bets: 0, wins: 0 }; map[r.g].wins = r.s; }
  const rows = Object.values(map).map((x) => ({ ...x, rtp: x.bets > 0 ? x.wins / x.bets : null })).sort((a, b) => b.bets - a.bets);
  const bon = db.prepare("SELECT COALESCE(SUM(CASE WHEN reason LIKE 'bonus-bet:%' AND delta < 0 THEN -delta ELSE 0 END), 0) AS b, COALESCE(SUM(CASE WHEN reason LIKE 'bonus-win:%' AND delta > 0 THEN delta ELSE 0 END), 0) AS w FROM ledger WHERE created_at >= ?").get(sinceMs);
  return { rows, bonus: { bets: bon.b, wins: bon.w } };
}

module.exports = {
  ACHIEVEMENTS, checkAchievements, titlesOf, setTitle, profile,
  getChannels, addChannel, removeChannel,
  leaderboard, topsFor, topView, TOP_KINDS, TOP_TITLES, getPrizes, setPrizes, payWeekly, payDue, gameStats,
  createGiveaway, claimGiveaway, rateOk,
};
