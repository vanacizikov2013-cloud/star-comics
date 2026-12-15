// Биржа: нефть и золото. Казино — маркет-мейкер. Цена двигается от объёма сделок, а не от конкретного игрока.
// Количество хранится в целых единицах: 1 монета = U единиц (0.0001 монеты).
const D = require('./db');

const U = 10000;            // единиц в одной монете
const FEE = 0.02;           // комиссия казино с каждой сделки
const MIN_STARS = 10;
const MAX_IMPACT = 0.05;    // максимум изменения цены за одну сделку
const MEAN_REV = 0.02;      // возврат цены к базе после каждой сделки
const COINS = {
  oil:  { id: 'oil',  name: 'Нефть',  base: 100, vol: 0.035, depth: 20000, supply: 5000 * U, icon: '🛢' },
  gold: { id: 'gold', name: 'Золото', base: 200, vol: 0.012, depth: 40000, supply: 5000 * U, icon: '🥇' },
};
const HOUR_LIMIT_DEFAULT = 5000; // ★ оборота на аккаунт за час

D.db.exec(`
CREATE TABLE IF NOT EXISTS market_coins (id TEXT PRIMARY KEY, price REAL NOT NULL, supply INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS market_holdings (tg_id INTEGER, coin TEXT, units INTEGER NOT NULL DEFAULT 0, cost INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tg_id, coin));
CREATE TABLE IF NOT EXISTS market_trades (id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, coin TEXT NOT NULL, side TEXT NOT NULL, units INTEGER NOT NULL, price REAL NOT NULL, stars INTEGER NOT NULL, fee INTEGER NOT NULL, created_at INTEGER NOT NULL);
`);
for (const c of Object.values(COINS)) {
  D.db.prepare('INSERT OR IGNORE INTO market_coins (id, price, supply) VALUES (?, ?, ?)').run(c.id, c.base, c.supply);
}

const coinRow = (id) => {
  const c = COINS[id];
  if (!c) throw new Error('Нет такой монеты');
  return { ...c, ...D.db.prepare('SELECT price, supply FROM market_coins WHERE id = ?').get(id) };
};
const hourLimit = () => Number(D.getSetting('market_hour_limit', HOUR_LIMIT_DEFAULT));

function hourTurnover(tgId) {
  const since = D.now() - 3600000;
  return Number(D.db.prepare('SELECT COALESCE(SUM(stars),0) AS s FROM market_trades WHERE tg_id = ? AND created_at > ?').get(tgId, since).s);
}

// Движение цены: сделка на сумму stars сдвигает цену по формуле, потом тянет к базе
function movePrice(c, signedStars) {
  let impact = c.vol * Math.tanh(signedStars / c.depth);
  impact = Math.max(-MAX_IMPACT, Math.min(MAX_IMPACT, impact));
  let p = c.price * (1 + impact);
  p += (c.base - p) * MEAN_REV;
  return Math.max(c.base * 0.2, Math.min(c.base * 5, p));
}

function buy(tgId, coinId, starsRaw) {
  const stars = Math.floor(Number(starsRaw));
  if (!(stars >= MIN_STARS)) throw new Error(`Минимум ${MIN_STARS} ★`);
  return D.tx(() => {
    if (D.db.prepare('SELECT banned FROM users WHERE tg_id = ?').get(tgId)?.banned) throw new Error('Аккаунт заблокирован');
    const c = coinRow(coinId);
    if (hourTurnover(tgId) + stars > hourLimit()) throw new Error(`Лимит оборота за час: ${hourLimit()} ★`);
    const fee = Math.floor(stars * FEE);
    const net = stars - fee;
    let units = Math.floor((net / c.price) * U);
    if (units > c.supply) throw new Error('Недостаточно монет на бирже');
    if (units < 1) throw new Error('Сумма слишком мала');
    D.debit(tgId, stars, `market_buy:${coinId}`);
    const newPrice = movePrice(c, net);
    D.db.prepare('UPDATE market_coins SET price = ?, supply = supply - ? WHERE id = ?').run(newPrice, units, coinId);
    D.db.prepare(`INSERT INTO market_holdings (tg_id, coin, units, cost) VALUES (?, ?, ?, ?)
      ON CONFLICT(tg_id, coin) DO UPDATE SET units = units + excluded.units, cost = cost + excluded.cost`).run(tgId, coinId, units, net);
    D.db.prepare('INSERT INTO market_trades (tg_id, coin, side, units, price, stars, fee, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(tgId, coinId, 'buy', units, c.price, stars, fee, D.now());
    return { units, price: c.price, paid: stars, fee, newPrice };
  });
}

function sell(tgId, coinId, unitsRaw) {
  const units = Math.floor(Number(unitsRaw));
  if (!(units >= 1)) throw new Error('Укажи количество');
  return D.tx(() => {
    if (D.db.prepare('SELECT banned FROM users WHERE tg_id = ?').get(tgId)?.banned) throw new Error('Аккаунт заблокирован');
    const c = coinRow(coinId);
    const h = D.db.prepare('SELECT units, cost FROM market_holdings WHERE tg_id = ? AND coin = ?').get(tgId, coinId);
    if (!h || h.units < units) throw new Error('Недостаточно монет в портфеле');
    const gross = Math.floor((units / U) * c.price);
    if (hourTurnover(tgId) + gross > hourLimit()) throw new Error(`Лимит оборота за час: ${hourLimit()} ★`);
    const fee = Math.floor(gross * FEE);
    const pay = gross - fee;
    const costPart = Math.floor((h.cost * units) / h.units);
    D.db.prepare('UPDATE market_holdings SET units = units - ?, cost = cost - ? WHERE tg_id = ? AND coin = ?').run(units, costPart, tgId, coinId);
    D.db.prepare('UPDATE market_coins SET price = ?, supply = supply + ? WHERE id = ?').run(movePrice(c, -gross), units, coinId);
    if (pay > 0) D.credit(tgId, pay, `market_sell:${coinId}`);
    D.db.prepare('INSERT INTO market_trades (tg_id, coin, side, units, price, stars, fee, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(tgId, coinId, 'sell', units, c.price, pay, fee, D.now());
    return { units, price: c.price, received: pay, fee };
  });
}

function portfolio(tgId) {
  return Object.values(COINS).map((c) => {
    const row = coinRow(c.id);
    const h = D.db.prepare('SELECT units, cost FROM market_holdings WHERE tg_id = ? AND coin = ?').get(tgId, c.id) || { units: 0, cost: 0 };
    const value = Math.floor((h.units / U) * row.price);
    return { coin: c.id, name: c.name, icon: c.icon, units: h.units, value, cost: h.cost, pnl: value - h.cost, price: row.price };
  });
}

function overview(tgId) {
  const coins = Object.values(COINS).map((c) => {
    const row = coinRow(c.id);
    return { id: c.id, name: c.name, icon: c.icon, price: Number(row.price.toFixed(2)), base: c.base, supply: row.supply / U };
  });
  const trades = D.db.prepare(`SELECT t.coin, t.side, t.units, t.price, t.stars, t.created_at, u.first_name, u.username
    FROM market_trades t LEFT JOIN users u ON u.tg_id = t.tg_id ORDER BY t.id DESC LIMIT 10`).all()
    .map((r) => ({ ...r, units: r.units / U, who: r.username ? '@' + r.username : (r.first_name || 'игрок') }));
  // топ-10 по стоимости портфеля
  const top = Object.values(COINS).length ? D.db.prepare('SELECT tg_id, coin, units FROM market_holdings WHERE units > 0').all() : [];
  const totals = new Map();
  for (const h of top) {
    const price = coinRow(h.coin).price;
    totals.set(h.tg_id, (totals.get(h.tg_id) || 0) + (h.units / U) * price);
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const names = new Map(D.db.prepare('SELECT tg_id, username, first_name FROM users').all().map((u) => [u.tg_id, u]));
  const topHolders = ranked.map(([id, value], i) => {
    const u = names.get(id) || {};
    return { place: i + 1, who: u.username ? '@' + u.username : (u.first_name || 'игрок'), value: Math.floor(value), me: id === tgId };
  });
  return { coins, trades, topHolders, portfolio: portfolio(tgId), hourLimit: hourLimit(), hourUsed: hourTurnover(tgId), fee: FEE };
}

module.exports = { buy, sell, overview, portfolio, COINS, U, FEE, movePrice, hourLimit };
