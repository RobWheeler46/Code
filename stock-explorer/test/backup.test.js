import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backup, dailyBackup } from '../src/backup.js';

test('a backup keeps the evidence, drops the sign-in tables, and only the newest copies are kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-')), db = new DatabaseSync(':memory:');
  db.exec("create table shadow_bars(symbol text, c real); insert into shadow_bars values('AAPL', 1.5); create table auth_state(name text, value text); insert into auth_state values('counter','9'); create table auth_session(id text)");
  const f = backup(db, path.join(dir, 'one.db')), c = new DatabaseSync(f);
  assert.equal(c.prepare('select c from shadow_bars').get().c, 1.5);
  assert.deepEqual(c.prepare("select name from sqlite_master where type='table'").all().map(t => t.name), ['shadow_bars']); c.close();
  for (let d = 1; d <= 9; d++) dailyBackup(db, path.join(dir, 'daily'), { now: Date.parse(`2026-11-0${d}T07:00:00Z`) });
  const left = fs.readdirSync(path.join(dir, 'daily')).sort();
  assert.equal(left.length, 7); assert.equal(left[0], 'backup-2026-11-03.db'); assert.equal(left.at(-1), 'backup-2026-11-09.db');
  assert.equal(dailyBackup(db, path.join(dir, 'daily'), { now: Date.parse('2026-11-09T09:00:00Z') }).removed, 0, 'a second copy the same day replaces the first');
  fs.rmSync(dir, { recursive: true, force: true });
});
