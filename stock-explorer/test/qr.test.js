import test from 'node:test';
import assert from 'node:assert/strict';
import jsQR from 'jsqr';
import { otpauthUri, qrMatrix, qrRows } from '../scripts/qr.js';
import { b32enc, b32dec } from '../src/auth.js';

// Independent check: turn a grid into pixels and let a separate QR reader (jsQR) decode it.
function decode(grid, scale = 6) {
  const w = grid.length * scale, px = new Uint8ClampedArray(w * w * 4).fill(255);
  grid.forEach((row, y) => row.forEach((d, x) => { if (d) for (let i = 0; i < scale; i++) for (let j = 0; j < scale; j++) { const o = ((y * scale + i) * w + x * scale + j) * 4; px[o] = px[o + 1] = px[o + 2] = 0; } }));
  return jsQR(px, w, w)?.data;
}
const KEY = b32enc(Buffer.from('12345678901234567890'));

test('the setup link has what authenticator apps need', () => {
  const u = new URL(otpauthUri(KEY));
  assert.equal(u.protocol, 'otpauth:'); assert.equal(u.host, 'totp'); assert.equal(decodeURIComponent(u.pathname), '/Stock Explorer AI:owner');
  assert.equal(u.searchParams.get('secret'), KEY); assert.equal(u.searchParams.get('issuer'), 'Stock Explorer AI');
  assert.deepEqual([u.searchParams.get('algorithm'), u.searchParams.get('digits'), u.searchParams.get('period')], ['SHA1', '6', '30']);
  assert.deepEqual(b32dec(u.searchParams.get('secret')), Buffer.from('12345678901234567890'));
});

test('a QR reader recovers the exact setup link from the code', () => {
  const uri = otpauthUri(KEY); assert.equal(decode(qrMatrix(uri)), uri);
});

test('the terminal text renders back to the same code, and is black on white whatever the theme', () => {
  const uri = otpauthUri(KEY), rows = qrRows(uri), m = qrMatrix(uri);
  assert.ok(rows.every(r => r.startsWith('\x1b[30;107m') && r.endsWith('\x1b[0m')));
  const grid = rows.flatMap(r => { const cells = [...r.slice('\x1b[30;107m'.length, -'\x1b[0m'.length)]; return [cells.map(c => c === '█' || c === '▀'), cells.map(c => c === '█' || c === '▄')]; }).slice(0, m.length);
  assert.deepEqual(grid, m); assert.equal(decode(grid), uri);
  assert.ok(rows.length <= 30, 'fits a normal terminal window');
});
