// Остальные игры: монетка, апгрейд, колесо, пенальти, яйца, чикен-роад, арена.
// Исход всегда решает сервер. Клиент только показывает анимацию под готовый результат.
const crypto = require('crypto');
const D = require('./db');
const G = require('./games');

const randf = () => crypto.randomInt(0, 2 ** 48 - 1) / 2 ** 48;
const floor = (x) => Math.floor(x);

function logGame(tgId, game, bet, state, payout, status) {
  D.db.prepare('INSERT INTO games (tg_id, game, bet, state, payout, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(tgId, game, bet, JSON.stringify(state || {}), payout, status, D.now());
}

function activeGame(tgId, game) {
  return D.db.prepare("SELECT * FROM games WHERE tg_id = ? AND game = ? AND status = 'active'").get(tgId, game);
}
function loadActive(tgId, game, gameId) {
  const g = D.db.prepare('SELECT * FROM games WHERE id = ? AND tg_id = ? AND game = ?').get(gameId, tgId, game);
  if (!g || g.status !== 'active') throw new Error('Игра не найдена или уже закончена');
  return { g, state: JSON.parse(g.state) };
}

// ================= МОНЕТКА (x1.95) =================
function coinPlay(tgId, betRaw, side) {
  const bet = G.checkBet(betRaw);
  if (side !== 'star' && side !== 'shield') throw new Error('Выбери сторону');
  return D.tx(() => {
    D.debit(tgId, bet, 'bet:coin');
    const won = randf() < D.getRtp('coin') / 1.95;
    const result = won ? side : (side === 'star' ? 'shield' : 'star');
    const payout = won ? floor(bet * 1.95) : 0;
    if (won) D.credit(tgId, payout, 'win:coin');
    logGame(tgId, 'coin', bet, { side, result }, payout, won ? 'won' : 'lost');
    return { won, result, payout, balance: D.getBalance(tgId) };
  });
}

// ================= АПГРЕЙД =================
// ставка: звёзды (mode 'balance') или свой NFT (mode 'nft'); цель — NFT дороже ставки
function upgradePlay(tgId, { mode, stake, uid, targetNftId }) {
  const target = D.nftById(Number(targetNftId));
  if (!target || target.price == null) throw new Error('Цель не найдена');
  return D.tx(() => {
    let value, usedUid = null;
    if (mode === 'nft') {
      const item = D.lockNftForBet(tgId, uid);
      value = D.nftById(item.nft_id).price;
      usedUid = uid;
    } else {
      value = floor(Number(stake));
      if (!(value >= 20)) throw new Error('Ставка от 20 ★');
      D.debit(tgId, value, 'bet:upgrade');
    }
    if (!(target.price > value)) throw new Error('Цель должна стоить дороже ставки');
    const chance = Math.min(0.85, (value / target.price) * D.getRtp('upgrade'));
    const won = randf() < chance;
    let prizeUid = null;
    if (usedUid) D.db.prepare("UPDATE inventory SET status = 'burned' WHERE uid = ?").run(usedUid);
    if (won) prizeUid = D.addNft(tgId, target.id, 'upgrade');
    logGame(tgId, 'upgrade', value, { target: target.id, chance }, won ? target.price : 0, won ? 'won' : 'lost');
    return { won, chance, targetNftId: target.id, prizeUid, balance: D.getBalance(tgId) };
  });
}

// ================= КОЛЕСО =================
// сектора: deg — ширина, mult — множитель (как в интерфейсе)
const WHEEL = [
  { mult: 0, deg: 64 }, { mult: 1.5, deg: 35 }, { mult: 0, deg: 68 }, { mult: 2, deg: 24 },
  { mult: 0, deg: 68 }, { mult: 3, deg: 14 }, { mult: 10, deg: 9 }, { mult: 5, deg: 8 }, { mult: 0, deg: 70 },
];
const WHEEL_BASE = WHEEL.reduce((s, x) => s + x.deg * x.mult, 0) / 360; // ≈0.757
function wheelPlay(tgId, betRaw) {
  const bet = G.checkBet(betRaw);
  return D.tx(() => {
    D.debit(tgId, bet, 'bet:wheel');
    const rtp = D.getRtp('wheel');
    let r = randf() * 360, idx = 0, acc = 0;
    for (let i = 0; i < WHEEL.length; i++) { acc += WHEEL[i].deg; if (r < acc) { idx = i; break; } }
    // если RTP ниже естественного, часть выигрышей заменяем на «0x»
    if (rtp < WHEEL_BASE && WHEEL[idx].mult > 0 && randf() > rtp / WHEEL_BASE) {
      const zeros = WHEEL.map((x, i) => (x.mult === 0 ? i : -1)).filter((i) => i >= 0);
      idx = zeros[floor(randf() * zeros.length)];
    }
    const mult = WHEEL[idx].mult;
    const payout = floor(bet * mult);
    if (payout > 0) D.credit(tgId, payout, 'win:wheel');
    logGame(tgId, 'wheel', bet, { idx }, payout, payout > 0 ? 'won' : 'lost');
    return { sector: idx, mult, payout, balance: D.getBalance(tgId) };
  });
}

// ================= ПЕНАЛЬТИ (x1.9) =================
function penaltyPlay(tgId, betRaw, zone) {
  const bet = G.checkBet(betRaw);
  if (![0, 1, 2].includes(Number(zone))) throw new Error('Выбери зону');
  return D.tx(() => {
    D.debit(tgId, bet, 'bet:penalty');
    const scored = randf() < D.getRtp('penalty') / 1.9;
    const payout = scored ? floor(bet * 1.9) : 0;
    if (scored) D.credit(tgId, payout, 'win:penalty');
    logGame(tgId, 'penalty', bet, { zone }, payout, scored ? 'won' : 'lost');
    return { scored, payout, balance: D.getBalance(tgId) };
  });
}

// ================= ЯЙЦА (башня, 5 рядов по 3 клетки) =================
const EGG_MULTS = [1.22, 1.65, 2.30, 3.25, 4.60];
const EGG_BASE = 0.82;
function eggSurvive() {
  // в ряду 1 из 3 клеток — ловушка: выживание 2/3, скорректированное на RTP
  const f = Math.min(1, D.getRtp('eggs') / EGG_BASE);
  return randf() < (2 / 3) * f;
}
function eggsStart(tgId, betRaw) {
  const bet = G.checkBet(betRaw);
  return D.tx(() => {
    if (activeGame(tgId, 'eggs')) throw new Error('Сначала заверши текущую игру');
    D.debit(tgId, bet, 'bet:eggs');
    const r = D.db.prepare("INSERT INTO games (tg_id, game, bet, state, status, created_at) VALUES (?, 'eggs', ?, ?, 'active', ?)")
      .run(tgId, bet, JSON.stringify({ row: 0, picks: [] }), D.now());
    return { gameId: r.lastInsertRowid, bet, row: 0, mults: EGG_MULTS };
  });
}
function eggsPick(tgId, gameId, col) {
  col = Number(col);
  if (![0, 1, 2].includes(col)) throw new Error('Некорректная клетка');
  return D.tx(() => {
    const { g, state } = loadActive(tgId, 'eggs', gameId);
    const row = state.row;
    // клетка ловушки в этом ряду — случайная из трёх; выбранная клетка либо безопасна, либо нет
    if (!eggSurvive()) {
      state.picks.push({ row, col, trap: true });
      D.db.prepare("UPDATE games SET status = 'lost', state = ? WHERE id = ?").run(JSON.stringify(state), g.id);
      return { lost: true, row, col, mults: EGG_MULTS };
    }
    state.picks.push({ row, col, trap: false });
    state.row = row + 1;
    if (state.row >= 5) {
      const payout = floor(g.bet * EGG_MULTS[4]);
      D.db.prepare("UPDATE games SET status = 'won', state = ?, payout = ? WHERE id = ?").run(JSON.stringify(state), payout, g.id);
      D.credit(tgId, payout, 'win:eggs');
      return { lost: false, finished: true, row, col, payout, balance: D.getBalance(tgId), mults: EGG_MULTS };
    }
    D.db.prepare('UPDATE games SET state = ? WHERE id = ?').run(JSON.stringify(state), g.id);
    return { lost: false, finished: false, row, col, nextRow: state.row, mults: EGG_MULTS };
  });
}
function eggsCashout(tgId, gameId) {
  return D.tx(() => {
    const { g, state } = loadActive(tgId, 'eggs', gameId);
    if (state.row <= 0) throw new Error('Сначала открой яйцо');
    const mult = EGG_MULTS[state.row - 1];
    const payout = floor(g.bet * mult);
    D.db.prepare("UPDATE games SET status = 'cashed', state = ?, payout = ? WHERE id = ?").run(JSON.stringify(state), payout, g.id);
    D.credit(tgId, payout, 'win:eggs');
    return { payout, mult, balance: D.getBalance(tgId) };
  });
}
function eggsActive(tgId) {
  const g = activeGame(tgId, 'eggs');
  if (!g) return null;
  const state = JSON.parse(g.state);
  return { gameId: g.id, bet: g.bet, row: state.row, picks: state.picks, mults: EGG_MULTS };
}

// ================= ЧИКЕН-РОАД (8 полос) =================
const CHICKEN_MULTS = [1.0, 1.32, 1.75, 2.35, 3.20, 4.40, 6.20, 9.00, 14.0];
const CHICKEN_BASE = 0.74;
const SHIELD_COST = 0.5;
function chickenSurvive() {
  const f = Math.min(1, D.getRtp('chicken') / CHICKEN_BASE);
  return randf() < 0.56 * f;
}
function chickenStart(tgId, betRaw, shield) {
  const bet = G.checkBet(betRaw);
  const cost = bet + (shield ? floor(bet * SHIELD_COST) : 0);
  return D.tx(() => {
    if (activeGame(tgId, 'chicken')) throw new Error('Сначала заверши текущую игру');
    D.debit(tgId, cost, 'bet:chicken');
    const r = D.db.prepare("INSERT INTO games (tg_id, game, bet, state, status, created_at) VALUES (?, 'chicken', ?, ?, 'active', ?)")
      .run(tgId, bet, JSON.stringify({ lane: 0, shield: !!shield }), D.now());
    return { gameId: r.lastInsertRowid, bet, lane: 0, shield: !!shield, mults: CHICKEN_MULTS };
  });
}
function chickenHop(tgId, gameId) {
  return D.tx(() => {
    const { g, state } = loadActive(tgId, 'chicken', gameId);
    const next = state.lane + 1;
    if (chickenSurvive()) {
      state.lane = next;
      if (state.lane >= 8) {
        const payout = floor(g.bet * CHICKEN_MULTS[8]);
        D.db.prepare("UPDATE games SET status = 'won', state = ?, payout = ? WHERE id = ?").run(JSON.stringify(state), payout, g.id);
        D.credit(tgId, payout, 'win:chicken');
        return { result: 'safe', lane: 8, finished: true, payout, balance: D.getBalance(tgId), mults: CHICKEN_MULTS };
      }
      D.db.prepare('UPDATE games SET state = ? WHERE id = ?').run(JSON.stringify(state), g.id);
      return { result: 'safe', lane: state.lane, finished: false, mults: CHICKEN_MULTS };
    }
    // Щит: машину убивает молот, курица остаётся на полосе, где её должна была сбить машина.
    if (state.shield) {
      state.shield = false;
      state.lane = next;
      const finished = state.lane >= 8;
      if (finished) {
        const payout = floor(g.bet * CHICKEN_MULTS[8]);
        D.db.prepare("UPDATE games SET status = 'won', state = ?, payout = ? WHERE id = ?").run(JSON.stringify(state), payout, g.id);
        D.credit(tgId, payout, 'win:chicken');
        return { result: 'angel', lane: 8, finished: true, payout, balance: D.getBalance(tgId), mults: CHICKEN_MULTS };
      }
      D.db.prepare('UPDATE games SET state = ? WHERE id = ?').run(JSON.stringify(state), g.id);
      return { result: 'angel', lane: state.lane, finished: false, mults: CHICKEN_MULTS };
    }
    D.db.prepare("UPDATE games SET status = 'lost', state = ? WHERE id = ?").run(JSON.stringify({ ...state, lane: next }), g.id);
    return { result: 'crash', lane: next, finished: true, payout: 0, mults: CHICKEN_MULTS };
  });
}
function chickenCashout(tgId, gameId) {
  return D.tx(() => {
    const { g, state } = loadActive(tgId, 'chicken', gameId);
    if (state.lane <= 0) throw new Error('Сначала сделай шаг');
    const payout = floor(g.bet * CHICKEN_MULTS[state.lane]);
    D.db.prepare("UPDATE games SET status = 'cashed', payout = ? WHERE id = ?").run(payout, g.id);
    D.credit(tgId, payout, 'win:chicken');
    return { payout, lane: state.lane, balance: D.getBalance(tgId) };
  });
}
function chickenActive(tgId) {
  const g = activeGame(tgId, 'chicken');
  if (!g) return null;
  const state = JSON.parse(g.state);
  return { gameId: g.id, bet: g.bet, lane: state.lane, shield: state.shield, mults: CHICKEN_MULTS };
}

// ================= АРЕНА (шар попадает в зону) =================
// зоны: ты (ставка), два «соперника» с фиксированными ставками
const BOT_BETS = [120, 110];
function pvpPlay(tgId, betRaw) {
  const bet = G.checkBet(betRaw);
  return D.tx(() => {
    const total = bet + BOT_BETS[0] + BOT_BETS[1];
    D.debit(tgId, bet, 'bet:pvp');
    const pYou = bet / total;
    const win = randf() < pYou * D.getRtp('pvp');
    let zone = 'you';
    if (!win) zone = randf() * (BOT_BETS[0] + BOT_BETS[1]) < BOT_BETS[0] ? 'b1' : 'b2';
    const payout = win ? total : 0;
    if (win) D.credit(tgId, payout, 'win:pvp');
    logGame(tgId, 'pvp', bet, { zone }, payout, win ? 'won' : 'lost');
    return { win, zone, total, payout, pYou, balance: D.getBalance(tgId) };
  });
}

module.exports = {
  coinPlay, upgradePlay, wheelPlay, penaltyPlay, pvpPlay,
  eggsStart, eggsPick, eggsCashout, eggsActive,
  chickenStart, chickenHop, chickenCashout, chickenActive,
  WHEEL, EGG_MULTS, CHICKEN_MULTS,
};

// ================= АПГРЕЙД-СТРИК =================
// Ставка (NFT или ★). Три исхода на полоске:
//  • бонусная зона 3.5% — стрик: сразу ×1.5, дальше каждый круг 30% на ×1.5, провал не сжигает накопленное;
//  • обычная выигрышная зона — апгрейд в выбранную цель, шанс как раньше (value/target × RTP);
//  • промах — ставка сгорает.
const BONUS_P = 0.035;
const STREAK_FIRST = 1.5;
const STREAK_LAP = 0.3;
const STREAK_GROW = 1.5;
// ожидаемый множитель стрика: первый ×1.5, дальше геометрически
const STREAK_EV = STREAK_FIRST * (1 - STREAK_LAP) / (1 - STREAK_LAP * STREAK_GROW);
const BONUS_EV = BONUS_P * STREAK_EV; // вклад бонуса в RTP (доля от ставки)
function normalChance(value, target) {
  if (!target || !(target.price > value)) return 0;
  return Math.max(0, Math.min(0.85, (value / target.price) * (D.getRtp('upgrade') - BONUS_EV)));
}
function streakHitChance() { return BONUS_P; }
function upgradeStreakStart(tgId, { mode, stake, uid, targetNftId, reward: rewardIn, mult: multIn }) {
  return D.tx(() => {
    if (activeGame(tgId, 'upgrade')) throw new Error('Сначала заверши текущий стрик');
    const target = targetNftId ? D.nftById(Number(targetNftId)) : null;
    if (targetNftId && (!target || target.price == null)) throw new Error('Цель не найдена');
    // награда: NFT-цель или звёзды (ставка × множитель)
    const reward = rewardIn === 'stars' ? 'stars' : 'nft';
    const mult = Number(multIn);
    if (reward === 'stars' && ![1.5, 2, 3, 5, 10].includes(mult)) throw new Error('Множитель не подходит');
    let value, usedUid = null;
    if (mode === 'nft') {
      const item = D.lockNftForBet(tgId, uid);
      value = D.nftById(item.nft_id).price;
      usedUid = uid;
    } else {
      value = floor(Number(stake));
      if (!(value >= 20)) throw new Error('Ставка от 20 ★');
      D.debit(tgId, value, 'bet:upgrade');
    }
    const pWin = reward === 'stars' ? normalChance(value, { price: value * mult }) : normalChance(value, target);
    const roll = randf();
    if (usedUid) D.db.prepare("UPDATE inventory SET status = 'burned' WHERE uid = ?").run(usedUid);

    if (roll < BONUS_P) {
      const cur = floor(value * STREAK_FIRST);
      const r = D.db.prepare("INSERT INTO games (tg_id, game, bet, state, status, created_at) VALUES (?, 'upgrade', ?, ?, 'active', ?)")
        .run(tgId, value, JSON.stringify({ value: cur, laps: 1, mode }), D.now());
      return { kind: 'bonus', hit: true, gameId: Number(r.lastInsertRowid), value: cur, laps: 1, balance: D.getBalance(tgId) };
    }
    if (roll < BONUS_P + pWin) {
      if (reward === 'stars') {
        const payout = floor(value * mult);
        D.credit(tgId, payout, 'win:upgrade');
        logGame(tgId, 'upgrade', value, { mode, reward: 'stars', mult, streak: false }, payout, 'won');
        return { kind: 'win', hit: true, reward: 'stars', value: payout, balance: D.getBalance(tgId) };
      }
      const prizeUid = D.addNft(tgId, target.id, 'upgrade');
      logGame(tgId, 'upgrade', value, { target: target.id, streak: false }, target.price, 'won');
      return { kind: 'win', hit: true, value: target.price, targetNftId: target.id, prizeUid, balance: D.getBalance(tgId) };
    }
    logGame(tgId, 'upgrade', value, { mode, streak: false, target: target ? target.id : null }, 0, 'lost');
    return { kind: 'miss', hit: false, value, balance: D.getBalance(tgId) };
  });
}
// один круг стрика: сервер сам решает, попал ли круг
function upgradeStreakLap(tgId, gameId) {
  return D.tx(() => {
    const { g, state } = loadActive(tgId, 'upgrade', gameId);
    if (randf() < STREAK_LAP) {
      state.value = floor(state.value * STREAK_GROW);
      state.laps += 1;
      D.db.prepare('UPDATE games SET state = ? WHERE id = ?').run(JSON.stringify(state), g.id);
      return { win: true, value: state.value, laps: state.laps, done: false };
    }
    // провал: забираем накопленное
    D.db.prepare("UPDATE games SET status = 'won', state = ?, payout = ? WHERE id = ?").run(JSON.stringify(state), state.value, g.id);
    D.credit(tgId, state.value, 'win:upgrade');
    return { win: false, value: state.value, laps: state.laps, done: true, balance: D.getBalance(tgId) };
  });
}
function upgradeStreakActive(tgId) {
  const g = activeGame(tgId, 'upgrade');
  if (!g) return null;
  const s = JSON.parse(g.state);
  return { gameId: g.id, value: s.value, laps: s.laps };
}
module.exports.upgradeStreakStart = upgradeStreakStart;
module.exports.upgradeStreakLap = upgradeStreakLap;
module.exports.upgradeStreakActive = upgradeStreakActive;
module.exports.streakHitChance = streakHitChance;
module.exports.normalChance = normalChance;
module.exports.BONUS_P = BONUS_P;
module.exports.BONUS_EV = BONUS_EV;
module.exports.STREAK_EV = STREAK_EV;
