import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { b32enc, hotp, hashPassword, hashRecovery } from '../src/auth.js';

const KEY = Buffer.from('12345678901234567890'), PW = 'a long test password', PORT = 18070 + (process.pid % 500);
const env = extra => ({ ...process.env, PORT: String(PORT), DB: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'seai-')), 't.db'), AUTH_PASSWORD_HASH: hashPassword(PW), AUTH_TOTP_SECRET: b32enc(KEY), AUTH_RECOVERY_HASHES: hashRecovery('aaaaa-bbbbb'), ...extra });
const code = () => hotp(KEY, Math.floor(Date.now() / 30000));
const url = p => `http://127.0.0.1:${PORT}${p}`;
const post = (p, body, cookie) => fetch(url(p), { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });

async function up(extra) {
  const child = spawn(process.execPath, ['src/server.js'], { env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((ok, no) => { child.stdout.on('data', d => /on 127\.0\.0\.1/.test(d) && ok()); child.on('exit', () => no(new Error('server exited'))); setTimeout(() => no(new Error('timeout')), 8000); });
  return child;
}

test('with sign-in on: pages redirect, the API refuses, login sets a cookie, logout ends it', async () => {
  const child = await up();
  try {
    const page = await fetch(url('/'), { redirect: 'manual' });
    assert.equal(page.status, 302); assert.equal(page.headers.get('location'), '/login.html');
    assert.equal((await fetch(url('/api/v1/simulations'))).status, 401);
    assert.equal((await fetch(url('/login.html'))).status, 200); assert.equal((await fetch(url('/app.js'), { redirect: 'manual' })).status, 302);
    assert.equal((await fetch(url('/health'))).status, 200);

    assert.equal((await post('/api/v1/auth/login', { password: 'wrong', code: code() })).status, 401);
    const c = code(); // one code for the login and the replay check, so a 30 second rollover cannot flip the result
    const r = await post('/api/v1/auth/login', { password: PW, code: c });
    assert.equal(r.status, 200);
    const set = r.headers.get('set-cookie'); assert.match(set, /^sid=[\w-]{40,}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200/);
    const cookie = set.split(';')[0];

    assert.deepEqual(await (await fetch(url('/api/v1/auth/me'), { headers: { cookie } })).json(), { required: true });
    assert.equal((await fetch(url('/api/v1/simulations'), { headers: { cookie } })).status, 200);
    assert.equal((await fetch(url('/'), { headers: { cookie } })).status, 200);
    const run = await (await post('/api/v1/simulations', { mode: 'SYNTHETIC_DEMO', capital: 3000, seed: 1 }, cookie)).json();
    assert.equal(typeof run.nav, 'number'); assert.ok(Array.isArray(run.navSeries));
    for (const k of ['positions', 'orders', 'fills', 'closed', 'journal', 'ledger', 'checks', 'incidents']) assert.ok(Array.isArray(run[k]), k + ' is missing from the run view'); // the total and the series once shared one name, which showed £NaN
    // a cross-site style form post (not JSON) is refused even with a valid cookie
    assert.equal((await fetch(url('/api/v1/auth/logout'), { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=b' })).status, 415);
    assert.equal((await post('/api/v1/auth/logout', {}, cookie)).status, 200);
    assert.equal((await fetch(url('/api/v1/simulations'), { headers: { cookie } })).status, 401);
    // the same code cannot be used twice
    assert.equal((await post('/api/v1/auth/login', { password: PW, code: c })).status, 401);
    // a recovery code works instead
    assert.equal((await post('/api/v1/auth/login', { password: PW, code: 'aaaaa-bbbbb' })).status, 200);
  } finally { child.kill(); }
});

test('refuses to start: public address with nothing, or broker keys without sign-in', () => {
  const run = extra => spawnSync(process.execPath, ['src/server.js'], { env: { ...process.env, PORT: String(PORT + 1), DB: ':memory:', AUTH_PASSWORD_HASH: '', AUTH_TOTP_SECRET: '', ...extra }, encoding: 'utf8', timeout: 5000 });
  const a = run({ HOST: '0.0.0.0' }); assert.equal(a.status, 1); assert.match(a.stderr, /without sign-in/);
  const b = run({ HOST: '0.0.0.0', SITE_PASSWORD: 'shared-only', T212_DEMO_KEY: 'k', T212_DEMO_SECRET: 's' }); assert.equal(b.status, 1); assert.match(b.stderr, /broker keys/);
  const c = run({ AUTH_PASSWORD_HASH: 'x' }); assert.notEqual(c.status, 0); assert.match(c.stderr, /both/);
});

test('daily fetch: off by default, reported when on, and a malformed time stops the server', async () => {
  const noAuth = { AUTH_PASSWORD_HASH: '', AUTH_TOTP_SECRET: '' };
  let child = await up({ ...noAuth, SHADOW_AUTO: '' });
  try { assert.deepEqual((await (await fetch(url('/api/v1/shadow'))).json()).auto, { enabled: false }); } finally { child.kill(); }
  child = await up({ ...noAuth, SHADOW_AUTO: '23:59' });
  try { assert.deepEqual((await (await fetch(url('/api/v1/shadow'))).json()).auto, { enabled: true, at: '23:59', last: null }); } finally { child.kill(); }
  const bad = spawnSync(process.execPath, ['src/server.js'], { env: { ...env(noAuth), PORT: String(PORT + 2), SHADOW_AUTO: '25:00' }, encoding: 'utf8', timeout: 5000 });
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /SHADOW_AUTO/);
});

test('automatic practice orders: locked off without permission, off by default with it, a fresh code to start and none to stop', async () => {
  const noAuth = { AUTH_PASSWORD_HASH: '', AUTH_TOTP_SECRET: '' };
  let child = await up({ ...noAuth }); // no broker connected at all
  try {
    const a = await (await fetch(url('/api/v1/auto'))).json(); assert.equal(a.allowed, false); assert.match(a.reason, /no practice broker/);
    assert.equal((await post('/api/v1/auto/enable', {})).status, 403);
  } finally { child.kill(); }
  child = await up({ ...noAuth, T212_DEMO_KEY: 'k', T212_DEMO_SECRET: 's' }); // broker connected, permission not given
  try { const a = await (await fetch(url('/api/v1/auto'))).json(); assert.equal(a.allowed, false); assert.match(a.reason, /AUTOTRADE_ALLOWED/); assert.equal((await post('/api/v1/auto/enable', {})).status, 403); } finally { child.kill(); }
  child = await up({ T212_DEMO_KEY: 'k', T212_DEMO_SECRET: 's', AUTOTRADE_ALLOWED: 'yes' }); // permitted, with sign-in on
  try {
    const login = await post('/api/v1/auth/login', { password: PW, code: code() }), cookie = login.headers.get('set-cookie').split(';')[0];
    const get = async () => (await fetch(url('/api/v1/auto'), { headers: { cookie } })).json();
    const s = await get(); assert.deepEqual([s.allowed, s.enabled, s.maxOrderGbp, s.maxNewPerDay], [true, false, 250, 3]); // starts off, with the default limits
    assert.equal((await post('/api/v1/auto/enable', {}, cookie)).status, 403); // no code
    assert.equal((await post('/api/v1/auto/enable', { code: '000000' }, cookie)).status, 403); // wrong code
    assert.equal((await post('/api/v1/auto/enable', { code: 'aaaaa-bbbbb' }, cookie)).status, 200); assert.equal((await get()).enabled, true); // a fresh (recovery) code
    assert.equal((await post('/api/v1/auto/disable', {}, cookie)).status, 200); assert.equal((await get()).enabled, false); // stopping needs no code
    assert.equal((await fetch(url('/api/v1/auto'))).status, 401); // and none of this is open to the public
    const log = (await get()).log.map(l => l.kind); assert.deepEqual(log, ['DISABLED', 'ENABLED']);
  } finally { child.kill(); }
});

test('phone alerts: off by default, shown without the topic when on, a bad topic stops the server, no test without a topic', async () => {
  const noAuth = { AUTH_PASSWORD_HASH: '', AUTH_TOTP_SECRET: '' }, TOPIC = 'seai-test-topic-0123456789abcdef';
  let child = await up({ ...noAuth, ALERT_NTFY_TOPIC: '' });
  try { assert.deepEqual(await (await fetch(url('/api/v1/alerts'))).json(), { enabled: false }); assert.equal((await post('/api/v1/alerts/test', {})).status, 403); } finally { child.kill(); }
  child = await up({ ...noAuth, ALERT_NTFY_TOPIC: TOPIC }); // status only: the test button would send a real message
  try { const a = await (await fetch(url('/api/v1/alerts'))).json(); assert.deepEqual([a.enabled, a.server, a.lastSent], [true, 'ntfy.sh', null]); assert.doesNotMatch(JSON.stringify(a), new RegExp(TOPIC)); } finally { child.kill(); }
  const bad = spawnSync(process.execPath, ['src/server.js'], { env: { ...env(noAuth), PORT: String(PORT + 3), ALERT_NTFY_TOPIC: 'guessable' }, encoding: 'utf8', timeout: 5000 });
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /ALERT_NTFY_TOPIC/);
});

test('instrument check: nothing stored at first, and no check without a practice broker', async () => {
  const child = await up({ AUTH_PASSWORD_HASH: '', AUTH_TOTP_SECRET: '' });
  try {
    assert.deepEqual(await (await fetch(url('/api/v1/instruments'))).json(), { ok: false, reason: 'NOT_CHECKED' });
    assert.equal((await post('/api/v1/instruments/check', {})).status, 404);
  } finally { child.kill(); }
});

test('stop all: needs a signed in session, needs no code, and says plainly when nothing automatic is connected', async () => {
  let child = await up({}); // sign-in on, no broker
  try {
    assert.equal((await post('/api/v1/stop-all', {})).status, 401); // not open to the public
    const login = await post('/api/v1/auth/login', { password: PW, code: code() }), cookie = login.headers.get('set-cookie').split(';')[0];
    const r = await post('/api/v1/stop-all', {}, cookie); assert.equal(r.status, 200); // no second code: stopping is always allowed
    assert.deepEqual(await r.json(), { nothing: true, autoWasOn: false, halted: false, cancelled: [], failed: [] });
  } finally { child.kill(); }
  child = await up({ AUTH_PASSWORD_HASH: '', AUTH_TOTP_SECRET: '', T212_DEMO_KEY: 'k', T212_DEMO_SECRET: 's', AUTOTRADE_ALLOWED: 'yes' }); // broker connected, nothing resting: no broker call is made
  try {
    assert.equal((await post('/api/v1/auto/enable', {})).status, 200);
    const j = await (await post('/api/v1/stop-all', {})).json();
    assert.deepEqual([j.nothing, j.autoWasOn, j.halted, j.cancelled, j.failed], [false, true, true, [], []]);
    assert.equal((await (await fetch(url('/api/v1/auto'))).json()).enabled, false); assert.equal((await (await fetch(url('/api/v1/broker'))).json()).halt, 'OWNER_KILL_SWITCH');
  } finally { child.kill(); }
});

test('feed check route: empty and open only to a signed in session', async () => {
  const child = await up({});
  try {
    assert.equal((await fetch(url('/api/v1/feedcheck'))).status, 401);
    const login = await post('/api/v1/auth/login', { password: PW, code: code() }), cookie = login.headers.get('set-cookie').split(';')[0];
    const j = await (await fetch(url('/api/v1/feedcheck'), { headers: { cookie } })).json();
    assert.deepEqual([j.summary.fills, j.summary.compared, j.rows], [0, 0, []]);
  } finally { child.kill(); }
});
