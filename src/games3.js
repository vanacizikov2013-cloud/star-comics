// Скретч-карта и мини-покер. Результат считает сервер, RTP берётся из настроек игры.
const crypto = require('crypto');
const D = require('./db');
const G = require('./games');

function logGame(tgId, game, bet, state, payout, status) {
  D.db.prepare('INSERT INTO games (tg_id, game, bet, state, payout, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(tgId, game, bet, JSON.stringify(state || {}), payout, status, D.now());
}
function rnd(n) { return crypto.randomInt(0, n); }
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// ================= СКРЕТЧ-КАРТА =================
// 9 клеток, нужно найти 3 одинаковых символа. Выигрыш = ставка × множитель символа.
// Вероятность выигрыша по символу подбирается так, чтобы ожидаемый возврат был равен RTP.
const SCRATCH_SYMS = [
  { id: 'hero', e: '🦸', w: 0.04, m: 20 },
  { id: 'star', e: '⭐', w: 0.10, m: 8 },
  { id: 'gem', e: '💎', w: 0.16, m: 5 },
  { id: 'coin', e: '🪙', w: 0.30, m: 3 },
  { id: 'ice', e: '❄️', w: 0.40, m: 2 },
];

function scratchBoard(rtp) {
  // выбираем, выигрышная ли карта и каким символом
  const r = crypto.randomInt(0, 2 ** 48 - 1) / 2 ** 48;
  let acc = 0, win = null;
  for (const s of SCRATCH_SYMS) {
    acc += rtp * s.w / s.m; // P(выигрыш символом s) = RTP · вес / множитель
    if (r < acc) { win = s; break; }
  }
  const cells = [];
  const others = win ? SCRATCH_SYMS.filter((s) => s !== win) : SCRATCH_SYMS;
  const counts = {};
  // выигрыш: 3 копии символа win, остальные символы не больше двух штук каждый
  // проигрыш: ни один символ не больше двух штук
  const need = win ? 6 : 9;
  for (let i = 0; i < need; i++) {
    const allowed = others.filter((s) => (counts[s.id] || 0) < 2);
    const pick = allowed[rnd(allowed.length)];
    counts[pick.id] = (counts[pick.id] || 0) + 1;
    cells.push(pick.id);
  }
  if (win) for (let i = 0; i < 3; i++) cells.push(win.id);
  return { cells: shuffle(cells), win: win ? win.id : null, mult: win ? win.m : 0 };
}

function scratchBuy(tgId, betRaw) {
  const bet = G.checkBet(betRaw);
  return D.tx(() => {
    D.debit(tgId, bet, 'bet:scratch');
    const rtp = D.getRtp('scratch');
    const b = scratchBoard(rtp);
    const payout = Math.floor(bet * b.mult);
    if (payout > 0) D.credit(tgId, payout, 'win:scratch');
    logGame(tgId, 'scratch', bet, { board: b.cells, win: b.win }, payout, payout > 0 ? 'won' : 'lost');
    return { board: b.cells, win: b.win, mult: b.mult, payout, bet, balance: D.getBalance(tgId) };
  });
}

// ================= МИНИ-ПОКЕР =================
// 5 карт из колоды. Выплата зависит от комбинации. Таблица множителей
// масштабируется так, что ожидаемый возврат равен RTP.
const POKER_BASE = { high: 0, pair: 1, two: 3, trips: 6, straight: 12, flush: 20, fh: 40, quads: 100, sf: 1000 };
const POKER_PROB = { high: 0.501177, pair: 0.422569, two: 0.047539, trips: 0.021128, straight: 0.003925, flush: 0.001965, fh: 0.001441, quads: 0.000240, sf: 0.0000139 };
const POKER_NAMES = { high: 'Старшая карта', pair: 'Пара', two: 'Две пары', trips: 'Тройка', straight: 'Стрит', flush: 'Флеш', fh: 'Фулл-хаус', quads: 'Каре', sf: 'Стрит-флеш' };
const POKER_EV_BASE = Object.keys(POKER_BASE).reduce((s, k) => s + POKER_PROB[k] * POKER_BASE[k], 0);

function classify(cards) {
  const ranks = cards.map((c) => c.r).sort((a, b) => a - b);
  const flush = cards.every((c) => c.s === cards[0].s);
  const uniq = new Set(ranks).size;
  let straight = false;
  if (uniq === 5 && ranks[4] - ranks[0] === 4) straight = true;
  if (ranks.join(',') === '2,3,4,5,14') straight = true; // A-2-3-4-5
  const counts = {};
  for (const r of ranks) counts[r] = (counts[r] || 0) + 1;
  const c = Object.values(counts).sort((a, b) => b - a);
  if (straight && flush) return 'sf';
  if (c[0] === 4) return 'quads';
  if (c[0] === 3 && c[1] === 2) return 'fh';
  if (flush) return 'flush';
  if (straight) return 'straight';
  if (c[0] === 3) return 'trips';
  if (c[0] === 2 && c[1] === 2) return 'two';
  if (c[0] === 2) return 'pair';
  return 'high';
}

function deal() {
  const deck = [];
  for (let s = 0; s < 4; s++) for (let r = 2; r <= 14; r++) deck.push({ r, s });
  return shuffle(deck).slice(0, 5);
}

function pokerPlay(tgId, betRaw) {
  const bet = G.checkBet(betRaw);
  return D.tx(() => {
    D.debit(tgId, bet, 'bet:poker');
    const rtp = D.getRtp('poker');
    const hand = deal();
    const cat = classify(hand);
    const mult = (POKER_BASE[cat] * rtp) / POKER_EV_BASE;
    const payout = Math.floor(bet * mult);
    if (payout > 0) D.credit(tgId, payout, 'win:poker');
    logGame(tgId, 'poker', bet, { hand, cat }, payout, payout > 0 ? 'won' : 'lost');
    return { hand, category: cat, categoryName: POKER_NAMES[cat], mult: Number(mult.toFixed(2)), payout, bet, balance: D.getBalance(tgId) };
  });
}


// ================= ТРЕЙДИНГ (курс вверх/вниз) =================
// Курс всегда движется. Угадал направление — ставка × 1.5, нет — сгорает.
// Шанс угадать = RTP / 1.5, поэтому ожидаемый возврат = RTP.
const TRADE_MULT = 1.5;
const TRADE_POINTS = 40;
function tradePath(win, dir) {
  const pts = [100];
  for (let i = 1; i < TRADE_POINTS; i++) pts.push(pts[i - 1] + (randf() - 0.5) * 6);
  const sign = (win ? 1 : -1) * (dir === 'up' ? 1 : -1);
  const end = pts[TRADE_POINTS - 1] - 100;
  const want = sign * Math.max(Math.abs(end), 4);
  const shift = want - end;
  return pts.map((v, i) => Math.round((v + (shift * i) / (TRADE_POINTS - 1)) * 100) / 100);
}
function randf() { return crypto.randomInt(0, 2 ** 48 - 1) / 2 ** 48; }

function tradePlay(tgId, betRaw, dirRaw) {
  const bet = G.checkBet(betRaw);
  const dir = dirRaw === 'down' ? 'down' : 'up';
  return D.tx(() => {
    D.debit(tgId, bet, 'bet:trade');
    const rtp = D.getRtp('trade');
    const win = randf() < Math.min(0.95, rtp / TRADE_MULT);
    const path = tradePath(win, dir);
    const payout = win ? Math.floor(bet * TRADE_MULT) : 0;
    if (payout > 0) D.credit(tgId, payout, 'win:trade');
    logGame(tgId, 'trade', bet, { dir, path: path.length, win }, payout, win ? 'won' : 'lost');
    return { path, win, dir, payout, bet, balance: D.getBalance(tgId) };
  });
}

// ================= ЗВЁЗДНЫЙ ТИРАЖ =================
// Выбери число 1–9. Сервер тянет число: совпало — ставка × 9 × RTP (шанс 1/9).
function tirageplay(tgId, betRaw, numRaw) {
  const bet = G.checkBet(betRaw);
  const num = Math.floor(Number(numRaw));
  if (!(num >= 1 && num <= 9)) throw new Error('Выбери число от 1 до 9');
  return D.tx(() => {
    D.debit(tgId, bet, 'bet:tirage');
    const rtp = D.getRtp('tirage');
    const drawn = crypto.randomInt(1, 10);
    const win = drawn === num;
    const mult = Math.round(9 * rtp * 100) / 100;
    const payout = win ? Math.floor(bet * mult) : 0;
    if (payout > 0) D.credit(tgId, payout, 'win:tirage');
    logGame(tgId, 'tirage', bet, { num, drawn }, payout, win ? 'won' : 'lost');
    return { num, drawn, win, mult, payout, bet, balance: D.getBalance(tgId) };
  });
}

module.exports = { tirageplay, tradePlay, scratchBuy, pokerPlay, scratchBoard, classify, POKER_EV_BASE, POKER_PROB, POKER_BASE, SCRATCH_SYMS };
