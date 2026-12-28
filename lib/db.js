// Хранилище JSON и ежедневные локальные снимки на постоянном диске.
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';

export const dataDir = () => path.resolve(process.env.DATA_DIR || 'data');
const file = () => path.join(dataDir(), 'db.json');
const backupDir = () => path.join(dataDir(), 'db-backups');
const empty = () => ({ raw: {}, status: {}, lastSync: null, store: {}, state: {} });
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const backupName = /^db-\d{4}-\d{2}-\d{2}\.json\.gz$/;
const mskDay = now => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

let db = null;
let verifiedBackup = null;
let backupError = null;

function parseDb(buffer) {
  const value = JSON.parse(buffer.toString('utf8'));
  if (!object(value) || !object(value.raw) || ['status','store','state'].some(k => k in value && !object(value[k]))) {
    throw new Error('Неверная структура db.json');
  }
  return { ...empty(), ...value };
}
function listBackups() {
  try { return fs.readdirSync(backupDir(), { withFileTypes: true }).filter(e => e.isFile() && backupName.test(e.name)).map(e => e.name).sort(); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
function readPersisted() {
  let buffer;
  try { buffer = fs.readFileSync(file()); }
  catch (e) {
    // Отсутствие файла допустимо только на чистой установке.
    if (e.code === 'ENOENT' && !listBackups().length && !hasPersisted) return null;
    throw e;
  }
  parseDb(buffer);
  hasPersisted = true;
  return buffer;
}
let hasPersisted = false;

// Временный файл создаётся с ограниченными правами; замена происходит атомарно.
function atomicWrite(target, buffer) {
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, buffer, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
function ensureDailyBackup(buffer, now) {
  const name = 'db-' + mskDay(now) + '.json.gz', target = path.join(backupDir(), name);
  fs.mkdirSync(backupDir(), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(target)) {
    const compressed = gzipSync(buffer);
    // Проверяем содержимое перед публикацией и удалением старых копий.
    parseDb(gunzipSync(compressed));
    atomicWrite(target, compressed);
    verifiedBackup = target;
  } else if (verifiedBackup !== target) {
    parseDb(gunzipSync(fs.readFileSync(target)));
    verifiedBackup = target;
  }
  const names = listBackups();
  for (const old of names.slice(0, Math.max(0, names.length - 7))) fs.unlinkSync(path.join(backupDir(), old));
}
export function backupDb(now = new Date()) {
  try {
    const buffer = readPersisted();
    if (buffer) ensureDailyBackup(buffer, now);
    backupError = null;
    return !!buffer;
  } catch (e) {
    backupError = 'Не удалось проверить или создать копию';
    throw new Error('Резервное копирование базы: ' + e.message, { cause: e });
  }
}
export function backupStatus() {
  try {
    const names = listBackups();
    return { count: names.length, latest: names.at(-1)?.slice(3,13) || null, error: backupError };
  } catch { return { count: 0, latest: null, error: 'Не удалось прочитать список копий' }; }
}
// Скачиваем только проверенную сохранённую базу, не изменяя её.
export function readDbBackup() { return readPersisted(); }

export function getDb() {
  if (!db) {
    const buffer = readPersisted();
    db = buffer ? parseDb(buffer) : empty();
  }
  return db;
}

export function saveDb() {
  fs.mkdirSync(dataDir(), { recursive: true });
  const value = getDb();
  const buffer = Buffer.from(JSON.stringify(value));
  parseDb(buffer);
  // Если существующая база повреждена/пропала или копия не создаётся, не затираем её.
  const existed = backupDb();
  atomicWrite(file(), buffer);
  hasPersisted = true;
  if (!existed) backupDb();
}

const pad = n => String(n).padStart(2, '0');
export const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const daysAgo = (n, from = new Date()) => { const d = new Date(from); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - n); return d; };
// "2026-10-01T10:00:00", "01.10.2026", unix-время → "2026-10-01"
export function normDate(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return isoDay(new Date(v < 1e12 ? v * 1000 : v));
  const s = String(v);
  const ru = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (ru) return `${ru[3]}-${ru[2]}-${ru[1]}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return isNaN(d) ? null : isoDay(d);
}

