// HI-LO: карты и расчёт на сервере. Ставка списывается при старте, выплата при «Забрать».
// Колода 52, каждая карта выбирается заново (с возвратом). Коэффициенты как в демке.
const crypto = require('crypto');
const D = require('./db');

D.db.exec(`
CREATE TABLE IF NOT EXISTS hilo_rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  bet INTEGER NOT NULL,
  card INTEGER NOT NULL,
  mult REAL NOT NULL DEFAULT 1,
  streak INTEGER NOT NULL DEFAULT 0,
  skips INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'active',
  wallet TEXT NOT NULL DEFAULT 'real',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS hilo_tg ON hilo_rounds (tg_id, status);`);

const MIN_HL = 1.05, MAX_HL = 4.5, EQUAL_MULT = 6.5;
const MAX_SKIPS = 3, MIN_BET = 1, MAX_BET = 1000;

const rnd52 = () => crypto.randomInt(2, 15); // ранг 2..14

// Шансы и коэффициенты для текущей карты
function odds(rank) {
  const higher = (14 - rank) * 4, lower = (rank - 2) * 4, equal = 4;
  const hl = (count) => {
    if (count <= 0) return null;
    const p = count / 52;
    const raw = Math.min(MAX_HL, Math.max(MIN_HL, D.getRtp('hilo') / p));
    return Math.floor(raw * 100) / 100;
  };
  return {
    higher: { prob: +((higher / 52) * 100).toFixed(1), mult: hl(higher) },
    equal: { prob: +((equal / 52) * 100).toFixed(1), mult: EQUAL_MULT },
    lower: { prob: +((lower / 52) * 100).toFixed(1), mult: hl(lower) },
  };
}

function activeFor(tgId) {
  return D.db.prepare("SELECT * FROM hilo_rounds WHERE tg_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1").get(tgId) || null;
}

function view(tgId) {
  const r = activeFor(tgId);
  return {
    balance: D.getBalance(tgId),
    bonus: D.bonusBalance(tgId),
    minBet: MIN_BET,
    maxBet: MAX_BET,
    round: r ? {
      bet: r.bet, card: r.card, mult: r.mult, streak: r.streak, skipsLeft: r.skips,
      potential: Math.floor(r.bet * r.mult), wallet: r.wallet, odds: odds(r.card),
    } : null,
  };
}

function start(tgId, bet) {
  bet = Math.floor(Number(bet));
  if (!(bet >= MIN_BET && bet <= MAX_BET)) throw new Error(`Ставка от ${MIN_BET} до ${MAX_BET} ★`);
  return D.tx(() => {
    if (activeFor(tgId)) throw new Error('Раунд уже идёт');
    D.debit(tgId, bet, 'bet:hilo');
    D.db.prepare('INSERT INTO hilo_rounds (tg_id, bet, card, mult, streak, skips, status, wallet, created_at) VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?)')
      .run(tgId, bet, rnd52(), MAX_SKIPS, 'active', D.walletCtx.wallet, D.now());
    return view(tgId);
  });
}

// guess: 'higher' | 'lower' | 'equal'
function guess(tgId, g) {
  return D.tx(() => {
    const r = activeFor(tgId);
    if (!r) throw new Error('Раунд не начат');
    const o = odds(r.card)[g];
    if (!o || !o.mult) throw new Error('Этот вариант сейчас недоступен');
    const next = rnd52();
    const win = g === 'higher' ? next > r.card : g === 'lower' ? next < r.card : next === r.card;
    if (win) {
      const mult = Math.floor(r.mult * o.mult * 100) / 100;
      D.db.prepare('UPDATE hilo_rounds SET card = ?, mult = ?, streak = streak + 1 WHERE id = ?').run(next, mult, r.id);
      return { ...view(tgId), last: { card: next, win: true } };
    }
    D.db.prepare("UPDATE hilo_rounds SET card = ?, status = 'lost' WHERE id = ?").run(next, r.id);
    return { ...view(tgId), last: { card: next, win: false } };
  });
}

function skip(tgId) {
  return D.tx(() => {
    const r = activeFor(tgId);
    if (!r) throw new Error('Раунд не начат');
    if (r.skips <= 0) throw new Error('Пропуски закончились');
    D.db.prepare('UPDATE hilo_rounds SET card = ?, skips = skips - 1 WHERE id = ?').run(rnd52(), r.id);
    return view(tgId);
  });
}

function cashout(tgId) {
  return D.tx(() => {
    const r = activeFor(tgId);
    if (!r) throw new Error('Раунд не начат');
    if (r.streak < 1) throw new Error('Сначала угадай хотя бы одну карту');
    const win = Math.floor(r.bet * r.mult);
    // выплата уходит на тот кошелёк, с которого шла ставка
    const prev = D.walletCtx.wallet;
    D.walletCtx.wallet = r.wallet;
    try { D.credit(tgId, win, 'win:hilo'); } finally { D.walletCtx.wallet = prev; }
    D.db.prepare("UPDATE hilo_rounds SET status = 'won' WHERE id = ?").run(r.id);
    return { ...view(tgId), payout: win };
  });
}

module.exports = { view, start, guess, skip, cashout, odds };
