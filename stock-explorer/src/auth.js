// Single-owner sign-in: scrypt password + time-based code (RFC 6238, SHA-1, 6 digits, 30 s) from an authenticator app,
// recovery codes, server-side sessions, lockout. Node built-ins only. Secrets come from environment variables made by
// scripts/auth-setup.js; nothing here is ever written back to disk except session ids (hashed) and used-code markers.
import { randomBytes, createHmac, createHash, scryptSync, timingSafeEqual } from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', STEP = 30000, SESSION_MS = 12 * 3600e3, FAIL_WINDOW = 15 * 60e3, IP_FAILS = 5, ALL_FAILS = 30;

export function b32enc(buf) {
  let bits = 0, v = 0, o = '';
  for (const b of buf) { v = (v << 8) | b; bits += 8; while (bits >= 5) { o += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } }
  return bits ? o + B32[(v << (5 - bits)) & 31] : o;
}
export function b32dec(s) {
  let bits = 0, v = 0; const o = [];
  for (const ch of String(s).toUpperCase().replace(/[\s=-]/g, '')) {
    const i = B32.indexOf(ch); if (i < 0) throw new Error('Not a valid base32 key.');
    v = (v << 5) | i; bits += 5; if (bits >= 8) { o.push((v >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(o);
}

export function hotp(secret, counter, digits = 6) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(msg).digest(), o = h[19] & 15;
  return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 10 ** digits).padStart(digits, '0');
}
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
const sha = s => createHash('sha256').update(s).digest('hex');

export const hashPassword = pw => { const salt = randomBytes(16); return `scrypt:${salt.toString('hex')}:${scryptSync(pw, salt, 32).toString('hex')}`; };
export function verifyPassword(pw, stored) {
  const [kind, salt, hash] = String(stored).split(':');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  return same(scryptSync(String(pw), Buffer.from(salt, 'hex'), 32).toString('hex'), hash);
}
export const normaliseRecovery = c => String(c).toLowerCase().replace(/[\s-]/g, '');
export const hashRecovery = c => sha('recovery:' + normaliseRecovery(c));

export class Auth {
  constructor({ db, passwordHash, totpSecret, recoveryHashes = [], now = Date.now }) {
    this.db = db; this.pw = passwordHash; this.key = b32dec(totpSecret); this.rec = new Set(recoveryHashes); this.now = now;
    db.exec(`create table if not exists auth_session(id text primary key, created integer not null);
      create table if not exists auth_state(name text primary key, value text);
      create table if not exists auth_recovery_used(hash text primary key);
      create table if not exists auth_fail(at integer not null, ip text not null);`);
  }

  // Returns 'totp', 'recovery' or null. A code is good once: the counter must be newer than the last one accepted.
  checkCode(code) {
    const c = String(code).replace(/\s/g, '');
    if (/^\d{6}$/.test(c)) {
      const n = Math.floor(this.now() / STEP), last = +(this.db.prepare("select value from auth_state where name='counter'").get()?.value ?? -1);
      let hit = null;
      for (const k of [n - 1, n, n + 1]) if (same(hotp(this.key, k), c) && hit == null) hit = k; // all three compared; no early exit
      if (hit == null || hit <= last) return null;
      this.db.prepare("insert into auth_state values('counter',?) on conflict(name) do update set value=excluded.value").run(String(hit));
      return 'totp';
    }
    const h = hashRecovery(c);
    if ([...this.rec].some(x => same(x, h)) && !this.db.prepare('select 1 from auth_recovery_used where hash=?').get(h)) {
      this.db.prepare('insert into auth_recovery_used values(?)').run(h); return 'recovery';
    }
    return null;
  }

  locked(ip) {
    const t = this.now() - FAIL_WINDOW;
    this.db.prepare('delete from auth_fail where at<?').run(t);
    return this.db.prepare('select count(*) n from auth_fail where ip=?').get(ip).n >= IP_FAILS || this.db.prepare('select count(*) n from auth_fail').get().n >= ALL_FAILS;
  }

  login({ password, code, ip = '?' }) {
    if (this.locked(ip)) return { ok: false, locked: true };
    const pwOk = verifyPassword(password, this.pw), kind = pwOk ? this.checkCode(code) : null; // a wrong password never spends a code
    if (!pwOk || !kind) { this.db.prepare('insert into auth_fail values(?,?)').run(this.now(), ip); return { ok: false }; }
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('delete from auth_session where created<?').run(this.now() - SESSION_MS);
    this.db.prepare('insert into auth_session values(?,?)').run(sha(token), this.now());
    return { ok: true, token, kind, maxAge: SESSION_MS / 1000 };
  }
  session(token) {
    if (!token) return false;
    const r = this.db.prepare('select created from auth_session where id=?').get(sha(String(token)));
    return !!r && this.now() - r.created < SESSION_MS;
  }
  logout(token) { if (token) this.db.prepare('delete from auth_session where id=?').run(sha(String(token))); }
  stepUp(code) { return this.checkCode(code) !== null; } // for sensitive actions: a fresh code every time
}

// Built from environment variables; null means sign-in is not configured (local development only).
export function authFromEnv(db, env = process.env) {
  const { AUTH_PASSWORD_HASH: passwordHash, AUTH_TOTP_SECRET: totpSecret, AUTH_RECOVERY_HASHES } = env;
  if (!passwordHash && !totpSecret) return null;
  if (!passwordHash || !totpSecret) throw new Error('Set both AUTH_PASSWORD_HASH and AUTH_TOTP_SECRET, or neither.');
  return new Auth({ db, passwordHash, totpSecret, recoveryHashes: (AUTH_RECOVERY_HASHES || '').split(',').filter(Boolean) });
}
