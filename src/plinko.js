// PLINKO: путь шарика и выплата решает сервер. 10 рядов, 11 лунок (биномиальные вероятности).
// Множители подогнаны так, чтобы средний возврат (RTP) был ~94%: у демки «Средняя» было ~116%, «Сложная» ~228%.
const crypto = require('crypto');
const D = require('./db');

const ROWS = 10;
const MIN_BET = 1, MAX_BET = 1000;
const MULTS = {
  low:    [76, 10, 2.9, 0.85, 0.25, 0.2, 0.25, 0.85, 2.9, 10, 76],
  medium: [110, 14, 2.5, 0.5, 0.2, 0.15, 0.2, 0.5, 2.5, 14, 110],
  high:   [300, 6, 1.5, 0.3, 0.05, 0.05, 0.05, 0.3, 1.5, 6, 300],
};

const C = [1, 10, 45, 120, 210, 252, 210, 120, 45, 10, 1];
// возврат таблицы без масштабирования
function baseRtp(risk) {
  let sum = 0;
  MULTS[risk].forEach((m, k) => { sum += C[k] * m; });
  return sum / 1024;
}
// множители масштабируются под RTP из настроек бота (по умолчанию 95%)
function scaledMults(risk) {
  const f = D.getRtp('plinko') / baseRtp(risk);
  return MULTS[risk].map((m) => m * f);
}
// Ожидаемый возврат (равен настройке RTP)
function rtp(risk) {
  let sum = 0;
  scaledMults(risk).forEach((m, k) => { sum += C[k] * m; });
  return sum / 1024;
}

function state(tgId) {
  const mults = Object.fromEntries(Object.keys(MULTS).map((r) => [r, scaledMults(r)]));
  return { balance: D.getBalance(tgId), bonus: D.bonusBalance(tgId), minBet: MIN_BET, maxBet: MAX_BET, rows: ROWS, mults };
}

function play(tgId, amount, risk) {
  amount = Math.floor(Number(amount));
  if (!(amount >= MIN_BET && amount <= MAX_BET)) throw new Error(`Ставка от ${MIN_BET} до ${MAX_BET} ★`);
  if (!MULTS[risk]) throw new Error('Неизвестный уровень риска');
  return D.tx(() => {
    D.debit(tgId, amount, 'bet:plinko');
    const path = [];
    for (let r = 0; r < ROWS; r++) path.push(crypto.randomInt(0, 2));
    const bucket = path.reduce((s, b) => s + b, 0);
    const mult = scaledMults(risk)[bucket];
    const payout = Math.floor(amount * mult);
    if (payout > 0) D.credit(tgId, payout, 'win:plinko');
    return { path, bucket, mult, payout, bet: amount, ...state(tgId) };
  });
}

module.exports = { state, play, rtp, MULTS };
