// How do the automatic practice buys compare with what the paper run assumed? For every automatic buy: did it fill, and was the price paid above or below
// the paper run's own fill for the same decision (the paper run assumes a 4 basis point spread plus a little slippage). Read only; evidence, never a control.
export function report(db, s, limit = 30) {
  let rows = [];
  try { rows = db.prepare("select i.key, i.ticker, i.state, p.price, p.at from intents i left join lc_fillpx p on p.key = i.key where i.side = 'BUY' and i.key like 'auto:%' order by i.created").all(); } catch { /* nothing placed yet */ }
  const out = rows.map(r => {
    const [, date, symbol] = r.key.split(':'), o = s?.orders?.find(x => x.symbol === symbol && x.date === date && x.side === 'BUY'), f = o && s.fills?.find(x => x.order === o.id);
    const filled = r.price != null, diffPct = filled && f ? (r.price / f.px - 1) * 100 : null;
    return { date, symbol, status: filled ? 'filled' : /CANCEL|REJECT|EXPIRED/.test(r.state) ? 'not filled' : 'open', practice: r.price ?? null, paper: f?.px ?? null, diffPct };
  });
  const cmp = out.filter(x => x.diffPct != null), mean = cmp.length ? cmp.reduce((a, x) => a + x.diffPct, 0) / cmp.length : null;
  return { summary: { placed: out.length, filled: out.filter(x => x.status === 'filled').length, notFilled: out.filter(x => x.status === 'not filled').length, compared: cmp.length, meanDiffPct: mean,
    worstDiffPct: cmp.length ? cmp.reduce((w, x) => Math.abs(x.diffPct) > Math.abs(w) ? x.diffPct : w, 0) : null }, rows: out.slice(-limit).reverse() };
}
