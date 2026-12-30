// HTTP API для мини-аппа. Вся логика — на сервере.
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const D = require('./db');
const G = require('./games');
const G2 = require('./games2');
const { verifyInitData, createStarsInvoiceLink } = require('./telegram');
const { createBot } = require('./bot');
const { isSubscribed } = require('./tasks_check');
const EX = require('./extras');
const PV = require('./pvp');
const GM3 = require('./games3');
const G4 = require('./games4');
const TR = require('./trade');

const BOT_TOKEN = process.env.BOT_TOKEN;
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '64kb' }));
app.use(cors({
  origin: (process.env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()),
  allowedHeaders: ['Content-Type', 'X-Init-Data', 'ngrok-skip-browser-warning'],
}));

// авторизация через Telegram initData (подпись проверяется HMAC с токеном бота)
function auth(req, res, next) {
  try {
    const tgUser = verifyInitData(req.get('X-Init-Data') || '', BOT_TOKEN);
    const user = D.upsertUser(tgUser);
    // аватарка из Telegram (приходит в данных входа, если пользователь её поставил)
    if (tgUser.photo_url) D.db.prepare('UPDATE users SET avatar = ? WHERE tg_id = ?').run(tgUser.photo_url, user.tg_id);
    req.tgId = user.tg_id;
    if (req.method === 'POST' && !EX.rateOk(req.tgId)) return res.status(429).json({ detail: 'Слишком часто, подожди секунду' });
    next();
  } catch (e) {
    res.status(401).json({ detail: e.message });
  }
}

// обёртка: ошибки бизнес-логики отдаём как 400 с понятным текстом
// выключенные игры: блокируем новые раунды и ставки; текущие раунды можно доиграть (cashout и т.п.)
const GAME_KEYS = ['upgrade', 'mines', 'coin', 'eggs', 'rocket', 'pvp', 'wheel', 'penalty', 'chicken', 'scratch', 'poker', 'trade', 'tirage', 'aviator', 'hilo', 'plinko', 'train'];
const START_ACTIONS = ['start', 'bet', 'play', 'buy', 'join'];
app.use('/api/', (req, res, next) => {
  if (req.method !== 'POST') return next();
  const [g, act] = req.path.split('/').filter(Boolean);
  if (D.isMaintenance() && (req.path.startsWith('/deposit') || req.path.includes('withdraw') || (GAME_KEYS.includes(g) && START_ACTIONS.includes(act)))) {
    return res.status(400).json({ detail: 'Ведутся технические работы, попробуй позже' });
  }
  if (GAME_KEYS.includes(g) && START_ACTIONS.includes(act) && D.getGamesOff().includes(g)) {
    return res.status(400).json({ detail: 'Эта игра сейчас временно выключена' });
  }
  next();
});

const h = (fn) => async (req, res) => {
  const prev = D.walletCtx.wallet;
  D.walletCtx.wallet = req.body && req.body.wallet === 'bonus' ? 'bonus' : 'real';
  D.walletCtx.freebet = !!(req.body && req.body.freebet === true);
  try {
    res.json(await fn(req));
  } catch (e) {
    res.status(400).json({ detail: e.message || 'Ошибка' });
  } finally {
    D.walletCtx.wallet = prev;
  }
};

app.get('/health', (req, res) => res.json({ ok: true }));

const imgCache = new Map();
app.get('/api/img/:id', async (req, res) => {
  try {
    if (!/^[\w-]{10,200}$/.test(req.params.id)) return res.sendStatus(400);
    let entry = imgCache.get(req.params.id);
    if (!entry) {
      const f = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${req.params.id}`).then((r) => r.json());
      if (!f.ok) return res.sendStatus(404);
      const file = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${f.result.file_path}`);
      entry = { type: file.headers.get('content-type') || 'image/jpeg', buf: Buffer.from(await file.arrayBuffer()) };
      imgCache.set(req.params.id, entry);
    }
    res.set('Content-Type', entry.type).set('Cache-Control', 'public, max-age=86400').send(entry.buf);
  } catch (e) {
    res.sendStatus(502);
  }
});

// музыка, загруженная через бота: список и потоковая отдача файла (без авторизации, как картинки)
const musicCache = new Map();
app.get('/api/music', h(() => ({ tracks: D.listMusic() })));
app.get('/api/music/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.sendStatus(400);
    let entry = musicCache.get(id);
    if (!entry) {
      const t = D.getMusic(id);
      if (!t) return res.sendStatus(404);
      const f = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${t.file_id}`).then((r) => r.json());
      if (!f.ok) return res.sendStatus(404);
      const file = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${f.result.file_path}`);
      // Telegram отдаёт application/octet-stream, браузер такое не проигрывает: берём тип по расширению
      const ext = (f.result.file_path.split('.').pop() || '').toLowerCase();
      const TYPES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', webm: 'audio/webm' };
      entry = { type: TYPES[ext] || 'audio/mpeg', buf: Buffer.from(await file.arrayBuffer()) };
      musicCache.set(id, entry);
    }
    // публичный файл: разрешаем чтение из других источников, иначе звук через анализатор глушится
    res.set('Access-Control-Allow-Origin', '*').set('Content-Type', entry.type).set('Cache-Control', 'public, max-age=86400').send(entry.buf);
  } catch (e) {
    res.sendStatus(502);
  }
});

// задания: список с отметкой «уже получено»
app.get('/api/tasks', auth, h((req) => ({ tasks: D.listTasks(req.tgId) })));

// получение награды: для подписки сервер сам проверяет участие в канале
app.post('/api/task/claim', auth, h(async (req) => {
  const t = D.getTask(Number(req.body.id));
  if (!t) throw new Error('Задание не найдено');
  if (t.chat) {
    const ok = await isSubscribed({ token: BOT_TOKEN, chat: t.chat, userId: req.tgId });
    if (!ok) throw new Error(`Сначала подпишись на ${t.chat}, потом нажми «Проверить» ещё раз`);
  }
  const reward = D.claimTask(req.tgId, t.id);
  return { ok: true, reward, balance: D.getBalance(req.tgId) };
}));

// профиль, титулы, достижения и таблица лидеров
app.get('/api/profile', auth, h((req) => EX.profile(req.tgId)));
app.post('/api/title', auth, h((req) => ({ title: EX.setTitle(req.tgId, String(req.body.title || '')) })));
// PLINKO: путь шарика на сервере
const PL = require('./plinko');
app.get('/api/plinko/state', auth, h((req) => PL.state(req.tgId)));
app.post('/api/plinko/play', auth, h((req) => PL.play(req.tgId, req.body.amount, req.body.risk)));
// HI-LO: карты на сервере
const TRN = require('./train');
app.get('/api/train/state', auth, h((req) => TRN.view(req.tgId)));
app.post('/api/train/start', auth, h((req) => TRN.start(req.tgId, req.body.bet, req.body.risk)));
app.post('/api/train/step', auth, h((req) => TRN.step(req.tgId)));
app.post('/api/train/cashout', auth, h((req) => TRN.cashout(req.tgId)));

const HL = require('./hilo');
app.get('/api/hilo/state', auth, h((req) => HL.view(req.tgId)));
app.post('/api/hilo/start', auth, h((req) => HL.start(req.tgId, req.body.bet)));
app.post('/api/hilo/guess', auth, h((req) => HL.guess(req.tgId, req.body.guess)));
app.post('/api/hilo/skip', auth, h((req) => HL.skip(req.tgId)));
app.post('/api/hilo/cashout', auth, h((req) => HL.cashout(req.tgId)));
app.get('/api/tops', auth, h((req) => EX.topView(EX.TOP_KINDS.includes(req.query.kind) ? req.query.kind : 'deposit')));
app.get('/api/leaderboard', auth, h((req) => ({
  period: req.query.period === 'all' ? 'all' : 'week',
  rows: EX.leaderboard(req.query.period === 'all' ? 'all' : 'week', 20),
  me: req.tgId,
})));

const RW = require('./rewards');
app.get('/api/rewards', auth, h((req) => RW.stats(req.tgId)));
app.post('/api/rewards/claim', auth, h((req) => RW.claim(req.tgId, String((req.body || {}).kind || ''))));
app.get('/api/me', auth, h((req) => {
  EX.checkAchievements(req.tgId);
  const u = D.getUser(req.tgId);
  return {
    bonus: D.bonusBalance(req.tgId),
    id: u.tg_id,
    name: u.first_name,
    balance: u.balance,
    title: u.title,
    skins: u.skins,
    depositBonusPct: u.deposit_bonus,
    inventory: D.listInventory(req.tgId),
    minWithdraw: D.getMinWithdraw(),
    gamesOff: D.getGamesOff(),
    maintenance: D.isMaintenance(),
    rtp: Object.fromEntries(D.GAMES_WITH_RTP.map((g) => [g, D.getRtp(g)])),
    aviatorFactor: G4.aviatorFactor(),
    freebet: D.freebetLeft(req.tgId),
    upgradeEv: G2.BONUS_EV, // вклад стрика в RTP апгрейда: шанс в интерфейсе = (ставка/цель) × (RTP − вклад)
    referral: {
      ...D.referralStats(req.tgId),
      link: process.env.BOT_USERNAME ? `https://t.me/${process.env.BOT_USERNAME}?start=ref_${req.tgId}` : null,
    },
  };
}));

app.post('/api/deposit/invoice', auth, h(async (req) => {
  const amount = Math.floor(Number(req.body.amount));
  if (!(amount >= 1 && amount <= 100000)) throw new Error('Сумма от 1 до 100000 ★');
  const payload = D.createDeposit(req.tgId, amount);
  const url = await createStarsInvoiceLink(BOT_TOKEN, { title: 'Пополнение баланса', description: `${amount} ★`, payload, amount });
  return { url };
}));

// Вывод звёздами отключён (вывод только NFT)
app.post('/api/withdraw', auth, h(() => { throw new Error('Вывод звёздами отключён'); }));

app.post('/api/nft/sell', auth, h((req) => ({ price: D.sellNft(req.tgId, req.body.uid), balance: D.getBalance(req.tgId) })));
app.post('/api/nft/withdraw', auth, h((req) => { D.requestNftWithdraw(req.tgId, req.body.uid); return { ok: true }; }));

app.post('/api/promo', auth, h((req) => ({ message: D.redeemPromo(req.tgId, req.body.code), balance: D.getBalance(req.tgId) })));

app.get('/api/cases', auth, h((req) => ({
  cases: D.listCases().map((c) => ({
    id: c.id, name: c.name, price: c.price, wallet: c.wallet || 'real',
    img: c.img ? `${req.protocol}://${req.get('host')}/api/img/${c.img}` : null,
    // шансы показываем (как в старом интерфейсе), серверные выпадения ими же и считаются
    items: c.items.map((i) => (i.type === 'stars'
      ? { type: 'stars', amount: i.amount, weight: i.weight }
      : { type: 'nft', nftId: i.nftId, weight: i.weight, name: (D.nftById(i.nftId) || {}).name, img: (D.nftById(i.nftId) || {}).img })),
  })),
})));
app.post('/api/case/open', auth, h((req) => G.openCase(req.tgId, req.body.caseId)));

// трейдинг 1 мин: курс сервера, ставка и расчёт на сервере
app.get('/api/trade/state', auth, h((req) => TR.state(req.tgId)));
app.post('/api/trade/bet', auth, h((req) => TR.bet(req.tgId, req.body.dir, req.body.amount)));

// арена: живые игроки
app.post('/api/pvp/join', auth, h((req) => PV.join(req.tgId, req.body.bet)));
app.get('/api/pvp/state', auth, h((req) => PV.state(req.tgId)));
app.post('/api/pvp/cancel', auth, h((req) => PV.cancel(req.tgId)));
app.post('/api/scratch/buy', auth, h((req) => GM3.scratchBuy(req.tgId, req.body.bet)));
app.post('/api/poker/play', auth, h((req) => GM3.pokerPlay(req.tgId, req.body.bet)));
app.post('/api/trade/play', auth, h((req) => GM3.tradePlay(req.tgId, req.body.bet, req.body.dir)));
app.post('/api/tirage/play', auth, h((req) => GM3.tirageplay(req.tgId, req.body.bet, req.body.num)));

app.get('/api/mines/active', auth, h((req) => ({ game: G.minesActive(req.tgId) })));
app.post('/api/mines/start', auth, h((req) => G.minesStart(req.tgId, req.body.bet, req.body.count)));
app.post('/api/mines/reveal', auth, h((req) => G.minesReveal(req.tgId, req.body.gameId, req.body.cell)));
app.post('/api/mines/cashout', auth, h((req) => G.minesCashout(req.tgId, req.body.gameId)));

app.post('/api/aviator/start', auth, h((req) => G4.aviatorStart(req.tgId, req.body.bet)));
app.get('/api/aviator/state', auth, h((req) => G4.aviatorState(req.tgId)));
app.get('/api/aviator/history', auth, h((req) => G4.aviatorHistory(req.tgId)));
app.post('/api/aviator/finish', auth, h((req) => G4.aviatorFinish(req.tgId, req.body.inputs)));
app.get('/api/lottery', auth, h((req) => G4.lotteryList(req.tgId)));
app.post('/api/lottery/buy', auth, h((req) => G4.lotteryBuy(req.tgId, req.body.id, req.body.count)));
app.get('/api/rocket/state', auth, h((req) => G.rocketState(req.tgId)));
app.post('/api/rocket/bet', auth, h((req) => G.rocketBet(req.tgId, D.getUser(req.tgId).first_name || 'Игрок', { bet: req.body.bet, nftUid: req.body.nftUid })));
app.post('/api/rocket/cashout', auth, h((req) => G.rocketCashout(req.tgId)));

app.get('/api/advent', auth, h((req) => G.adventState(req.tgId)));
// ---- остальные игры ----
app.post('/api/coin/play', auth, h((req) => G2.coinPlay(req.tgId, req.body.bet, req.body.side)));
app.post('/api/upgrade/play', auth, h((req) => G2.upgradePlay(req.tgId, req.body)));
app.post('/api/upgrade/start', auth, h((req) => G2.upgradeStreakStart(req.tgId, req.body)));
app.post('/api/upgrade/lap', auth, h((req) => G2.upgradeStreakLap(req.tgId, req.body.gameId)));
app.get('/api/upgrade/active', auth, h((req) => ({ game: G2.upgradeStreakActive(req.tgId) })));
app.post('/api/wheel/play', auth, h((req) => G2.wheelPlay(req.tgId, req.body.bet)));
app.post('/api/penalty/play', auth, h((req) => G2.penaltyPlay(req.tgId, req.body.bet, req.body.zone)));
app.post('/api/pvp/play', auth, h((req) => G2.pvpPlay(req.tgId, req.body.bet)));
app.get('/api/eggs/active', auth, h((req) => ({ game: G2.eggsActive(req.tgId) })));
app.post('/api/eggs/start', auth, h((req) => G2.eggsStart(req.tgId, req.body.bet)));
app.post('/api/eggs/pick', auth, h((req) => G2.eggsPick(req.tgId, req.body.gameId, req.body.col)));
app.post('/api/eggs/cashout', auth, h((req) => G2.eggsCashout(req.tgId, req.body.gameId)));
app.get('/api/chicken/active', auth, h((req) => ({ game: G2.chickenActive(req.tgId) })));
app.post('/api/chicken/start', auth, h((req) => G2.chickenStart(req.tgId, req.body.bet, req.body.shield)));
app.post('/api/chicken/hop', auth, h((req) => G2.chickenHop(req.tgId, req.body.gameId)));
app.post('/api/chicken/cashout', auth, h((req) => G2.chickenCashout(req.tgId, req.body.gameId)));

app.post('/api/advent/open', auth, h((req) => G.openAdvent(req.tgId, req.body.day)));

// ---- платежи: бот вызывает после successful_payment (см. telegram.js) ----
module.exports = { app };

if (require.main === module) {
  if (!BOT_TOKEN) throw new Error('Не задан BOT_TOKEN');
  G.start();
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log('API on', port));
  const bot = createBot({
    token: BOT_TOKEN,
    adminId: Number(process.env.ADMIN_ID || 8440115662),
    webAppUrl: process.env.WEBAPP_URL || 'https://comix-gift.netlify.app',
  });
  bot.start();
}
