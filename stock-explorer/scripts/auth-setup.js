// Makes the sign-in secrets. Run it in YOUR terminal: node scripts/auth-setup.js
// It asks for a password (hidden), then prints: the three values to set on the server, the key to type into your
// authenticator app, and recovery codes. Nothing is written to disk. Keep the output private and do not paste it into chat.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { b32enc, hashPassword, hashRecovery, hotp, b32dec } from '../src/auth.js';
import { otpauthUri, qrRows } from './qr.js';

function ask(prompt) { // reads a line without echoing it
  return new Promise(done => {
    process.stdout.write(prompt); let s = '';
    process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
    const on = ch => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off('data', on); process.stdout.write('\n'); return done(s); }
        if (c === '\u0003') process.exit(1);
        if (c === '\u007f' || c === '\b') s = s.slice(0, -1); else s += c;
      }
    };
    process.stdin.on('data', on);
  });
}

if (process.platform === 'win32') spawnSync('cmd', ['/c', 'chcp 65001 >nul'], { stdio: 'inherit' }); // so the QR block characters display correctly
if (!process.stdin.isTTY) { console.error('Run this in an interactive terminal.'); process.exit(1); }
const a = await ask('Choose a password (at least 14 characters): '), b = await ask('Type it again: ');
if (a !== b) { console.error('The two passwords did not match.'); process.exit(1); }
if (a.length < 14) { console.error('Too short. Use at least 14 characters, a few random words is fine.'); process.exit(1); }

const key = b32enc(randomBytes(20)), words = () => randomBytes(5).toString('hex'), codes = Array.from({ length: 8 }, () => words().replace(/(.{5})(.{5})/, '$1-$2'));
const group = s => s.match(/.{1,4}/g).join(' ');
console.log(`
Set these three variables on the server (Railway: Variables). They are secrets.

AUTH_PASSWORD_HASH=${hashPassword(a)}
AUTH_TOTP_SECRET=${key}
AUTH_RECOVERY_HASHES=${codes.map(hashRecovery).join(',')}

Open your authenticator app, choose "Add account" then "Scan a QR code", and scan this:

${qrRows(otpauthUri(key)).join('\n')}

Cannot scan it (garbled blocks, or no camera)? Choose "Enter a setup key" instead and use:
  Account:  Stock Explorer AI
  Key:      ${group(key)}
  Type:     Time based (the default)

Check: the app should now show a six digit code. Right now it should be: ${hotp(b32dec(key), Math.floor(Date.now() / 30000))}
The QR code contains your secret. Clear this screen when you are done (type: cls).

Recovery codes. Each works once, instead of the six digit code. Save them somewhere safe, offline:
  ${codes.join('\n  ')}
`);
