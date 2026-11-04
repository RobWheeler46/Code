import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Auth, b32enc, b32dec, hotp, hashPassword, verifyPassword, hashRecovery, authFromEnv } from '../src/auth.js';

const RFC = Buffer.from('12345678901234567890'); // RFC 6238 appendix B test secret (SHA-1)
const KEY = b32enc(Buffer.from('12345678901234567890'));
function rig(opts = {}) {
  let t = Date.parse('2026-11-02T09:00:00Z');
  const a = new Auth({ db: new DatabaseSync(':memory:'), passwordHash: hashPassword('correct horse battery'), totpSecret: KEY, recoveryHashes: [hashRecovery('abcde-12345')], now: () => t, ...opts });
  return { a, tick: ms => { t += ms; }, code: (offset = 0) => hotp(RFC, Math.floor(t / 30000) + offset) };
}
const good = r => ({ password: 'correct horse battery', code: r.code(), ip: '1.1.1.1' });

test('time-based codes match the RFC 6238 test vectors (last six digits)', () => {
  for (const [time, want] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']])
    assert.equal(hotp(RFC, Math.floor(time / 30)), want);
});

test('base32 round trips and rejects junk', () => {
  for (const n of [1, 5, 10, 20]) { const b = Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255)); assert.deepEqual(b32dec(b32enc(b)), b); }
  assert.equal(b32enc(Buffer.from('foobar')), 'MZXW6YTBOI'); assert.throws(() => b32dec('not*base32'));
  assert.deepEqual(b32dec('mzxw 6ytb-oi'), Buffer.from('foobar'));
});

test('password hashes verify, differ per salt, and wrong or malformed ones fail', () => {
  const h = hashPassword('s3cret-pass-phrase'), h2 = hashPassword('s3cret-pass-phrase');
  assert.ok(verifyPassword('s3cret-pass-phrase', h)); assert.ok(!verifyPassword('s3cret-pass-phrasE', h)); assert.notEqual(h, h2);
  assert.ok(!verifyPassword('x', 'garbage')); assert.ok(!verifyPassword('x', ''));
});

test('login needs both password and code; the session then works and ends on logout', () => {
  const r = rig();
  assert.equal(r.a.login({ password: 'wrong', code: r.code(), ip: 'a' }).ok, false);
  assert.equal(r.a.login({ password: 'correct horse battery', code: '000000', ip: 'a' }).ok, false);
  const ok = r.a.login(good(r)); assert.equal(ok.ok, true); assert.equal(ok.kind, 'totp');
  assert.equal(r.a.session(ok.token), true); assert.equal(r.a.session('nope'), false); assert.equal(r.a.session(undefined), false);
  r.a.logout(ok.token); assert.equal(r.a.session(ok.token), false);
});

test('a code works once; the next one works; a wrong password does not spend a code', () => {
  const r = rig(); const c = r.code();
  assert.equal(r.a.login({ password: 'bad', code: c, ip: 'x' }).ok, false);
  assert.equal(r.a.login({ password: 'correct horse battery', code: c, ip: 'x' }).ok, true); // still unspent
  assert.equal(r.a.login({ password: 'correct horse battery', code: c, ip: 'x' }).ok, false); // replay
  assert.equal(r.a.stepUp(c), false);
  r.tick(30000); assert.equal(r.a.stepUp(r.code()), true); assert.equal(r.a.stepUp(r.code()), false);
});

test('one step of clock drift is tolerated, two is not', () => {
  const r = rig(); assert.equal(r.a.stepUp(r.code(-1)), true);
  const q = rig(); assert.equal(q.a.stepUp(q.code(-2)), false); assert.equal(q.a.stepUp(q.code(2)), false);
});

test('a recovery code works once, ignores case and dashes, and a wrong one fails', () => {
  const r = rig(), pw = 'correct horse battery';
  assert.equal(r.a.login({ password: pw, code: 'zzzzz-99999', ip: 'a' }).ok, false);
  const ok = r.a.login({ password: pw, code: 'ABCDE 12345', ip: 'a' }); assert.equal(ok.ok, true); assert.equal(ok.kind, 'recovery');
  assert.equal(r.a.login({ password: pw, code: 'abcde-12345', ip: 'a' }).ok, false);
});

test('five failures lock that address for 15 minutes, then it recovers', () => {
  const r = rig();
  for (let i = 0; i < 5; i++) assert.equal(r.a.login({ password: 'bad', code: '1', ip: 'evil' }).locked, undefined);
  assert.equal(r.a.login({ ...good(r), ip: 'evil' }).locked, true); // even the right answer is refused while locked
  assert.equal(r.a.login({ ...good(r), ip: 'owner' }).ok, true); // other addresses are unaffected
  r.tick(16 * 60e3); assert.equal(r.a.login({ ...good(r), ip: 'evil' }).ok, true);
});

test('sessions expire after 12 hours', () => {
  const r = rig(); const { token } = r.a.login(good(r));
  r.tick(11 * 3600e3); assert.equal(r.a.session(token), true);
  r.tick(2 * 3600e3); assert.equal(r.a.session(token), false);
});

test('environment config: both or neither', () => {
  const db = new DatabaseSync(':memory:');
  assert.equal(authFromEnv(db, {}), null);
  assert.throws(() => authFromEnv(db, { AUTH_PASSWORD_HASH: 'x' }), /both/);
  assert.ok(authFromEnv(db, { AUTH_PASSWORD_HASH: hashPassword('a-long-enough-password'), AUTH_TOTP_SECRET: KEY, AUTH_RECOVERY_HASHES: hashRecovery('aaaaa-bbbbb') }));
});
