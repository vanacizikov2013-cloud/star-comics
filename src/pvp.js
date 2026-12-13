// Арена: комната до 5 игроков с разными ставками.
// Поле делится пропорционально ставкам: ставка 25★ из банка 100★ = четверть поля.
// Шар падает в случайную точку поля, сегмент под ней определяет победителя.
// Победитель забирает банк минус комиссия. Очередь и ставки лежат в базе.
const crypto = require('crypto');
const D = require('./db');
const db = D.db;

db.exec(`
CREATE TABLE IF NOT EXISTS arena_rooms (id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS arena_players (room_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, bet INTEGER NOT NULL, joined_at INTEGER NOT NULL, PRIMARY KEY (room_id, tg_id));
CREATE TABLE IF NOT EXISTS pvp_results (tg_id INTEGER PRIMARY KEY, result TEXT NOT NULL, created_at INTEGER NOT NULL);
`);
// старая очередь 1 на 1 больше не используется: возвращаем застрявшие ставки
try {
  const old = db.prepare('SELECT tg_id, bet FROM pvp_queue').all();
  for (const o of old) D.tx(() => D.credit(o.tg_id, o.bet, 'pvp_refund'));
  db.exec('DELETE FROM pvp_queue');
} catch (e) { /* таблицы не было */ }

const RAKE = 0.1;            // комиссия с банка
const MAX_PLAYERS = 5;       // больше пяти — комната закрывается сразу
const ROOM_MS = 15 * 1000;   // сколько ждём, когда уже есть два игрока
const WAIT_MS = 60 * 1000;   // одинокого игрока возвращаем через это время

function nameOf(id) {
  const u = D.getUser(id) || {};
  return { id, name: u.first_name || u.username || 'Игрок', avatar: u.avatar || null };
}
function randUnit() { return crypto.randomInt(0, 2 ** 48 - 1) / 2 ** 48; }

function roomPlayers(roomId) {
  return db.prepare('SELECT tg_id, bet FROM arena_players WHERE room_id = ? ORDER BY joined_at, tg_id').all(roomId);
}
// Сегменты поля: доля каждого игрока = его ставка / банк
function layout(players) {
  const pot = players.reduce((s, p) => s + p.bet, 0);
  let acc = 0;
  return players.map((p) => {
    const from = acc / pot;
    acc += p.bet;
    return { ...nameOf(p.tg_id), bet: p.bet, from, to: acc / pot };
  });
}

function resolveRoom(room, players) {
  const pot = players.reduce((s, p) => s + p.bet, 0);
  const board = layout(players);
  const point = randUnit();
  const seg = board.find((s) => point >= s.from && point < s.to) || board[board.length - 1];
  const winnerId = seg.id;
  const payout = Math.floor(pot * (1 - RAKE));
  db.prepare("UPDATE arena_rooms SET status = 'done' WHERE id = ?").run(room.id);
  D.credit(winnerId, payout, 'win:arena');
  const ins = db.prepare("INSERT INTO games (tg_id, game, bet, state, payout, status, created_at) VALUES (?, 'arena', ?, ?, ?, ?, ?)");
  for (const p of players) {
    const won = p.tg_id === winnerId;
    ins.run(p.tg_id, p.bet, JSON.stringify({ room: room.id }), won ? payout : 0, won ? 'won' : 'lost', D.now());
  }
  const winner = nameOf(winnerId);
  for (const p of players) {
    const result = { status: 'matched', youWon: p.tg_id === winnerId, bet: p.bet, payout: p.tg_id === winnerId ? payout : 0, pot, point, board, winner };
    db.prepare('INSERT OR REPLACE INTO pvp_results (tg_id, result, created_at) VALUES (?, ?, ?)').run(p.tg_id, JSON.stringify(result), D.now());
  }
}

// Закрывает комнаты по времени: решает результат, возвращает одинокого игрока
function tick() {
  const rooms = db.prepare("SELECT * FROM arena_rooms WHERE status = 'open'").all();
  for (const r of rooms) {
    D.tx(() => {
      const players = roomPlayers(r.id);
      const age = D.now() - r.created_at;
      if (players.length >= MAX_PLAYERS || (players.length >= 2 && age >= ROOM_MS)) return resolveRoom(r, players);
      if (players.length === 0 || (players.length === 1 && age >= WAIT_MS)) {
        for (const p of players) D.credit(p.tg_id, p.bet, 'arena_refund');
        db.prepare('DELETE FROM arena_players WHERE room_id = ?').run(r.id);
        db.prepare("UPDATE arena_rooms SET status = 'cancelled' WHERE id = ?").run(r.id);
      }
    });
  }
}

function openRoomOf(tgId) {
  return db.prepare(`SELECT ap.room_id AS roomId, ap.bet, r.created_at AS createdAt
    FROM arena_players ap JOIN arena_rooms r ON r.id = ap.room_id
    WHERE ap.tg_id = ? AND r.status = 'open'`).get(tgId) || null;
}

function join(tgId, betRaw) {
  tick();
  const bet = Math.floor(Number(betRaw));
  if (!(bet >= 10 && bet <= 100000)) throw new Error('Ставка от 10 до 100000 ★');
  D.tx(() => {
    if (openRoomOf(tgId)) throw new Error('Ты уже в арене, дождись результата или отмени поиск');
    D.debit(tgId, bet, 'bet:arena');
    let room = db.prepare(`SELECT r.id, r.created_at FROM arena_rooms r
      WHERE r.status = 'open' AND (SELECT COUNT(*) FROM arena_players p WHERE p.room_id = r.id) < ?
      ORDER BY r.id LIMIT 1`).get(MAX_PLAYERS);
    if (!room) {
      const createdAt = D.now();
      const id = Number(db.prepare('INSERT INTO arena_rooms (created_at) VALUES (?)').run(createdAt).lastInsertRowid);
      room = { id, created_at: createdAt };
    }
    db.prepare('INSERT INTO arena_players (room_id, tg_id, bet, joined_at) VALUES (?, ?, ?, ?)').run(room.id, tgId, bet, D.now());
  });
  tick(); // если комната заполнилась, результат уже готов
  return state(tgId);
}

function state(tgId) {
  tick();
  const r = db.prepare('SELECT result FROM pvp_results WHERE tg_id = ?').get(tgId);
  if (r) {
    db.prepare('DELETE FROM pvp_results WHERE tg_id = ?').run(tgId);
    return { ...JSON.parse(r.result), balance: D.getBalance(tgId) };
  }
  const room = openRoomOf(tgId);
  if (!room) return { status: 'idle', balance: D.getBalance(tgId) };
  const players = roomPlayers(room.roomId);
  return {
    status: 'waiting',
    you: tgId,
    bet: room.bet,
    count: players.length,
    max: MAX_PLAYERS,
    pot: players.reduce((s, p) => s + p.bet, 0),
    board: layout(players),
    roundMs: Math.max(0, ROOM_MS - (D.now() - room.createdAt)),
    balance: D.getBalance(tgId),
  };
}

function cancel(tgId) {
  return D.tx(() => {
    const room = openRoomOf(tgId);
    if (room) {
      db.prepare('DELETE FROM arena_players WHERE room_id = ? AND tg_id = ?').run(room.roomId, tgId);
      D.credit(tgId, room.bet, 'arena_refund');
      if (roomPlayers(room.roomId).length === 0) db.prepare("UPDATE arena_rooms SET status = 'cancelled' WHERE id = ?").run(room.roomId);
    }
    return { status: 'idle', balance: D.getBalance(tgId) };
  });
}

module.exports = { join, state, cancel, tick, RAKE, MAX_PLAYERS, ROOM_MS, WAIT_MS };
