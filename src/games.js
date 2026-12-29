// Все игры считаются на сервере. Клиент получает только то, что уже открыто.
const crypto = require('crypto');
const D = require('./db');

const rnd = (n) => crypto.randomInt(0, n); // 0..n-1, криптостойко
const floor2 = (x) => Math.floor(x * 100) / 100;
const MIN_BET = 1;
const MAX_BET = 1000000;

function checkBet(bet) {
  bet = Math.floor(Number(bet));
  if (!(bet >= MIN_BET && bet <= MAX_BET)) throw new Error(`Ставка от ${MIN_BET} до ${MAX_BET} ★`);
  return bet;
}

// Выдаёт выигрыш: NFT (самый дорогой, который влезает в сумму) + остаток звёздами
function payoutWithNft(tgId, amountStars, source) {
  const fits = D.catalog
    .filter((n) => n.price != null && !n.hidden && n.price <= amountStars)
    .sort((a, b) => b.price - a.price);
  if (fits.length && fits[0].price > 0) {
    const nft = fits[0];
    const uid = D.addNft(tgId, nft.id, source);
    const rest = amountStars - nft.price;
    D.credit(tgId, rest, `${source}:rest`);
    return { nft: { uid, id: nft.id, name: nft.name, img: nft.img }, stars: rest };
  }
  D.credit(tgId, amountStars, source);
  return { nft: null, stars: amountStars };
}

// ================= МИНЫ =================
const MINES_N = 25;
function minesFair(opened, mines) {
  // честный коэффициент после opened безопасных открытий
  let m = 1;
  for (let i = 0; i < opened; i++) m *= (MINES_N - i) / (MINES_N - mines - i);
  return m;
}
function minesMultiplier(opened, mines) {
  return floor2(minesFair(opened, mines) * D.getRtp('mines'));
}

function minesStart(tgId, betRaw, count) {
  const bet = checkBet(betRaw);
  count = Math.floor(Number(count));
  if (!(count >= 1 && count <= 24)) throw new Error('Мин от 1 до 24');
  return D.tx(() => {
    const existing = D.db.prepare("SELECT id FROM games WHERE tg_id = ? AND game = 'mines' AND status = 'active'").get(tgId);
    if (existing) throw new Error('Сначала заверши текущую игру');
    D.debit(tgId, bet, 'bet:mines');
    // позиции мин генерируются здесь и никуда не отдаются до конца игры
    const cells = [...Array(MINES_N).keys()];
    for (let i = cells.length - 1; i > 0; i--) {
      const j = rnd(i + 1);
      [cells[i], cells[j]] = [cells[j], cells[i]];
    }
    const state = { mines: cells.slice(0, count), opened: [], count };
    const r = D.db.prepare("INSERT INTO games (tg_id, game, bet, state, status, created_at) VALUES (?, 'mines', ?, ?, 'active', ?)")
      .run(tgId, bet, JSON.stringify(state), D.now());
    return { gameId: r.lastInsertRowid, bet, count, opened: [], multiplier: 1, nextMultiplier: minesMultiplier(1, count) };
  });
}

function loadMinesGame(tgId, gameId) {
  const g = D.db.prepare("SELECT * FROM games WHERE id = ? AND tg_id = ? AND game = 'mines'").get(gameId, tgId);
  if (!g || g.status !== 'active') throw new Error('Игра не найдена или уже закончена');
  return { g, state: JSON.parse(g.state) };
}

function minesActive(tgId) {
  const g = D.db.prepare("SELECT * FROM games WHERE tg_id = ? AND game = 'mines' AND status = 'active'").get(tgId);
  if (!g) return null;
  const state = JSON.parse(g.state);
  return minesView(g, state, { lost: false });
}

function minesView(g, state, extra = {}) {
  const k = state.opened.length;
  return {
    gameId: g.id, bet: g.bet, count: state.count, opened: state.opened,
    multiplier: k ? minesMultiplier(k, state.count) : 1,
    nextMultiplier: minesMultiplier(k + 1, state.count),
    ...extra,
  };
}

function minesReveal(tgId, gameId, cell) {
  cell = Math.floor(Number(cell));
  if (!(cell >= 0 && cell < MINES_N)) throw new Error('Некорректная клетка');
  return D.tx(() => {
    const { g, state } = loadMinesGame(tgId, gameId);
    if (state.opened.includes(cell)) throw new Error('Клетка уже открыта');
    if (state.mines.includes(cell)) {
      D.db.prepare("UPDATE games SET status = 'lost', state = ? WHERE id = ?").run(JSON.stringify(state), g.id);
      return { lost: true, mines: state.mines, cell, multiplier: 0, payout: 0 };
    }
    state.opened.push(cell);
    const safeTotal = MINES_N - state.count;
    if (state.opened.length >= safeTotal) {
      // все безопасные клетки открыты — автоматическая выплата
      return settleMines(tgId, g, state, 'won');
    }
    D.db.prepare('UPDATE games SET state = ? WHERE id = ?').run(JSON.stringify(state), g.id);
    return minesView(g, state, { lost: false, cell });
  });
}

function settleMines(tgId, g, state, status) {
  const mult = minesMultiplier(state.opened.length, state.count);
  const payout = Math.floor(g.bet * mult);
  D.db.prepare("UPDATE games SET status = ?, state = ?, payout = ? WHERE id = ?")
    .run(status, JSON.stringify(state), payout, g.id);
  const result = payoutWithNft(tgId, payout, 'win:mines');
  return { ...minesView(g, state, { lost: false }), finished: true, mines: state.mines, multiplier: mult, payout, win: result };
}

function minesCashout(tgId, gameId) {
  return D.tx(() => {
    const { g, state } = loadMinesGame(tgId, gameId);
    if (state.opened.length === 0) throw new Error('Открой хотя бы одну клетку');
    return settleMines(tgId, g, state, 'cashed');
  });
}

// ================= РАКЕТКА (краш, общий раунд) =================
// Раунд: ставки -> полёт (множитель растёт по времени на сервере) -> крэш.
const GROWTH = 0.18;         // скорость роста, 1/сек (совпадает с клиентской анимацией)
const BET_WINDOW_MS = 8000;  // время на ставки
const PAUSE_MS = 4000;       // пауза между раундами
const MAX_CRASH = 1000;

function genCrashPoint() {
  const rtp = D.getRtp('rocket');
  // u в [0,1): P(crash >= x) = rtp / x  => RTP ожидаемый
  const u = crypto.randomInt(0, 2 ** 48 - 1) / 2 ** 48;
  let p = Math.floor((100 * rtp) / (1 - u)) / 100;
  if (p < 1) p = 1;
  return Math.min(p, MAX_CRASH);
}

const round = {
  id: 0,
  phase: 'betting',     // betting | running | crashed
  crashPoint: 1,
  betsEndAt: 0,
  startedAt: 0,
  bets: new Map(),      // tgId -> { tgId, name, bet, nftUid, nftId, value, cashed }
};
const history = [];

const crashAtMs = () => (Math.log(round.crashPoint) / GROWTH) * 1000;

function currentMultiplier() {
  if (round.phase === 'betting') return 1;
  if (round.phase === 'crashed') return round.crashPoint;
  const t = Date.now() - round.startedAt;
  return Math.min(floor2(Math.exp(GROWTH * t / 1000)), round.crashPoint);
}

function startBetting() {
  round.id = D.db.prepare("INSERT INTO crash_rounds (crash_point, created_at) VALUES (?, ?)").run(0, D.now()).lastInsertRowid;
  round.phase = 'betting';
  round.crashPoint = genCrashPoint();
  round.bets = new Map();
  round.betsEndAt = Date.now() + BET_WINDOW_MS;
  setTimeout(startRunning, BET_WINDOW_MS);
}

function startRunning() {
  round.phase = 'running';
  round.startedAt = Date.now();
  setTimeout(crash, crashAtMs());
}

function crash() {
  round.phase = 'crashed';
  D.db.prepare('UPDATE crash_rounds SET crash_point = ? WHERE id = ?').run(round.crashPoint, round.id);
  for (const b of round.bets.values()) {
    if (b.cashed == null) {
      D.db.prepare("UPDATE games SET status = 'lost', payout = 0 WHERE id = ?").run(b.gameId);
      if (b.nftUid) D.db.prepare("UPDATE inventory SET status = 'burned' WHERE uid = ?").run(b.nftUid); // NFT проигран в ставке
    }
  }
  history.unshift(round.crashPoint);
  if (history.length > 30) history.pop();
  setTimeout(startBetting, PAUSE_MS);
}

function rocketBet(tgId, name, { bet, nftUid }) {
  if (round.phase !== 'betting') throw new Error('Ставки закрыты, жди следующий раунд');
  if (round.bets.has(tgId)) throw new Error('Ты уже в раунде');
  return D.tx(() => {
    let value, nftId = null;
    if (nftUid) {
      const item = D.lockNftForBet(tgId, nftUid);
      nftId = item.nft_id;
      const nft = D.nftById(nftId);
      if (!nft || nft.price == null) throw new Error('У NFT нет цены');
      value = nft.price;
    } else {
      const b = checkBet(bet);
      D.debit(tgId, b, 'bet:rocket');
      value = b;
    }
    const r = D.db.prepare("INSERT INTO games (tg_id, game, bet, state, status, created_at) VALUES (?, 'rocket', ?, ?, 'active', ?)")
      .run(tgId, value, JSON.stringify({ roundId: round.id, nftUid }), D.now());
    round.bets.set(tgId, { tgId, name, bet: value, nftUid: nftUid || null, nftId, value, cashed: null, gameId: r.lastInsertRowid });
    return { roundId: round.id, bet: value, nftId };
  });
}

function rocketCashout(tgId) {
  if (round.phase !== 'running') throw new Error('Раунд не в полёте');
  const b = round.bets.get(tgId);
  if (!b || b.cashed != null) throw new Error('Нет активной ставки');
  return D.tx(() => {
    const mult = currentMultiplier();
    if (mult >= round.crashPoint) throw new Error('Опоздал, ракета взорвалась');
    const payout = Math.floor(b.value * mult);
    b.cashed = mult;
    D.db.prepare("UPDATE games SET status = 'cashed', payout = ? WHERE id = ?").run(payout, b.gameId);
    const win = payoutWithNft(tgId, payout, 'win:rocket');
    return { multiplier: mult, payout, win };
  });
}

function rocketState(tgId) {
  const me = tgId ? round.bets.get(tgId) : null;
  return {
    roundId: round.id,
    phase: round.phase,
    multiplier: currentMultiplier(),
    betsLeftMs: round.phase === 'betting' ? Math.max(0, round.betsEndAt - Date.now()) : 0,
    crashed: round.phase === 'crashed' ? round.crashPoint : null,
    startedAt: round.startedAt,
    now: Date.now(),
    growth: GROWTH,
    me: me ? { bet: me.bet, cashed: me.cashed } : null,
    players: [...round.bets.values()].slice(-30).map((b) => ({
      name: b.name, bet: b.bet, cashed: b.cashed, nftId: b.nftId,
    })),
    history: history.slice(0, 20),
  };
}

// ================= КЕЙСЫ =================
function rollWeighted(items) {
  const total = items.reduce((s, i) => s + i.weight, 0);
  let r = rnd(total);
  for (const it of items) {
    if (r < it.weight) return it;
    r -= it.weight;
  }
  return items[items.length - 1];
}

function openCase(tgId, caseId) {
  const c0 = D.getCase(Number(caseId));
  if (!c0) throw new Error('Кейс не найден');
  // кейс за бонусные ★: списание, выигрыш и NFT идут на бонусный баланс (не зависит от переключателя игрока)
  const prevW = D.walletCtx.wallet;
  D.walletCtx.wallet = c0.wallet === 'bonus' ? 'bonus' : 'real';
  D.walletCtx.freebet = false;
  try { return openCaseTx(tgId, c0); } finally { D.walletCtx.wallet = prevW; }
}
function openCaseTx(tgId, c) {
  return D.tx(() => {
    // промокод на бесплатное открытие: билет вместо списания цены
    if (!D.useCaseTicket(tgId, c.id)) D.debit(tgId, c.price, `case:${c.id}`);
    const it = rollWeighted(c.items);
    let prize;
    if (it.type === 'bonus') {
      D.bonusAdd(tgId, it.amount, `bonus-win:case:${c.id}`);
      prize = { type: 'bonus', amount: it.amount };
    } else if (it.type === 'stars') {
      D.credit(tgId, it.amount, `win:case:${c.id}`);
      prize = { type: 'stars', amount: it.amount };
    } else {
      const uid = D.addNft(tgId, it.nftId, `case:${c.id}`);
      const nft = D.nftById(it.nftId);
      prize = { type: 'nft', uid, nftId: it.nftId, name: nft && nft.name, img: nft && nft.img };
    }
    D.db.prepare("INSERT INTO games (tg_id, game, bet, state, payout, status, created_at) VALUES (?, 'case', ?, ?, ?, 'won', ?)")
      .run(tgId, c.price, JSON.stringify({ caseId: c.id }), prize.type === 'stars' ? prize.amount : 0, D.now());
    return { prize, balance: D.getBalance(tgId) };
  });
}

// ================= АДВЕНТ =================
const ADVENT_COOLDOWN = 24 * 60 * 60 * 1000;
const TITLES = ['Мастер Арены', 'Охотник за НФТ', 'Исследователь', 'Звёздный магнат'];
const MICKEY_POOL = ['cyber', 'sakura', 'ice', 'cosmos', 'berry'];

function rollAdventReward() {
  const r = rnd(100);
  if (r < 50) return { type: 'stars', amount: 5 + rnd(6) };            // 5-10 ★
  if (r < 70) return { type: 'mickey', skin: MICKEY_POOL[rnd(MICKEY_POOL.length)] };
  if (r < 90) return { type: 'deposit_bonus', pct: [10, 15, 20][rnd(3)] };
  // титулы больше не выпадают: они открываются только за достижения
  return { type: 'stars', amount: 20 };
}

function openAdvent(tgId, day) {
  day = Math.floor(Number(day));
  if (!(day >= 1 && day <= 28)) throw new Error('Некорректный день');
  return D.tx(() => {
    const t = D.now();
    if (t - D.lastAdventOpen(tgId) < ADVENT_COOLDOWN) throw new Error('Следующая клетка через 24 часа');
    if (D.db.prepare('SELECT 1 FROM advent WHERE tg_id = ? AND day = ?').get(tgId, day)) throw new Error('Клетка уже открыта');
    const reward = rollAdventReward();
    D.db.prepare('INSERT INTO advent (tg_id, day, reward, opened_at) VALUES (?, ?, ?, ?)').run(tgId, day, JSON.stringify(reward), t);
    if (reward.type === 'stars') D.credit(tgId, reward.amount, `advent:${day}`);
    if (reward.type === 'mickey') {
      const u = D.getUser(tgId);
      if (!u.skins.includes(reward.skin)) u.skins.push(reward.skin);
      D.db.prepare('UPDATE users SET skins = ? WHERE tg_id = ?').run(JSON.stringify(u.skins), tgId);
    }
    if (reward.type === 'deposit_bonus') {
      // бонус применяется к следующему пополнению, берём максимум из текущего и нового
      D.db.prepare('UPDATE users SET deposit_bonus = MAX(deposit_bonus, ?) WHERE tg_id = ?').run(reward.pct, tgId);
    }
    if (reward.type === 'title') D.db.prepare('UPDATE users SET title = ? WHERE tg_id = ?').run(reward.title, tgId);
    return { day, reward, balance: D.getBalance(tgId) };
  });
}

// ================= ЗАПУСК =================
function start() {
  if (round.id === 0) startBetting();
}

module.exports = {
  start, minesStart, minesReveal, minesCashout, minesActive, checkBet, payoutWithNft,
  rocketBet, rocketCashout, rocketState,
  listCases: D.listCases, openCase,
  openAdvent, adventState: (tgId) => ({
    lastOpenAt: D.lastAdventOpen(tgId),
    cooldownMs: ADVENT_COOLDOWN,
    opened: D.adventOpened(tgId),
  }),
};
