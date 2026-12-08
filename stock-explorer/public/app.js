// Presentation only. Every figure comes from the API (FR-100); this file never recomputes money.
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const gbp = p => (p < 0 ? '-' : '') + '£' + (Math.abs(p) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pc = (x, d = 2) => (x > 0 ? '+' : '') + x.toFixed(d) + '%';
const cls = x => x > 0 ? 'pos' : x < 0 ? 'neg' : '';
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } } };

const S = { v: null, G: {}, level: store.get('level') || 'simple', sel: null, quiet: false, type: '', err: '', focus: null, busy: false };
// Four areas. Today is the front door. Lab holds everything with pretend money. Live is locked. Settings is shared.
const AREAS = [['today', 'Today'], ['lab', 'Lab'], ['live', 'Live'], ['settings', 'Settings']];
const LAB = [['paper', 'Paper run'], ['research', 'Research'], ['practice', 'Practice account'], ['simulator', 'Simulator'], ['checklist', 'Go-live checklist']];
const SIM = [['overview', 'Overview'], ['portfolio', 'Portfolio'], ['ideas', 'Ideas'], ['performance', 'Performance'], ['decisions', 'Decisions'], ['models', 'Models'], ['runs', 'Runs'], ['controls', 'Controls']];
const LEGACY = { home: 'today', portfolio: 'lab/simulator/portfolio', ideas: 'lab/simulator/ideas', performance: 'lab/simulator/performance', decisions: 'lab/simulator/decisions', models: 'lab/simulator/models',
  practice: 'lab/simulator/runs', real: 'lab/paper', safety: 'lab/practice' }; // addresses from before the restructure
function where() {
  let [area, sec, sub] = (LEGACY[location.hash.slice(1)] ?? location.hash.slice(1)).split('/');
  if (!AREAS.some(a => a[0] === area)) area = 'today';
  if (area !== 'lab') return { area, sec: null, sub: null };
  if (!LAB.some(x => x[0] === sec)) sec = 'paper';
  if (sec !== 'simulator') return { area, sec, sub: null };
  return { area, sec, sub: SIM.some(x => x[0] === sub) ? sub : 'overview' };
}
const hrefOf = w => '#' + [w.area, w.sec, w.sub].filter(Boolean).join('/');

async function api(method, url, body) {
  const get = method === 'GET', r = await fetch(url, { method, headers: get ? {} : { 'content-type': 'application/json' }, body: get ? undefined : JSON.stringify(body ?? {}) }); // with sign-in on, the server refuses a POST that does not declare JSON
  if (r.status === 401 && S.auth?.required) { location.href = '/login.html'; throw new Error('Sign in required'); }
  const j = await r.json();
  if (!r.ok) throw new Error(j.detail || j.title || 'Request failed');
  return j;
}
const help = key => { const t = S.G[key]; return `<button type="button" class="help" data-help="${key}" aria-label="What is ${esc(t?.term ?? key)}?">?</button>`; };
const how = (id, label = 'How calculated?', sym = '') => `<button type="button" class="link" data-metric="${id}" data-symbol="${sym}">${label}</button>`;
const kpi = (label, hk, val, id, c = '') => `<div class="card kpi"><div class="label">${label} ${help(hk)}</div><div class="val ${c}">${val}</div>${how(id)}</div>`;
const table = (head, rows) => `<div class="scroll"><table><thead><tr>${head.map(h => `<th${h[0] === '#' ? ' class="n"' : ''}>${esc(h.replace(/^#/, ''))}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
const tr = cells => `<tr>${cells.map(c => typeof c === 'object' ? `<td class="n">${c.n}</td>` : `<td>${c}</td>`).join('')}</tr>`;
const num = n => ({ n });
const adv = () => S.level === 'advanced';
const fcStatus = m => !m ? 'Not started.' : m.status === 'validated' ? `On. Learned from ${m.n} past examples and passed the check on later data (score ${m.valIC.toFixed(2)}, needs ${m.minIC}).`
  : m.status === 'rejected' ? `Off. It did not pass the check on later data (score ${m.valIC.toFixed(2)}, needs ${m.minIC}), so no forecast is used.`
  : `Off. Waiting for more history (${m.n} of ${m.need} examples).`;
const head = (t, sub) => `<h2>${t}</h2><p class="sub">${sub}</p>`;

function chart(nav, bench = 'benchmark') {
  if (nav.length < 2) return '<p class="notice">The chart appears after the first day has passed.</p>';
  const W = 600, H = 200, all = nav.flatMap(n => [n[1], n[2]]), lo = Math.min(...all), hi = Math.max(...all), sp = hi - lo || 1;
  const pts = i => nav.map((n, k) => `${(k / (nav.length - 1) * (W - 70) + 62).toFixed(1)},${(H - 20 - (n[i] - lo) / sp * (H - 40)).toFixed(1)}`).join(' ');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Your value as a solid line and the comparison as a dashed line, from ${esc(nav[0][0])} to ${esc(nav.at(-1)[0])}">
    <text x="4" y="24">${gbp(hi)}</text><text x="4" y="${H - 18}">${gbp(lo)}</text>
    <polyline class="l2" points="${pts(2)}"/><polyline class="l1" points="${pts(1)}"/></svg>
    <p class="sub">Solid line: your virtual value. Dashed line: comparison ${help(bench)}.</p>`;
}

// ---------- pages ----------
const PAGE = {
  home(v) {
    const next = v.state === 'COMPLETED' ? `<p>This practice run has finished. Open <a href="#lab/simulator/runs">Simulator runs</a> to start another.</p>`
      : `<p>${v.paused ? 'New buying is paused. ' : ''}Move time forward to watch the system decide.</p><div class="row">
        ${[['1', 'One day'], ['5', 'One week'], ['20', 'One month'], ['end', 'To the end']].map(([d, l]) => `<button class="b${d === '1' ? '' : ' alt'}" data-step="${d}">${l}</button>`).join('')}</div>`;
    return head('Simulator overview', 'The fictional run: its virtual money, where it is, and what to do next.') + `
      <div class="grid">${kpi('Total value', 'total_value', gbp(v.nav), 'total_value')}${kpi('Cash', 'cash', gbp(v.cash), 'cash')}
      ${kpi('In shares', 'shares_value', gbp(v.shares), 'exposure_pct')}${kpi('Profit or loss', 'pnl', gbp(v.pnl), 'sim_pnl', cls(v.pnl))}</div>
      <div class="card next" style="margin-top:12px"><h3 style="margin-top:0">Next step</h3>${next}</div>
      <p class="sub" style="margin-top:12px">Safety: new buying is <b>${v.halted ? 'off for good (large fall)' : v.estop ? 'stopped' : v.paused ? 'paused' : 'allowed'}</b>. Protective stops stay on. ${help('policy')}</p>
      ${adv() ? `<h3>Detail</h3><div class="grid">
        ${kpi('Reserved cash', 'reserved_cash', gbp(v.reserved), 'cash')}${kpi('Share of money invested', 'exposure', v.exposurePct.toFixed(2) + '%', 'exposure_pct')}
        ${kpi('Fall from the high', 'drawdown', v.dd * 100 > 0 ? '-' + (v.dd * 100).toFixed(2) + '%' : '0.00%', 'drawdown_pct')}
        ${kpi('Trading costs', 'spread', gbp(v.costs.spreadSlip + v.costs.fx + v.costs.duty), 'trading_costs')}</div>
        <h3>Latest decisions</h3>${journalTable(v.journal.filter(j => j.type !== 'NO_TRADE').slice(0, 8))}` : ''}`;
  },

  portfolio(v) {
    const rows = v.positions.map(p => tr([esc(p.name), num(p.qty), num(gbp(p.value)), `<span class="${cls(p.pnl)}">${gbp(p.pnl)}</span>`,
      ...(adv() ? [esc(p.market + ' · ' + p.sector), num(`${p.entry} ${p.ccy}`), num(`${p.last} ${p.ccy} (${p.asOf})`), num(`${p.stop} ${p.ccy}`), p.protection === 'PROTECTED' ? 'Protected' : 'NOT PROTECTED', num(p.held)] : [])]));
    const bar = (label, val, lim) => `<tr><td>${label}</td><td class="n">${(val / v.nav * 100).toFixed(1)}% of ${(lim * 100)}%</td><td style="width:40%"><div class="bar-track" role="img" aria-label="${(val / v.nav * 100).toFixed(1)} percent of the ${lim * 100} percent limit"><div class="bar-fill${val / v.nav > lim ? ' over' : ''}" style="width:${Math.min(100, val / v.nav / lim * 100)}%"></div></div></td></tr>`;
    const pend = v.orders.filter(o => o.state === 'PENDING');
    return head('My portfolio', 'What you hold now and what is waiting to be bought or sold.') +
      (v.positions.length ? table(['Company', '#Shares', '#Value', '#Profit or loss', ...(adv() ? ['Market and sector', '#Bought at', '#Latest price', '#Stop', 'Protection', '#Days held'] : [])], rows) : '<p class="notice">No shares held. Cash stays as cash until an idea passes every check.</p>') +
      (pend.length ? `<h3>Waiting for the next open</h3>${table(['Order', 'Company', '#Shares', 'Note'], pend.map(o => tr([o.side === 'BUY' ? 'Buy' : 'Sell', esc(o.symbol), num(o.qty), o.side === 'BUY' ? `Up to ${o.limit}` : esc(o.reason.replaceAll('_', ' ').toLowerCase())])))}` : '') +
      (adv() ? `<h3>Spread of money against the limits ${help('exposure')}</h3><div class="scroll"><table><tbody>
        ${bar('Invested', v.shares, v.policy.grossMax)}${bar('UK shares', v.exposure.UK, v.policy.countryMax)}${bar('US shares', v.exposure.US, v.policy.countryMax)}
        ${Object.entries(v.exposure.sectors).map(([s, x]) => bar(esc(s), x, v.policy.sectorMax)).join('')}</tbody></table></div>` : '');
  },

  ideas(v) {
    const r = v.ranking;
    if (!r) return head('Stock ideas', 'Ranked each day after the market closes.') + '<p class="notice">Move time forward once to see the first ranking.</p>';
    const L = { momentum_trend: 'Momentum and trend', quality_growth: 'Quality and growth', value_reversion: 'Value and bounce back', technical_breakout: 'Chart breakout', predictive: 'Learned forecast' };
    const best = x => { const e = Object.entries(x.models).filter(m => m[1] != null && m[0] !== 'predictive').sort((a, b) => b[1] - a[1])[0]; return e ? L[e[0]] : ''; };
    const rows = r.rows.map((x, i) => tr([num(x.eligible ? i + 1 : '-'), `<button class="link" data-sel="${x.symbol}">${esc(x.name)}</button>`, esc(x.market),
      num(x.score ?? 'n/a'), x.held ? 'Held' : x.eligible ? 'Eligible' : 'Not eligible: ' + esc(x.why.join(', ').replaceAll('_', ' ').toLowerCase()),
      ...(adv() ? [...Object.keys(L).map(k => num(x.models[k] == null ? (k === 'predictive' ? 'off' : 'n/a') : x.models[k].toFixed(0))), num(x.pred == null ? 'n/a' : pc(x.pred * 100))] : [esc(best(x))])]));
    const sel = r.rows.find(x => x.symbol === S.sel && x.eligible);
    return head('Stock ideas', `Ranked on ${esc(r.date)}. Market mood: <b>${r.regime === 'risk_on' ? 'risk on' : 'risk off'}</b> ${help('regime')}`) +
      `<p class="notice">A score is a rank among today's eligible shares ${help('rank_not_probability')}, not a chance of profit. ${how('profit_probability', 'Why no probability?')}<br>Learned forecast ${help('model_predictive')}: ${esc(fcStatus(v.model))}</p>` +
      table(['#Rank', 'Company', 'Market', '#Score', 'Status', ...(adv() ? [...Object.values(L).map(l => '#' + l), '#Forecast gain'] : ['Strongest on'])], rows) +
      (sel ? `<h3>${esc(sel.name)}: score ${sel.score} ${how('ensemble_score', 'Score: how calculated?', sel.symbol)} ${adv() ? how('forecast_return', 'Forecast: how calculated?', sel.symbol) : ''}</h3>${adv() ? table(['Signal', '#Rank 0 to 100'], Object.entries(sel.pct).map(([k, p]) => tr([esc(k.replaceAll('_', ' ')), num(p == null ? 'n/a' : p.toFixed(0))]))) : '<p class="sub">Choose Advanced to see all twenty signals.</p>'}`
        : '<p class="sub">Choose a company name for its score breakdown.</p>');
  },

  performance(v) {
    const closedTbl = v.closed.length ? table(['Company', '#Held (days)', '#Profit or loss', 'Why sold'], v.closed.map(c => tr([esc(c.symbol), num(c.exitDay - c.entryDay), `<span class="${cls(c.pnl)}">${gbp(c.pnl)}</span>`, esc(c.reason.replaceAll('_', ' ').toLowerCase())]))) : '<p class="sub">No finished trades yet.</p>';
    return head('Performance', 'Hypothetical results on fictional prices. Never a record of real trading.') + `
      <div class="grid">${kpi('Profit or loss', 'pnl', gbp(v.pnl), 'sim_pnl', cls(v.pnl))}
      <div class="card kpi"><div class="label">Return ${help('pnl')}</div><div class="val ${cls(v.pnlPct)}">${pc(v.pnlPct)}</div><div class="sub">Comparison ${pc(v.benchPct)} ${help('benchmark')}</div></div>
      ${kpi('Fall from the high', 'drawdown', '-' + (v.dd * 100).toFixed(2) + '%', 'drawdown_pct')}${kpi('Trading costs', 'spread', gbp(v.costs.spreadSlip + v.costs.fx + v.costs.duty), 'trading_costs')}</div>
      <h3>Value over time</h3>${chart(v.navSeries)}` +
      (adv() ? `<h3>Where the costs went</h3>${table(['Cost', '#Amount'], [tr(['Spread and slippage ' + help('slippage'), num(gbp(v.costs.spreadSlip))]), tr(['Currency fees ' + help('fx_fee'), num(gbp(v.costs.fx))]), tr(['Stamp duty ' + help('sdrt'), num(gbp(v.costs.duty))])])}<h3>Finished trades</h3>${closedTbl}` : '');
  },

  decisions(v) {
    const list = v.journal.filter(j => (S.quiet || j.type !== 'NO_TRADE') && (!S.type || j.type === S.type));
    return head('Decisions', 'Why the system traded, or chose not to.') + `<div class="row">
      <label><input type="checkbox" data-quiet ${S.quiet ? 'checked' : ''}> Show quiet days</label>
      ${adv() ? `<label>Type <select data-type><option value="">All</option>${['BUY', 'SKIP', 'EXIT', 'FILL', 'ORDER', 'INCIDENT', 'CONTROL'].map(t => `<option ${S.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>` : ''}</div>` +
      (list.length ? journalTable(list.slice(0, 150)) : '<p class="notice">Nothing yet. Move time forward from the Simulator overview.</p>');
  },

  models(v) {
    const r = v.ranking, w = r?.weights, W = { risk_on: { momentum_trend: .35, quality_growth: .15, value_reversion: .10, technical_breakout: .25, predictive: .15 }, risk_off: { momentum_trend: .15, quality_growth: .30, value_reversion: .30, technical_breakout: .10, predictive: .15 } };
    const M = [['momentum_trend', 'Momentum and trend', help('model_momentum'), 'Six signals on steady rises'], ['quality_growth', 'Quality and growth', help('model_quality'), 'Four signals on company strength'],
      ['value_reversion', 'Value and bounce back', help('model_value'), 'Three value signals and recent falls'], ['technical_breakout', 'Chart breakout', help('model_technical'), 'Four chart signals'],
      ['predictive', 'Learned forecast', help('model_predictive'), v.model?.status === 'validated' ? 'Ridge model on all 20 signals' : 'Switched off until it passes its check']];
    return head('AI models', 'Five methods score each share. Their weights change with the market mood.') +
      `<p class="sub">${r ? `Today: <b>${r.regime === 'risk_on' ? 'risk on' : 'risk off'}</b> ${help('regime')}` : 'Weights appear after the first day.'} ${help('weights')}</p>` +
      table(['Method', ...(adv() ? ['Uses', '#Risk on', '#Risk off'] : []), '#Weight now'], M.map(([k, l, h, u]) => tr([esc(l) + ' ' + h, ...(adv() ? [u, num(W.risk_on[k]), num(W.risk_off[k])] : []), num(w ? w[k] : '-')]))) +
      `<p class="notice">Learned forecast: ${esc(fcStatus(v.model))} ${help('validation')} When it is off its weight is shared among the other methods and no forecast is shown. ${help('not_reproducible')}</p>` +
      (adv() ? `<p class="sub">Three more signals (price swings, worst fall, trading cost) describe risk and are shown with each stock but do not change its score.</p>` : '');
  },

  practice(v) {
    const runs = S.runs || [];
    return head('Simulator runs', 'Create fictional runs with virtual money. Nothing here can place a real order.') + `
      <form id="new" class="card"><label for="cap">Starting balance (£) ${help('cash')}</label><div class="row">
        ${[1000, 3000, 5000].map(c => `<button type="button" class="b alt" data-cap="${c}">£${c.toLocaleString('en-GB')}</button>`).join('')}<input id="cap" name="capital" type="number" min="500" max="100000" step="1" value="3000" inputmode="numeric"></div>
        <label for="seed">Seed ${help('seed')}</label><input id="seed" name="seed" type="number" min="1" max="999999" value="1">
        <label for="mode">Run type ${help('mode')}</label><select id="mode" name="mode"><option>Synthetic demo</option><option disabled>Historical replay (not built yet)</option><option disabled>Shadow forward (not built yet)</option><option disabled>Broker demo (not built yet)</option></select>
        <label for="sc">Stress test ${help('scenario')}</label><select id="sc" name="sc"><option value="">None</option><option value="gap_down">Sudden market fall</option><option value="fx_shock">Pound strengthens</option><option value="spread_mult">Wider trading spreads</option></select>
        <div class="row"><label for="size" style="margin:0">Size</label><input id="size" name="size" type="number" step="0.01" value="0.15"><label for="at" style="margin:0">On day</label><input id="at" name="at" type="number" min="5" max="240" value="60"></div>
        <label for="edge">Smallest forecast gain after costs, percent ${help('min_edge')}</label><input id="edge" name="edge" type="number" step="0.1" min="-5" max="10" value="0"><p class="sub">Only applies while the learned forecast is on. The design suggests 1.5, which is untested.</p>
        <p class="sub">Size: for a fall or pound move use 0.15 for 15 percent. For spreads use 5 for five times wider.</p>
        <div class="row" style="margin-top:12px"><button class="b" type="submit" data-act="create">Start new run</button><button class="b alt" type="submit" data-act="fork">Fork the open run with these settings ${help('fork')}</button></div>
        <p class="err" role="alert">${esc(S.err)}</p></form>
      <h3>Your runs</h3>${table(['Run', '#Start', 'Seed', 'Stress test', 'State', '#Profit or loss', ''], runs.map(r => tr([`<code>${r.id}</code>${r.id === v.id ? ' (open)' : ''}`, num(gbp(r.cfg.capital * 100)), num(r.cfg.seed), esc(r.cfg.scenario?.type?.replaceAll('_', ' ') || 'none'), esc(r.state.toLowerCase()), num(`<span class="${cls(r.pnl)}">${gbp(r.pnl)}</span>`), `<button class="link" data-open="${r.id}">Open</button> <a href="/api/v1/simulations/${r.id}/export" download>Export</a>`])))}
      <p class="sub">Run fingerprint ${help('run_hash')}: <code>${v.runHash}</code></p>` +
      (adv() ? `<h3>Cash ledger (latest)</h3>${table(['Day', 'Type', '#Amount', '#Balance', 'Note'], v.ledger.map(e => tr([esc(e.day), esc(e.kind), num(gbp(e.pence)), num(gbp(e.balance)), esc(e.note)])))}
        <h3>Orders (latest)</h3>${table(['Day', 'Company', 'Side', 'Type', '#Shares', 'State', 'Note'], v.orders.map(o => tr([esc(o.date), esc(o.symbol), o.side, o.type, num(o.qty), esc(o.state.toLowerCase()), esc(o.note || o.reason || '')])))}` : '');
  },

  controls(v) {
    const p = v.policy, pos = v.positions, big = Math.max(0, ...pos.map(x => x.value)), sec = Math.max(0, ...Object.values(v.exposure.sectors));
    const rows = [['Money invested at most', 'exposure', pc(p.grossMax * 100, 0).slice(1), v.exposurePct.toFixed(1) + '%'], ['Any single share at most', 'exposure', '12%', (big / v.nav * 100).toFixed(1) + '%'],
      ['Risk on each new buy at most', 'stop', '0.5% of value', 'sized for every buy'], ['Open shares at most', 'policy', String(p.maxPositions), String(pos.length)], ['New buys in a day at most', 'policy', String(p.maxNewPerDay), 'checked every day'],
      ['UK shares at most', 'exposure', '40%', (v.exposure.UK / v.nav * 100).toFixed(1) + '%'], ['US shares at most', 'exposure', '40%', (v.exposure.US / v.nav * 100).toFixed(1) + '%'], ['One sector at most', 'exposure', '25%', (sec / v.nav * 100).toFixed(1) + '%'],
      ['One day fall that stops buying', 'daily_loss', '1.5%', 'checked every day'], ['Fall from the high that stops buying for good', 'drawdown', '7%', (v.dd * 100).toFixed(2) + '%'],
      ['Smallest order', 'policy', '£50', 'checked every buy'], ['Borrowing and short selling', 'policy', 'Off', 'cannot be changed']];
    const stateTxt = v.halted ? 'Off for good after a large fall.' : v.estop ? 'The simulator is stopped.' : v.paused ? 'The simulator is paused.' : 'New buying is allowed in the simulator.';
    return head('Simulator controls', 'Pause or stop the fictional run, and the fixed limits it follows. Nothing here touches the practice account.') + `
      <div class="card"><p><b>${stateTxt}</b> Sells and protective stops always keep working in the simulator.</p><div class="row">
        <button class="b alt" data-ctl="pause" ${v.paused ? 'disabled' : ''}>Pause the simulator ${help('paused')}</button>
        <button class="b alt" data-ctl="resume" ${v.paused || v.estop ? '' : 'disabled'}>Resume the simulator</button>
        <button class="b alt" data-ctl="emergency-stop" ${v.estop ? 'disabled' : ''}>${S.confirmStop ? 'Press again to confirm' : 'Stop the simulator'} ${help('emergency')}</button></div></div>
      <h3>Fixed limits ${help('policy')}</h3>${table(['Limit', '#Allowed', '#Now'], rows.map(r => tr([esc(r[0]) + ' ' + help(r[1]), num(r[2]), num(r[3])])))}` +
      (adv() ? `<p class="sub">Policy version ${p.version}, fingerprint <code>${p.hash}</code>. Tightening is allowed, loosening is not.</p>
        <h3>Readiness checks</h3>${table(['Check', 'Result'], v.checks.map(c => tr([esc(c.name), c.pass ? 'Pass' : '<b class="err">FAIL</b>'])))}
        <h3>Safety events ${help('incident')}</h3>${v.incidents.length ? journalTable(v.incidents) : '<p class="sub">None so far.</p>'}` : '');
  },
};

// Practice broker status. Read and repair only: the page has no button that places a new buy.
function brokerCard() {
  const b = S.br;
  if (!b) return '';
  const head3 = '<h3>Practice broker (Trading 212 demo)</h3>';
  if (!b.configured) return head3 + '<p class="sub">Not connected. Set the demo key and secret on the server to turn this on.</p>';
  return head3 + `<p class="sub"><b>${(b.certified ?? []).length}</b> ${(b.certified ?? []).length === 1 ? 'share is' : 'shares are'} certified for practice trading${(b.certified ?? []).length ? `: ${esc([...b.certified].sort().join(', '))}` : ''}.</p>` + instrumentsNote() +
    (adv() ? table(['Order', 'Company', 'Side', 'Type', '#Shares', '#Price', 'State'], b.recent.map(o => tr([`<code>${esc(o.key)}</code>`, esc(o.ticker), o.side, o.type, num(o.qty), num(o.price), esc(o.state.toLowerCase() + (o.note ? ` (${o.note.toLowerCase()})` : ''))]))) : '') + autoCard();
}

// Do the shares exist at Trading 212 under the ticker we assume? Read only; one request to the practice broker.
function instrumentsNote() {
  const i = S.ins, msg = S.insMsg ? `<p class="${S.insMsg.startsWith('Not') ? 'err' : 'sub'}" role="status">${esc(S.insMsg)}</p>` : '';
  const btn = `<div class="row"><button class="b alt" data-in="check">${i?.ok ? 'Check the shares again' : 'Check the shares exist at the broker'}</button></div>`;
  if (!i?.ok) return `<p class="sub">Share check: not done yet. It asks the practice broker for its instrument list, once, and places nothing.</p>${msg}${btn}`;
  return `<p class="${i.problems.some(p => !p.ok) ? 'err' : 'sub'}">Share check ${esc(i.checked.slice(0, 16).replace('T', ' '))}: ${i.good} of ${i.total} shares found as US stocks quoted in dollars.${i.problems.length ? ` Problems: ${i.problems.map(p => `${esc(p.symbol)} (${esc(p.issues.join(', ').replaceAll('_', ' ').toLowerCase())})`).join('; ')}.` : ''}</p>${msg}${btn}`;
}

// The one stop for everything automatic lives in the header of every page; this note explains it where the controls are.
function stopAllNote() {
  const halt = S.br?.halt === 'OWNER_KILL_SWITCH';
  return `<div class="card"><p>${halt ? '<b>Trading is stopped by you.</b> New buying is blocked everywhere and automatic orders are off.' : 'The red <b>Stop all trading</b> button at the top of every page stops everything automatic.'} ${help('stop_all')}</p>
    <p class="sub">${halt ? 'To resume: press Resume after checks below (a fresh code is needed), then start automatic orders again. Protective stops were never touched.' : 'It switches automatic orders off, blocks every new buy, and cancels buy orders still waiting. Protective stops stay in place.'}</p></div>`;
}

// Phone alerts. The message never contains keys, balances or account details.
function alertsCard() {
  const a = S.al; if (!a) return '';
  return '<h3>Phone alerts</h3>' + (a.enabled ? `<div class="card"><p><b>On</b> through ${esc(a.server)}. You are told about halts, unknown orders, a position without a stop, a failed daily fetch, and each practice order, fill and stop.${a.lastSent ? ` Last sent ${esc(a.lastSent.slice(0, 16).replace('T', ' '))}.` : ''}</p>
    ${S.alMsg ? `<p class="${S.alMsg.startsWith('Sent') ? 'sub' : 'err'}" role="status">${esc(S.alMsg)}</p>` : ''}<div class="row"><button class="b alt" data-al="test">Send a test alert</button></div></div>`
    : '<p class="sub">Off. Set a long random topic on the server and subscribe to it in the free ntfy phone app to switch it on.</p>');
}

// Automatic practice orders (Trading 212 practice account only). Starting needs a fresh code when sign-in is on; stopping never does.
function autoCard() {
  const u = S.au, title = '<h3>Automatic practice orders</h3>', err = S.err ? `<p class="err" role="alert">${esc(S.err)}</p>` : '';
  if (!u) return '';
  if (!u.allowed) return title + `<p class="sub">Switched off at the server: ${esc(u.reason)}.</p>`;
  const rows = u.compare.length ? table(['Share', '#Paper portfolio', '#Practice account'], u.compare.map(r => tr([esc(r.symbol), num(r.paper), num(`<span class="${r.paper === r.practice ? '' : 'err'}">${r.practice}</span>`)]))) + '<p class="sub">They can differ: the practice account fills at real prices and runs its own stops.</p>' : '';
  return title + `<div class="card"><p>${u.enabled ? '<b>On.</b> Each weekday just before the US market opens it places the practice buys decided the evening before, then keeps stops and checks in place.' : '<b>Off.</b> Nothing is placed automatically. Stops and checks on anything already held still run.'}</p>
    <p class="sub">Largest order £${u.maxOrderGbp}, at most ${u.maxNewPerDay} new orders a day. Only shares listed as certified on the server are traded. Practice money only.</p>${u.halt ? `<p class="err">Trading is stopped: ${esc(u.halt.replaceAll('_', ' ').toLowerCase())}.</p>` : ''}${err}</div>` + rows +
    (adv() && u.log.length ? '<h4>Recent activity</h4>' + table(['Time', 'What', 'Detail'], u.log.map(l => tr([esc(l.at.slice(0, 16).replace('T', ' ')), esc(l.kind.toLowerCase().replaceAll('_', ' ')), esc((l.key ? l.key + ' ' : '') + l.detail)]))) : '');
}

// Real prices, paper money, no orders. Every figure comes from /api/v1/shadow; money arrives in pence, share prices in dollars.
const usd = x => '$' + Number(x).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// A share's price in its own units: London shares (VOD.L) are quoted in pence, US ones in dollars.
const px = (x, sym) => String(sym).endsWith('.L') ? Number(x).toLocaleString('en-GB', { maximumFractionDigits: 2 }) + 'p' : usd(x);
const MOOD = { risk_on: 'Rising market: the broad trend is up, so the engine asks for a lower score.', risk_off: 'Weak market: the broad trend is down, so the engine asks for a higher score.' };
function autoNote(sh) {
  const a = sh?.auto;
  if (!a?.enabled) return '<p class="sub">The daily fetch is off. Press the button each morning, or switch it on at the server.</p>';
  const l = a.last, ran = !l ? 'It has not run yet.' : l.ok ? `Last run ${l.day}: fine${l.steps ? `, added ${l.steps} new session${l.steps > 1 ? 's' : ''}` : ', already up to date'}.` : `Last run ${l.day} FAILED: ${esc(l.detail)}. It tries again, up to three times a day.`;
  return `<p class="${l && !l.ok ? 'err' : 'sub'}" role="status">Daily fetch at ${esc(a.at)} UTC. ${ran}</p>`;
}
const resetRow = () => `<div class="row">${S.auth?.required ? '<input id="shcode" inputmode="numeric" autocomplete="one-time-code" size="10" placeholder="Fresh code" aria-label="Fresh code from your authenticator app">' : ''}<button class="b danger" data-sh="reset">${S.confirmReset ? 'Press again to delete everything' : 'Delete stored prices and start again'}</button></div>`;
// The pretend portfolio against simply holding every share equally. All figures come from the server.
function compareSection(sh) {
  const c = sh.compare, title = `<h3>Against holding everything equally ${help('benchmark_real')}</h3>`;
  if (!c) return title + '<p class="sub">Appears after the first full session has passed.</p>';
  const early = c.days < 20 ? `<p class="notice">Only ${c.days} session${c.days === 1 ? '' : 's'} so far, which says very little. Judge it over months, not days.</p>` : '';
  return title + chart(sh.navSeries, 'benchmark_real') + table(['', '#Pretend portfolio', `#Hold all ${sh.accounts?.of ?? ''} equally`],
    [tr([`Change since ${esc(c.since)} (${c.days} session${c.days === 1 ? '' : 's'})`, num(pc(c.paperPct)), num(pc(c.benchPct))]), tr(['Difference', num(`<b>${pc(c.diffPct)}</b>`), num('')]),
     tr(['Worst fall from a high', num(pc(-c.paperWorstFallPct)), num(pc(-c.benchWorstFallPct))]), tr(['Average share of the portfolio in shares', num(c.avgInvestedPct.toFixed(0) + '%'), num('100%')])]) + early +
    '<p class="sub">The comparison has no trading costs and ignores the pretend portfolio rules, so it is a yardstick, not a rival. The pretend portfolio holds cash when nothing qualifies, which is why it normally trails in a rising market.</p>' +
    `<p class="sub">Dividends from US shares count in both columns, after the 15 percent US tax a UK holder pays. The pretend portfolio has received ${gbp(sh.dividends ?? 0)} so far. London dividends are not counted yet.</p>`;
}
const accountsNote = a => a?.have > 0 ? `Company accounts data is on for ${a.have} of ${a.of} shares (newest filing ${a.newest}), so the quality and value ideas count. ${help('accounts_data')}`
  : `Company accounts data is off${a?.configured ? '' : ' (the server has no contact set for the filings database)'}, so scores use price trend and chart signals only. ${help('chart_only')}`;
// Automatic practice buys against the paper run's own fills for the same decisions.
function execSection() {
  const e = S.ex, title = '<h3>Do practice fills match the paper run?</h3>';
  if (!e) return title + '<p class="sub">Not loaded yet.</p>';
  const s = e.summary;
  if (!s.placed) return title + '<p class="sub">No automatic practice buys yet. Once the practice account buys what the paper run decided, each fill price is compared here with the price the paper run assumed.</p>';
  const line = `${s.filled} of ${s.placed} automatic buy${s.placed === 1 ? '' : 's'} filled${s.notFilled ? `, ${s.notFilled} did not` : ''}. ${s.compared ? `Across ${s.compared} compared, practice paid on average ${pc(s.meanDiffPct)} against the paper run's price (worst ${pc(s.worstDiffPct)}). The paper run assumes a small spread, so a gap near zero means its costs are about right.` : 'None can be compared with a paper fill yet.'}`;
  return title + `<p class="sub">${esc(line)}</p>` + (adv() ? table(['Decided', 'Share', 'Result', '#Practice price', '#Paper price', '#Gap'], e.rows.map(r => tr([esc(r.date), esc(r.symbol), esc(r.status), num(r.practice == null ? '-' : usd(r.practice)), num(r.paper == null ? '-' : usd(r.paper)), num(r.diffPct == null ? '-' : pc(r.diffPct))]))) : '');
}
// Practice fills against the price feed: the free way to learn whether the feed can be trusted where it matters.
function feedSection() {
  const f = S.fc, title = `<h3>Does the price feed agree with real fills? ${help('feed_check')}</h3>`;
  if (!f) return title + '<p class="sub">Not loaded yet.</p>';
  const s = f.summary;
  if (!s.fills) return title + "<p class=\"sub\">No practice fills yet. When the practice account fills an order, its price is compared here with the feed's prices for that day.</p>";
  const line = `${s.compared} of ${s.fills} fill${s.fills === 1 ? '' : 's'} compared${s.pending ? `, ${s.pending} waiting for the feed's data (it arrives the next morning)` : ''}. ${s.outOfRange} outside the feed's range for the day.${s.atOpenCount ? ` ${s.atOpenCount} filled at the open, average gap ${s.meanAbsOpenDiffPct.toFixed(2)} percent, worst ${pc(s.worstOpenDiffPct)}.` : ''}`;
  return title + `<p class="${s.outOfRange ? 'err' : 'sub'}">${esc(line)}</p>` + (adv() ? table(['Date', 'Share', 'Side', '#Fill price', '#Feed open', '#Feed low', '#Feed high', '#Gap at open', 'Result'],
    f.rows.map(r => tr([esc(r.date), esc(r.symbol), r.side, num(usd(r.price)), num(r.bar ? usd(r.bar.o) : '-'), num(r.bar ? usd(r.bar.l) : '-'), num(r.bar ? usd(r.bar.h) : '-'), num(r.openDiffPct == null ? '-' : pc(r.openDiffPct)),
      r.status === 'pending' ? 'Waiting for the feed' : r.inRange ? 'Inside the range' : '<b class="err">OUTSIDE the range</b>']))) : '');
}
// The licensed second feed against Yahoo. Comparison only: nothing decides from it yet.
function twoFeedsSection() {
  const f = S.ff, title = `<h3>${f ? `${esc(f.firstName)} (decides prices) against ${esc(f.secondName)}` : 'Second price feed against the main one'} ${help('second_feed')}</h3>`, btn = adv() ? '<div class="row"><button class="b alt" data-sh="feeds">Recalculate now</button></div>' : '';
  if (!f) return title + '<p class="sub">Loading the latest result.</p>' + btn;
  if (!f.keySet && !f.covered && f.secondName === 'EODHD') return title + '<p class="sub">The server has no EODHD key set, so there is nothing to compare yet. Set EODHD_API_KEY on the server, then fetch the latest prices.</p>' + btn;
  const line = `${f.covered} of ${f.shares} shares in the second feed; ${f.days} shared days compared. Average gap in the close ${f.meanClosePct == null ? '-' : f.meanClosePct.toFixed(3)} percent, typical day ${f.medianClosePct == null ? '-' : f.medianClosePct.toFixed(3)} ${f.meanAdjustedClosePct == null ? '' : `(adjusted for dividends: ${f.meanAdjustedClosePct.toFixed(3)})`}. ${f.bigGaps} close${f.bigGaps === 1 ? '' : 's'} more than ${f.disagreePct} percent apart. Opens: average gap ${f.meanOpenPct == null ? '-' : f.meanOpenPct.toFixed(3)}, ${f.bigOpenGaps} over the limit. Highs ${f.meanHighPct == null ? '-' : f.meanHighPct.toFixed(3)}, lows ${f.meanLowPct == null ? '-' : f.meanLowPct.toFixed(3)}. Days missing at ${f.secondName}: ${f.missingAtSecond}; at ${f.firstName}: ${f.missingAtFirst}.`;
  const worst = f.worst?.length ? `<p class="sub">Largest gaps: ${esc(f.worst.slice(0, 6).map(w => `${w.symbol} ${w.date} ${pc(w.diffPct)}`).join('; '))}.</p>` : '';
  return title + `<p class="${f.bigGaps || f.bigOpenGaps ? 'err' : 'sub'}">${esc(line)}</p>` + worst + btn + (adv() ? table(['Share', '#Days', '#Average gap', '#Gaps over limit', '#Missing at second', '#Missing at main', 'Note'],
    f.rows.map(r => tr([esc(r.symbol), num(r.days), num(r.meanClosePct == null ? '-' : r.meanClosePct.toFixed(3) + '%'), num(r.bigGaps ?? '-'), num(r.missingAtSecond ?? '-'), num(r.missingAtFirst ?? '-'), esc(r.issue ?? '')]))) : '');
}
function realPage(sh, part = 'paper') {
  const msg = S.shMsg ? `<p class="${S.shMsg.startsWith('Refused') ? 'err' : 'sub'}" role="status">${esc(S.shMsg)}</p>` : '';
  const upd = label => `<div class="row"><button class="b" data-sh="update">${label}</button></div>${msg}${autoNote(sh)}`;
  if (sh?.stale) return head('Real prices', 'The list of shares has changed.') + `<div class="card"><p>The stored run was started with a different list of shares or a shorter price history, so it cannot be continued without mixing two different tests. Delete it to start again on the new list. Nothing else is affected.</p>${resetRow()}${msg}</div>`;
  if (!sh?.exists) return head('Real prices', 'The same decision engine on real market prices, with pretend money. Nothing is ever sent to a broker.') +
    `<div class="card"><p>This fetches about five years of daily prices for ${(sh?.universe || []).length} large US and London shares from ${sh?.source ? esc(sh.source) : 'a public source'}, checks every price, and then makes today's decisions on paper. It starts from the latest day, so there are no made up past trades. ${help('real_prices')}</p>
    <p class="sub">Shares: ${esc((sh?.universe || []).join(', '))}.</p>${upd('Fetch real prices and start')}</div>`;
  const a = adv(), ideas = sh.ranking.rows, show = a ? ideas : ideas.slice(0, 8), up = sh.pnl >= 0;
  const stat = r => r.held ? 'Held' : !r.eligible ? r.why.join(', ').replaceAll('_', ' ').toLowerCase() : sh.waiting.some(w => w.symbol === r.symbol) ? 'Queued to buy' : 'Not chosen';
  const card = (l, v, c = '') => `<div class="card kpi"><div class="label">${l}</div><div class="val ${c}">${v}</div></div>`;
  const provenance = `<h3>Where the prices came from</h3>${table(['Symbol', 'Latest session', 'Fetched', 'Fingerprint'], sh.provenance.map(p => tr([esc(p.symbol), esc(p.asof), esc(p.fetched.slice(0, 16).replace('T', ' ')), `<code>${p.sha}</code>`])))}
      <p class="sub">Prices: ${esc(sh.source)}. Accounts: ${esc(sh.accounts.source)}, fetched ${esc((sh.accounts.fetched || 'never').slice(0, 10))}. ${sh.sessions} sessions from ${sh.firstDate}. Assumed spread 4 basis points, not measured. Fixed history: if a stored price is later revised, the run stops instead of changing past decisions.</p>`;
  if (part === 'research') return head('Research', 'Does the scoring predict anything, where the data came from, and the reset.') +
    `<p class="notice">${esc(MOOD[sh.regime] || '')} ${accountsNote(sh.accounts)}<br>Learned forecast ${help('model_predictive')}: ${esc(fcStatus(sh.model))}</p>` + researchSummary(sh) + `<details${a ? ' open' : ''}><summary><b>The detail behind these</b></summary>` + signalSection(a) + councilSection(a) + leftOutSection(a, sh) + longSection(a) + twoFeedsSection() + feedSection() + '</details>' +
    (a ? `${provenance}<h3>Readiness checks</h3>${table(['Check', 'Result'], sh.checks.map(c => tr([esc(c.name), c.pass ? 'Pass' : '<b class="err">FAIL</b>'])))}<h3>Start again</h3>${resetRow()}`
      : '<p class="sub">Choose Advanced to see the data sources, the readiness checks and the reset.</p>');
  return head('Paper run', `Latest finished session ${sh.asOf}. Real prices, pretend money, no orders. ${help('real_prices')}`) + upd('Fetch the latest prices') +
    `<div class="grid">${card('Pretend portfolio value', gbp(sh.nav))}${card('Cash', gbp(sh.cash))}${card('In shares', gbp(sh.shares))}${card('Profit or loss', `${gbp(sh.pnl)} (${pc(sh.pnlPct)})`, cls(sh.pnl))}</div>
    ${compareSection(sh)}
    <p class="notice">${esc(MOOD[sh.regime] || '')} ${accountsNote(sh.accounts)}</p>
    <h3>Queued for the next open</h3>${sh.waiting.length ? table(['Company', '#Shares', '#Highest price', '#Protective stop', 'Decided'], sh.waiting.map(w => tr([esc(w.symbol), num(w.qty), num(px(w.limit, w.symbol)), num(px(w.stop, w.symbol)), esc(w.decided)]))) : '<p class="sub">Nothing is queued. Cash stays as cash.</p>'}
    <h3>Today's ranked ideas</h3>${table(['Company', ...(a ? ['Sector'] : []), '#Price', '#Score', 'Status', ...(a ? ['#Trend', '#Chart'] : [])], show.map(r => tr([esc(r.name), ...(a ? [esc(r.sector)] : []), num(px(r.price, r.symbol)), num(r.score ?? '-'), esc(stat(r)),
      ...(a ? [num(r.models.momentum_trend == null ? '-' : Math.round(r.models.momentum_trend)), num(r.models.technical_breakout == null ? '-' : Math.round(r.models.technical_breakout))] : [])])))}
    <h3>Pretend holdings</h3>${sh.positions.length ? table(['Company', '#Shares', '#Paid', '#Latest', '#Value', '#Profit or loss', '#Stop', 'Protection'], sh.positions.map(p => tr([esc(p.name), num(p.qty), num(px(p.entry, p.symbol)), num(px(p.last, p.symbol)), num(gbp(p.value)), num(`<span class="${cls(p.pnl)}">${gbp(p.pnl)}</span>`), num(px(p.stop, p.symbol)), p.protection === 'PROTECTED' ? 'Protected' : 'NOT PROTECTED']))) : '<p class="sub">No pretend holdings yet.</p>'}
    <h3>What the engine decided</h3>${journalTable(sh.journal.slice(0, a ? 120 : 15))}` +
    (a ? `<h3>Pretend orders ${help('paper_fill')}</h3>${table(['Decided', 'Company', 'Side', 'Type', '#Shares', 'State', 'Note'], sh.orders.map(o => tr([esc(o.date), esc(o.symbol), o.side, o.type, num(o.qty), esc(o.state.toLowerCase()), esc(o.note || o.reason || '')])))}` : '');
}

const ACT = { BUY: 'Buy', AVOID: 'Avoid', NEUTRAL: 'No view', ABSTAIN: 'Abstains', DO_NOT_TRADE: 'Do not trade', RESEARCH_BUY: 'Research buy', RESEARCH_BUY_UNVERIFIED: 'Research buy, not fully checked' };
const WHY = { NO_MODEL_WITH_EVIDENCE: 'no model has shown it ranks better than chance', CAP_INFEASIBLE: 'too few models have evidence to respect the 30 percent cap', LEAN_BELOW_BUY_LINE: 'the weighted view is below the buy line',
  ALL_WEIGHTED_MODELS_ABSTAINED: 'every model with a vote abstained', VETO_STRESS: 'the market stress gate is closed', VETO_EVENTS: 'results are expected too close to the holding period', GATE_NOT_CHECKABLE: 'the earnings gate cannot be checked yet', NO_COMPANY_ACCOUNTS: 'no company accounts data', NOT_ENOUGH_SIGNALS: 'not enough signals' };
const MODEL_NAME = { momentum_trend: 'Momentum and trend', technical_breakout: 'Chart breakout', quality_growth: 'Quality and growth', value_reversion: 'Value and bounce back' };
const EV = { supports: 'Some evidence', weak: 'Weak hint', none: 'No evidence', not_enough_data: 'Too few days' };
// Shares that could not be used when the run started (unknown ticker, history too short, quoted in pounds): left out and recorded, never silently.
function leftOutSection(a, sh) {
  const l = sh?.leftOut ?? []; if (!l.length) return '';
  return `<h3>Shares left out when this run started</h3><p class="sub">${l.length} of the shares in the code's list could not be used and are not part of this run. ${a ? esc(l.map(x => `${x.symbol} (${x.reason})`).join('; ')) : 'Switch to Advanced to see which and why.'}</p>`;
}
// Long history check: research only, runs for a few minutes in the background on the server, and nothing else reads it.
function longSection(a) {
  const j = S.lh, title = `<h3>Long history check, research only ${help('long_history')}</h3>`, busy = j && (j.state === 'fetching' || j.state === 'analysing');
  const btn = `<div class="row"><button class="b alt" data-sh="long" ${busy ? 'disabled' : ''}>${j?.result ? 'Run it again' : 'Fetch long history and check'}</button></div>`;
  const intro = '<p class="sub">About fifteen years of the same shares from EODHD, kept apart from the paper run, which never reads it. It asks whether any model ranks shares better than chance over more years and more market conditions. It takes several minutes.</p>';
  const secs = j?.startedAt ? Math.max(0, Math.round((Date.now() - Date.parse(j.startedAt)) / 1000)) : 0, run = `Running for ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`, stamp = new Date().toLocaleTimeString('en-GB');
  const fail = S.err ? `<p class="err" role="alert">${esc(S.err)}</p>` : '';
  const status = busy ? `<p class="notice" role="status">${j.state === 'fetching' ? `Step 1 of 2, fetching prices: ${j.done ?? 0} of ${j.total || '...'} done. This step usually takes 2 to 5 minutes.` : 'Step 2 of 2, analysing the prices. There is no count for this step and it usually takes 3 to 10 minutes. You can leave this page.'} ${run}. Page updated ${stamp}.${S.lhErr ? ' <b class="err">The latest status could not be fetched just now, so it will try again.</b>' : ''}</p>` : j?.state === 'error' ? `<p class="err">It stopped: ${esc(j.error)}</p>` : '';
  const r = j?.result;
  if (!r) return title + intro + (j && j.keySet === false ? '<p class="sub">The server has no EODHD key set.</p>' : '') + status + fail + btn;
  const short = r.shortened ? ` Fewer years than the ${r.requestedYears} asked for were available, so the longest window most shares reach was used. Check the EODHD plan's history limit.` : '';
  const fails = j.failed?.length ? ` Left out because they failed to fetch: ${esc(j.failed.join(', '))}.` : '';
  const head = `<p class="${r.verdict === 'supports' || r.verdict === 'weak' ? 'notice' : 'sub'}"><b>${esc(EV[r.verdict] ?? r.verdict)}</b> that the overall score ranks shares better than chance. ${r.shares} shares, ${r.sessions} sessions (${esc(r.from)} to ${esc(r.to)}), ${r.decisionDays} decision days, checked ${esc(String(r.at).slice(0, 10))}.${short}${fails}</p>`;
  const models = table(['Idea', '#Rank correlation', '#Strength', 'Result', '#Days'], r.evidence.map(e => tr([esc(MODEL_NAME[e.key]), num(e.ic == null ? '-' : e.ic.toFixed(3)), num(e.t == null ? '-' : e.t.toFixed(1)), esc(EV[e.status] ?? e.status), num(e.n)])));
  const bt = r.backtest?.compare, back = bt ? `<p class="sub">The same rules, costs and learned forecast run over those years on paper: ${pc(bt.paperPct)} against ${pc(bt.benchPct)} for holding everything equally (${r.backtest.trades} closed trades). The shares are today's survivors, so both figures are flattered. Learned forecast: ${esc(fcStatus(r.backtest.model))}</p>` : '';
  const sv = r.survivorship, surv = sv ? `<p class="sub"><b>How much survivors flatter this.</b> Over these ${sv.years.toFixed(1)} years the shares in this check, held equally, grew ${sv.basketPct.toFixed(1)} percent a year in pounds. A fund that holds the whole S&P 500 equally, and so carries the companies that failed or were dropped, grew ${sv.benchPct.toFixed(1)} percent a year. The gap of ${sv.gapPct.toFixed(1)} points a year is a rough guide to how much picking today's winners flatters every return here. The fund also holds many smaller companies, so part of the gap is size, not survival.</p>` : '<p class="sub">Survivorship comparison not available yet: run the check again to fetch the comparison fund.</p>';
  const yrs = a ? table(['Year', ...Object.keys(MODEL_NAME).map(k => '#' + MODEL_NAME[k]), '#Whole score'], r.byYear.map(y => tr([esc(y.year), ...Object.keys(MODEL_NAME).map(k => num(y[k] == null ? '-' : y[k].toFixed(3))), num((r.scoreByYear.find(s => s.year === y.year)?.ic ?? NaN).toFixed(3))]))) : '';
  const ex = a && r.excluded?.length ? `<p class="sub">Left out: ${esc(r.excluded.map(x => `${x.symbol} (${x.why})`).join('; '))}.</p>` : '';
  const br = a && r.breakCount ? `<p class="sub">${r.breakCount} one day moves over 25 percent in the old history, which may be real or may be corporate actions the provider did not adjust for. Largest: ${esc(r.breaks.slice(0, 8).map(b => `${b.symbol} ${b.date} ${pc(b.move * 100, 0)}`).join('; '))}.</p>` : '';
  return title + head + models + back + surv + yrs + ex + br + `<ul class="sub">${r.caveats.map(c => `<li>${esc(c)}</li>`).join('')}</ul>` + status + fail + btn;
}
// Five plain English lines that update by themselves; the tables are underneath for anyone who wants them.
function researchSummary(sh) {
  const c = S.sc, f = S.ff, cf = S.cf, j = S.lh, r = j?.result, running = j && (j.state === 'fetching' || j.state === 'analysing'), row = (name, text, bad = false) => `<p class="${bad ? 'err' : ''}" style="margin:.5em 0"><b>${name}</b><br>${text}</p>`;
  const scores = c ? row('Do the scores predict anything?', `${esc(VERDICT[c.verdict])} <span class="sub">Checked ${c.decisionDays} past days to ${esc(c.to)}.</span>`) : row('Do the scores predict anything?', 'Loading...');
  const longer = running ? row('Over fifteen years', 'Running now. It takes a few minutes.') : r ? row('Over fifteen years', `${esc(EV[r.verdict] ?? r.verdict)} that the overall score ranks shares better than chance, across ${r.sessions} sessions (${esc(r.from)} to ${esc(r.to)}). <span class="sub">Last run ${esc(r.at.slice(0, 10))}. It repeats by itself about once a month.</span>`) : row('Over fifteen years', 'Not run yet. It runs by itself about once a month, in the early hours.');
  const sv = r?.survivorship, surv = sv ? row('How much survivors flatter the results', `The shares checked grew ${sv.basketPct.toFixed(1)} percent a year, against ${sv.benchPct.toFixed(1)} for a fund that carries the failures too: about ${sv.gapPct.toFixed(1)} points a year of flattery.`) : row('How much survivors flatter the results', 'Shown after the next fifteen year run.');
  const feeds = f ? row('Do the two price sources agree?', `${f.covered} of ${f.shares} shares compared over ${f.days} shared days, average gap ${f.meanClosePct == null ? 'not known' : f.meanClosePct.toFixed(3) + ' percent'}.${f.bigGaps || f.bigOpenGaps ? ' Some days differ by more than the limit.' : ''}`, !!(f.bigGaps || f.bigOpenGaps)) : row('Do the two price sources agree?', 'Loading...');
  const judged = cf?.models?.filter(m => m.enough) ?? [], fwd = cf ? row('The model council, tested on new days', judged.length ? esc(judged.map(m => `${MODEL_NAME[m.key]}: ${(EV[m.status] ?? m.status).toLowerCase()}`).join('; ')) + '.' : `${cf.matured} of ${cf.needDays} days have passed so far. No model is judged until then, so nothing can be bought on its say so.`) : row('The model council, tested on new days', 'Loading...');
  return '<h3>At a glance</h3><div class="card">' + scores + longer + surv + feeds + fwd + '<p class="sub" style="margin-bottom:0">These update by themselves. Nothing here places an order.</p></div>';
}
// Poll while it runs; otherwise refresh now and then.
function maybeLoadLh() {
  const busy = S.lh && (S.lh.state === 'fetching' || S.lh.state === 'analysing');
  if (S.lhBusy || (S.lhAt && Date.now() - S.lhAt < (busy ? 4000 : 30000))) return;
  S.lhBusy = true;
  api('GET', '/api/v1/research/long').then(j => { S.lh = j; S.lhErr = false; }, () => { S.lhErr = true; }).finally(() => { S.lhBusy = false; S.lhAt = Date.now(); if (S.lh && (S.lh.state === 'fetching' || S.lh.state === 'analysing')) setTimeout(render, 4500); render(); });
}
function councilSection(a) {
  const c = S.co, title = `<h3>Model council, research only ${help('council')}</h3>`, btn = adv() ? '<div class="row"><button class="b alt" data-sh="council">Recalculate now</button></div>' : '';
  if (!c) return title + '<p class="sub">Loading the latest result. Each model gives its own view of every share. A model counts only if it has predicted better than chance on past days. This cannot place an order.</p>' + btn;
  const ev = c.evidence.map(e => tr([MODEL_NAME[e.key], esc(EV[e.status]), num(e.enough ? e.ic.toFixed(3) : '-'), num(e.enough ? e.t.toFixed(1) : '-'), num(((c.weights[e.key] ?? 0) * 100).toFixed(0) + '%')]));
  const list = a ? c.rows : c.rows.slice(0, 8);
  return title + `<p class="notice"><b>${esc(c.weightReason ? 'No model has earned a vote yet (' + WHY[c.weightReason] + '), so every share is: do not trade.' : 'Models with evidence now have a capped vote.')}</b> As of ${esc(c.asOf)}. Research only, never an order.</p>` +
    table(['Model', 'Past evidence', '#Rank correlation', '#Strength', '#Vote'], ev) + table(['Gate', 'State'], c.gates.map(g => tr([esc(g.name), (g.vetoed ? '<b class="err">Closed</b> ' : g.checked ? 'Open ' : 'Not checked ') + '<span class="sub">' + esc(g.detail) + '</span>']))) +
    table(['Company', 'Outcome', ...(a ? c.evidence.map(e => MODEL_NAME[e.key]) : []), '#Weighted view', ...(a ? ['Earnings', 'Strongest case against the outcome', 'Fingerprint'] : [])], list.map(r => tr([esc(r.name), esc(ACT[r.final.action]) + ' <span class="sub">' + esc(WHY[r.final.reason] || '') + '</span>',
      ...(a ? r.opinions.map(o => esc(ACT[o.action]) + (o.score == null ? ' <span class="sub">(' + esc(o.reason === 'NO_COMPANY_ACCOUNTS' && r.accounts ? r.accounts : WHY[o.reason]) + ')</span>' : ' <span class="sub">' + o.score + '</span>')) : []), num(r.final.lean ?? '-'),
      ...(a ? [r.events.checked ? (r.events.vetoed ? '<b class="err">Close</b> ' : 'Clear ') + '<span class="sub">' + esc(r.events.next) + '</span>' : 'Unknown <span class="sub">' + esc(r.events.detail) + '</span>', r.final.dissent ? esc(MODEL_NAME[r.final.dissent.model] + ': ' + ACT[r.final.dissent.action]) : '-', '<code>' + r.sealed + '</code>'] : [])]))) +
    forwardBlock(S.cf) + `<ul class="sub">${c.notes.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` + btn;
}
function forwardBlock(f) {
  if (!f) return '';
  const p = v => v == null ? '-' : (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
  return `<h4>Judged on what happened next</h4><p class="sub">${esc(f.note)} Sealed days: ${f.sealedDays}. Result known: ${f.matured}. Still waiting: ${f.pending}.</p>` +
    table(['Model', '#Days judged', '#Rank correlation', '#Strength', 'Verdict'], f.models.map(m => tr([MODEL_NAME[m.key], num(m.n), num(m.ic == null ? '-' : m.ic.toFixed(3)), num(m.t == null ? '-' : m.t.toFixed(1)), esc(EV[m.status])]))) +
    (f.buys.n ? `<p class="sub">Shares marked research buy: ${f.buys.n}, average result ${p(f.buys.mean)} against ${p(f.buys.allMean)} for all shares.</p>` : '');
}
const VERDICT = { supports: 'The scores did predict better results than chance in this history.', weak: 'A weak hint that higher scores did better. Not strong enough to rely on.',
  none: 'No evidence in this history that higher scores were followed by better results.', not_enough_data: 'Not enough stored days to say anything yet.' };
function signalSection(a) {
  const c = S.sc, title = `<h3>Do the scores predict anything? ${help('signal_check')}</h3>`, btn = adv() ? '<div class="row"><button class="b alt" data-sh="check">Recalculate now</button></div>' : '';
  if (!c) return title + '<p class="sub">Loading the latest result. This replays the engine over the stored real prices, without trading, and asks whether higher scores were followed by better results.</p>' + btn;
  const f = (v, d = 2) => v == null ? '-' : (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%', H = [5, 10, 20].map(h => c.horizons[h]);
  return title + `<p class="notice"><b>${esc(VERDICT[c.verdict])}</b> Checked ${c.decisionDays} past days (${esc(c.from)} to ${esc(c.to)}). Each share was bought at the next day's opening price and sold the stated number of sessions later. Buying and selling costs about ${c.costPct.toFixed(2)}% on top.</p>` +
    table(['Held for', '#Top scored third', '#All shares', '#Bottom scored third', '#Top minus bottom', ...(a ? ['#Rank correlation', '#Strength', '#Top third after costs', '#Days top beat bottom'] : [])],
      H.map((x, i) => x.enough ? tr([`${[5, 10, 20][i]} sessions`, num(f(x.topMean)), num(f(x.allMean)), num(f(x.botMean)), num(`<b>${f(x.spread)}</b>`), ...(a ? [num(x.ic.toFixed(3)), num(x.t.toFixed(1)), num(f(x.topAfterCost)), num(x.topBeatBottomPct.toFixed(0) + '%')] : [])]) : tr([`${[5, 10, 20][i]} sessions`, 'Not enough days']))) +
    `<ul class="sub">${c.caveats.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` +
    (a ? `<p class="sub">Rank correlation ${help('rank_correlation')}. Strength is the correlation divided by its likely noise; about 2 or more is usually taken as real.</p>
      <h4>Part by part (10 sessions)</h4>${table(['Part', '#Rank correlation'], [['Momentum and trend ideas', c.models.momentum_trend], ['Chart breakout ideas', c.models.technical_breakout], ['Quality and growth ideas (company accounts)', c.models.quality_growth], ['Value and bounce back ideas (company accounts)', c.models.value_reversion]].map(([n, v]) => tr([n, num(v == null ? '-' : v.toFixed(3))])).concat(c.signals.map(s => tr([esc(s.label) + ' <span class="sub">(' + esc(s.group) + ')</span>', num(s.ic.toFixed(3))]))))}
      <h4>Rising market against weak market (10 sessions)</h4>${table(['Market', '#Days', '#Rank correlation'], Object.entries(c.horizons[10].byRegime).map(([k, v]) => tr([k === 'risk_on' ? 'Rising' : 'Weak', num(v.n), num(v.ic == null ? '-' : v.ic.toFixed(3))])))}
      <h4>Month by month (10 sessions)</h4>${table(['Month', '#Days', '#Rank correlation'], c.monthly.map(m => tr([esc(m.month), num(m.n), num(m.ic.toFixed(2))])))}` : '') + btn;
}

const TYPE_LABEL = { BUY: 'Buy', SKIP: 'Skipped', EXIT: 'Sell plan', FILL: 'Filled', ORDER: 'Cancelled', INCIDENT: 'Safety event', CONTROL: 'Owner action', NO_TRADE: 'No trade' };
function journalTable(list) {
  const a = adv();
  return table(['Date', 'What', 'Why', ...(a ? ['Codes', 'Fingerprint'] : [])], list.map(j => tr([esc(j.date), `<span class="pill ${j.type.toLowerCase()}">${TYPE_LABEL[j.type] || j.type}</span>`,
    esc(j.text) + (a ? `<details><summary>Inputs</summary><code>${esc(JSON.stringify(j.data))}</code></details>` : ''),
    ...(a ? [esc(j.codes.join(', ')), `<code>${j.inputHash}</code>`] : [])])));
}

// ---------- Today, Go-live checklist, Live, Settings ----------
const when = iso => { try { return new Date(iso).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'; } catch { return ''; } };
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const allowedRows = p => [['Money invested at most', 'exposure', pc(p.grossMax * 100, 0).slice(1)], ['Any single share at most', 'exposure', '12%'], ['Risk on each new buy at most', 'stop', '0.5% of value'],
  ['Open shares at most', 'policy', String(p.maxPositions)], ['New buys in a day at most', 'policy', String(p.maxNewPerDay)], ['One country at most', 'exposure', '40%'], ['One sector at most', 'exposure', '25%'],
  ['One day fall that stops buying', 'daily_loss', '1.5%'], ['Fall from the high that stops buying for good', 'drawdown', '7%'], ['Smallest order', 'policy', '£50'], ['Borrowing and short selling', 'policy', 'Off']];

// One screen to answer: is everything healthy, what is switched on, how is the paper run doing, what is held, what happens next, what just happened.
function todayPage() {
  if (!S.ready) return head('Today', 'Practice and pretend money only. Live is locked.') + '<p class="notice" role="status">Checking everything. This takes a moment.</p>';
  const b = S.br, u = S.au, sh = S.sh, i = S.ins, g = S.gl, issues = [];
  if (b?.unknown?.length) issues.push([`${plural(b.unknown.length, 'practice order')} with an unknown result.`, '#lab/practice']);
  for (const x of b?.unprotected ?? []) issues.push([`${x.ticker} is held without a full protective stop.`, '#lab/practice']);
  for (const x of b?.failedExits ?? []) issues.push([`${x.ticker}: the exit has not filled (${x.tries} ${x.tries === 1 ? 'try' : 'tries'}). The stop is back and the share is still held.`, '#lab/practice']);
  if (sh?.auto?.last && !sh.auto.last.ok) issues.push([`The daily price fetch failed: ${sh.auto.last.detail}`, '#lab/paper']);
  for (const m of (sh?.moves ?? []).filter(m => Date.parse(sh.asOf) - Date.parse(m.date) <= 7 * 864e5).slice(0, 3)) issues.push([`${sh.ranking?.rows?.find(r => r.symbol === m.symbol)?.name ?? m.symbol} moved ${pc(m.move * 100)} on ${m.date} and no split explains it. It may be a spin-off, a rights issue or bad data, so treat that day's move with care.`, '#lab/paper']);
  if (sh?.stale) issues.push(['The real prices run needs restarting because the share list changed.', '#lab/research']);
  else if (sh && !sh.exists) issues.push(['The real prices paper run has not been started yet.', '#lab/paper']);
  const cert = new Set(b?.certified ?? []), bad = i?.ok ? i.problems.filter(p => !p.ok && cert.has(p.symbol)) : []; // a failed check only matters for a share that can actually be traded; the others are listed on the practice account screen
  if (bad.length) issues.push([`${plural(bad.length, 'certified share')} failed the instrument check: ${bad.map(p => p.symbol).join(', ')}.`, '#lab/practice']);
  const health = issues.length ? `<div class="card" style="border-color:var(--bad)"><h3 class="err" style="margin-top:0">Needs attention</h3>${issues.map(([t, h]) => `<p style="margin:4px 0"><a href="${h}">${esc(t)}</a></p>`).join('')}</div>`
    : '<div class="card next"><h3 style="margin-top:0">Everything is healthy</h3><p class="sub" style="margin:0">No halts, no unknown orders, every share held has a stop, and the daily fetch is fine.</p></div>';
  const sw = (label, state, link) => tr([`<a href="${link}">${label}</a>`, state]);
  const fetchOn = sh?.auto?.enabled, autoOn = u?.allowed && u.enabled;
  // Which feed decides prices, and whether the last fetch left every series up to date.
  const eod = /EODHD/.test(sh?.source || ''), prov = sh?.provenance ?? [], behind = prov.filter(p => p.asof !== sh?.asOf).length, got = prov.reduce((m, p) => (p.fetched > m ? p.fetched : m), '');
  const feedState = !sh?.exists ? '<span class="pill">Not started</span>' : `<span class="pill ${eod ? 'buy' : ''}">${eod ? 'EODHD, licensed' : 'Yahoo, unofficial'}</span> <span class="sub">latest session ${esc(sh.asOf)}${got ? ', fetched ' + esc(got.slice(0, 16).replace('T', ' ')) + ' UTC' : ''}; ${behind ? `<b class="err">${behind} series behind</b>` : 'every series up to date'}${sh.revisions ? `. ${sh.revisions} old price${sh.revisions === 1 ? '' : 's'} the feed has since corrected (ignored, ours kept)` : ''}${sh.leftOut?.length ? `. ${sh.leftOut.length} share${sh.leftOut.length === 1 ? ' was' : 's were'} left out at the start (see Research)` : ''}${sh.usage ? `. Calls today: ${sh.usage.used} of ${sh.usage.limit}${sh.usage.used >= sh.usage.limit * .9 ? ' <b class="err">nearly used up</b>' : ''}` : ''}${sh.adjustments?.length ? `. Split handled: ${esc(sh.adjustments.map(x => `${x.symbol} ${x.factor}:1 on ${x.split_date}`).join('; '))}` : ''}</span>`;
  const switches = table(['Switch', 'State'], [
    sw('Automatic practice orders', u?.allowed ? `<span class="pill ${autoOn ? 'buy' : ''}">${autoOn ? 'On' : 'Off'}</span>` : '<span class="pill">Not permitted here</span>', '#lab/practice'),
    sw('Price feed', feedState, '#lab/research'),
    sw('Daily price fetch', `<span class="pill ${fetchOn ? 'buy' : ''}">${fetchOn ? 'Every day at ' + esc(sh.auto.at) + ' UTC' : 'Off'}</span>`, '#lab/paper'),
    sw('Phone alerts', `<span class="pill ${S.al?.enabled ? 'buy' : ''}">${S.al?.enabled ? 'On' : 'Off'}</span>`, '#settings'),
    sw('Live (real money)', `<span class="pill exit">Locked</span> ${g ? `${g.met} of ${g.total} checklist items met` : ''}`, '#live')]);
  const c = sh?.compare, paper = sh?.exists ? `<div class="grid"><div class="card kpi"><div class="label">Pretend portfolio</div><div class="val">${gbp(sh.nav)}</div></div>
    <div class="card kpi"><div class="label">Against holding everything</div><div class="val ${cls(c?.diffPct)}">${c ? pc(c.diffPct) : '-'}</div></div>
    <div class="card kpi"><div class="label">Sessions so far</div><div class="val">${c ? c.days : 0}</div></div></div>${c && c.days < 20 ? '<p class="sub">Too few sessions to say anything yet. Judge it over months.</p>' : ''}<p><a href="#lab/paper">Open the paper run</a></p>`
    : '<p class="sub">Not started. <a href="#lab/paper">Start the paper run</a>.</p>';
  return head('Today', 'Practice and pretend money only. Live is locked.') + `<div class="card"${practiceHeadline().bad ? ' style="border-color:var(--bad)"' : ''}><p style="margin:0"><b>Practice trading:</b> ${practiceHeadline().html ? practiceHeadline().text : esc(practiceHeadline().text)} <a href="#lab/practice">Open</a></p></div>` + health + `<h3>What is switched on</h3>${switches}<h3>Paper run on real prices</h3>${paper}
    ${holdingsTable()}${recentActivity(6)}`;
}

// The go-live checklist: measured evidence plus the owner's own statements. Passing it unlocks a next step, never a real order.
function checklistPage() {
  const g = S.gl, title = head('Go-live checklist', 'Evidence before real money is even discussed. Measured items fill in by themselves from the system records. The rest are your own statements.');
  if (!g) return title + '<p class="sub">Checking the evidence. The first check can take a few seconds.</p>';
  const row = i => `<div class="card gate${i.ok ? ' met' : ''}"><div class="row"><span class="pill ${i.ok ? 'buy' : 'exit'}">${i.ok ? 'Met' : 'Not met'}</span><span class="pill">${i.kind === 'auto' ? 'Measured' : 'Your statement'}</span></div>
    <p style="margin:6px 0 2px"><b>${esc(i.title)}</b></p><p class="sub" style="margin:0">${esc(i.evidence)}</p>
    ${i.kind === 'manual' ? `<div class="row"><button class="b alt" data-gl="${i.id}" data-on="${!i.ok}">${i.ok ? 'Untick' : 'I confirm this'}</button></div>` : ''}</div>`;
  return title + `<div class="card"><p style="margin-top:0"><b>${g.met} of ${g.total} met.</b> ${esc(g.next)}</p><div class="bar-track" role="img" aria-label="${g.met} of ${g.total} items met"><div class="bar-fill" style="width:${g.met / g.total * 100}%"></div></div></div>
    <h3>Measured from the system records</h3>${g.items.filter(i => i.kind === 'auto').map(row).join('')}<h3>Your statements</h3>${g.items.filter(i => i.kind === 'manual').map(row).join('')}
    <p class="sub">The thresholds are fixed in the code, in plain sight, so they cannot quietly move to fit a result.</p>`;
}

// Live: real money. Deliberately a locked door, with the design of what will sit behind it. There is no real-money code in this app.
function livePage() {
  const g = S.gl, plan = [['Today\'s plan', 'What the engine proposes, one order at a time. You approve or skip each one from your phone.'], ['Orders and fills', 'What the broker says happened, checked against our own records every few minutes.'],
    ['Limits and stop', 'Daily loss cap, position caps and its own Stop all trading button, in a different colour.'], ['Audit journal', 'Every decision with its reasons and input fingerprints, kept unchanged.']];
  return head('Live', 'Real money. Locked.') + `<div class="card live"><h3 style="margin-top:0">Live is locked</h3>
    <p>${g ? `<b>${g.met} of ${g.total}</b> go-live checklist items are met.` : 'Checking the go-live checklist.'} <a href="#lab/checklist">See what is missing</a>.</p>
    <p class="sub" style="margin:0">Even with every item met, nothing here can place a real order. No real-money code exists in this app, on purpose. Live is meant to be a separate deployment with its own address, sign-in and keys, so the two can never be mistaken for each other.</p></div>
    <h3>What Live will contain <span class="pill">planned, not built</span></h3>${plan.map(([t, d]) => `<div class="card gate"><p style="margin:0"><b>${t}</b></p><p class="sub" style="margin:2px 0 0">${d}</p></div>`).join('')}
    <h3>How it will start</h3><div class="card"><p style="margin-top:0">Propose and approve, with tiny limits. The engine proposes each order and you approve it on your phone. Fully automatic comes only after a long clean record, and always with caps.</p>
    <p class="sub" style="margin-bottom:0">The same engine, the same safety rules and the same alerts as the Lab, so what you watched in practice is what runs.</p></div>`;
}

function settingsPage() {
  const p = S.v?.policy;
  return head('Settings', 'Sign in, the stop button, alerts and the fixed limits that always apply.') + '<h3>Signed in</h3>' +
    (S.auth?.required ? '<div class="card"><p style="margin-top:0">Password and authenticator code sign-in is on.</p><div class="row"><button class="b alt" id="signout2">Sign out</button></div></div>' : '<p class="sub">Sign-in is not switched on here (local use).</p>') +
    `<h3>Backup</h3><div class="card"><p style="margin-top:0">The paper run, prices, sealed council opinions and practice records live in one file on the server. A copy is kept there each day after the price fetch (the last seven). Download one now and keep it somewhere else too, in case the server's disk is ever lost. It holds no sign-in data.</p><div class="row"><a class="b alt" style="display:inline-block;text-decoration:none" href="/api/v1/backup" download>Download a backup</a></div></div>` +
    '<h3>Stop all trading</h3>' + stopAllNote() + alertsCard() + (p ? `<h3>Fixed limits ${help('policy')}</h3>${table(['Limit', '#Allowed'], allowedRows(p).map(r => tr([esc(r[0]) + ' ' + help(r[1]), num(r[2])])))}<p class="sub">Policy version ${p.version}, fingerprint <code>${p.hash}</code>. Tightening is allowed, loosening is not.</p>` : '');
}

// The practice fill test the server runs itself, once, when armed with a fresh code. Practice money only.
function certCard() {
  const c = S.ct; if (!c?.available) return '';
  const active = ['ARMED', 'ENTRY', 'EXIT'].includes(c.state), ready = c.candidates?.length ?? 0;
  const word = { IDLE: 'Not armed.', ARMED: 'Armed. At the next US session, once a fresh price is available (from 15:15 UK time on a weekday in winter, an hour earlier in summer), it buys one share on the practice account, checks the stop, sells it and checks the account is flat, then moves to the next share in the list.', ENTRY: `Running on ${c.ticker}: waiting for the practice buy to fill.`, EXIT: `Running on ${c.ticker}: selling the share.`, PASSED: 'Finished.', FAILED: 'Finished.', CANCELLED: 'Cancelled.', EXPIRED: 'Dropped after three days.' }[c.state] ?? c.state;
  const code = S.auth?.required ? '<input id="ctcode" inputmode="numeric" autocomplete="one-time-code" size="10" placeholder="Fresh code" aria-label="Fresh code from your authenticator app">' : '';
  const count = '<label class="sub">Shares to test <input id="ctcount" type="number" min="1" max="20" value="10" style="width:4em" aria-label="How many shares to test, one to twenty"></label>';
  const btn = c.state === 'ARMED' ? '<button class="b alt" data-ct="cancel">Cancel</button>' : active ? '' : ready ? `${count} ${code}<button class="b" data-ct="arm">Test the next shares</button>` : '<span class="sub">Nothing is ready to test yet: run the share check above first.</span>';
  const queue = c.queue?.length ? table(['Share', 'Result', 'Note'], c.queue.map(x => tr([esc(x.ticker), esc(x.status.toLowerCase()), esc(x.note ?? '')]))) : '';
  const log = c.log?.length ? `<ul class="sub">${c.log.slice(-6).map(l => `<li>${esc(l.at.slice(11, 19))} UTC, ${esc(l.text)}</li>`).join('')}</ul>` : '';
  const auto = `<p class="${c.auto ? 'notice' : 'sub'}"><b>Automatic certification is ${c.auto ? 'on' : 'paused'}.</b> ${c.auto ? 'Each weekday in the US window it queues the next shares, tests them one at a time, and certifies each one that passes for practice trading. A share that fails twice is left alone. The go live checklist is not affected.' : 'Nothing is queued by itself.'} ${c.certified} share${c.certified === 1 ? ' has' : 's have'} been certified this way.</p><div class="row">${c.auto ? '<button class="b alt" data-ct="auto" data-on="0">Pause automatic certification</button>' : `${code} <button class="b" data-ct="auto" data-on="1">Turn automatic certification on</button>`}</div>`;
  const pass = false && c.certifyLine ? `<p class="notice">To certify the shares that passed, set <code>T212_CERTIFIED</code> on the server to include <code>${esc(c.certifyLine)}</code> and restart it.</p>` : '';
  return '<h3>Practice fill tests, run by the server</h3>' + `<div class="card"><p style="margin-top:0"><b>${esc(word)}</b> ${c.note && !active ? esc(c.note) : ''}</p><p class="sub">Practice money only, one share each, up to twenty in a row from one fresh code. ${ready} share${ready === 1 ? '' : 's'} ready to test. A pass certifies the share for practice trading.</p>${auto}${queue}${log}${pass}<div class="row">${btn}</div></div>`;
}
function maybeLoadCt() {
  const busy = S.ct && ['ARMED', 'ENTRY', 'EXIT'].includes(S.ct.state);
  if (S.ctBusy || (S.ctAt && Date.now() - S.ctAt < (busy ? 15000 : 60000))) return;
  S.ctBusy = true;
  api('GET', '/api/v1/certtest').then(j => { S.ct = j; }, () => {}).finally(() => { S.ctBusy = false; S.ctAt = Date.now(); if (S.ct && ['ARMED', 'ENTRY', 'EXIT'].includes(S.ct.state)) setTimeout(render, 16000); render(); });
}
function practicePage() {
  return head('Practice account', 'Your Trading 212 practice account: pretend money, real orders. Nothing here touches real money.') + practiceStatus() + holdingsTable() + recentActivity() + execSection()
    + `<details class="card" id="setup" ${S.setupOpen ? 'open' : ''}><summary><b>Setup and certification</b> <span class="sub">shares certified, share check, fill tests, automatic order limits</span></summary>${stopAllNote()}${brokerCard()}${autoCard()}${certCard()}</details>`;
}

// Practice trading in one place: is it running, what is held, what just happened. Used by the Practice page and by Today.
function practiceHeadline() {
  const b = S.br, u = S.au, nw = u?.nextWindow;
  if (!b?.configured) return { bad: false, text: 'Not connected to the practice broker.' };
  if (b.halt) return { bad: true, text: `Stopped: ${b.halt.replaceAll('_', ' ').toLowerCase()}.${b.haltDetail ? ' ' + b.haltDetail + '.' : ''}` };
  if (b.stale) return { bad: true, text: `Paused: prices are ${b.stale.days} days old (newest ${b.stale.date}), so there is no automatic buying until a price fetch succeeds.` };
  if (!u?.allowed) return { bad: false, text: 'Automatic orders are not permitted on this server.' };
  if (!u.enabled) return { bad: false, text: 'Automatic orders are off. Stops on anything already held still run.' };
  return { bad: false, text: `Running. Automatic orders go out ${nw?.open ? '<b>now</b> (the window is open)' : 'next on <b>' + when(nw?.at) + '</b>'}, just before the US market opens.`, html: true };
}
function holdingsTable() {
  const h = S.br?.holdings ?? [];
  if (!S.br?.configured) return '';
  return '<h3>What it holds now</h3>' + (h.length ? table(['Share', '#Held', '#Paid', '#Stop', 'Protection'], h.map(x => tr([esc(x.symbol), num(x.qty), num(x.paid == null ? '-' : usd(x.paid)), num(x.stop == null ? '-' : usd(x.stop)), x.exiting ? 'Being sold' : x.covered ? '<span class="pill buy">Stop in place</span>' : '<b class="err">No full stop</b>']))) : '<p class="sub">Nothing is held right now.</p>');
}
function recentActivity(n = 8) {
  const log = (S.au?.log ?? []).filter(l => l.kind !== 'SKIP').slice(0, n);
  return '<h3>What happened recently</h3>' + (log.length ? `<div class="card">${log.map(l => `<p style="margin:4px 0"><span class="sub">${esc(l.at.slice(5, 16).replace('T', ' '))}</span> <b>${esc(l.kind.toLowerCase().replaceAll('_', ' '))}</b> ${esc(l.detail)}</p>`).join('')}</div>` : '<p class="sub">Nothing yet.</p>');
}
function practiceStatus() {
  const b = S.br, u = S.au;
  if (!b) return '<p class="sub">Loading...</p>';
  const hl = practiceHeadline(), err = S.err ? `<p class="err" role="alert">${esc(S.err)}</p>` : '';
  const code = id => S.auth?.required ? `<input id="${id}" inputmode="numeric" autocomplete="one-time-code" size="10" placeholder="Fresh code" aria-label="Fresh code from your authenticator app">` : '';
  const lines = [...(b.unknown ?? []).map(x => `An order for ${x.ticker} has an unknown result and must be checked.`), ...(b.unprotected ?? []).map(x => `${x.ticker}: ${x.held} shares held, ${x.covered} covered by a stop.`), ...(b.failedExits ?? []).map(x => `${x.ticker}: the exit has not filled after ${x.tries} tries. The stop is back.`)];
  const ok = !b.halt && !lines.length && b.configured ? '<p class="sub">Every share held has a stop and the broker agrees with us.</p>' : '';
  const auto = u?.allowed ? (u.enabled ? '<button class="b alt" data-au="disable">Stop automatic practice orders</button>' : `${code('aucode')}<button class="b" data-au="enable">Start automatic practice orders</button>`) : '';
  const resume = b.halt ? `${code('brcode')}<button class="b" data-br="clear-halt">Resume after checks</button>` : '';
  return `<div class="card" ${hl.bad ? 'style="border-color:var(--bad)"' : ''}><p style="margin-top:0;font-size:1.1em"><b class="${hl.bad ? 'err' : ''}">${hl.html ? hl.text : esc(hl.text)}</b></p>${lines.map(t => `<p class="err">${esc(t)}</p>`).join('')}${ok}${err}
    <div class="row">${resume}${b.configured ? '<button class="b alt" data-br="sync">Check broker now</button>' : ''}${auto}</div></div>`;
}

// What the stop did, in plain words.
function stopText(j) {
  if (j.nothing) return 'Nothing automatic is connected, so there was nothing to stop.';
  return ['Stopped.', j.autoWasOn ? 'Automatic orders are off.' : 'Automatic orders were already off.', 'New buying is blocked.',
    j.cancelled.length ? `${j.cancelled.length} waiting buy order${j.cancelled.length === 1 ? '' : 's'} cancelled (${j.cancelled.join(', ')}).` : 'No buy orders were waiting.',
    j.failed.length ? `Could not cancel: ${j.failed.join(', ')}. Check the Practice account page.` : '', 'Protective stops were not touched.',
    'To resume: Lab, Practice account, Resume after checks (fresh code), then start automatic orders again.'].filter(Boolean).join(' ');
}

// ---------- shell: four areas, sections inside the Lab ----------
const chips = (items, cur, href, label) => `<nav class="chips" aria-label="${label}">${items.map(([id, l]) => `<a href="${href(id)}" ${id === cur ? 'aria-current="page"' : ''}>${l}</a>`).join('')}</nav>`;
const SIMPAGE = { overview: 'home', portfolio: 'portfolio', ideas: 'ideas', performance: 'performance', decisions: 'decisions', models: 'models', runs: 'practice', controls: 'controls' };
function banner(w, v) {
  const sim = `<span>SIMULATED ${help('simulated')}</span><span>Fictional prices, virtual money, no real orders</span>` + (v ? `<span>Run ${v.id} · ${v.state.toLowerCase()} · day ${v.day} of ${v.days} · ${v.date}</span>` : '');
  if (w.area === 'live') return ['live', '<span>LIVE</span><span>Locked. No real-money code exists in this app.</span>'];
  if (w.area === 'lab' && ['paper', 'research'].includes(w.sec)) return ['real', `<span>REAL PRICES ${help('real_prices')}</span><span>Pretend money only: no orders are sent anywhere</span>` + (S.sh?.exists ? `<span>Latest session ${S.sh.asOf}</span>` : '')];
  if (w.area === 'lab' && w.sec === 'practice') return ['practice', `<span>PRACTICE ACCOUNT ${help('practice_account')}</span><span>Trading 212 practice money only. Nothing here touches real money.</span>`];
  if (w.area === 'lab' && w.sec === 'simulator') return ['', sim];
  if (w.area === 'lab') return ['neutral', '<span>GO-LIVE CHECKLIST</span><span>Evidence before real money. Nothing here places an order.</span>'];
  return ['neutral', w.area === 'today' ? '<span>TODAY</span><span>Practice and pretend money only. Live is locked.</span>' : '<span>SETTINGS</span><span>Shared by every area</span>'];
}
function render() {
  const h0 = location.hash.slice(1); if (LEGACY[h0]) history.replaceState(null, '', '#' + LEGACY[h0]); // old bookmarks land in the right place
  const v = S.v, w = where(); if (w.area === 'lab') S.lastLab = hrefOf(w);
  const [bc, bh] = banner(w, v); $('#banner').className = bc; $('#banner').innerHTML = bh;
  const bad = S.sh?.auto?.last; if (bad && !bad.ok) $('#banner').insertAdjacentHTML('beforeend', '<span><a href="#lab/paper">The daily real price fetch failed. See the paper run.</a></span>');
  $('#stopall').textContent = S.confirmAll ? 'Press again to stop everything' : 'Stop all trading';
  $('#stopmsg').hidden = !S.stopMsg; $('#stopmsg').innerHTML = S.stopMsg ? esc(S.stopMsg) + ' <button type="button" class="link" id="stopmsgx">Dismiss</button>' : '';
  $('#nav').innerHTML = AREAS.map(([id, l]) => `<a href="${id === 'lab' ? S.lastLab || '#lab' : '#' + id}" ${id === w.area ? 'aria-current="page"' : ''}>${l}${id === 'live' && !S.gl?.ready ? ' <span class="lock">locked</span>' : ''}</a>`).join('');
  document.querySelectorAll('[data-level]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.level === S.level)));
  let body;
  if (w.area === 'today') body = todayPage(); else if (w.area === 'live') body = livePage(); else if (w.area === 'settings') body = settingsPage();
  else body = chips(LAB, w.sec, id => '#lab/' + id, 'Lab sections') + (w.sec === 'paper' ? realPage(S.sh, 'paper') : w.sec === 'research' ? realPage(S.sh, 'research') : w.sec === 'practice' ? practicePage() : w.sec === 'checklist' ? checklistPage()
    : chips(SIM, w.sub, id => '#lab/simulator/' + id, 'Simulator pages') + (v ? PAGE[SIMPAGE[w.sub]](v) : '<p>Loading...</p>'));
  $('#main').innerHTML = body;
  $('#setup')?.addEventListener('toggle', e => { S.setupOpen = e.target.open; });
  document.title = `${AREAS.find(a => a[0] === w.area)[1]}${w.sec ? ' · ' + LAB.find(s => s[0] === w.sec)[1] : ''} | Stock Explorer AI`;
  if (w.area === 'today' || w.area === 'live' || w.sec === 'checklist') maybeLoadGo();
  if (w.sec === 'research') { maybeLoadFc(); maybeLoadLh(); maybeLoadResearch(); }
  if (w.sec === 'practice') maybeLoadCt();
  if (S.focus) { document.querySelector(S.focus)?.focus(); S.focus = null; }
}
// Practice fills against the feed: cheap, so refreshed whenever Research is opened and at least ten seconds old.
// The research results load by themselves when the page opens and every ten minutes after; the server has them ready.
function maybeLoadResearch() {
  if (!S.sh?.exists || S.rsBusy || (S.rsAt && Date.now() - S.rsAt < 6e5)) return;
  S.rsBusy = true;
  Promise.allSettled([api('GET', '/api/v1/shadow/signal-check').then(v => { S.sc = v; }), api('GET', '/api/v1/shadow/council').then(v => { S.co = v; }), api('GET', '/api/v1/shadow/council/forward').then(v => { S.cf = v; }), api('GET', '/api/v1/shadow/feeds').then(v => { S.ff = v; })])
    .finally(() => { S.rsBusy = false; S.rsAt = Date.now(); render(); });
}
function maybeLoadFc() {
  if (S.fcBusy || (S.fcAt && Date.now() - S.fcAt < 10000)) return;
  S.fcBusy = true; api('GET', '/api/v1/feedcheck').then(f => { S.fc = f; }, () => {}).finally(() => { S.fcBusy = false; S.fcAt = Date.now(); render(); });
}
// The checklist is computed on the server (the first run can take a few seconds), so it is fetched lazily and kept for a minute.
function maybeLoadGo() {
  if (S.glBusy || (S.gl && Date.now() - S.glAt < 60000)) return;
  S.glBusy = true; api('GET', '/api/v1/golive').then(g => { S.gl = g; }, () => {}).finally(() => { S.glBusy = false; S.glAt = Date.now(); render(); });
}
async function refreshRuns() { S.runs = await api('GET', '/api/v1/simulations'); }
async function setRun(v) { S.v = v; store.set('run', v.id); await refreshRuns(); render(); }
// While a button's request is running: a moving bar, a pointer that says wait, a spoken status, and a second message if it drags on. A class on the body survives every redraw.
function working(on) {
  let w = $('#working'); if (!w) { w = document.createElement('div'); w.id = 'working'; w.setAttribute('role', 'status'); document.body.append(w); }
  document.body.classList.toggle('busy', on); clearTimeout(S.workT);
  w.textContent = on ? 'Working on it.' : '';
  if (on) S.workT = setTimeout(() => { w.textContent = 'Still working. Fetching prices can take about a minute.'; }, 8000);
}
async function act(fn, focus) { if (S.busy) return; S.busy = true; working(true); S.glAt = 0; try { S.err = ''; await fn(); } catch (e) { S.err = e.message; render(); } finally { S.busy = false; working(false); if (focus) { S.focus = focus; render(); } } }

// ---------- events ----------
const pop = $('#pop'); let pinned = null;
function showPop(b, pin) {
  const t = S.G[b.dataset.help]; if (!t) return;
  pop.innerHTML = `<b>${esc(t.term)}</b>${esc(t.text)}`; pop.hidden = false; pinned = pin ? b : null;
  const r = b.getBoundingClientRect(), pw = pop.offsetWidth, ph = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(innerWidth - pw - 8, r.left + r.width / 2 - pw / 2)) + 'px';
  pop.style.top = (r.bottom + ph + 12 < innerHeight ? r.bottom + 6 : Math.max(8, r.top - ph - 6)) + 'px';
}
const hidePop = () => { pop.hidden = true; pinned = null; };
document.addEventListener('mouseover', e => { const b = e.target.closest?.('.help'); if (b && !pinned) showPop(b, false); });
document.addEventListener('mouseout', e => { if (e.target.closest?.('.help') && !pinned) hidePop(); });
document.addEventListener('focusin', e => { const b = e.target.closest?.('.help'); if (b) showPop(b, false); else if (!pinned) hidePop(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') hidePop(); });
addEventListener('scroll', hidePop, { passive: true });

async function openMetric(id, sym) {
  const d = $('#dlg'), x = await api('GET', `/api/v1/metrics/${id}/explanation?run=${S.v.id}${sym ? '&symbol=' + sym : ''}`);
  d.innerHTML = `<p><span class="pill" style="color:var(--sim);border-color:var(--sim)">SIMULATED · ${esc(x.mode || '')}</span></p><h2 id="dlgTitle">${esc(id.replaceAll('_', ' '))}</h2>` +
    (x.evidenceStatus === 'reproducible' ? `<p class="val" style="font-size:28px;font-weight:700;margin:0">${esc(x.output)}</p><dl><dt>Formula</dt><dd>${esc(x.formula)}</dd>
      ${x.inputs.map(i => `<dt>${esc(i.name)}</dt><dd>${esc(i.value)}</dd>`).join('')}<dt>Rounding</dt><dd>${esc(x.rounding)}</dd><dt>As of</dt><dd>${esc(x.asOf)}</dd>
      <dt>Source</dt><dd>${esc(x.provenance.source)}, data ${esc(x.provenance.dataset)}, safety rules ${esc(x.provenance.policyHash)}</dd><dt>Calculation</dt><dd><code>${esc(x.calculationId)}</code> version ${esc(x.formulaVersion)}</dd></dl>`
      : `<div class="notice"><b>${x.evidenceStatus === 'unavailable' ? 'Unavailable' : 'Not reproducible'}.</b> ${esc(x.note || '')}<br>No number is shown rather than an invented one.</div>`) +
    `<p class="sub">${(x.caveats || []).map(esc).join(' ')}</p><button class="b" id="dlgClose">Close</button>`;
  d.showModal(); $('#dlgClose').focus();
}

document.addEventListener('click', e => {
  const t = e.target, q = s => t.closest?.(s);
  let el;
  if (el = q('.help')) { e.preventDefault(); pinned === el ? hidePop() : showPop(el, true); return; }
  if (pinned) hidePop();
  if (t.id === 'dlgClose') return $('#dlg').close();
  if (el = q('[data-level]')) { S.level = el.dataset.level; store.set('level', S.level); S.focus = `[data-level="${S.level}"]`; return render(); }
  if (el = q('[data-metric]')) return act(() => openMetric(el.dataset.metric, el.dataset.symbol));
  if (el = q('[data-sel]')) { S.sel = el.dataset.sel; S.focus = `[data-sel="${S.sel}"]`; return render(); }
  if (el = q('[data-step]')) return act(async () => setRun(await api('POST', `/api/v1/simulations/${S.v.id}/step`, { days: el.dataset.step === 'end' ? 'end' : +el.dataset.step })), `[data-step="${el.dataset.step}"]`);
  if (el = q('[data-cap]')) { $('#cap').value = el.dataset.cap; return; }
  if (el = q('[data-open]')) return act(async () => setRun(await api('GET', `/api/v1/simulations/${el.dataset.open}`)));
  if (el = q('[data-sh]')) {
    const what = el.dataset.sh;
    if (what === 'long') return act(async () => { S.lh = await api('POST', '/api/v1/research/long'); S.lhAt = Date.now(); setTimeout(render, 4500); }, '[data-sh="long"]');
    if (what === 'feeds') return act(async () => { S.ff = await api('GET', '/api/v1/shadow/feeds'); }, '[data-sh="feeds"]');
    if (what === 'council') return act(async () => { S.co = await api('GET', '/api/v1/shadow/council'); S.cf = await api('GET', '/api/v1/shadow/council/forward'); }, '[data-sh="council"]');
    if (what === 'check') return act(async () => { S.sc = await api('GET', '/api/v1/shadow/signal-check'); }, '[data-sh="check"]');
    if (what === 'reset' && !S.confirmReset) { S.confirmReset = true; S.focus = '[data-sh="reset"]'; return render(); } // inline confirm: native dialogs hang preview testing
    S.confirmReset = false;
    return act(async () => {
      const r = await fetch(`/api/v1/shadow/${what}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(what === 'reset' ? { confirm: true, code: $('#shcode')?.value ?? '' } : {}) });
      if (r.status === 401 && S.auth?.required) { location.href = '/login.html'; return; }
      const j = await r.json();
      if (j.view) S.sh = j.view;
      if (j.steps || what === 'reset') S.sc = S.co = S.cf = S.ff = null; S.rsAt = 0; // new sessions make the last check stale
      S.shMsg = what === 'reset' ? (r.ok ? 'Stored prices deleted.' : `Refused: ${j.detail || j.title}`)
        : j.ok ? (j.note || (j.steps ? `Added ${j.steps} new session${j.steps > 1 ? 's' : ''}.` : 'Already up to date.'))
        : `Refused, nothing was saved: ${(j.issues || [j.detail || j.title]).join('; ')}`;
      if (j.ok && j.accounts?.ran) S.shMsg += ` Company accounts: ${j.accounts.fetched} updated${j.accounts.failed.length ? `, ${j.accounts.failed.length} failed (${j.accounts.failed.slice(0, 3).join('; ')}). Older figures are kept.` : '.'}`;
    }, `[data-sh="${what}"]`);
  }
  if (t.id === 'stopmsgx') { S.stopMsg = ''; return render(); }
  if (t.id === 'stopall') { // two presses, inline: native dialogs hang preview testing. The first press arms it for five seconds.
    if (!S.confirmAll) { S.confirmAll = true; clearTimeout(S.confirmTimer); S.confirmTimer = setTimeout(() => { S.confirmAll = false; render(); }, 5000); return render(); }
    S.confirmAll = false; clearTimeout(S.confirmTimer); S.stopMsg = 'Stopping...'; render();
    return fetch('/api/v1/stop-all', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(async r => {
      if (r.status === 401 && S.auth?.required) { location.href = '/login.html'; return; }
      const j = await r.json(); S.glAt = 0; S.stopMsg = stopText(j); S.br = await api('GET', '/api/v1/broker').catch(() => S.br); S.au = await api('GET', '/api/v1/auto').catch(() => S.au); render();
    }).catch(() => { S.stopMsg = 'The stop request did not reach the server. Try again, and check the Practice account page.'; render(); });
  }
  if (el = q('[data-gl]')) return act(async () => { await api('POST', '/api/v1/golive/attest', { item: el.dataset.gl, on: el.dataset.on === 'true' }); S.gl = await api('GET', '/api/v1/golive'); S.glAt = Date.now(); }, `[data-gl="${el.dataset.gl}"]`);
  if (t.id === 'signout' || t.id === 'signout2') return api('POST', '/api/v1/auth/logout', {}).finally(() => { location.href = '/login.html'; });
  if (el = q('[data-in]')) return act(async () => { const r = await api('POST', '/api/v1/instruments/check', {}); S.insMsg = r.ok ? '' : `Not checked: ${r.reason}. ${r.note || ''}`; if (r.ok) S.ins = r; }, '[data-in="check"]');
  if (el = q('[data-al]')) return act(async () => { const r = await api('POST', '/api/v1/alerts/test', {}); S.alMsg = r.sent ? 'Sent. Check your phone.' : `Not sent: ${r.reason}. Check the topic and that the phone app is subscribed.`; S.al = await api('GET', '/api/v1/alerts'); }, '[data-al="test"]');
  if (el = q('[data-au]')) return act(async () => { S.au = await api('POST', `/api/v1/auto/${el.dataset.au}`, { code: $('#aucode')?.value ?? '' }); }, `[data-au="${el.dataset.au}"]`);
  if (el = q('[data-ct]')) return act(async () => { S.ct = await api('POST', `/api/v1/certtest/${el.dataset.ct}`, { code: $('#ctcode')?.value ?? '', count: +($('#ctcount')?.value) || 3, on: el.dataset.on === '1' }); S.ctAt = Date.now(); }, '[data-ct]');
  if (el = q('[data-br]')) return act(async () => { const r = await api('POST', `/api/v1/broker/${el.dataset.br}`, { code: $('#brcode')?.value ?? '' }); S.br = r; S.err = r.cleared === false ? 'Not resumed: something is still uncovered, unknown or mismatched.' : ''; }, `[data-br="${el.dataset.br}"]`);
  if (el = q('[data-ctl]')) {
    const c = el.dataset.ctl;
    if (c === 'emergency-stop' && !S.confirmStop) { S.confirmStop = true; S.focus = '[data-ctl="emergency-stop"]'; return render(); } // inline confirm: native dialogs hang preview testing
    S.confirmStop = false;
    return act(async () => setRun(await api('POST', `/api/v1/simulations/${S.v.id}/${c}`, {})), `[data-ctl="${c}"]`);
  }
});
document.addEventListener('change', e => {
  if (e.target.matches('[data-quiet]')) { S.quiet = e.target.checked; S.focus = '[data-quiet]'; render(); }
  if (e.target.matches('[data-type]')) { S.type = e.target.value; S.focus = '[data-type]'; render(); }
});
document.addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target, a = e.submitter?.dataset.act, d = Object.fromEntries(new FormData(f));
  const body = { mode: 'SYNTHETIC_DEMO', capital: +d.capital, seed: +d.seed, scenario: d.sc ? { type: d.sc, size: +d.size, atDay: +d.at } : null, minEdgePct: +d.edge };
  act(async () => { await setRun(await api('POST', a === 'fork' ? `/api/v1/simulations/${S.v.id}/fork` : '/api/v1/simulations', body)); location.hash = 'home'; });
});
addEventListener('hashchange', () => { hidePop(); render(); $('#main').focus(); });

api('GET', '/api/v1/version').then(v => { $('#ver').textContent = `Version ${v.version}${v.deployment ? ` (deployment ${v.deployment})` : ''}, started ${v.startedAt.slice(0, 16).replace('T', ' ')} UTC`; }, () => {});
(async function init() {
  render();
  S.G = (await api('GET', '/api/v1/glossary')).terms;
  S.auth = await api('GET', '/api/v1/auth/me').catch(() => ({ required: false }));
  $('#signout').hidden = !S.auth.required;
  // What Today needs, fetched together. Until it all arrives Today says it is checking; it never shows "healthy" for something it has not looked at.
  const get = u => api('GET', u).catch(() => null);
  [S.br, S.au, S.al, S.ins, S.sh, S.fc, S.ct, S.ex] = await Promise.all(['/api/v1/broker', '/api/v1/auto', '/api/v1/alerts', '/api/v1/instruments', '/api/v1/shadow', '/api/v1/feedcheck', '/api/v1/certtest', '/api/v1/execcheck'].map(get));
  S.ready = true; render();
  // The fictional simulator loads after, because only the Lab's Simulator section needs it and its runs are slower to open.
  await refreshRuns();
  const saved = store.get('run'), pick = S.runs.find(r => r.id === saved) || S.runs[0];
  S.v = pick ? await api('GET', `/api/v1/simulations/${pick.id}`) : await api('POST', '/api/v1/simulations', { mode: 'SYNTHETIC_DEMO', capital: 3000, seed: 1 });
  store.set('run', S.v.id); await refreshRuns(); render();
})();
