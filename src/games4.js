// Авиатор (личный краш с Микки в самолёте) и NFT-лотерея. Результат считает сервер.
const crypto = require('crypto');
const D = require('./db');
const G = require('./games');

D.db.exec(`
CREATE TABLE IF NOT EXISTS lotteries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  link TEXT NOT NULL,
  name TEXT,
  model TEXT,
  backdrop TEXT,
  symbol TEXT,
  img TEXT,
  ticket_price INTEGER NOT NULL,
  max_players INTEGER NOT NULL,
  sold INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  gift_id INTEGER,
  winner_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS lottery_tickets (
  lottery_id INTEGER NOT NULL,
  tg_id INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (lottery_id, tg_id)
);`);

try { D.db.exec('ALTER TABLE lotteries ADD COLUMN nft_price INTEGER'); } catch (e) { /* уже есть */ }
const LOT_BASE = 300000; // id призовых NFT лотереи (скрытые, не выпадают из игр)
const GROWTH = 0.18;
const MAX_CRASH = 1000;
const floor2 = (x) => Math.floor(x * 100) / 100;

// ================= АВИАТОР =================
// Самолёт взлетает с корабля и летит к авиадрому. Впереди: иксы (x1.1–x2, подкидывают вверх)
// и ракеты (делят множитель на 2 и толкают вниз). Нужно сесть на полосу; в воду — всё сгорает.
// Управление: зажать = набор высоты, отпустить = снижение. Физика детерминированная,
// сервер проигрывает ввод игрока по тикам и сам решает результат.
const TICK_MS = 50;
const COURSE_LEN = 300;          // тиков до конца полосы
const STRIP0 = 262, STRIP1 = 300; // зона полосы (авиадром)
const PICK_VALUES = [[1.1, 30], [1.2, 25], [1.3, 20], [1.5, 12], [2, 8]];
const K_PAYOUT = 1.88;           // калибровка: базовый бот (test/bot_aviator.js) выходит на RTP 60%
const K_BASE_RTP = 0.6;
const r2 = (x) => Math.round(x * 100) / 100;
const r3 = (x) => Math.round(x * 1000) / 1000;

function genCourse() {
  const items = [];
  let x = 25;
  while (x < STRIP0 - 12) {
    const rocket = crypto.randomInt(0, 100) < 40;
    const total = PICK_VALUES.reduce((s, [, w]) => s + w, 0);
    let r = crypto.randomInt(0, total), v = PICK_VALUES[0][0];
    for (const [val, w] of PICK_VALUES) { if (r < w) { v = val; break; } r -= w; }
    items.push({ x, h: 2 + crypto.randomInt(0, 8), rocket, v: rocket ? 0.5 : v });
    x += 8 + crypto.randomInt(0, 7);
  }
  return items;
}

// Проигрыш ввода: inputs = [[tick, pressed(0|1)], ...]
function simulate(course, inputs) {
  const byX = new Map(course.map((it) => [it.x, it]));
  let y = 6, vy = 0, mult = 1, pressed = 0, idx = 0;
  const ev = [...inputs].sort((a, b) => a[0] - b[0]);
  for (let t = 0; t <= COURSE_LEN; t++) {
    while (idx < ev.length && ev[idx][0] <= t) { pressed = ev[idx][1] ? 1 : 0; idx++; }
    vy = Math.max(-0.8, Math.min(0.8, vy + (pressed ? 0.07 : -0.05)));
    y = r3(Math.min(14, y + vy));
    if (y < 0) vy = 0;
    const it = byX.get(t);
    if (it && Math.abs(y - it.h) <= 1.6) {
      if (it.rocket) { mult = r2(mult / 2); vy -= 0.7; }
      else { mult = r2(mult * it.v); vy += 0.25; }
    }
    if (t >= STRIP0 && y <= 0.5) return { status: 'landed', mult, endTick: t };
    if (y < 0) return { status: 'water', mult: 0, endTick: t };
  }
  return { status: 'missed', mult: 0, endTick: COURSE_LEN };
}

const visibleItems = (course, limitX) => course.filter((it) => it.x <= limitX).map(({ x, h, rocket, v }) => ({ x, h, rocket, v }));

function activeFlight(tgId) {
  return D.db.prepare("SELECT * FROM games WHERE tg_id = ? AND game = 'aviator' AND status = 'active' ORDER BY id DESC LIMIT 1").get(tgId);
}
// Зависший полёт (игрок закрыл приложение) — закрываем как проигрыш
function expireIfStale(g) {
  const st = JSON.parse(g.state || '{}');
  if (Date.now() - st.startedAt > (COURSE_LEN + 40) * TICK_MS) {
    D.db.prepare("UPDATE games SET status = 'lost', payout = 0 WHERE id = ?").run(g.id);
    return true;
  }
  return false;
}

function aviatorStart(tgId, betRaw) {
  if (activeFlight(tgId)) throw new Error('Самолёт уже в полёте — заверши текущий полёт');
  const bet = G.checkBet(betRaw);
  return D.tx(() => {
    D.debit(tgId, bet, 'bet:aviator');
    const course = genCourse();
    const startedAt = Date.now();
    const r = D.db.prepare("INSERT INTO games (tg_id, game, bet, state, status, created_at) VALUES (?, 'aviator', ?, ?, 'active', ?)")
      .run(tgId, bet, JSON.stringify({ course, startedAt }), D.now());
    return { gameId: Number(r.lastInsertRowid), bet, startedAt, now: Date.now(), tickMs: TICK_MS, len: COURSE_LEN, strip: [STRIP0, STRIP1], items: visibleItems(course, 60) };
  });
}

function aviatorState(tgId) {
  const g = activeFlight(tgId);
  if (!g) return { active: false };
  if (expireIfStale(g)) return { active: false, lastResult: 'lost' };
  const st = JSON.parse(g.state);
  const elapsedTicks = Math.floor((Date.now() - st.startedAt) / TICK_MS);
  return {
    active: true, bet: g.bet, startedAt: st.startedAt, now: Date.now(), tickMs: TICK_MS, len: COURSE_LEN,
    strip: [STRIP0, STRIP1], items: visibleItems(st.course, elapsedTicks + 60),
  };
}

// Клиент присылает ввод и заканчивает полёт (посадка, вода или конец полосы).
function aviatorFinish(tgId, inputsRaw) {
  const g = activeFlight(tgId);
  if (!g) throw new Error('Нет активного полёта');
  const st = JSON.parse(g.state);
  const inputs = (Array.isArray(inputsRaw) ? inputsRaw : []).slice(0, 2000)
    .map((e) => [Math.floor(Number(e[0])), e[1] ? 1 : 0])
    .filter((e) => e[0] >= 0 && e[0] <= COURSE_LEN);
  return D.tx(() => {
    const res = simulate(st.course, inputs);
    const elapsed = Date.now() - st.startedAt;
    if (elapsed < res.endTick * TICK_MS - 400) throw new Error('Полёт ещё не закончился');
    if (res.status === 'landed') {
      const payout = Math.floor(g.bet * res.mult * K_PAYOUT * (D.getRtp('aviator') / K_BASE_RTP));
      D.db.prepare("UPDATE games SET status = 'cashed', payout = ? WHERE id = ?").run(payout, g.id);
      const win = G.payoutWithNft(tgId, payout, 'win:aviator');
      return { status: 'landed', multiplier: res.mult, payout, win };
    }
    D.db.prepare("UPDATE games SET status = 'lost', payout = 0 WHERE id = ?").run(g.id);
    return { status: res.status, multiplier: 0, payout: 0 };
  });
}

// ================= NFT-ЛОТЕРЕЯ =================
// Ссылка t.me/nft/... — пробуем достать модель, фон, узор и картинку со страницы подарка.
function parseNftLink(link) {
  const m = String(link || '').trim().match(/t\.me\/nft\/([A-Za-z0-9_-]+)/i);
  if (!m) throw new Error('Нужна ссылка вида https://t.me/nft/Название-123');
  return { slug: m[1], url: `https://t.me/nft/${m[1]}` };
}
const strip = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
async function fetchNftInfo(link) {
  const { slug, url } = parseNftLink(link);
  const info = { slug, url, name: slug.replace(/-\d+$/, '').replace(/-/g, ' '), model: null, backdrop: null, symbol: null, img: null };
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'user-agent': 'Mozilla/5.0' } });
    clearTimeout(t);
    const html = await res.text();
    const og = html.match(/<meta property="og:image" content="([^"]+)"/i);
    if (og) info.img = og[1].replace(/&amp;/g, '&');
    const title = html.match(/<meta property="og:title" content="([^"]+)"/i);
    if (title) info.name = strip(title[1]);
    for (const key of ['Model', 'Backdrop', 'Symbol']) {
      const r = html.match(new RegExp(`<th[^>]*>\\s*${key}\\s*</th>\\s*<td[^>]*>([\\s\\S]*?)</td>`, 'i'));
      if (r) info[key.toLowerCase()] = strip(r[1]) || null;
    }
  } catch (e) { /* страница недоступна — оставим то, что знаем по ссылке */ }
  return info;
}

async function lotteryCreate({ link, ticketPrice, maxPlayers, nftPrice }) {
  const price = Math.floor(Number(ticketPrice));
  const max = Math.floor(Number(maxPlayers));
  if (!(price >= 1 && price <= 100000)) throw new Error('Цена билета от 1 до 100000 ★');
  if (!(max >= 2 && max <= 10000)) throw new Error('Участников от 2 до 10000');
  const nftVal = Math.floor(Number(nftPrice));
  if (!(nftVal >= 1 && nftVal <= 100000000)) throw new Error('Цена NFT от 1 до 100000000 ★');
  const info = await fetchNftInfo(link);
  const pot = nftVal;
  return D.tx(() => {
    const r = D.db.prepare(`INSERT INTO lotteries (link, name, model, backdrop, symbol, img, ticket_price, max_players, created_at, nft_price)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(info.url, info.name, info.model, info.backdrop, info.symbol, info.img, price, max, D.now(), nftVal);
    const id = Number(r.lastInsertRowid);
    // призовой NFT: скрытый, чтобы не выпадал из кейсов и бонусов
    const giftId = LOT_BASE + id;
    D.catalog.push({ id: giftId, name: info.name, price: nftVal, status: 'Лотерея', note: 'NFT-лотерея', img: info.img, hidden: true });
    D.db.prepare('UPDATE lotteries SET gift_id = ? WHERE id = ?').run(giftId, id);
    notify({ type: 'new', lottery: { id, name: info.name, price, max, pot } });
    return { id, name: info.name, model: info.model, backdrop: info.backdrop, symbol: info.symbol, pot, url: info.url };
  });
}

// После перезапуска каталог в памяти пуст — возвращаем призовые NFT из базы
function reloadLotteryPrizes() {
  for (const l of D.db.prepare('SELECT * FROM lotteries WHERE gift_id IS NOT NULL').all()) {
    if (D.catalog.find((n) => n.id === l.gift_id)) continue;
    D.catalog.push({ id: l.gift_id, name: l.name, price: l.nft_price || l.ticket_price * l.max_players, status: 'Лотерея', note: 'NFT-лотерея', img: l.img, hidden: true });
  }
}
reloadLotteryPrizes();

// Картинки призовых NFT берём со страницы t.me/nft/... Ссылки на картинки со временем устаревают,
// поэтому периодически заново достаём og:image и обновляем базу и каталог. Если не вышло — оставляем старую.
async function refreshLotteryImages() {
  for (const l of D.db.prepare('SELECT * FROM lotteries WHERE link IS NOT NULL').all()) {
    try {
      const info = await fetchNftInfo(l.link);
      if (!info || !info.img || info.img === l.img) continue;
      D.db.prepare('UPDATE lotteries SET img = ? WHERE id = ?').run(info.img, l.id);
      const cat = D.catalog.find((n) => n.id === l.gift_id);
      if (cat) cat.img = info.img;
    } catch (e) { /* пропускаем, старая картинка остаётся */ }
  }
}
setTimeout(() => { refreshLotteryImages().catch(() => {}); }, 20000);
setInterval(() => { refreshLotteryImages().catch(() => {}); }, 6 * 60 * 60 * 1000).unref();

// Уведомления (новая лотерея / победитель) — колбэк ставит бот
let notifier = null;
function setNotifier(fn) { notifier = fn; }
const notify = (ev) => { try { if (notifier) Promise.resolve(notifier(ev)).catch(() => { }); } catch (e) { /* бот не важен для игры */ } };

function drawWinner(l) {
  const rows = D.db.prepare('SELECT tg_id, count FROM lottery_tickets WHERE lottery_id = ?').all(l.id);
  const total = rows.reduce((s, r) => s + r.count, 0);
  let pick = crypto.randomInt(0, total);
  let winner = rows[0].tg_id;
  for (const r of rows) { if (pick < r.count) { winner = r.tg_id; break; } pick -= r.count; }
  D.db.prepare("UPDATE lotteries SET status = 'drawn', winner_id = ? WHERE id = ?").run(winner, l.id);
  D.addNft(winner, l.gift_id, 'lottery:' + l.id);
  notify({ type: 'win', winner, lottery: { id: l.id, name: l.name } });
  return winner;
}

// История последних полётов авиатора игрока (для ленты результатов)
function aviatorHistory(tgId) {
  return D.db.prepare("SELECT bet, payout, status FROM games WHERE tg_id = ? AND game = 'aviator' AND status IN ('cashed','lost') ORDER BY id DESC LIMIT 12")
    .all(tgId).map((r) => ({ bet: r.bet, multiplier: r.payout > 0 ? Math.round((r.payout / r.bet) * 100) / 100 : 0, won: r.status === 'cashed' }));
}

// Админ: отменить лотерею и вернуть деньги всем купившим
function lotteryCancel(id) {
  return D.tx(() => {
    const l = D.db.prepare("SELECT * FROM lotteries WHERE id = ? AND status = 'active'").get(Number(id));
    if (!l) throw new Error('Лотерея уже закрыта или не найдена');
    const rows = D.db.prepare('SELECT tg_id, count FROM lottery_tickets WHERE lottery_id = ?').all(l.id);
    for (const r of rows) D.credit(r.tg_id, r.count * l.ticket_price, `refund:lottery:${l.id}`);
    D.db.prepare("UPDATE lotteries SET status = 'cancelled' WHERE id = ?").run(l.id);
    return { refunded: rows.length, sold: l.sold };
  });
}

// Админ: список активных лотерей
function lotteryAdminList() {
  return D.db.prepare("SELECT id, name, ticket_price, max_players, sold FROM lotteries WHERE status = 'active' ORDER BY id DESC LIMIT 20").all();
}

function lotteryBuy(tgId, id, countRaw) {
  const count = Math.floor(Number(countRaw) || 1);
  if (!(count >= 1 && count <= 50)) throw new Error('Можно купить от 1 до 50 билетов');
  return D.tx(() => {
    const l = D.db.prepare("SELECT * FROM lotteries WHERE id = ? AND status = 'active'").get(Number(id));
    if (!l) throw new Error('Лотерея уже закрыта');
    const left = l.max_players - l.sold;
    if (count > left) throw new Error(`Осталось только ${left} билетов`);
    D.debit(tgId, l.ticket_price * count, `bet:lottery:${l.id}`);
    D.db.prepare(`INSERT INTO lottery_tickets (lottery_id, tg_id, count) VALUES (?, ?, ?)
      ON CONFLICT(lottery_id, tg_id) DO UPDATE SET count = count + excluded.count`).run(l.id, tgId, count);
    D.db.prepare('UPDATE lotteries SET sold = sold + ? WHERE id = ?').run(count, l.id);
    const fresh = D.db.prepare('SELECT * FROM lotteries WHERE id = ?').get(l.id);
    let won = false, drawn = false;
    if (fresh.sold >= fresh.max_players) {
      const winner = drawWinner(fresh);
      drawn = true; won = winner === tgId;
    }
    const mine = D.db.prepare('SELECT count FROM lottery_tickets WHERE lottery_id = ? AND tg_id = ?').get(l.id, tgId);
    return { bought: count, mine: mine ? mine.count : count, sold: fresh.sold + 0, max: fresh.max_players, drawn, won };
  });
}

function lotteryList(tgId) {
  const rows = D.db.prepare("SELECT * FROM lotteries WHERE status = 'active' ORDER BY id DESC LIMIT 20").all();
  const recent = D.db.prepare("SELECT * FROM lotteries WHERE status = 'drawn' ORDER BY id DESC LIMIT 3").all();
  const mine = (id) => { const r = D.db.prepare('SELECT count FROM lottery_tickets WHERE lottery_id = ? AND tg_id = ?').get(id, tgId); return r ? r.count : 0; };
  const winName = (id) => { const u = id && D.getUser(id); return u ? (u.first_name || 'Игрок') : null; };
  const map = (l) => ({
    id: l.id, name: l.name, model: l.model, backdrop: l.backdrop, symbol: l.symbol, img: l.img, link: l.link,
    ticketPrice: l.ticket_price, max: l.max_players, sold: l.sold, status: l.status,
    mine: mine(l.id), winner: winName(l.winner_id), won: l.winner_id === tgId,
  });
  return { active: rows.map(map), recent: recent.map(map) };
}

module.exports = {
  lotteryCancel, lotteryAdminList,
  aviatorFactor: () => K_PAYOUT * (D.getRtp('aviator') / K_BASE_RTP), // итоговый множитель = полётный × этот коэффициент
  aviatorStart, aviatorFinish, aviatorState, aviatorHistory, simulate, genCourse,
  parseNftLink, fetchNftInfo, lotteryCreate, lotteryBuy, lotteryList, LOT_BASE, setNotifier,
};
