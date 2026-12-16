// Бэкап и восстановление базы для админа (через бота).
// Скачать: VACUUM INTO — получаем цельный файл базы. Восстановить: файл проверяется,
// кладётся рядом как <база>.restore и применяется при следующем старте (см. db.js).
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const D = require('./db');

const RESTORE_PATH = D.dbPath + '.restore';

function makeBackup() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(path.dirname(D.dbPath), `backup-${stamp}.db`);
  D.db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  const buf = fs.readFileSync(out);
  fs.rmSync(out, { force: true });
  return { buf, name: `star-comics-backup-${stamp}.db` };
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
  checkBuffer(buf);
  fs.writeFileSync(RESTORE_PATH, buf);
}

module.exports = { makeBackup, stageRestore, checkBuffer };
