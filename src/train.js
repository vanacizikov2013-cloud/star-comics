// ЧИКЕН ТРЕЙН: исход раунда решает сервер. Ставка списывается при старте, выплата при «Забрать» или на 12-м шаге.
// Множители из демки. Выживаемость на каждом шаге выведена так, чтобы отдача при любом шаге выхода была ~95%:
// P(дойти до шага k) = TARGET / m_k, значит p_k = m_(k-1) / m_k (p_1 = TARGET / m_1).
// Точка гибели (crash_at) выбирается заранее при старте и хранится на сервере.
const crypto = require('crypto');
const D = require('./db');

D.db.exec(`
CREATE TABLE IF NOT EXISTS train_rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  bet INTEGER NOT NULL,
  risk TEXT NOT NULL,
  crash_at INTEGER NOT NULL,
  step INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  wallet TEXT NOT NULL DEFAULT 'real',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS train_tg ON train_rounds (tg_id, status);`);

const TOTAL = 12, MIN_BET = 1, MAX_BET = 1000;
const RISKS = {
  easy:   [1.14, 1.36, 1.62, 1.94, 2.32, 2.78, 3.34, 4.02, 4.86, 5.90, 8.20, 20.0],
  medium: [1.38, 1.95, 2.76, 3.90, 5.55, 7.90, 11.4, 16.5, 24.0, 36.0, 54.0, 75.0],
  hard:   [1.85, 3.40, 6.20, 11.4, 21.0, 38.5, 70.0, 125.0, 180.0, 225.0, 265.0, 300.0],
};
// выживаемость на шаге k (k = 1..12) выводится из множителей и RTP из настроек (по умолчанию 95%)
function survive(risk) {
  const T = D.getRtp('train');
  const m = RISKS[risk];
  return m.map((mk, i) => (i === 0 ? T / mk : m[i - 1] / mk));
}

function activeFor(tgId) {
  return D.db.prepare("SELECT * FROM train_rounds WHERE tg_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1").get(tgId) || null;
}

function rollCrashAt(risk) {
  const p = survive(risk);
  for (let k = 1; k <= TOTAL; k++) {
    if (crypto.randomInt(0, 1e6) / 1e6 >= p[k - 1]) return k;
  }
  return TOTAL + 1; // прошёл все 12 шагов
}

function view(tgId) {
  const r = activeFor(tgId);
  const curMult = r && r.step > 0 ? RISKS[r.risk][r.step - 1] : 1;
  return {
    balance: D.getBalance(tgId),
    bonus: D.bonusBalance(tgId),
    minBet: MIN_BET,
    maxBet: MAX_BET,
    mults: RISKS,
    round: r ? {
      bet: r.bet, risk: r.risk, step: r.step, total: TOTAL, mult: curMult,
      nextMult: r.step < TOTAL ? RISKS[r.risk][r.step] : null,
      potential: Math.floor(r.bet * curMult), wallet: r.wallet,
    } : null,
  };
}

function start(tgId, amount, risk) {
  amount = Math.floor(Number(amount));
  if (!RISKS[risk]) throw new Error('Неизвестный риск');
  if (!(amount >= MIN_BET && amount <= MAX_BET)) throw new Error(`Ставка от ${MIN_BET} до ${MAX_BET} ★`);
  return D.tx(() => {
    if (activeFor(tgId)) throw new Error('Раунд уже идёт');
    D.debit(tgId, amount, 'bet:train');
    D.db.prepare('INSERT INTO train_rounds (tg_id, bet, risk, crash_at, step, status, wallet, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)')
      .run(tgId, amount, risk, rollCrashAt(risk), 'active', D.walletCtx.wallet, D.now());
    return view(tgId);
  });
}

function payOut(tgId, r, status) {
  const mult = RISKS[r.risk][r.step - 1];
  const win = Math.floor(r.bet * mult);
  const prev = D.walletCtx.wallet;
  D.walletCtx.wallet = r.wallet;
  try { D.credit(tgId, win, 'win:train'); } finally { D.walletCtx.wallet = prev; }
  D.db.prepare('UPDATE train_rounds SET status = ? WHERE id = ?').run(status, r.id);
  return win;
}

function step(tgId) {
  return D.tx(() => {
    const r = activeFor(tgId);
    if (!r) throw new Error('Раунд не начат');
    const next = r.step + 1;
    if (next === r.crash_at) {
      D.db.prepare("UPDATE train_rounds SET step = ?, status = 'lost' WHERE id = ?").run(next, r.id);
      return { ...view(tgId), last: { step: next, survived: false } };
    }
    D.db.prepare('UPDATE train_rounds SET step = ? WHERE id = ?').run(next, r.id);
    if (next >= TOTAL) {
      const payout = payOut(tgId, { ...r, step: next }, 'won');
      return { ...view(tgId), last: { step: next, survived: true }, payout, auto: true };
    }
    return { ...view(tgId), last: { step: next, survived: true } };
  });
}

function cashout(tgId) {
  return D.tx(() => {
    const r = activeFor(tgId);
    if (!r) throw new Error('Раунд не начат');
    if (r.step < 1) throw new Error('Сначала пройди хотя бы один шаг');
    const payout = payOut(tgId, r, 'won');
    return { ...view(tgId), payout };
  });
}

// для проверки честности и тестов: отдача при фиксированном шаге выхода
function rtp(risk, exitStep) {
  return survive(risk).slice(0, exitStep).reduce((a, b) => a * b, 1) * RISKS[risk][exitStep - 1];
}

module.exports = { view, start, step, cashout, rtp, RISKS };
