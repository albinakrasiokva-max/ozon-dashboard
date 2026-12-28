import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const seed = { raw: { ozon: { reports: [1,2] } }, status: {}, lastSync: null, store: { ozonConfig: { tax: 6 } }, state: {} };
async function isolated(t, contents = JSON.stringify(seed)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ozon-db-backup-'));
  const prev = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const f = path.join(dir, 'db.json'), b = path.join(dir,'db-backups');
  if (contents !== null) fs.writeFileSync(f, contents);
  const mod = await import('../lib/db.js?case=' + encodeURIComponent(dir));
  return { mod, f, b };
}
test('daily Moscow snapshot preserves source, does not replace existing snapshot', async t => {
  const {mod,f,b} = await isolated(t);
  const day = new Date('2026-12-28T22:00:00Z'); // 29 декабря в Москве
  assert.equal(mod.backupDb(day), true);
  const file = path.join(b,'db-2026-12-29.json.gz');
  assert.deepEqual(JSON.parse(gunzipSync(fs.readFileSync(file))), seed);
  fs.writeFileSync(f, JSON.stringify({...seed, lastSync:'later'}));
  mod.backupDb(day);
  assert.deepEqual(JSON.parse(gunzipSync(fs.readFileSync(file))), seed);
  assert.deepEqual(mod.backupStatus(), {count:1,latest:'2026-12-29',error:null});
});
test('keeps seven newest daily copies, never deletes unrelated files', async t => {
  const {mod,b} = await isolated(t);
  for(let day=1;day<=9;day++) {
    mod.backupDb(new Date('2026-12-'+String(day).padStart(2,'0')+'T12:00:00Z'));
    if(day===1) fs.writeFileSync(path.join(b,'manual.json'),'manual');
  }
  assert.deepEqual(fs.readdirSync(b).sort(), [
    ...Array.from({length:7},(_,i)=>'db-2026-12-'+String(i+3).padStart(2,'0')+'.json.gz'),'manual.json'
  ]);
});
test('first save creates snapshot; later save persists state and download reads stored file', async t => {
  const {mod,f} = await isolated(t,null);
  const db = mod.getDb();
  db.raw.ozon = seed.raw.ozon;
  mod.saveDb();
  assert.equal(mod.backupStatus().count,1);
  db.store.ozonConfig = seed.store.ozonConfig;
  mod.saveDb();
  assert.deepEqual(JSON.parse(fs.readFileSync(f)).store, seed.store);
  assert.deepEqual(JSON.parse(mod.readDbBackup()).store, seed.store);
});
test('malformed JSON is not replaced at startup or during writes', async t => {
  const {mod,f} = await isolated(t,'{broken');
  assert.throws(()=>mod.getDb());
  assert.throws(()=>mod.saveDb());
  assert.equal(fs.readFileSync(f,'utf8'),'{broken');
  fs.writeFileSync(f,JSON.stringify(seed));
  mod.getDb(); mod.backupDb();
  fs.writeFileSync(f,'{broken again');
  assert.throws(()=>mod.saveDb(),/Резервное копирование/);
  assert.equal(fs.readFileSync(f,'utf8'),'{broken again');
  assert.ok(mod.backupStatus().error);
});
test('valid JSON with invalid schema is rejected and preserved', async t=>{
  const {mod,f} = await isolated(t,'{"raw":null}');
  assert.throws(()=>mod.getDb(),/Неверная структура/);
  assert.throws(()=>mod.saveDb());
  assert.equal(fs.readFileSync(f,'utf8'),'{"raw":null}');
});
test('missing primary with backup refuses to initialize or overwrite', async t=>{
  const {mod,f} = await isolated(t);
  mod.backupDb();
  fs.unlinkSync(f);
  assert.throws(()=>mod.getDb());
  assert.throws(()=>mod.saveDb());
  assert.equal(fs.existsSync(f),false);
  assert.equal(mod.backupStatus().count,1);
});
test('backup write failure prevents primary overwrite', async t=>{
  const {mod,f,b} = await isolated(t);
  mod.getDb().store.newField = 'not committed';
  fs.writeFileSync(b,'not a directory');
  assert.throws(()=>mod.saveDb(),/Резервное копирование/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f)),seed);
});
