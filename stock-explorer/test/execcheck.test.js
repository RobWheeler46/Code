import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { report } from '../src/execcheck.js';

test('automatic practice buys are compared with the paper run fill for the same decision; unfilled and unmatched ones are counted, not guessed', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('create table intents(key text, ticker text, side text, state text, created integer); create table lc_fillpx(key text primary key, price real, at text, qty real)');
  const put = (key, state, price) => { db.prepare('insert into intents values(?,?,?,?,?)').run(key, 'X_US_EQ', 'BUY', state, 1); if (price != null) db.prepare('insert into lc_fillpx values(?,?,?,?)').run(key, price, '2026-11-10T14:31:00Z', 1); };
  put('auto:2026-11-09:AAA', 'FILLED', 100.2); put('auto:2026-11-09:BBB', 'CANCELLED', null); put('auto:2026-11-09:CCC', 'ACCEPTED', null); put('auto:2026-11-09:DDD', 'FILLED', 50); put('cert-1', 'FILLED', 9);
  const s = { orders: [{ id: 1, symbol: 'AAA', date: '2026-11-09', side: 'BUY' }], fills: [{ order: 1, px: 100 }] };
  const r = report(db, s);
  assert.deepEqual([r.summary.placed, r.summary.filled, r.summary.notFilled, r.summary.compared], [4, 2, 1, 1]);
  assert.ok(Math.abs(r.summary.meanDiffPct - 0.2) < 1e-9); assert.equal(r.rows.find(x => x.symbol === 'DDD').diffPct, null, 'no paper fill to compare with');
  assert.deepEqual(report(new DatabaseSync(':memory:'), s).summary, { placed: 0, filled: 0, notFilled: 0, compared: 0, meanDiffPct: null, worstDiffPct: null });
});
