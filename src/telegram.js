// Проверка подписи Telegram Web App и создание счёта в звёздах (XTR).
const crypto = require('crypto');

const MAX_AGE_SEC = 24 * 60 * 60;

// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function verifyInitData(initData, botToken) {
  if (!initData) throw new Error('Открой игру из Telegram-бота');
  if (!botToken) throw new Error('Сервер не настроен: нет BOT_TOKEN');
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) throw new Error('Нет подписи');
  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('Неверная подпись');
  const authDate = Number(params.get('auth_date') || 0);
  if (Date.now() / 1000 - authDate > MAX_AGE_SEC) throw new Error('Сессия устарела, открой игру заново');
  const user = JSON.parse(params.get('user') || 'null');
  if (!user || !user.id) throw new Error('Нет пользователя');
  return user;
}

async function createStarsInvoiceLink(botToken, { title, description, payload, amount }) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/createInvoiceLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      description,
      payload,
      provider_token: '', // для Stars оставляем пустым
      currency: 'XTR',
      prices: [{ label: title, amount }],
    }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error('Telegram не создал счёт: ' + (data.description || ''));
  return data.result;
}

module.exports = { verifyInitData, createStarsInvoiceLink };
