// A copy of the evidence (prices, the paper run, sealed council opinions, practice records) without the sign-in tables.
// VACUUM INTO writes a consistent copy while the app keeps running. The daily copies sit on the same volume, so they guard against mistakes and corruption;
// a downloaded copy kept elsewhere guards against losing the volume.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function backup(db, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.rmSync(file, { force: true });
  db.prepare('VACUUM INTO ?').run(file);
  const c = new DatabaseSync(file);
  try { for (const t of c.prepare("select name from sqlite_master where type='table'").all().filter(t => t.name.startsWith('auth_'))) c.exec(`drop table "${t.name}"`); c.exec('VACUUM'); } finally { c.close(); }
  return file;
}

// One file per day, newest `keep` kept.
export function dailyBackup(db, dir, { now = Date.now(), keep = 7 } = {}) {
  const file = backup(db, path.join(dir, `backup-${new Date(now).toISOString().slice(0, 10)}.db`));
  const old = fs.readdirSync(dir).filter(n => n.startsWith('backup-') && n.endsWith('.db')).sort().slice(0, -keep);
  for (const n of old) fs.rmSync(path.join(dir, n), { force: true });
  return { file, bytes: fs.statSync(file).size, removed: old.length };
}
