// Проверка подписки на канал через Telegram Bot API.
// Бот должен быть администратором канала, иначе Telegram не отдаст статус участника.
const SUBSCRIBED = ['creator', 'administrator', 'member'];

async function isSubscribed({ token, chat, userId, fetchImpl = fetch }) {
  if (!chat) return true; // задание без канала (просто переход по ссылке) проверять нечего
  const r = await fetchImpl(`https://api.telegram.org/bot${token}/getChatMember`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, user_id: userId }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error('Не могу проверить подписку. Убедись, что бот админ канала.');
  return SUBSCRIBED.includes(j.result.status);
}

module.exports = { isSubscribed };
