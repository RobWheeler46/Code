// Ridge regression and rank correlation. Pure maths, no market knowledge.
// ponytail: normal equations with Gaussian elimination; fine for ~20 features, swap for a real library past ~200.
export function fit(X, y, lambda) {
  const k = X[0].length + 1, A = Array.from({ length: k }, () => new Array(k + 1).fill(0));
  X.forEach((x, n) => {
    const z = [1, ...x];
    for (let i = 0; i < k; i++) { for (let j = 0; j < k; j++) A[i][j] += z[i] * z[j]; A[i][k] += z[i] * y[n]; }
  });
  for (let i = 1; i < k; i++) A[i][i] += lambda; // intercept is not shrunk
  for (let c = 0; c < k; c++) { // elimination with partial pivoting
    let p = c; for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = c + 1; r < k; r++) { const f = A[r][c] / A[c][c]; for (let j = c; j <= k; j++) A[r][j] -= f * A[c][j]; }
  }
  const w = new Array(k).fill(0);
  for (let i = k - 1; i >= 0; i--) { let s = A[i][k]; for (let j = i + 1; j < k; j++) s -= A[i][j] * w[j]; w[i] = s / A[i][i]; }
  return w;
}
export const predict = (w, x) => x.reduce((a, v, i) => a + w[i + 1] * v, w[0]);

const ranks = a => { const o = a.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]), r = new Array(a.length); o.forEach(([, i], k) => { r[i] = k; }); return r; };
const corr = (a, b) => { const n = a.length, ma = a.reduce((s, v) => s + v, 0) / n, mb = b.reduce((s, v) => s + v, 0) / n; let c = 0, va = 0, vb = 0; for (let i = 0; i < n; i++) { c += (a[i] - ma) * (b[i] - mb); va += (a[i] - ma) ** 2; vb += (b[i] - mb) ** 2; } return va && vb ? c / Math.sqrt(va * vb) : 0; };
// Mean per day Spearman correlation between predictions and outcomes (days with fewer than 5 shares are skipped).
export function rankIC(days) {
  const ics = days.filter(d => d.p.length >= 5).map(d => corr(ranks(d.p), ranks(d.y)));
  return ics.length ? ics.reduce((a, v) => a + v, 0) / ics.length : null;
}
