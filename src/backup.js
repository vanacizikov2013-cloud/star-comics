// Бэкап и восстановление базы для админа (через бота).
// Скачать: VACUUM INTO — получаем цельный файл базы. Восстановить: файл проверяется,
// кладётся рядом как <база>.restore и применяется при следующем старте (см. db.js).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');
const D = require('./db');

const RESTORE_PATH = D.dbPath + '.restore';

function makeBackup() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(path.dirname(D.dbPath), `backup-${stamp}.db`);
  D.db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  const raw = fs.readFileSync(out);
  fs.rmSync(out, { force: true });
  // сжимаем: Telegram не даёт боту скачивать файлы больше 20 МБ, а сжатая база обычно намного меньше
  return { buf: zlib.gzipSync(raw, { level: 9 }), name: `star-comics-backup-${stamp}.db.gz` };
}

// Проверяем, что это SQLite-база с нужными таблицами
function checkBuffer(buf) {
  if (!buf || buf.length < 100 || buf.toString('utf8', 0, 15) !== 'SQLite format 3') throw new Error('Это не файл базы SQLite');
  const tmp = path.join(path.dirname(D.dbPath), `check-${Date.now()}.db`);
  fs.writeFileSync(tmp, buf);
  try {
    const d = new DatabaseSync(tmp);
    const row = d.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name IN ('users','ledger','games')").get();
    d.close();
    if (Number(row.c) !== 3) throw new Error('В файле нет нужных таблиц игры');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function stageRestore(buf) {
  if (buf && buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf); // .db.gz
  checkBuffer(buf);
  fs.writeFileSync(RESTORE_PATH, buf);
}

module.exports = { makeBackup, stageRestore, checkBuffer };
