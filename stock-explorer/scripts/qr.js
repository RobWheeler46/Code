// Setup-link and terminal QR code for the authenticator app. Used only by scripts/auth-setup.js, never by the server.
import qrcode from 'qrcode-generator';

// otpauth link: the format every authenticator app reads from a QR code.
export const otpauthUri = (key, { issuer = 'Stock Explorer AI', account = 'owner' } = {}) =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${key}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

// Grid of booleans (true = dark module) with a 4 module quiet zone, as the QR standard asks.
export function qrMatrix(text, quiet = 4) {
  const q = qrcode(0, 'M'); q.addData(text); q.make();
  const n = q.getModuleCount(), size = n + quiet * 2;
  return Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => x >= quiet && y >= quiet && x < n + quiet && y < n + quiet && q.isDark(y - quiet, x - quiet)));
}

// Two rows per text line using half blocks. Black on white is forced with colour codes so a dark terminal theme cannot invert the code.
export function qrRows(text) {
  const m = qrMatrix(text), rows = [], dark = (y, x) => !!m[y]?.[x];
  for (let y = 0; y < m.length; y += 2)
    rows.push('\x1b[30;107m' + m[y].map((_, x) => (dark(y, x) ? (dark(y + 1, x) ? '█' : '▀') : dark(y + 1, x) ? '▄' : ' ')).join('') + '\x1b[0m');
  return rows;
}
