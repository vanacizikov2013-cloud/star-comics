// Награды профиля: кешбэк, рейкбэк и награда за уровни. Считается на сервере, забирается кнопкой.
// Правила (как были в интерфейсе): кешбэк 0.20% от ставок; рейкбэк 5% от чистого проигрыша;
// опыт = max(5, ставка/10) за каждую ставку, старт 120; уровень = floor(опыт/500)+1; +10 ★ за каждый новый уровень.
const D = require('./db');

const CASHBACK_RATE = 0.002;
const RAKEBACK_RATE = 0.05;
const XP_START = 120;
const XP_PER_LEVEL = 500;
const LEVEL_REWARD = 10;

D.db.exec(`CREATE TABLE IF NOT EXISTS reward_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  amount INTEGER NOT NULL,
  created_at INTEGER NOT NULL
)`);

function claimedSum(tgId, kind) {
  return D.db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM reward_claims WHERE tg_id = ? AND kind = ?').get(tgId, kind).s;
}

function stats(tgId) {
  // ставки и выигрыши только с обычного баланса (бонусные ставки в наградах не считаем)
  const b = D.db.prepare("SELECT COALESCE(SUM(-delta), 0) AS wagered, COALESCE(SUM(CASE WHEN -delta / 10.0 > 5 THEN -delta / 10.0 ELSE 5 END), 0) AS xpAdd FROM ledger WHERE tg_id = ? AND reason LIKE 'bet:%' AND delta < 0").get(tgId);
  const w = D.db.prepare("SELECT COALESCE(SUM(delta), 0) AS won FROM ledger WHERE tg_id = ? AND reason LIKE 'win:%' AND delta > 0").get(tgId);
  const xp = XP_START + Math.floor(b.xpAdd);
  const level = Math.floor(xp / XP_PER_LEVEL) + 1;
  const cashbackTotal = Math.floor(b.wagered * CASHBACK_RATE);
  const rakebackTotal = Math.floor(Math.max(0, b.wagered - w.won) * RAKEBACK_RATE);
  const levelsClaimed = claimedSum(tgId, 'level');
  return {
    wagered: Math.floor(b.wagered),
    xp, level,
    xpInLevel: xp % XP_PER_LEVEL,
    xpNeed: XP_PER_LEVEL,
    cashback: Math.max(0, cashbackTotal - claimedSum(tgId, 'cashback')),
    rakeback: Math.max(0, rakebackTotal - claimedSum(tgId, 'rakeback')),
    levelReward: Math.max(0, (level - 1 - levelsClaimed) * LEVEL_REWARD),
    rates: { cashback: CASHBACK_RATE * 100, rakeback: RAKEBACK_RATE * 100, levelReward: LEVEL_REWARD },
  };
}

function claim(tgId, kind) {
  return D.tx(() => {
    const s = stats(tgId);
    const map = { cashback: 'cashback', rakeback: 'rakeback', level: 'levelReward' };
    if (!map[kind]) throw new Error('Неизвестная награда');
    const amount = s[map[kind]];
    if (!(amount >= 1)) throw new Error('Пока нечего забирать');
    const levelsNow = kind === 'level' ? Math.floor(amount / LEVEL_REWARD) : amount;
    D.db.prepare('INSERT INTO reward_claims (tg_id, kind, amount, created_at) VALUES (?, ?, ?, ?)')
      .run(tgId, kind === 'level' ? 'level' : kind, kind === 'level' ? levelsNow : amount, D.now());
    const prev = D.walletCtx.wallet;
    D.walletCtx.wallet = 'real';
    try { D.credit(tgId, amount, `reward:${kind}`); } finally { D.walletCtx.wallet = prev; }
    return { amount, balance: D.getBalance(tgId), stats: stats(tgId) };
  });
}

module.exports = { stats, claim, CASHBACK_RATE, RAKEBACK_RATE, LEVEL_REWARD };
