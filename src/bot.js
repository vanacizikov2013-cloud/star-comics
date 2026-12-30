// Telegram-бот: приветствие, кнопки и админ-панель /a.
// Работает long polling, поэтому отдельный сервер и вебхук не нужны.
const crypto = require('crypto');
const D = require('./db');
const AX = require('./admin_ext');
const G4 = require('./games4');
const BK = require('./backup');

const SKINS = ['classic', 'cyber', 'sakura', 'ice', 'cosmos', 'berry'];
// игры, которые можно выключить в админке (ключи = маршруты сервера)
const GX_NAMES = {
  upgrade: 'Апгрейд', mines: 'Мины', coin: 'Монетка', eggs: 'Яйца', rocket: 'Ракетка', pvp: 'Арена', wheel: 'Колесо',
  penalty: 'Пенальти', chicken: 'Чикен-роуд', scratch: 'Скретч', poker: 'Покер', trade: 'Трейд', tirage: 'Тираж',
  aviator: 'Аэро', hilo: 'HI-LO', plinko: 'Плинко', train: 'Чикен Трейн',
};
const GAMES = ['upgrade', 'mines', 'coin', 'eggs', 'rocket', 'pvp', 'wheel', 'penalty', 'case', 'advent', 'trade', 'hilo', 'plinko', 'train'];
const GAME_NAMES = {
  upgrade: 'Апгрейд', mines: 'Мины', coin: 'Монетка', eggs: 'Яйца', rocket: 'Ракетка',
  pvp: 'Арена', wheel: 'Колесо', chicken: 'Чикен-роуд', penalty: 'Пенальти', case: 'Кейсы', advent: 'Адвент',
  trade: 'Трейд', hilo: 'HI-LO', plinko: 'Плинко', train: 'Чикен Трейн',
};

// Сборка призов кейса: звёзды + NFT, веса подбираются так, чтобы ожидаемый возврат был равен price * RTP
// Ручной набор призов: кнопки. d.picks = [{type, nftId|amount, weight(%)}]
function manualSummary(d) {
  const lines = d.picks.map((p) => (p.type === 'stars'
    ? `• ${p.amount} ★ — ${p.weight}%`
    : `• ${D.nftById(p.nftId).name} (${D.nftById(p.nftId).price} ★) — ${p.weight}%`));
  const total = d.picks.reduce((t, p) => t + p.weight, 0);
  return `Призы кейса (${total}% из 100%):\n${lines.join('\n') || '— пока пусто —'}\n\nВыбери NFT или «+ Звёзды», потом процент шанса.`;
}
const MC_PAGE = 40;
function manualKb(page = 0) {
  const rows = [];
  const nfts = D.catalog.filter((n) => !n.hidden);
  const pages = Math.max(1, Math.ceil(nfts.length / MC_PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const part = nfts.slice(page * MC_PAGE, page * MC_PAGE + MC_PAGE);
  for (let i = 0; i < part.length; i += 2) {
    rows.push(part.slice(i, i + 2).map((n) => ({ text: `${n.name} · ${n.price}★`, callback_data: `mc:nft:${n.id}` })));
  }
  if (pages > 1) {
    const nav = [];
    if (page > 0) nav.push({ text: '◀', callback_data: `mc:pg:${page - 1}` });
    nav.push({ text: `${page + 1}/${pages}`, callback_data: `mc:pg:${page}` });
    if (page < pages - 1) nav.push({ text: '▶', callback_data: `mc:pg:${page + 1}` });
    rows.push(nav);
  }
  rows.push([{ text: '➕ Звёзды', callback_data: 'mc:stars' }]);
  rows.push([{ text: '✅ Готово', callback_data: 'mc:done' }]);
  rows.push([{ text: '✖ Отмена', callback_data: 'adm:cancel' }]);
  return { inline_keyboard: rows };
}
function buildCaseItems(price, rtp) {
  const valueOf = (i) => (i.type === 'stars' ? i.amount : D.nftById(i.nftId).price);
  const items = [
    { type: 'stars', amount: Math.max(1, Math.round(price * 0.3)), weight: 40 },
    { type: 'stars', amount: Math.max(1, Math.round(price * 1.0)), weight: 30 },
  ];
  const pool = D.catalog.filter((n) => n.price != null && !n.hidden && n.price >= price && n.price <= 3 * price);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  for (const n of pool.slice(0, 2)) items.push({ type: 'nft', nftId: n.id, weight: 15 });
  const sumWV = items.reduce((s, i) => s + i.weight * valueOf(i), 0);
  const sumW = items.reduce((s, i) => s + i.weight, 0);
  const target = rtp * price;
  const zero = Math.round(sumWV / target - sumW);
  if (zero > 0) items.push({ type: 'stars', amount: 0, weight: zero });
  const ev = sumWV / (sumW + Math.max(0, zero));
  return { items, ev, exact: zero >= 0 };
}

function parseNumber(text) {
  const n = Number(String(text).replace(',', '.').replace('%', '').trim());
  return Number.isFinite(n) ? n : NaN;
}

function createBot({ token, adminId, webAppUrl, fetchImpl = fetch, log = console, throttleMs = 40 }) {
  // ---- кастомные эмодзи из пака NewsEmoji: сопоставляем по обычному эмодзи стикера ----
  let emojiMap = {}; let emojiRe = null; let emojiStatus = 'Эмодзи: пак не загружен';
  async function loadEmoji() {
    try {
      const r = await fetchImpl(`https://api.telegram.org/bot${token}/getStickerSet`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'NewsEmoji' }),
      });
      const j = await r.json();
      if (!j.ok) throw new Error(j.description);
      for (const st of j.result.stickers || []) if (st.custom_emoji_id && st.emoji) emojiMap[st.emoji] = st.custom_emoji_id;
      // похожие символы из того же стикера пака (деньги, play): бот тоже их заменит
      const ALIASES = { '💵': ['💰', '💸', '💲'], '💰': ['💵', '💸', '💲'], '💸': ['💵', '💰', '💲'], '▶️': ['▶'], '▶': ['▶️'] };
      for (const k of Object.keys(emojiMap)) for (const a of ALIASES[k] || []) if (!emojiMap[a]) emojiMap[a] = emojiMap[k];
      const keys = Object.keys(emojiMap).sort((a, b) => b.length - a.length);
      emojiStatus = `Эмодзи из пака NewsEmoji загружены: ${Object.keys(emojiMap).length} (${Object.keys(emojiMap).join(' ')})`;
      emojiRe = keys.length ? new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
    } catch (e) { emojiStatus = 'Эмодзи из пака не загрузились: ' + e.message; log.warn && log.warn('emoji pack: ' + e.message); }
  }
  const emojiReady = loadEmoji();
  emojiReady.then(() => api('sendMessage', { chat_id: adminId, text: emojiStatus }).catch(() => {}));
  const withEmojiHtml = (text) => (emojiRe ? text.replace(emojiRe, (m) => `<tg-emoji emoji-id="${emojiMap[m]}">${m}</tg-emoji>`) : text);
  const withEmojiKb = (kb) => {
    if (!kb || !kb.inline_keyboard) return kb;
    return { ...kb, inline_keyboard: kb.inline_keyboard.map((row) => row.map((b) => {
      const key = Object.keys(emojiMap).sort((a, c) => c.length - a.length).find((k) => b.text && b.text.startsWith(k));
      if (!key || b.icon_custom_emoji_id || b.text.length === key.length) return b;
      return { ...b, text: b.text.slice(key.length).trimStart(), icon_custom_emoji_id: emojiMap[key] };
    })) };
  };
  const api = async (method, body = {}) => {
    if (method === 'sendMessage' || method === 'editMessageText') {
      await emojiReady;
      if (body.parse_mode === 'HTML' && typeof body.text === 'string') body = { ...body, text: withEmojiHtml(body.text) };
      if (body.reply_markup) body = { ...body, reply_markup: withEmojiKb(body.reply_markup) };
    }
    const r = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!j.ok) throw new Error(`${method}: ${j.description}`);
    return j.result;
  };
  const send = (chatId, text, extra = {}) => api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });
  const dialogs = new Map(); // adminId -> { step, data }
  const EX = require('./extras');
  const plain = (s) => String(s || '').replace(/[<>&]/g, '');

  const isAdmin = (uid) => Number(uid) === Number(adminId);
  const mainKb = () => ({
    inline_keyboard: [
      [{ text: '🎮 Играть', web_app: { url: webAppUrl } }],
      [{ text: '💰 Пополнить', web_app: { url: webAppUrl } }],
      [{ text: '👤 Профиль', web_app: { url: webAppUrl } }, { text: '🎯 Задания', web_app: { url: webAppUrl } }],
      [{ text: '🔗 Рефералы', callback_data: 'nav:ref' }, { text: '🏆 Топ недели', callback_data: 'nav:top' }],
      [{ text: 'ℹ️ Правила', callback_data: 'rules' }],
    ],
  });
  // разделы админки: главное меню открывает раздел, в разделе кнопки и «Назад»
  const ADM_GROUPS = {
    promo: { title: '🎁 Промо и задания', btns: [
      ['🎟 Промокод', 'adm:promo'], ['🎟 Промокод: депозит за неделю', 'adm:promodep'],
      ['🎟 Промокоды: список', 'adm:promolist'],
      ['🧸 Добавить подарок', 'adm:gift'], ['🧸 Список подарков', 'adm:giftlist'],
      ['🎁 Раздача', 'adm:gv'], ['🎯 Задание', 'adm:task'],
    ] },
    cases: { title: '🎰 Кейсы и лотереи', btns: [
      ['📦 Кейс', 'adm:case'], ['📦 Кейсы: вкл/выкл', 'adm:caselist'],
      ['🎰 Лотерея NFT', 'adm:lot'], ['🎰 Лотереи: список', 'adm:lotlist'],
    ] },
    players: { title: '👥 Игроки и выводы', btns: [
      ['👤 Игрок', 'adm:user'], ['🔎 Найти игрока (ID для бана)', 'adm:find'],
      ['💳 Выдать депозит (только в топ)', 'adm:gdep'],
      ['📤 Заявки на вывод', 'adm:wd'], ['📣 Рассылка', 'adm:mail'],
    ] },
    games: { title: '🎮 Игры и призы', btns: [
      ['⚙️ RTP игр', 'adm:rtp'], ['🎮 Игры: вкл/выкл', 'adm:games'],
      ['📊 Статистика игр', 'adm:gstats'], ['🤝 Рефералы', 'adm:ref'],
      ['🏆 Призы топов', 'adm:lbp'], ['💸 Выплатить сейчас', 'adm:lbpay'],
    ] },
    stats: { title: '📊 Статистика и журнал', btns: [
      ['📊 Статистика', 'adm:stats'], ['📜 Журнал админа', 'adm:alog'],
    ] },
    system: { title: '⚙️ Система', btns: [
      ['📣 Обязательная подписка', 'adm:gate'], ['🎵 Музыка', 'adm:music'],
      ['💸 Мин. вывод', 'adm:minw'], ['🛠 Техработы', 'adm:maint'],
      ['💾 Скачать базу', 'adm:dbdl'], ['♻️ Восстановить базу', 'adm:dbup'],
    ] },
  };
  const ADM_ROOT = [
    ['promo', '🎁 Промо и задания'], ['cases', '🎰 Кейсы и лотереи'],
    ['players', '👥 Игроки и выводы'], ['games', '🎮 Игры и призы'],
    ['stats', '📊 Статистика и журнал'], ['system', '⚙️ Система'],
  ];
  const pairs = (list) => {
    const rows = [];
    for (let i = 0; i < list.length; i += 2) rows.push(list.slice(i, i + 2).map(([text, cb]) => ({ text, callback_data: cb })));
    return rows;
  };
  // adminKb() — главное меню разделов; adminKb('games') — кнопки раздела + «Назад»
  const adminKb = (group) => {
    if (group && ADM_GROUPS[group]) {
      return { inline_keyboard: [...pairs(ADM_GROUPS[group].btns), [{ text: '⬅️ Назад в меню', callback_data: 'adm:home' }]] };
    }
    return { inline_keyboard: pairs(ADM_ROOT.map(([k, t]) => [t, 'adm:g:' + k])) };
  };
  const cancelKb = () => ({ inline_keyboard: [[{ text: '✖ Отмена', callback_data: 'adm:cancel' }]] });

  // ---------- пользователь ----------
  // ---------- обязательная подписка ----------
  const gateCache = new Map(); // uid -> время, до которого считаем подписанным (60 сек)
  async function checkGate(uid) {
    const chans = EX.getChannels();
    if (!chans.length) return [];
    const cached = gateCache.get(uid);
    if (cached && cached > Date.now()) return [];
    const { isSubscribed } = require('./tasks_check');
    const missing = [];
    for (const ch of chans) {
      try {
        const ok = await isSubscribed({ token, chat: ch.chat, userId: uid, fetchImpl });
        if (!ok) missing.push(ch);
      } catch (e) {
        log.error('gate', e.message); // канал недоступен для проверки: не блокируем всех
      }
    }
    if (!missing.length) gateCache.set(uid, Date.now() + 60000);
    return missing;
  }
  async function sendGate(chatId, missing) {
    const rows = missing.map((c) => [{ text: `📣 ${c.title || 'Канал'}`, url: `https://t.me/${c.username}` }]);
    rows.push([{ text: '✅ Я подписался', callback_data: 'gate:check' }]);
    return send(chatId, '🔒 Чтобы пользоваться ботом, подпишись на каналы ниже и нажми «Я подписался»:', { reply_markup: { inline_keyboard: rows } });
  }
  // true — бот не пускает дальше, экран подписки отправлен
  async function gateBlocks(chatId, uid, cbId) {
    const missing = await checkGate(uid);
    if (!missing.length) return false;
    if (cbId) await api('answerCallbackQuery', { callback_query_id: cbId, text: 'Сначала подпишись на канал', show_alert: true }).catch(() => { });
    await sendGate(chatId, missing);
    return true;
  }
  async function handleGateAdmin(chatId, data) {
    if (data === 'gate:add') {
      await startDialog(chatId, 'gate_add');
      return send(chatId, 'Пришли @юзернейм канала или ссылку t.me/... Бот должен быть админом этого канала:', { reply_markup: cancelKb() });
    }
    if (data.startsWith('gd:')) {
      try {
        const removed = EX.removeChannel(Number(data.slice(3)));
        await send(chatId, `✅ Убрал обязательную подписку: ${removed.title || removed.username}`);
      } catch (e) { await send(chatId, e.message); }
      return handleGateAdmin(chatId, 'adm:gate');
    }
    // список каналов
    const list = EX.getChannels();
    const text = list.length
      ? '📣 Обязательная подписка. Без неё бот не работает:\n' + list.map((c, i) => `${i + 1}. ${plain(c.title || '')} (@${c.username})`).join('\n')
      : '📣 Обязательных каналов нет. Бот доступен всем.';
    const rows = list.map((c, i) => [{ text: `🗑 Убрать ${c.username}`, callback_data: `gd:${i}` }]);
    rows.push([{ text: '➕ Добавить канал', callback_data: 'gate:add' }]);
    rows.push([{ text: '✖ Закрыть', callback_data: 'adm:cancel' }]);
    return send(chatId, text, { reply_markup: { inline_keyboard: rows } });
  }

  async function onStart(msg) {
    const name = msg.from.first_name || 'друг';
    const existed = !!D.getUser(msg.from.id);
    D.upsertUser({ id: msg.from.id, username: msg.from.username, first_name: msg.from.first_name });
    // ссылка вида /start ref_<id>: новый пользователь становится рефералом, один раз
    const ref = (msg.text || '').match(/^\/start\s+ref_(\d+)/);
    if (!existed && ref) D.setReferrer(msg.from.id, Number(ref[1]));
    await send(msg.chat.id,
      `Привет, <b>${name}</b>! 👋\n\nДобро пожаловать в <b>STAR COMICS</b> 🎁\nОткрывай кейсы, играй в мини-игры и выигрывай НФТ и звёзды.`,
      { reply_markup: mainKb() });
  }

  // Уведомления лотерей: всем — о новой, победителю — лично
  G4.setNotifier(async (ev) => {
    if (ev.type === 'win') {
      const l = ev.lottery;
      return send(ev.winner, `🎉 Ты выиграл NFT «${plain(l.name || 'NFT')}» в лотерее №${l.id}! Он уже в инвентаре: посмотреть и вывести можно в профиле (после холда).`).catch(() => { });
    }
    if (ev.type === 'new') {
      const l = ev.lottery;
      const text = `🎰 Новая NFT-лотерея №${l.id}: «${plain(l.name || 'NFT')}»\nБилет ${l.price} ★, мест ${l.max}. Заходи в приложение и участвуй!`;
      for (const uid of D.allUserIds()) {
        await send(uid, text).catch(() => { });
        await new Promise((r) => setTimeout(r, throttleMs));
      }
    }
  });

  // ---------- админ-панель ----------
  async function showAdmin(chatId) {
    await send(chatId, '🛠 <b>Админ-панель</b>', { reply_markup: adminKb() });
  }

  async function startDialog(chatId, step, data = {}) {
    dialogs.set(chatId, { step, data });
  }

  async function onAdminText(msg, st) {
    const chatId = msg.chat.id;
    const text = (msg.text || '').trim();
    const d = st.data;
    switch (st.step) {
      case 'gate_add': {
        const m = text.match(/(?:t\.me\/|@)?([A-Za-z0-9_]{5,})\/?$/);
        if (!m) return send(chatId, 'Нужен юзернейм вида @channel или ссылка t.me/channel.', { reply_markup: cancelKb() });
        try {
          const chat = await api('getChat', { chat_id: '@' + m[1] });
          const me = await api('getMe');
          const mem = await api('getChatMember', { chat_id: chat.id, user_id: me.id });
          if (!['administrator', 'creator'].includes(mem.status)) throw new Error('Бот не админ этого канала. Добавь бота админом и повтори.');
          EX.addChannel({ chat: chat.id, username: chat.username || m[1], title: chat.title || m[1] });
          dialogs.delete(chatId);
          return send(chatId, `✅ Канал «${plain(chat.title || m[1])}» теперь обязательный.`, { reply_markup: adminKb() });
        } catch (e) {
          return send(chatId, `Не получилось: ${e.message}`, { reply_markup: cancelKb() });
        }
      }
      case 'gift_name':
        if (!text || text.length > 40) return send(chatId, 'Название до 40 символов.', { reply_markup: cancelKb() });
        d.name = text; st.step = 'gift_price';
        return send(chatId, 'Цена подарка в ★ (например 150):', { reply_markup: cancelKb() });
      case 'gift_price': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 1 && n <= 100000)) return send(chatId, 'Введи число от 1 до 100000.', { reply_markup: cancelKb() });
        d.price = n; st.step = 'gift_photo';
        return send(chatId, 'Пришли фото подарка (или напиши «-» без фото):', { reply_markup: cancelKb() });
      }
      case 'gift_photo': {
        if (msg.photo && msg.photo.length) d.photo = msg.photo[msg.photo.length - 1].file_id;
        else if (text !== '-') return send(chatId, 'Пришли фото или «-».', { reply_markup: cancelKb() });
        const id = AX.addGift({ name: d.name, price: d.price, photoFileId: d.photo || null });
        dialogs.delete(chatId);
        return send(chatId, `✅ Подарок «${d.name}» (${d.price} ★) добавлен, id ${id}. Он попадает в бонусы кейсов и в NFT-выигрыши.`, { reply_markup: adminKb() });
      }
      case 'lot_link': {
        try { G4.parseNftLink(text); } catch (e) { return send(chatId, e.message, { reply_markup: cancelKb() }); }
        d.link = text; st.step = 'lot_nftprice';
        return send(chatId, 'Какая у NFT цена в ★ (сколько он стоит, так он попадёт в инвентарь с этой ценой)?', { reply_markup: cancelKb() });
      }
      case 'lot_nftprice': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 1 && n <= 100000000)) return send(chatId, 'Введи число от 1 до 100000000.', { reply_markup: cancelKb() });
        d.nftPrice = n; st.step = 'lot_price';
        return send(chatId, 'Цена одного билета в ★ (например 50):', { reply_markup: cancelKb() });
      }
      case 'lot_price': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 1 && n <= 100000)) return send(chatId, 'Введи число от 1 до 100000.', { reply_markup: cancelKb() });
        d.price = n; st.step = 'lot_max';
        return send(chatId, 'Сколько участников (билетов всего) — например 20:', { reply_markup: cancelKb() });
      }
      case 'lot_max': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 2 && n <= 10000)) return send(chatId, 'Введи число от 2 до 10000.', { reply_markup: cancelKb() });
        dialogs.delete(chatId);
        try {
          const r = await G4.lotteryCreate({ link: d.link, ticketPrice: d.price, maxPlayers: n, nftPrice: d.nftPrice });
          return send(chatId, `✅ Лотерея №${r.id} запущена: «${plain(r.name)}», билет ${d.price} ★, мест ${n}, цена NFT ${r.pot} ★ (попадёт в инвентарь победителя).\nМодель: ${plain(r.model || '—')}, фон: ${plain(r.backdrop || '—')}, узор: ${plain(r.symbol || '—')}`, { reply_markup: adminKb() });
        } catch (e) {
          return send(chatId, 'Не получилось создать: ' + e.message, { reply_markup: adminKb() });
        }
      }
      case 'db_upload': {
        if (!msg.document) return send(chatId, 'Пришли именно файл (.db), не текст.', { reply_markup: cancelKb() });
        if (msg.document.file_size && msg.document.file_size > 20 * 1024 * 1024) return send(chatId, 'Файл больше 20 МБ: Telegram не даёт боту его скачать. Сними бэкап заново (он теперь сжатый .db.gz).', { reply_markup: cancelKb() });
        st.data.fileId = msg.document.file_id; st.step = 'db_confirm';
        return send(chatId, 'Заменить текущую базу этим файлом? Отменить уже нельзя, сделай бэкап перед этим.', { reply_markup: { inline_keyboard: [
          [{ text: '✅ Да, заменить', callback_data: 'db:ok' }], [{ text: '❌ Отмена', callback_data: 'adm:cancel' }],
        ] } });
      }
      case 'gdep_id': {
        const q = String(text || '').trim().replace(/^@/, '');
        const u = D.db.prepare('SELECT tg_id, first_name FROM users WHERE CAST(tg_id AS TEXT) = ? OR username = ? LIMIT 1').get(q, q);
        if (!u) return send(chatId, 'Игрок не найден. Напиши ID или @username.', { reply_markup: cancelKb() });
        d.uid = u.tg_id; st.step = 'gdep_amount';
        return send(chatId, `Сколько ★ депозита выдать игроку ${u.first_name || u.tg_id}? На баланс не зачисляется, только в топ и недельные промокоды:`, { reply_markup: cancelKb() });
      }
      case 'gdep_amount': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 1 && n <= 1000000)) return send(chatId, 'Введи число от 1.', { reply_markup: cancelKb() });
        D.grantDeposit(d.uid, n);
        D.logAdmin('deposit_grant', `${d.uid} ${n}`);
        dialogs.delete(chatId);
        return send(chatId, `✅ Выдано депозита ${n} ★ игроку ${d.uid} (только в топ, на баланс не зачислено).`, { reply_markup: adminKb() });
      }
      case 'find_user': {
        const q = String(text || '').trim().replace(/^@/, '');
        if (!q) return send(chatId, 'Напиши @username, имя или ID.', { reply_markup: cancelKb() });
        const rows = D.db.prepare(`SELECT tg_id, username, first_name, banned FROM users
          WHERE username LIKE ? OR first_name LIKE ? OR CAST(tg_id AS TEXT) = ? ORDER BY created_at DESC LIMIT 10`)
          .all(`%${q}%`, `%${q}%`, q);
        dialogs.delete(chatId);
        if (!rows.length) return send(chatId, 'Никого не нашёл. Попробуй другой @username или имя.', { reply_markup: adminKb() });
        const kb = rows.map((r) => [{ text: `${r.username ? '@' + r.username : (r.first_name || 'без имени')} · ${r.tg_id}${r.banned ? ' 🚫' : ''}`, callback_data: `usr:open:${r.tg_id}` }]);
        kb.push([{ text: '✖ Назад', callback_data: 'adm:cancel' }]);
        return send(chatId, 'Нашёл (нажми, чтобы открыть карточку и забанить):', { reply_markup: { inline_keyboard: kb } });
      }
      case 'usr_id': {
        const id = Math.floor(parseNumber(text));
        const info = AX.userInfo(id);
        if (!info) { dialogs.delete(chatId); return send(chatId, 'Такого игрока нет.', { reply_markup: adminKb() }); }
        dialogs.delete(chatId);
        return showUser(chatId, id);
      }
      case 'usr_amount': {
        const n = Math.floor(parseNumber(text));
        if (!Number.isFinite(n) || n === 0) return send(chatId, 'Введи число ★ (минус — списать).', { reply_markup: cancelKb() });
        const uid = d.uid;
        dialogs.delete(chatId);
        try {
          const bal = AX.adjustStars(uid, n, 'manual');
          D.logAdmin('balance_adjust', `${uid} ${n}`);
          await send(uid, n > 0 ? `🎁 Администратор начислил тебе ${n} ★.` : `Администратор списал ${-n} ★.`).catch(() => { });
          return send(chatId, `✅ Готово. Баланс игрока: ${bal} ★`, { reply_markup: adminKb() });
        } catch (e) {
          return send(chatId, `Не получилось: ${e.message}`, { reply_markup: adminKb() });
        }
      }
      case 'promo_dep': {
        const [a, b] = text.trim().split(/\s+/).map((x) => Math.floor(parseNumber(x)));
        if (!(a >= 1 && b >= 1 && b <= 24 * 365)) return send(chatId, 'Два числа через пробел: сумма от 1 ★ и период в часах (1–8760).', { reply_markup: cancelKb() });
        d.depMin = a; d.depHours = b; st.step = 'promo_code';
        return send(chatId, `Пополнение от ${a} ★ за ${b} ч. Введи код (латиница и цифры):`, { reply_markup: cancelKb() });
      }
      case 'promo_code':
        if (!/^[A-Za-z0-9_-]{3,32}$/.test(text)) return send(chatId, 'Код: 3–32 символа, латиница и цифры.', { reply_markup: cancelKb() });
        d.code = text.toUpperCase();
        st.step = 'promo_kind';
        return send(chatId, 'Тип промокода:', {
          reply_markup: { inline_keyboard: [
            [{ text: '+% к пополнению', callback_data: 'pk:percent' }],
            [{ text: '+★ на баланс', callback_data: 'pk:stars' }],
            [{ text: '🎁 NFT', callback_data: 'pk:nft' }, { text: '🆓 Фрибет', callback_data: 'pk:freebet' }],
            [{ text: '📦 Открытие кейса', callback_data: 'pk:case' }, { text: '💠 Бонусные ★', callback_data: 'pk:bonus' }],
            [{ text: '🐭 Скин Микки', callback_data: 'pk:mickey' }],
            [{ text: '✖ Отмена', callback_data: 'adm:cancel' }],
          ] },
        });
      case 'promo_value': {
        if (d.kind === 'nft') {
          const nft = /^\d+$/.test(text) ? D.nftById(Number(text)) : D.catalog.find((n) => String(n.name).toLowerCase() === text.toLowerCase());
          if (!nft) return send(chatId, 'NFT не найден. Введи ID из каталога или точное название.', { reply_markup: cancelKb() });
          d.value = String(nft.id);
          st.step = 'promo_uses';
          return send(chatId, `NFT: ${nft.name}. Сколько раз можно активировать (всего):`, { reply_markup: cancelKb() });
        }
        if (d.kind === 'case') {
          const c = /^\d+$/.test(text) ? D.getCase(Number(text)) : null;
          if (!c) return send(chatId, 'Кейс не найден. Введи ID кейса (число).', { reply_markup: cancelKb() });
          d.value = String(c.id);
          st.step = 'promo_uses';
          return send(chatId, `Кейс: ${c.name || c.id}. Сколько раз можно активировать (всего):`, { reply_markup: cancelKb() });
        }
        if (d.kind === 'freebet' || d.kind === 'bonus') {
          const n = Math.floor(parseNumber(text));
          if (!(n >= 1 && n <= 1000)) return send(chatId, 'Фрибет от 1 до 1000 ★.', { reply_markup: cancelKb() });
          d.value = String(n);
          st.step = 'promo_uses';
          return send(chatId, 'Сколько раз можно активировать (всего):', { reply_markup: cancelKb() });
        }
        if (d.kind === 'mickey') {
          if (!SKINS.includes(text)) return send(chatId, `Доступные скины: ${SKINS.join(', ')}`, { reply_markup: cancelKb() });
          d.value = text;
        } else {
          const n = parseNumber(text);
          if (!(n > 0)) return send(chatId, 'Введи число больше 0.', { reply_markup: cancelKb() });
          if (d.kind === 'percent' && n > 50) return send(chatId, 'Максимум 50%.', { reply_markup: cancelKb() });
          d.value = String(Math.floor(n));
        }
        st.step = 'promo_uses';
        return send(chatId, 'Сколько раз можно активировать (всего):', { reply_markup: cancelKb() });
      }
      case 'promo_uses': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 1)) return send(chatId, 'Введи число от 1.', { reply_markup: cancelKb() });
        try {
          if (d.kind === 'bonus') D.bonusTake(chatId, Number(d.value) * n, 'bonus-promo-fund');
          D.createPromo({ code: d.code, kind: d.kind, value: d.value, maxUses: n, depMin: d.depMin || 0, depHours: d.depHours || 0 });
        } catch (e) {
          dialogs.delete(chatId);
          return send(chatId, `Не создал: ${e.message.includes('UNIQUE') ? 'такой код уже есть' : e.message}`);
        }
        dialogs.delete(chatId);
        return send(chatId, `✅ Промокод <code>${d.code}</code> создан (${d.kind}: ${d.value}, активаций: ${n}${d.depHours ? `, только для пополнивших от ${d.depMin} ★ за ${d.depHours} ч` : ''}).`, { reply_markup: adminKb() });
      }
      case 'case_name':
        if (!text || text.length > 40) return send(chatId, 'Название до 40 символов.', { reply_markup: cancelKb() });
        d.name = text; st.step = 'case_price';
        return send(chatId, 'Цена кейса в ★:', { reply_markup: cancelKb() });
      case 'case_price': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 10 && n <= 100000)) return send(chatId, 'Цена от 10 до 100000 ★.', { reply_markup: cancelKb() });
        d.price = n; st.step = 'case_wallet';
        return send(chatId, 'Оплата кейса: напиши «обычные» (обычные ★) или «бонусные» (бонусные ★):', { reply_markup: cancelKb() });
      }
      case 'case_wallet': {
        const t = text.toLowerCase();
        if (!/^(обычн|бонус)/.test(t)) return send(chatId, 'Напиши «обычные» или «бонусные».', { reply_markup: cancelKb() });
        d.wallet = t.startsWith('бонус') ? 'bonus' : 'real';
        st.step = 'case_rtp';
        return send(chatId, 'RTP кейса в % (например 60). «-» — настройка по умолчанию, «ручной» — призы задаю сам:', { reply_markup: cancelKb() });
      }
      case 'case_rtp': {
        if (text.toLowerCase() === 'ручной') {
          d.manual = true; d.picks = []; st.step = 'case_items';
          return send(chatId, manualSummary(d), { reply_markup: manualKb() });
        }
        let rtp = D.getRtp('case');
        if (text !== '-') {
          const n = parseNumber(text);
          if (!(n > 0 && n <= 100)) return send(chatId, 'RTP от 1 до 100%.', { reply_markup: cancelKb() });
          rtp = n / 100;
        }
        d.rtp = rtp; st.step = 'case_photo';
        return send(chatId, 'Пришли фото кейса (или «-», без фото):', { reply_markup: cancelKb() });
      }
      case 'case_items':
        return send(chatId, 'Призы выбираются кнопками выше.', { reply_markup: manualKb() });
      case 'case_stars_amt': {
        const n = Math.floor(parseNumber(text));
        if (!(n > 0 && n <= 1000000)) return send(chatId, 'Сумма звёзд — целое число больше 0.', { reply_markup: cancelKb() });
        d.pending.amount = n; st.step = 'case_pct';
        return send(chatId, `Какой процент шанса у приза ${n} ★? (число, например 5)`, { reply_markup: cancelKb() });
      }
      case 'case_pct': {
        const n = parseNumber(text);
        if (!(n > 0 && n <= 100)) return send(chatId, 'Процент от 0 до 100.', { reply_markup: cancelKb() });
        d.pending.weight = n;
        const p = d.pending;
        const name = p.type === 'stars' ? `${p.amount} ★` : D.nftById(p.nftId).name;
        return send(chatId, `Добавить: ${name} — ${n}%?`, { reply_markup: { inline_keyboard: [
          [{ text: '✅ Добавить', callback_data: 'mc:add' }],
          [{ text: '✖ Отмена', callback_data: 'adm:cancel' }],
        ] } });
      }
      case 'case_photo': {
        if (msg.photo && msg.photo.length) d.img = msg.photo[msg.photo.length - 1].file_id;
        else if (text !== '-') return send(chatId, 'Пришли фото или «-».', { reply_markup: cancelKb() });
        const built = d.manual
          ? { items: d.items, ev: d.rtp * d.price, exact: true }
          : buildCaseItems(d.price, d.rtp);
        d.items = built.items;
        st.step = 'case_confirm';
        const lines = built.items.map((i) => (i.type === 'stars'
          ? `• ${i.amount} ★ — шанс ${i.weight}`
          : `• ${D.nftById(i.nftId).name} (${D.nftById(i.nftId).price} ★) — шанс ${i.weight}`));
        return send(chatId,
          `<b>${d.name}</b>\nЦена: ${d.price} ★\nRTP: ${(d.rtp * 100).toFixed(1)}%\n` +
          `${d.manual ? 'Призы (заданы вручную)' : 'Призы (бот собрал сам)'}:\n${lines.join('\n')}\n\n` +
          `Ожидаемый возврат: ${built.ev.toFixed(0)} ★ ${built.exact ? '' : '(выше заданного RTP, подними цену)'}`,
          { reply_markup: { inline_keyboard: [
            [{ text: '✅ Создать кейс', callback_data: 'case:ok' }],
            [{ text: '✖ Отмена', callback_data: 'adm:cancel' }],
          ] } });
      }
      case 'gv_amount': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 1 && n <= 1000)) return send(chatId, 'От 1 до 1000 ★.', { reply_markup: cancelKb() });
        d.amount = n; st.step = 'gv_winners';
        return send(chatId, 'Сколько человек может забрать (1–500)?', { reply_markup: cancelKb() });
      }
      case 'gv_winners': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 1 && n <= 500)) return send(chatId, 'От 1 до 500.', { reply_markup: cancelKb() });
        d.winners = n; st.step = 'gv_text';
        return send(chatId, 'Текст раздачи (его получат все пользователи):', { reply_markup: cancelKb() });
      }
      case 'gv_text': {
        dialogs.delete(chatId);
        const gid = EX.createGiveaway(d.amount, d.winners);
        const body = `${text}\n\n🎁 Раздача: первые ${d.winners} заберут по ${d.amount} ★`;
        const kb = { inline_keyboard: [[{ text: '🎁 Забрать', callback_data: `gv:${gid}` }]] };
        let sent = 0;
        for (const uid of D.allUserIds()) {
          try { await send(uid, body, { reply_markup: kb }); sent++; } catch (e) { /* пользователь заблокировал бота */ }
        }
        return send(chatId, `🎁 Раздача №${gid} отправлена ${sent} пользователям.`, { reply_markup: adminKb() });
      }
      case 'lbp': {
        const nums = text.split(/\s+/).map((x) => Number(x));
        if (nums.length !== 3 || nums.some((x) => !(x >= 0 && x <= 100000))) return send(chatId, 'Нужно три числа через пробел, например: 100 50 25', { reply_markup: cancelKb() });
        EX.setPrizes(d.kind, nums);
        dialogs.delete(chatId);
        return send(chatId, `✅ ${EX.TOP_TITLES[d.kind]}: 1 место — ${nums[0]} ★, 2 — ${nums[1]} ★, 3 — ${nums[2]} ★. Выплата автоматически в воскресенье 23:59 (Киев).`, { reply_markup: adminKb() });
      }
      case 'task_title':
        if (!text || text.length > 60) return send(chatId, 'Название до 60 символов.', { reply_markup: cancelKb() });
        d.title = text; st.step = 'task_reward';
        return send(chatId, 'Награда в ★ (от 1 до 1000):', { reply_markup: cancelKb() });
      case 'task_reward': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 1 && n <= 1000)) return send(chatId, 'Награда от 1 до 1000 ★.', { reply_markup: cancelKb() });
        d.reward = n; st.step = 'task_kind';
        return send(chatId, 'Какое задание?', { reply_markup: { inline_keyboard: [
          [{ text: '📣 Подписка на канал (проверяется)', callback_data: 'tk:sub' }],
          [{ text: '🔗 Просто переход по ссылке', callback_data: 'tk:link' }],
          [{ text: '✖ Отмена', callback_data: 'adm:cancel' }],
        ] } });
      }
      case 'task_chat': {
        if (!/^@[A-Za-z0-9_]{5,}$/.test(text)) return send(chatId, 'Укажи юзернейм канала с @, например @my_channel.', { reply_markup: cancelKb() });
        d.chat = text; d.url = `https://t.me/${text.slice(1)}`;
        return saveTask(chatId, d);
      }
      case 'task_url':
        if (!/^https:\/\/\S+$/.test(text)) return send(chatId, 'Ссылка должна начинаться с https://', { reply_markup: cancelKb() });
        d.chat = null; d.url = text;
        return saveTask(chatId, d);
      case 'music_title':
        if (!text) return send(chatId, 'Напиши название трека.', { reply_markup: cancelKb() });
        d.title = text; st.step = 'music_file';
        return send(chatId, 'Пришли аудио-файл (mp3) или голосовое:', { reply_markup: cancelKb() });
      case 'music_file': {
        const f = msg.audio || msg.voice || msg.document;
        if (!f) return send(chatId, 'Нужен аудио-файл.', { reply_markup: cancelKb() });
        D.addMusic(d.title, f.file_id);
        dialogs.delete(chatId);
        return send(chatId, `✅ Трек «${d.title}» сохранён.`, { reply_markup: adminKb() });
      }
      case 'mail_text':
        if (!text) return send(chatId, 'Напиши текст рассылки.', { reply_markup: cancelKb() });
        d.text = msg.text; st.step = 'mail_confirm';
        return send(chatId, `Разослать ${D.userIdsSegment(d.seg).length} пользователям?\n\n${d.text}`, {
          reply_markup: { inline_keyboard: [[{ text: '📣 Отправить', callback_data: 'mail:ok' }], [{ text: '✖ Отмена', callback_data: 'adm:cancel' }]] },
        });
      case 'minw': {
        const n = Math.floor(parseNumber(text));
        try { D.setMinWithdraw(n); } catch (e) { return send(chatId, e.message, { reply_markup: cancelKb() }); }
        dialogs.delete(chatId); D.logAdmin('min_withdraw', n);
        return send(chatId, `✅ Минимальный вывод: ${n} ★`, { reply_markup: adminKb() });
      }
      case 'usr_bonus': {
        const n = Math.floor(parseNumber(text));
        if (!Number.isFinite(n) || n === 0) return send(chatId, 'Введи число ★ (минус — списать).', { reply_markup: cancelKb() });
        const uid = d.uid;
        dialogs.delete(chatId);
        try {
          if (n > 0) D.bonusAdd(uid, n, 'bonus-admin'); else D.bonusTake(uid, -n, 'bonus-admin');
          D.logAdmin('bonus_adjust', `${uid} ${n}`);
          await send(uid, n > 0 ? `🎁 Администратор начислил тебе ${n} бонусных ★.` : `Администратор списал ${-n} бонусных ★.`).catch(() => { });
          return send(chatId, `✅ Готово. Бонусный баланс игрока: ${D.bonusBalance(uid)} ★`, { reply_markup: adminKb() });
        } catch (e) {
          return send(chatId, `Не получилось: ${e.message}`, { reply_markup: adminKb() });
        }
      }
      case 'ref_join': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 0 && n <= 1000)) return send(chatId, 'Введи целое число от 0 до 1000.', { reply_markup: cancelKb() });
        d.joinBonus = n; st.step = 'ref_pct';
        return send(chatId, `Процент от пополнений друга рефереру (сейчас ${D.getRefPct()}%). Введи число от 0 до 100:`, { reply_markup: cancelKb() });
      }
      case 'ref_pct': {
        const p = parseNumber(text);
        if (!(p >= 0 && p <= 100)) return send(chatId, 'Введи число от 0 до 100.', { reply_markup: cancelKb() });
        try { D.setRefSettings({ joinBonus: d.joinBonus, pct: p }); } catch (e) { return send(chatId, e.message, { reply_markup: cancelKb() }); }
        dialogs.delete(chatId);
        return send(chatId, `✅ Рефералы: ${d.joinBonus} ★ за друга и ${p}% от пополнений`, { reply_markup: adminKb() });
      }
      case 'rtp_value': {
        let n = parseNumber(text);
        if (!(n > 0)) return send(chatId, 'Введи число, например 60.', { reply_markup: cancelKb() });
        if (n > 1) n = n / 100; // 60 -> 0.6
        try { D.setRtp(d.game, n); } catch (e) { return send(chatId, e.message, { reply_markup: cancelKb() }); }
        D.logAdmin('rtp', `${d.game} ${n}`);
        dialogs.delete(chatId);
        return send(chatId, `✅ RTP «${GAME_NAMES[d.game]}» = ${(n * 100).toFixed(1)}%`, { reply_markup: adminKb() });
      }
      default:
        dialogs.delete(chatId);
    }
  }

  async function saveTask(chatId, d) {
    dialogs.delete(chatId);
    const id = D.createTask({ title: d.title, reward: d.reward, url: d.url, chat: d.chat });
    const kind = d.chat ? `подписка на ${d.chat} (проверяется)` : 'переход по ссылке';
    return send(chatId, `✅ Задание №${id} создано: «${d.title}», ${d.reward} ★, ${kind}. Оно появится в мини-аппе.`, { reply_markup: adminKb() });
  }

  async function showUser(chatId, uid) {
    const i = AX.userInfo(uid);
    if (!i) return send(chatId, 'Игрок не найден.', { reply_markup: adminKb() });
    const who = i.username ? `@${plain(i.username)}` : plain(i.first_name || 'без имени');
    const ops = D.db.prepare('SELECT delta, reason FROM ledger WHERE tg_id = ? ORDER BY id DESC LIMIT 5').all(uid);
    const text = [
      `👤 <b>${who}</b> · <code>${uid}</code>`,
      `Баланс: ${i.balance} ★ · бонусный: ${D.bonusBalance(uid)} ★ · пополнено: ${i.deposited} ★`,
      `Игр: ${i.games} · рефералов: ${i.refs}`,
      i.banned ? '🚫 Выводы закрыты' : '✅ Активен',
      '',
      '<b>Последние операции:</b>',
      ...(ops.length ? ops.map((o) => `${o.delta > 0 ? '+' : ''}${o.delta} ★ · ${plain(o.reason)}`) : ['— нет —']),
    ].join('\n');
    return send(chatId, text, { reply_markup: { inline_keyboard: [
      [{ text: '💰 Начислить / списать', callback_data: `usr:add:${uid}` }],
      [{ text: '💠 Бонусные ★ начислить / списать', callback_data: `usr:badd:${uid}` }],
      [i.banned ? { text: '✅ Открыть выводы', callback_data: `usr:unban:${uid}` } : { text: '🚫 Закрыть выводы', callback_data: `usr:ban:${uid}` }],
      [{ text: '✖ Назад', callback_data: 'adm:cancel' }],
    ] } });
  }

  async function onAdminCallback(q) {
    const chatId = q.message.chat.id;
    const data = q.data;
    const ack = () => api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
    await ack();
    if (data === 'adm:cancel') { dialogs.delete(chatId); return send(chatId, 'Отменено.', { reply_markup: adminKb() }); }
    if (data === 'adm:home') return send(chatId, '🛠 Админ-панель', { reply_markup: adminKb() });
    if (data.startsWith('adm:g:')) {
      const gk = data.slice(6);
      if (!ADM_GROUPS[gk]) return;
      return send(chatId, ADM_GROUPS[gk].title, { reply_markup: adminKb(gk) });
    }
    if (data === 'adm:dbdl') {
      try {
        const { buf, name } = BK.makeBackup();
        const fd = new FormData();
        fd.append('chat_id', String(chatId));
        fd.append('caption', 'Бэкап базы. Перед обновлением скачай, после обновления пришли этот файл через «♻️ Восстановить базу».');
        fd.append('document', new Blob([buf]), name);
        const r = await fetchImpl(`https://api.telegram.org/bot${token}/sendDocument`, { method: 'POST', body: fd });
        const j = await r.json();
        if (!j.ok) throw new Error(j.description);
        return;
      } catch (e) { return send(chatId, 'Не получилось сделать бэкап: ' + e.message, { reply_markup: adminKb() }); }
    }
    if (data === 'adm:dbup') {
      await startDialog(chatId, 'db_upload');
      return send(chatId, 'Пришли файл базы (.db или .db.gz) из бэкапа. Текущая база будет заменена, сервер перезапустится.', { reply_markup: cancelKb() });
    }
    if (data === 'db:ok') {
      const st = dialogs.get(chatId);
      if (!st || st.step !== 'db_confirm' || !st.data.fileId) return send(chatId, 'Сначала пришли файл базы.', { reply_markup: adminKb() });
      try {
        const info = await api('getFile', { file_id: st.data.fileId }).catch((err) => {
          throw new Error(/too big/i.test(err.message) ? 'файл больше 20 МБ, Telegram не отдаёт такие боту' : err.message);
        });
        const r = await fetchImpl(`https://api.telegram.org/file/bot${token}/${info.file_path}`);
        if (!r.ok) throw new Error('не скачался файл из Telegram');
        BK.stageRestore(Buffer.from(await r.arrayBuffer()));
        dialogs.delete(chatId);
        await send(chatId, '✅ База заменена. Перезапускаю сервер, это займёт около минуты. Если через 3–5 минут бот не ответит, в Render нажми Manual Deploy → Restart service.');
        // код 1, а не 0: Render перезапускает сервис только после аварийного выхода
        setTimeout(() => process.exit(1), 1500);
        return;
      } catch (e) {
        dialogs.delete(chatId);
        return send(chatId, 'Не получилось восстановить: ' + e.message, { reply_markup: adminKb() });
      }
    }
    if (data === 'adm:gv') { await startDialog(chatId, 'gv_amount'); return send(chatId, 'Сколько ★ получит каждый, кто успеет (1–1000)?', { reply_markup: cancelKb() }); }
    if (data === 'adm:lbp') {
      return send(chatId, 'Какой топ настроить? Призы за 1, 2 и 3 места:', { reply_markup: { inline_keyboard: [
        [{ text: '💰 Депозиты', callback_data: 'pl:deposit' }],
        [{ text: '👥 Рефералы', callback_data: 'pl:refs' }],
        [{ text: '🎲 Ставки', callback_data: 'pl:bets' }],
        [{ text: '🎁 Бонусные ставки', callback_data: 'pl:bonus' }],
        [{ text: '✖ Отмена', callback_data: 'adm:cancel' }],
      ] } });
    }
    if (data.startsWith('pl:')) {
      const kind = data.slice(3);
      if (!EX.TOP_KINDS.includes(kind)) return;
      await startDialog(chatId, 'lbp', { kind });
      const cur = EX.getPrizes()[kind];
      return send(chatId, `${EX.TOP_TITLES[kind]}: призы за 1, 2 и 3 места в ★ через пробел, например: 100 50 25.\nСейчас: ${cur.length ? cur.join(' / ') : 'не заданы'}`, { reply_markup: cancelKb() });
    }
    if (data === 'adm:lbpay') {
      try {
        const payouts = EX.payWeekly(true);
        if (!payouts.length) return send(chatId, 'Призы не заданы или в топах никого нет.', { reply_markup: adminKb() });
        for (const p of payouts) await send(p.id, `🏆 Ты занял ${p.place} место в «${EX.TOP_TITLES[p.kind]}» и получаешь ${p.amount} ★!`).catch(() => { });
        return send(chatId, 'Выплачено:\n' + payouts.map((p) => `${EX.TOP_TITLES[p.kind]} — ${p.place} место, ${plain(p.name)}: ${p.amount} ★`).join('\n'), { reply_markup: adminKb() });
      } catch (e) {
        return send(chatId, e.message, { reply_markup: adminKb() });
      }
    }
    if (data === 'adm:task') { await startDialog(chatId, 'task_title'); return send(chatId, 'Название задания (например «Подпишись на канал»):', { reply_markup: cancelKb() }); }
    if (data === 'tk:sub') {
      const st = dialogs.get(chatId);
      if (!st || st.step !== 'task_kind') return;
      st.step = 'task_chat';
      return send(chatId, 'Юзернейм канала с @. Бот должен быть админом этого канала, иначе проверка не сработает:', { reply_markup: cancelKb() });
    }
    if (data === 'tk:link') {
      const st = dialogs.get(chatId);
      if (!st || st.step !== 'task_kind') return;
      st.step = 'task_url';
      return send(chatId, 'Ссылка (https://…):', { reply_markup: cancelKb() });
    }
    if (data === 'adm:promo') { await startDialog(chatId, 'promo_code'); return send(chatId, 'Введи промокод (латиница и цифры):', { reply_markup: cancelKb() }); }
    if (data === 'adm:promodep') { await startDialog(chatId, 'promo_dep'); return send(chatId, 'Минимальная сумма пополнения и период в часах через пробел, например: <code>20 168</code> (20 ★ за 7 дней):', { reply_markup: cancelKb() }); }

    if (data.startsWith('pk:')) {
      const st = dialogs.get(chatId);
      if (!st || st.step !== 'promo_kind') return;
      st.data.kind = data.slice(3); st.step = 'promo_value';
      const hint = st.data.kind === 'bonus' ? 'Бонусных ★ на одну активацию (1–1000), спишутся с твоего бонусного баланса:'
        : st.data.kind === 'case' ? 'ID кейса (число):'
        : st.data.kind === 'nft' ? 'ID NFT или точное название из каталога:'
        : st.data.kind === 'freebet' ? 'Размер фрибета в ★ (1–1000):'
        : st.data.kind === 'percent' ? 'Сколько % к следующему пополнению (1–50):'
        : st.data.kind === 'stars' ? 'Сколько ★ начислить:'
          : `Какой скин? (${SKINS.join(', ')})`;
      return send(chatId, hint, { reply_markup: cancelKb() });
    }
    if (data === 'adm:lotlist') {
      const list = G4.lotteryAdminList();
      if (!list.length) return send(chatId, 'Активных лотерей нет.', { reply_markup: adminKb() });
      for (const l of list) {
        await send(chatId, `№${l.id} · ${plain(l.name)} · билет ${l.ticket_price} ★ · ${l.sold}/${l.max_players}`, { reply_markup: { inline_keyboard: [[
          { text: '⛔ Отменить и вернуть деньги', callback_data: `lc:${l.id}` },
        ]] } });
      }
      return;
    }
    if (data.startsWith('lc:')) {
      try {
        const r = G4.lotteryCancel(Number(data.slice(3)));
        return send(chatId, `Лотерея отменена. Вернули деньги ${r.refunded} игрокам.`, { reply_markup: adminKb() });
      } catch (e) { return send(chatId, e.message, { reply_markup: adminKb() }); }
    }
    if (data === 'adm:lot') { await startDialog(chatId, 'lot_link'); return send(chatId, 'Ссылка на NFT (вида https://t.me/nft/Название-123):', { reply_markup: cancelKb() }); }
    if (data === 'adm:gift') { await startDialog(chatId, 'gift_name'); return send(chatId, 'Название подарка:', { reply_markup: cancelKb() }); }
    if (data === 'adm:giftlist') {
      const list = AX.listGifts();
      if (!list.length) return send(chatId, 'Своих подарков пока нет.', { reply_markup: adminKb() });
      for (const g of list) {
        await send(chatId, `№${g.id} · ${g.name} · ${g.price} ★ · ${g.active ? 'активен' : 'скрыт'}`, { reply_markup: { inline_keyboard: [[
          { text: g.active ? '🙈 Скрыть' : '👁 Показать', callback_data: `gf:${g.id}` },
        ]] } });
      }
      return;
    }
    if (data.startsWith('gf:')) {
      const id = Number(data.slice(3));
      const g = AX.listGifts().find((x) => x.id === id);
      if (g) AX.setGiftActive(id, !g.active);
      return send(chatId, `Подарок №${id} ${g && g.active ? 'скрыт' : 'показан'}.`, { reply_markup: adminKb() });
    }
    if (data === 'adm:caselist') {
      const list = AX.listAllCases();
      if (!list.length) return send(chatId, 'Кейсов нет.', { reply_markup: adminKb() });
      for (const c of list) {
        await send(chatId, `№${c.id} · ${c.name} · ${c.price} ★ · RTP ${(c.rtp * 100).toFixed(0)}% · ${c.active ? 'активен' : 'скрыт'}`, { reply_markup: { inline_keyboard: [[
          { text: c.active ? '🙈 Скрыть' : '👁 Показать', callback_data: `cs:${c.id}` },
        ]] } });
      }
      return;
    }
    if (data.startsWith('cs:')) {
      const r = AX.toggleCase(Number(data.slice(3)));
      return send(chatId, r ? (r.active ? 'Кейс показан в мини-аппе.' : 'Кейс скрыт из мини-аппа.') : 'Кейс не найден.', { reply_markup: adminKb() });
    }
    if (data === 'adm:promolist') {
      const list = AX.listPromos();
      if (!list.length) return send(chatId, 'Промокодов нет.', { reply_markup: adminKb() });
      for (const p of list) {
        const live = p.used < p.max_uses;
        await send(chatId, `<code>${p.code}</code> · ${p.kind} ${p.value} · использовано ${p.used}/${p.max_uses}`, { reply_markup: live ? { inline_keyboard: [[
          { text: '⛔ Выключить', callback_data: `pr:${p.code}` },
        ]] } : undefined });
      }
      return;
    }
    if (data.startsWith('pr:')) {
      AX.disablePromo(data.slice(3));
      return send(chatId, `Промокод ${plain(data.slice(3))} выключен.`, { reply_markup: adminKb() });
    }
    if (data === 'adm:stats') {
      const x = AX.stats();
      return send(chatId, [
        '📊 <b>Статистика</b>',
        `Игроков: ${x.users} (новых за сутки: ${x.activeDay})`,
        `Пополнено: ${x.deposits} ★`,
        `Выведено (звёзды): ${x.withdrawnDone} ★`,
        `Заявок на вывод в ожидании: ${x.pendingWd}`,
        `Игр сыграно: ${x.games}`,
        `Ставки: ${x.bets} ★ · выплаты: ${x.payouts} ★`,
        `<b>Прибыль казино: ${x.houseProfit} ★</b>`,
      ].join('\n'), { reply_markup: adminKb() });
    }
    if (data === 'adm:gdep') { await startDialog(chatId, 'gdep_id'); return send(chatId, 'Напиши ID или @username игрока:', { reply_markup: cancelKb() }); }
    if (data === 'adm:find') { await startDialog(chatId, 'find_user'); return send(chatId, 'Напиши @username, имя или Telegram ID игрока:', { reply_markup: cancelKb() }); }
    if (data === 'adm:user') { await startDialog(chatId, 'usr_id'); return send(chatId, 'Telegram ID игрока (число):', { reply_markup: cancelKb() }); }
    if (data.startsWith('usr:open:')) return showUser(chatId, Number(data.split(':')[2]));
    if (data.startsWith('usr:')) {
      const [, action, idStr] = data.split(':');
      const uid = Number(idStr);
      if (action === 'ban' || action === 'unban') {
        AX.setBanned(uid, action === 'ban');
        D.logAdmin(action, String(uid));
        await send(chatId, action === 'ban' ? `🚫 Игрок ${uid} заблокирован.` : `✅ Игрок ${uid} разблокирован.`);
        return showUser(chatId, uid);
      }
      if (action === 'badd') {
        await startDialog(chatId, 'usr_bonus', { uid });
        return send(chatId, 'Сколько бонусных ★ начислить (минус — списать)?', { reply_markup: cancelKb() });
      }
      if (action === 'add') {
        await startDialog(chatId, 'usr_amount', { uid });
        return send(chatId, 'Сколько ★ начислить (минус — списать)?', { reply_markup: cancelKb() });
      }
      return;
    }
    if (data === 'adm:case') { await startDialog(chatId, 'case_name'); return send(chatId, 'Название кейса:', { reply_markup: cancelKb() }); }
    if (data.startsWith('mc:')) {
      const st = dialogs.get(chatId);
      if (!st || !st.data || !st.data.manual) return send(chatId, 'Сессия создания кейса потеряна, начни заново.', { reply_markup: adminKb() });
      const d = st.data;
      if (data.startsWith('mc:pg:')) {
        return api('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: manualKb(Number(data.slice(6))) }).catch(() => { });
      }
      if (data.startsWith('mc:nft:')) {
        const id = data.slice(7);
        // callback даёт строку, а id в каталоге может быть числом: сравниваем как строки и берём исходный id
        const nft = D.catalog.find((n) => String(n.id) === id && !n.hidden);
        if (!nft) return send(chatId, 'Такого NFT нет.', { reply_markup: manualKb() });
        d.pending = { type: 'nft', nftId: nft.id }; st.step = 'case_pct';
        return send(chatId, `Какой процент шанса у «${nft.name}»? (число, например 5)`, { reply_markup: cancelKb() });
      }
      if (data === 'mc:stars') {
        d.pending = { type: 'stars' }; st.step = 'case_stars_amt';
        return send(chatId, 'Сколько звёзд в призе?', { reply_markup: cancelKb() });
      }
      if (data === 'mc:add') {
        if (!d.pending || d.pending.weight == null) return;
        d.picks.push(d.pending); d.pending = null; st.step = 'case_items';
        return send(chatId, manualSummary(d), { reply_markup: manualKb() });
      }
      if (data === 'mc:done') {
        const total = d.picks.reduce((t, p) => t + p.weight, 0);
        if (!d.picks.length || Math.abs(total - 100) > 0.01) {
          return send(chatId, `Сейчас ${total}%. Сумма шансов должна быть ровно 100%.`, { reply_markup: manualKb() });
        }
        const valueOf = (p) => (p.type === 'stars' ? p.amount : D.nftById(p.nftId).price);
        const ev = d.picks.reduce((t, p) => t + (p.weight / 100) * valueOf(p), 0);
        d.items = d.picks.map((p) => ({ ...p, weight: p.weight }));
        d.rtp = ev / d.price; st.step = 'case_photo';
        return send(chatId, `Ожидаемый возврат: ${ev.toFixed(0)} ★ · RTP ${(d.rtp * 100).toFixed(1)}%\nПришли фото кейса (или «-», без фото):`, { reply_markup: cancelKb() });
      }
      return;
    }
    if (data === 'case:ok') {
      const st = dialogs.get(chatId);
      if (!st || st.step !== 'case_confirm') return;
      const d = st.data;
      const id = D.createCase({ name: d.name, price: d.price, rtp: d.rtp, img: d.img || null, items: d.items, wallet: d.wallet || 'real' });
      dialogs.delete(chatId);
      return send(chatId, `✅ Кейс «${d.name}» создан (id ${id}). Он уже виден в мини-аппе.`, { reply_markup: adminKb() });
    }
    if (data === 'adm:music') { await startDialog(chatId, 'music_title'); return send(chatId, 'Название трека:', { reply_markup: cancelKb() }); }
    if (data === 'adm:mail') {
      return send(chatId, 'Кому отправить рассылку?', { reply_markup: { inline_keyboard: [
        [{ text: 'Всем', callback_data: 'ms:all' }, { text: 'С пополнением', callback_data: 'ms:deposited' }],
        [{ text: 'Новым (7 дней)', callback_data: 'ms:new' }, { text: 'Не играли 7 дней', callback_data: 'ms:inactive' }],
        [{ text: '✖ Отмена', callback_data: 'adm:cancel' }],
      ] } });
    }
    if (data.startsWith('ms:')) {
      await startDialog(chatId, 'mail_text', { seg: data.slice(3) });
      return send(chatId, 'Текст рассылки (HTML можно):', { reply_markup: cancelKb() });
    }
    if (data === 'adm:maint') {
      const on = !D.isMaintenance();
      D.setMaintenance(on); D.logAdmin('maintenance', on ? 'on' : 'off');
      return send(chatId, on ? '🛠 Техработы включены: ставки и выводы закрыты.' : '✅ Техработы выключены.', { reply_markup: adminKb() });
    }
    if (data === 'adm:minw') { await startDialog(chatId, 'minw'); return send(chatId, `Минимальный вывод в ★ (сейчас ${D.getMinWithdraw()}):`, { reply_markup: cancelKb() }); }
    if (data === 'adm:alog') {
      const rows = D.recentAdminLog(20);
      const txt = rows.length ? rows.map((r) => `${new Date(r.created_at).toLocaleString('ru-RU', { timeZone: 'Europe/Kyiv' })} · ${plain(r.action)} · ${plain(r.details)}`).join('\n') : 'Журнал пуст';
      return send(chatId, `📜 <b>Последние действия</b>\n${txt}`, { reply_markup: adminKb() });
    }
    if (data === 'mail:ok') {
      const st = dialogs.get(chatId);
      if (!st || st.step !== 'mail_confirm') return;
      dialogs.delete(chatId);
      let ok = 0, fail = 0;
      for (const uid of D.userIdsSegment(st.data.seg)) {
        try { await send(uid, st.data.text); ok++; } catch (e) { fail++; }
        await new Promise((r) => setTimeout(r, throttleMs));
      }
      D.logAdmin('mail', `${st.data.seg || 'all'}: ${ok}/${fail}`);
      return send(chatId, `📣 Готово: доставлено ${ok}, не доставлено ${fail}.`, { reply_markup: adminKb() });
    }
    if (data === 'adm:gstats') {
      const { rows, bonus } = EX.gameStats(Date.now() - 7 * 86400000);
      const f = (n) => Math.round(n).toLocaleString('ru-RU');
      const lines = rows.map((r) => `${GAME_NAMES[r.game] || r.game}: ставки ${f(r.bets)} ★, выплаты ${f(r.wins)} ★, возврат ${r.rtp == null ? '—' : (r.rtp * 100).toFixed(1) + '%'}`);
      const text = `📊 Статистика за 7 дней (обычный кошелёк)\n\n${lines.join('\n') || 'Ставок пока нет'}\n\nБонусные ставки: ${f(bonus.bets)} ★, выплаты: ${f(bonus.wins)} ★`;
      return send(chatId, text, { reply_markup: adminKb() });
    }
    if (data === 'adm:games' || data.startsWith('gx:')) {
      if (data.startsWith('gx:')) {
        const key = data.slice(3);
        if (!GX_NAMES[key]) return;
        D.setGameOff(key, !D.getGamesOff().includes(key));
        D.logAdmin('game_toggle', `${key} ${D.getGamesOff().includes(key) ? 'off' : 'on'}`);
      }
      const off = D.getGamesOff();
      const keys = Object.keys(GX_NAMES);
      const rows = [];
      for (let i = 0; i < keys.length; i += 2) {
        rows.push(keys.slice(i, i + 2).map((k) => ({ text: `${off.includes(k) ? '⛔' : '✅'} ${GX_NAMES[k]}`, callback_data: `gx:${k}` })));
      }
      rows.push([{ text: '✖ Назад', callback_data: 'adm:cancel' }]);
      return send(chatId, 'Нажми на игру, чтобы включить или выключить её. ✅ — работает, ⛔ — выключена (новые ставки закрыты, текущие раунды можно доиграть):', { reply_markup: { inline_keyboard: rows } });
    }
    if (data === 'adm:ref') {
      await startDialog(chatId, 'ref_join', {});
      return send(chatId, `Бонус рефереру за каждого нового друга в ★ (сейчас ${D.getRefJoinBonus()} ★). Введи число, 0 — без бонуса:`, { reply_markup: cancelKb() });
    }
    if (data === 'adm:rtp') {
      const rows = [];
      for (let i = 0; i < GAMES.length; i += 2) {
        rows.push(GAMES.slice(i, i + 2).map((g) => ({ text: `${GAME_NAMES[g]} ${(D.getRtp(g) * 100).toFixed(0)}%`, callback_data: `rtp:${g}` })));
      }
      rows.push([{ text: '✖ Назад', callback_data: 'adm:cancel' }]);
      return send(chatId, 'Выбери игру, чтобы поменять RTP:', { reply_markup: { inline_keyboard: rows } });
    }
    if (data.startsWith('rtp:')) {
      const game = data.slice(4);
      if (!GAMES.includes(game)) return;
      await startDialog(chatId, 'rtp_value', { game });
      return send(chatId, `Новый RTP для «${GAME_NAMES[game]}» в % (сейчас ${(D.getRtp(game) * 100).toFixed(0)}%):`, { reply_markup: cancelKb() });
    }
    if (data === 'adm:wd') {
      const list = D.pendingWithdrawals().slice(0, 10);
      if (!list.length) return send(chatId, 'Заявок на вывод нет ✅', { reply_markup: adminKb() });
      for (const w of list) {
        const u = D.getUser(w.tg_id) || {};
        const who = u.username ? `@${u.username}` : `${u.first_name || 'user'} (${w.tg_id})`;
        const what = w.kind === 'stars' ? `${w.amount} ★` : `NFT «${(D.nftById(w.nft_id) || {}).name}»`;
        await send(chatId, `№${w.id} · ${who}\n${what}`, { reply_markup: { inline_keyboard: [[
          { text: '✅ Выплачено', callback_data: `wd:ok:${w.id}` }, { text: '❌ Отклонить', callback_data: `wd:no:${w.id}` },
        ]] } });
      }
      return;
    }
    if (data.startsWith('wd:')) {
      const [, action, id] = data.split(':');
      try {
        const w = D.resolveWithdrawal(Number(id), action === 'ok');
        await send(w.tg_id, action === 'ok'
          ? `✅ Заявка №${w.id} выполнена.`
          : `❌ Заявка №${w.id} отклонена. ${w.kind === 'stars' ? 'Звёзды вернулись на баланс.' : 'NFT вернулся в инвентарь.'}`).catch(() => { });
        return send(chatId, `Заявка №${id}: ${action === 'ok' ? 'выплачено' : 'отклонено'}.`);
      } catch (e) {
        return send(chatId, e.message);
      }
    }
  }

  // ---------- платежи Stars ----------
  async function onPreCheckout(q) {
    const dep = D.getDeposit(q.invoice_payload);
    const ok = !!dep && !dep.credited && dep.tg_id === q.from.id && dep.amount === q.total_amount;
    await api('answerPreCheckoutQuery', { pre_checkout_query_id: q.id, ok, error_message: ok ? undefined : 'Счёт не найден, попробуй ещё раз' });
  }
  async function onSuccessfulPayment(msg) {
    const sp = msg.successful_payment;
    try {
      const r = D.creditDeposit(sp.invoice_payload, sp.telegram_payment_charge_id);
      if (r.already) return;
      const bonus = r.bonus ? ` + бонус ${r.bonus} ★` : '';
      await send(msg.chat.id, `✅ Зачислено ${r.amount} ★${bonus}. Удачи!`);
    } catch (e) {
      log.error('payment credit failed', e);
    }
  }

  // ---------- маршрутизация ----------
  async function sendRef(chatId, uid) {
    const me = process.env.BOT_USERNAME;
    const link = me ? `https://t.me/${me}?start=ref_${uid}` : 'появится после запуска бота';
    const st = D.referralStats(uid);
    return send(chatId, `🔗 Твоя реферальная ссылка:\n${link}\n\n${st.joinBonus} ★ за каждого нового друга и ${st.pct}% от его пополнений.\nДрузей: ${st.friends}, доход: ${st.income} ★`);
  }
  async function sendTop(chatId) {
    const parts = EX.TOP_KINDS.map((k) => {
      const rows = EX.topsFor(k, 5, 'week');
      const unit = k === 'refs' ? 'друзей' : '★';
      return `${EX.TOP_TITLES[k]}:\n` + (rows.length ? rows.map((r) => `${r.place}. ${plain(r.name)} — ${r.value} ${unit}`).join('\n') : 'пока пусто');
    });
    return send(chatId, '🏆 Топы недели\n\n' + parts.join('\n\n'));
  }

  async function handleUpdate(u) {
    if (u.pre_checkout_query) return onPreCheckout(u.pre_checkout_query);
    if (u.callback_query) {
      const q = u.callback_query;
      if (q.data === 'gate:check') {
        const missing = await checkGate(q.from.id);
        await api('answerCallbackQuery', { callback_query_id: q.id, text: missing.length ? 'Ещё не подписан на все каналы' : 'Спасибо, доступ открыт!' }).catch(() => { });
        if (missing.length) return sendGate(q.message.chat.id, missing);
        return onStart({ chat: { id: q.message.chat.id }, from: q.from, text: '/start' });
      }
      if (!isAdmin(q.from.id) && (await gateBlocks(q.message.chat.id, q.from.id, q.id))) return;
      if (q.data === 'adm:gate' || q.data === 'gate:add' || q.data.startsWith('gd:')) {
        await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
        if (!isAdmin(q.from.id)) return;
        return handleGateAdmin(q.message.chat.id, q.data);
      }
      if (q.data === 'rules') {
        await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
        return send(q.message.chat.id, 'Правила: играй честно, RTP указан в настройках игры. Вывод звёзд и NFT — заявкой, её обрабатывает администратор.');
      }
      if (q.data === 'nav:ref') {
        await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
        return sendRef(q.message.chat.id, q.from.id);
      }
      if (q.data === 'nav:top') {
        await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
        return sendTop(q.message.chat.id);
      }
      if (q.data.startsWith('gv:')) {
        let text;
        try { text = `+${EX.claimGiveaway(Number(q.data.slice(3)), q.from.id)} ★ зачислено!`; } catch (e) { text = e.message; }
        return api('answerCallbackQuery', { callback_query_id: q.id, text, show_alert: true }).catch(() => { });
      }
      if (q.data.startsWith('adm') || q.data.startsWith('pl:') || q.data.startsWith('pk:') || q.data.startsWith('case:') || q.data.startsWith('mc:') || q.data.startsWith('mail:') || q.data.startsWith('rtp:') || q.data.startsWith('wd:') || q.data.startsWith('tk:') || q.data.startsWith('gf:') || q.data.startsWith('cs:') || q.data.startsWith('pr:') || q.data.startsWith('usr:') || q.data.startsWith('lc:') || q.data.startsWith('gx:') || q.data.startsWith('ms:') || q.data === 'db:ok') {
        if (!isAdmin(q.from.id)) return api('answerCallbackQuery', { callback_query_id: q.id, text: 'Нет доступа' }).catch(() => { });
        return onAdminCallback(q);
      }
      return;
    }
    const msg = u.message;
    if (!msg) return;
    if (!isAdmin(msg.from.id) && (await gateBlocks(msg.chat.id, msg.from.id))) return;
    if (msg.successful_payment) return onSuccessfulPayment(msg);
    const text = (msg.text || '').trim();
    if (text.startsWith('/start')) return onStart(msg);
    if (text === '/a') {
      if (!isAdmin(msg.from.id)) return; // для остальных команда молчит
      dialogs.delete(msg.chat.id);
      return showAdmin(msg.chat.id);
    }
    if (text === '/cancel') { dialogs.delete(msg.chat.id); return; }
    if (text === '/ref') return sendRef(msg.chat.id, msg.from.id);
    if (text === '/top') return sendTop(msg.chat.id);
    if (isAdmin(msg.from.id) && dialogs.has(msg.chat.id)) {
      return onAdminText(msg, dialogs.get(msg.chat.id));
    }
  }

  // ---------- long polling ----------
  let offset = 0, running = false;
  async function pollOnce() {
    const updates = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query', 'pre_checkout_query'] });
    for (const u of updates) {
      offset = u.update_id + 1;
      try { await handleUpdate(u); } catch (e) { log.error('update failed', e.message); }
    }
  }
  async function start() {
    if (running) return;
    running = true;
    await api('setMyCommands', { commands: [
      { command: 'start', description: 'Начать' },
      { command: 'ref', description: 'Моя реферальная ссылка' },
      { command: 'top', description: 'Топ недели' },
    ] }).catch(() => { });
    // username бота нужен для реферальной ссылки; сохраняем, если не задан в Render
    try { const me = await api('getMe'); if (me && me.username) process.env.BOT_USERNAME = me.username; } catch (e) { /* не критично */ }
    // сообщаем админу о старте: было ли применено восстановление и сколько пользователей в базе
    try {
      const n = D.db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
      const info = `${D.restored ? '♻️ Восстановление базы применено' : 'Запуск без восстановления'}\nПуть: ${D.dbPath}\nПользователей в базе: ${n}`;
      send(adminId, info).catch(() => { });
    } catch (e) { /* не критично */ }
    (async () => {
      while (running) {
        try { await pollOnce(); } catch (e) { log.error('poll error', e.message); await new Promise((r) => setTimeout(r, 3000)); }
      }
    })();
    log.log('bot polling started');
  }
  // ежедневный отчёт администратору: 09:00 по Киеву, раз в сутки
  const kyivParts = () => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  const sendDailyReport = async () => {
    const since = Date.now() - 86400000;
    const dep = D.db.prepare("SELECT COALESCE(SUM(delta), 0) AS s, COUNT(*) AS c FROM ledger WHERE reason LIKE 'deposit:%' AND created_at >= ?").get(since);
    const wd = D.db.prepare("SELECT COALESCE(SUM(-delta), 0) AS s, COUNT(*) AS c FROM ledger WHERE reason LIKE 'withdraw%' AND delta < 0 AND created_at >= ?").get(since);
    const nu = D.db.prepare('SELECT COUNT(*) AS c FROM users WHERE created_at >= ?').get(since).c;
    const st = EX.gameStats(since);
    const bets = st.rows.reduce((a, r) => a + r.bets, 0), wins = st.rows.reduce((a, r) => a + r.wins, 0);
    const f = (n) => Math.round(n).toLocaleString('ru-RU');
    const lines = st.rows.slice(0, 10).map((r) => `• ${GX_NAMES[r.game] || GAME_NAMES[r.game] || r.game}: ${f(r.bets)} ★, возврат ${r.rtp == null ? '—' : (r.rtp * 100).toFixed(0) + '%'}`);
    const text = [
      '📅 <b>Отчёт за последние 24 часа</b>',
      `Пополнения: ${f(dep.s)} ★ (${dep.c} шт.)`,
      `Заявки на вывод: ${f(wd.s)} ★ (${wd.c} шт.)`,
      `Новых игроков: ${nu}`,
      `Ставки (обычные): ${f(bets)} ★ · выплаты: ${f(wins)} ★ · возврат: ${bets ? ((wins / bets) * 100).toFixed(1) + '%' : '—'}`,
      `Бонусные ставки: ${f(st.bonus.bets)} ★`,
      '',
      ...(lines.length ? ['<b>По играм:</b>', ...lines] : ['Ставок за сутки не было']),
    ].join('\n');
    await send(adminId, text).catch(() => { });
  };
  setInterval(async () => {
    try {
      const p = kyivParts();
      const today = `${p.year}-${p.month}-${p.day}`;
      if (Number(p.hour) === 9 && D.getSetting('daily_report_date', '') !== today) {
        D.setSetting('daily_report_date', today);
        await sendDailyReport();
      }
    } catch (e) { log.error('daily report', e.message); }
  }, 60000).unref();
  // автовыплата призов недели: воскресенье 23:59 по Киеву
  setInterval(async () => {
    try {
      const payouts = EX.payDue();
      for (const p of payouts) await send(p.id, `🏆 Итоги недели: «${EX.TOP_TITLES[p.kind]}», ${p.place} место — ${p.amount} ★ на баланс!`).catch(() => { });
      if (payouts.length) await send(adminId, 'Призы недели выплачены автоматически:\n' + payouts.map((p) => `${EX.TOP_TITLES[p.kind]} — ${p.place} место, ${plain(p.name)}: ${p.amount} ★`).join('\n')).catch(() => { });
    } catch (e) { log.error('payDue', e.message); }
  }, 30000).unref();
  function stop() { running = false; }

  return { api, handleUpdate, start, stop, dialogs };
}

module.exports = { createBot, buildCaseItems };
