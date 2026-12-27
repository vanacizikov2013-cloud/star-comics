// Трейдинг 1 минута: курс считает сервер и тикает постоянно (не зависит от игроков).
// Ставка списывается сразу, расчёт через 60 сек по курсу сервера. Выплата ×1.8.
const D = require('./db');

D.db.exec(`
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  dir TEXT NOT NULL,
  amount INTEGER NOT NULL,
  entry REAL NOT NULL,
  exit REAL,
  end_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  payout INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS trades_tg ON trades (tg_id, status);`);

const DURATION_MS = 60 * 1000;
const MULT = 1.8;
const MIN_BET = 1;
const MAX_BET = 1000;
const TICK_MS = 650;
const CANDLE_MS = 8000;
const START_PRICE = 2.1441;
const MIN_PRICE = 1.2;
const MAX_PRICE = 3.5;

// ----- курс сервера -----
let price = START_PRICE;
let curCandle = { o: price, h: price, l: price, c: price, v: 200, t: Date.now() };
const candles = [];

function tick() {
  // лёгкий возврат к середине диапазона + шум; не даёт уйти в край
  const mid = 2.0;
  const pull = (mid - price) * 0.02;
  const noise = (Math.random() - 0.5) * 0.02;
  price = Math.min(MAX_PRICE, Math.max(MIN_PRICE, +(price + pull + noise).toFixed(4)));
  curCandle.c = price;
  curCandle.h = Math.max(curCandle.h, price);
  curCandle.l = Math.min(curCandle.l, price);
  curCandle.v += Math.round(Math.random() * 40);
}

function closeCandle() {
  candles.push(curCandle);
  if (candles.length > 90) candles.shift();
  curCandle = { o: price, h: price, l: price, c: price, v: Math.round(90 + Math.random() * 250), t: Date.now() };
}

// Расчёт сделок, у которых истекло время
function settleDue() {
  const t = D.now();
  const due = D.db.prepare("SELECT * FROM trades WHERE status = 'active' AND end_at <= ?").all(t);
  for (const tr of due) {
    D.tx(() => {
      const cur = D.db.prepare("SELECT status FROM trades WHERE id = ?").get(tr.id);
      if (!cur || cur.status !== 'active') return;
      const win = tr.dir === 'UP' ? price > tr.entry : price < tr.entry;
      const payout = win ? Math.floor(tr.amount * MULT) : 0;
      const prevW = D.walletCtx.wallet;
      D.walletCtx.wallet = tr.wallet || 'real';
      try { if (win) D.credit(tr.tg_id, payout, 'win:trade'); } finally { D.walletCtx.wallet = prevW; }
      D.db.prepare("UPDATE trades SET status = ?, exit = ?, payout = ? WHERE id = ?")
        .run(win ? 'win' : 'loss', price, payout, tr.id);
    });
  }
}

// стартовая история свечей, чтобы график сразу был заполнен
for (let i = 0; i < 45; i++) {
  const o = price;
  price = Math.min(MAX_PRICE, Math.max(MIN_PRICE, +(price + (Math.random() - 0.48) * 0.018).toFixed(4)));
  candles.push({ o, h: Math.max(o, price) + Math.random() * 0.01, l: Math.min(o, price) - Math.random() * 0.01, c: price, v: Math.round(120 + Math.random() * 580) });
}
curCandle = { o: price, h: price, l: price, c: price, v: 200, t: Date.now() };

try { D.db.exec("ALTER TABLE trades ADD COLUMN wallet TEXT NOT NULL DEFAULT 'real'"); } catch (e) { /* колонка уже есть */ }

setInterval(tick, TICK_MS);
setInterval(() => { closeCandle(); }, CANDLE_MS);
setInterval(() => { try { settleDue(); } catch (e) { console.error('trade settle', e.message); } }, 500);

// ----- API -----
function activeFor(tgId) {
  const r = D.db.prepare("SELECT * FROM trades WHERE tg_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1").get(tgId);
  return r ? { id: r.id, dir: r.dir, amount: r.amount, entry: r.entry, endAt: r.end_at } : null;
}

function historyFor(tgId) {
  return D.db.prepare("SELECT dir, amount, status, payout, entry, exit FROM trades WHERE tg_id = ? AND status IN ('win','loss') ORDER BY id DESC LIMIT 5")
    .all(tgId)
    .map((r) => ({ dir: r.dir, amount: r.amount, isWin: r.status === 'win', payout: r.payout, entry: r.entry, exit: r.exit }));
}

function state(tgId) {
  const all = [...candles.slice(-39), curCandle];
  const first = all[0].o || START_PRICE;
  return {
    price,
    changePct: +(((price - START_PRICE) / START_PRICE) * 100).toFixed(2),
    candles: all.map((c) => ({ o: c.o, h: c.h, l: c.l, c: c.c, v: c.v })),
    active: activeFor(tgId),
    history: historyFor(tgId),
    balance: D.getBalance(tgId),
    freebet: D.freebetLeft(tgId),
    bonus: D.bonusBalance(tgId),
    durationSec: DURATION_MS / 1000,
    mult: MULT,
    minBet: MIN_BET,
    maxBet: MAX_BET,
    base: first,
  };
}

function bet(tgId, dir, amount) {
  if (dir !== 'UP' && dir !== 'DOWN') throw new Error('Неверное направление');
  amount = Math.floor(Number(amount));
  if (!(amount >= MIN_BET && amount <= MAX_BET)) throw new Error(`Ставка от ${MIN_BET} до ${MAX_BET} ★`);
  D.tx(() => {
    if (activeFor(tgId)) throw new Error('Сделка уже открыта, дождись результата');
    D.debit(tgId, amount, 'bet:trade');
    D.db.prepare('INSERT INTO trades (tg_id, dir, amount, entry, end_at, status, created_at, wallet) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(tgId, dir, amount, price, D.now() + DURATION_MS, 'active', D.now(), D.walletCtx.wallet);
  });
  return state(tgId);
}

module.exports = { state, bet, settleDue };
