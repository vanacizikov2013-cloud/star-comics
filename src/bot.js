// Telegram-бот: приветствие, кнопки и админ-панель /a.
// Работает long polling, поэтому отдельный сервер и вебхук не нужны.
const crypto = require('crypto');
const D = require('./db');

const SKINS = ['classic', 'cyber', 'sakura', 'ice', 'cosmos', 'berry'];
const GAMES = ['upgrade', 'mines', 'coin', 'eggs', 'rocket', 'pvp', 'wheel', 'chicken', 'penalty', 'case', 'advent'];
const GAME_NAMES = {
  upgrade: 'Апгрейд', mines: 'Мины', coin: 'Монетка', eggs: 'Яйца', rocket: 'Ракетка',
  pvp: 'Арена', wheel: 'Колесо', chicken: 'Чикен-роуд', penalty: 'Пенальти', case: 'Кейсы', advent: 'Адвент',
};

// Сборка призов кейса: звёзды + NFT, веса подбираются так, чтобы ожидаемый возврат был равен price * RTP
function buildCaseItems(price, rtp) {
  const valueOf = (i) => (i.type === 'stars' ? i.amount : D.nftById(i.nftId).price);
  const items = [
    { type: 'stars', amount: Math.max(1, Math.round(price * 0.3)), weight: 40 },
    { type: 'stars', amount: Math.max(1, Math.round(price * 1.0)), weight: 30 },
  ];
  const pool = D.catalog.filter((n) => n.price != null && n.price >= price && n.price <= 3 * price);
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
  const api = async (method, body = {}) => {
    const r = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!j.ok) throw new Error(`${method}: ${j.description}`);
    return j.result;
  };
  const send = (chatId, text, extra = {}) => api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });
  const dialogs = new Map(); // adminId -> { step, data }

  const isAdmin = (uid) => Number(uid) === Number(adminId);
  const mainKb = () => ({
    inline_keyboard: [
      [{ text: '🎮 Играть', web_app: { url: webAppUrl } }],
      [{ text: '💰 Пополнить', web_app: { url: webAppUrl } }],
      [{ text: 'ℹ️ Правила', callback_data: 'rules' }],
    ],
  });
  const adminKb = () => ({
    inline_keyboard: [
      [{ text: '🎟 Промокод', callback_data: 'adm:promo' }, { text: '📦 Кейс', callback_data: 'adm:case' }],
      [{ text: '🎵 Музыка', callback_data: 'adm:music' }, { text: '📤 Заявки на вывод', callback_data: 'adm:wd' }],
      [{ text: '📣 Рассылка', callback_data: 'adm:mail' }, { text: '⚙️ RTP игр', callback_data: 'adm:rtp' }],
      [{ text: '🎯 Задание', callback_data: 'adm:task' }],
    ],
  });
  const cancelKb = () => ({ inline_keyboard: [[{ text: '✖ Отмена', callback_data: 'adm:cancel' }]] });

  // ---------- пользователь ----------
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
      case 'promo_code':
        if (!/^[A-Za-z0-9_-]{3,32}$/.test(text)) return send(chatId, 'Код: 3–32 символа, латиница и цифры.', { reply_markup: cancelKb() });
        d.code = text.toUpperCase();
        st.step = 'promo_kind';
        return send(chatId, 'Тип промокода:', {
          reply_markup: { inline_keyboard: [
            [{ text: '+% к пополнению', callback_data: 'pk:percent' }],
            [{ text: '+★ на баланс', callback_data: 'pk:stars' }],
            [{ text: '🐭 Скин Микки', callback_data: 'pk:mickey' }],
            [{ text: '✖ Отмена', callback_data: 'adm:cancel' }],
          ] },
        });
      case 'promo_value': {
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
          D.createPromo({ code: d.code, kind: d.kind, value: d.value, maxUses: n });
        } catch (e) {
          dialogs.delete(chatId);
          return send(chatId, `Не создал: ${e.message.includes('UNIQUE') ? 'такой код уже есть' : e.message}`);
        }
        dialogs.delete(chatId);
        return send(chatId, `✅ Промокод <code>${d.code}</code> создан (${d.kind}: ${d.value}, активаций: ${n}).`, { reply_markup: adminKb() });
      }
      case 'case_name':
        if (!text || text.length > 40) return send(chatId, 'Название до 40 символов.', { reply_markup: cancelKb() });
        d.name = text; st.step = 'case_price';
        return send(chatId, 'Цена кейса в ★:', { reply_markup: cancelKb() });
      case 'case_price': {
        const n = Math.floor(parseNumber(text));
        if (!(n >= 10 && n <= 100000)) return send(chatId, 'Цена от 10 до 100000 ★.', { reply_markup: cancelKb() });
        d.price = n; st.step = 'case_rtp';
        return send(chatId, 'RTP кейса в % (например 60). Отправь «-», чтобы взять настройку по умолчанию:', { reply_markup: cancelKb() });
      }
      case 'case_rtp': {
        let rtp = D.getRtp('case');
        if (text !== '-') {
          const n = parseNumber(text);
          if (!(n > 0 && n <= 100)) return send(chatId, 'RTP от 1 до 100%.', { reply_markup: cancelKb() });
          rtp = n / 100;
        }
        d.rtp = rtp; st.step = 'case_photo';
        return send(chatId, 'Пришли фото кейса (или «-», без фото):', { reply_markup: cancelKb() });
      }
      case 'case_photo': {
        if (msg.photo && msg.photo.length) d.img = msg.photo[msg.photo.length - 1].file_id;
        else if (text !== '-') return send(chatId, 'Пришли фото или «-».', { reply_markup: cancelKb() });
        const built = buildCaseItems(d.price, d.rtp);
        d.items = built.items;
        st.step = 'case_confirm';
        const lines = built.items.map((i) => (i.type === 'stars'
          ? `• ${i.amount} ★ — шанс ${i.weight}`
          : `• ${D.nftById(i.nftId).name} (${D.nftById(i.nftId).price} ★) — шанс ${i.weight}`));
        return send(chatId,
          `<b>${d.name}</b>\nЦена: ${d.price} ★\nRTP: ${(d.rtp * 100).toFixed(1)}%\n` +
          `Призы (бот собрал сам):\n${lines.join('\n')}\n\n` +
          `Ожидаемый возврат: ${built.ev.toFixed(0)} ★ ${built.exact ? '' : '(выше заданного RTP, подними цену)'}`,
          { reply_markup: { inline_keyboard: [
            [{ text: '✅ Создать кейс', callback_data: 'case:ok' }],
            [{ text: '✖ Отмена', callback_data: 'adm:cancel' }],
          ] } });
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
        return send(chatId, `Разослать ${D.allUserIds().length} пользователям?\n\n${d.text}`, {
          reply_markup: { inline_keyboard: [[{ text: '📣 Отправить', callback_data: 'mail:ok' }], [{ text: '✖ Отмена', callback_data: 'adm:cancel' }]] },
        });
      case 'rtp_value': {
        let n = parseNumber(text);
        if (!(n > 0)) return send(chatId, 'Введи число, например 60.', { reply_markup: cancelKb() });
        if (n > 1) n = n / 100; // 60 -> 0.6
        try { D.setRtp(d.game, n); } catch (e) { return send(chatId, e.message, { reply_markup: cancelKb() }); }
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

  async function onAdminCallback(q) {
    const chatId = q.message.chat.id;
    const data = q.data;
    const ack = () => api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
    await ack();
    if (data === 'adm:cancel') { dialogs.delete(chatId); return send(chatId, 'Отменено.', { reply_markup: adminKb() }); }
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
    if (data.startsWith('pk:')) {
      const st = dialogs.get(chatId);
      if (!st || st.step !== 'promo_kind') return;
      st.data.kind = data.slice(3); st.step = 'promo_value';
      const hint = st.data.kind === 'percent' ? 'Сколько % к следующему пополнению (1–50):'
        : st.data.kind === 'stars' ? 'Сколько ★ начислить:'
          : `Какой скин? (${SKINS.join(', ')})`;
      return send(chatId, hint, { reply_markup: cancelKb() });
    }
    if (data === 'adm:case') { await startDialog(chatId, 'case_name'); return send(chatId, 'Название кейса:', { reply_markup: cancelKb() }); }
    if (data === 'case:ok') {
      const st = dialogs.get(chatId);
      if (!st || st.step !== 'case_confirm') return;
      const d = st.data;
      const id = D.createCase({ name: d.name, price: d.price, rtp: d.rtp, img: d.img || null, items: d.items });
      dialogs.delete(chatId);
      return send(chatId, `✅ Кейс «${d.name}» создан (id ${id}). Он уже виден в мини-аппе.`, { reply_markup: adminKb() });
    }
    if (data === 'adm:music') { await startDialog(chatId, 'music_title'); return send(chatId, 'Название трека:', { reply_markup: cancelKb() }); }
    if (data === 'adm:mail') { await startDialog(chatId, 'mail_text'); return send(chatId, 'Текст рассылки (HTML можно):', { reply_markup: cancelKb() }); }
    if (data === 'mail:ok') {
      const st = dialogs.get(chatId);
      if (!st || st.step !== 'mail_confirm') return;
      dialogs.delete(chatId);
      let ok = 0, fail = 0;
      for (const uid of D.allUserIds()) {
        try { await send(uid, st.data.text); ok++; } catch (e) { fail++; }
        await new Promise((r) => setTimeout(r, throttleMs));
      }
      return send(chatId, `📣 Готово: доставлено ${ok}, не доставлено ${fail}.`, { reply_markup: adminKb() });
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
  async function handleUpdate(u) {
    if (u.pre_checkout_query) return onPreCheckout(u.pre_checkout_query);
    if (u.callback_query) {
      const q = u.callback_query;
      if (q.data === 'rules') {
        await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => { });
        return send(q.message.chat.id, 'Правила: играй честно, RTP указан в настройках игры. Вывод звёзд и NFT — заявкой, её обрабатывает администратор.');
      }
      if (q.data.startsWith('adm') || q.data.startsWith('pk:') || q.data.startsWith('case:') || q.data.startsWith('mail:') || q.data.startsWith('rtp:') || q.data.startsWith('wd:') || q.data.startsWith('tk:')) {
        if (!isAdmin(q.from.id)) return api('answerCallbackQuery', { callback_query_id: q.id, text: 'Нет доступа' }).catch(() => { });
        return onAdminCallback(q);
      }
      return;
    }
    const msg = u.message;
    if (!msg) return;
    if (msg.successful_payment) return onSuccessfulPayment(msg);
    const text = (msg.text || '').trim();
    if (text.startsWith('/start')) return onStart(msg);
    if (text === '/a') {
      if (!isAdmin(msg.from.id)) return; // для остальных команда молчит
      dialogs.delete(msg.chat.id);
      return showAdmin(msg.chat.id);
    }
    if (text === '/cancel') { dialogs.delete(msg.chat.id); return; }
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
    await api('setMyCommands', { commands: [{ command: 'start', description: 'Начать' }] }).catch(() => { });
    (async () => {
      while (running) {
        try { await pollOnce(); } catch (e) { log.error('poll error', e.message); await new Promise((r) => setTimeout(r, 3000)); }
      }
    })();
    log.log('bot polling started');
  }
  function stop() { running = false; }

  return { api, handleUpdate, start, stop, dialogs };
}

module.exports = { createBot, buildCaseItems };
