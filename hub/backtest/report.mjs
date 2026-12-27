// The report email: the dark "terminal card" from the backtest page, then the detail behind it. Email clients ignore most
// CSS, so it is tables with inline styles only.
import { SWAP_PER_YEAR } from './engine.mjs';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const MONO = "'SFMono-Regular',Menlo,Consolas,'Liberation Mono',monospace";
const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const C = { page: '#0a0a0c', card: '#141416', head: '#1c1c1f', line: '#2a2a2f', label: '#9b9ba3', text: '#f4f4f5', green: '#34d399', red: '#f87171', amber: '#fbbf24', blue: '#3b82f6', soft: '#b4b4bc' };

const has = (x) => x != null && Number.isFinite(x);
const n2 = (x) => (has(x) ? x.toFixed(2) : '–');
const pc = (x, d = 1) => (has(x) ? (x * 100).toFixed(d) + '%' : '–');
const sign = (x, d = 2) => (has(x) ? (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(d) : '–');
const month = (t) => new Date(t * 1000).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const tone = (x, good, bad = good) => (!has(x) ? C.text : x >= good ? C.green : x < bad ? C.red : C.amber);
const num = (x) => Number(x).toLocaleString('en-GB');

const table = (inner, style = '') => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;${style}">${inner}</table>`;
const row = (label, value, colour = C.text) => `<tr><td style="padding:7px 0;font:14px ${MONO};color:${C.label};">${esc(label)}</td><td align="right" style="padding:7px 0;font:700 14px ${MONO};color:${colour};white-space:nowrap;">${esc(value)}</td></tr>`;
const heading = (text, colour = C.blue) => `<div style="font:700 11px ${SANS};letter-spacing:2px;text-transform:uppercase;color:${colour};margin:0 0 10px;">${esc(text)}</div>`;
const para = (text, colour = C.soft, extra = '') => `<p style="margin:0 0 10px;font:14px/1.65 ${SANS};color:${colour};${extra}">${esc(text)}</p>`;

// A window with three dots and a title, as on the site.
function card(title, body) {
  const dot = (c) => `<span style="display:inline-block;width:11px;height:11px;border-radius:11px;background:${c};margin-right:7px;font-size:0;line-height:11px;">&nbsp;</span>`;
  return table(`<tr><td style="background:${C.head};padding:13px 18px;border-bottom:1px solid ${C.line};border-radius:14px 14px 0 0;">${dot('#ff5f57')}${dot('#febc2e')}${dot('#28c840')}<span style="font:13px ${MONO};color:${C.label};padding-left:8px;">${esc(title)}</span></td></tr>
<tr><td style="background:${C.card};padding:16px 22px 18px;border-radius:0 0 14px 14px;">${body}</td></tr>`, `border:1px solid ${C.line};border-radius:14px;border-collapse:separate;margin:0 0 18px;`);
}
// head: column titles; rows: arrays of [text, colour]
function grid(head, rows) {
  const th = head.map((h, i) => `<th align="${i ? 'right' : 'left'}" style="padding:0 0 8px ${i ? '10px' : '0'};font:600 11px ${SANS};color:${C.label};text-transform:uppercase;letter-spacing:.6px;">${esc(h)}</th>`).join('');
  const tr = rows.map((cells) => `<tr>${cells.map(([text, colour], i) => `<td align="${i ? 'right' : 'left'}" style="padding:7px 0 7px ${i ? '10px' : '0'};border-top:1px solid ${C.line};font:${i ? '' : '600 '}13px ${MONO};color:${colour || C.text};">${esc(text)}</td>`).join('')}</tr>`).join('');
  return table(`<tr>${th}</tr>${tr}`);
}
const shell = (title, preheader, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;">${esc(preheader)}</div>
${table(`<tr><td align="center" style="padding:28px 12px;background:${C.page};"><div style="max-width:600px;text-align:left;">
<div style="font:800 15px ${SANS};letter-spacing:3px;color:${C.text};margin:0 0 18px;">IPFX <span style="color:${C.blue};">CAPITAL</span></div>
${body}
</div></td></tr>`, `background:${C.page};`)}
</body></html>`;

const footer = (lines) => lines.map((l) => `<p style="margin:0 0 8px;font:12px/1.6 ${SANS};color:#77777f;">${esc(l)}</p>`).join('');

const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);

// job: { first_name, strategy_name }; spec: what was tested; result, note: from evaluate()/feedback()
export function reportEmail(job, spec, result, note) {
  const h = result.headline, c = result.checks, v = result.verdict;
  const colour = { strong: C.green, promising: C.blue, weak: C.amber, none: C.red, thin: C.amber }[v.key];
  const name = job.strategy_name.slice(0, 60), title = `Backtest Report — ${name}`;
  const period = `${month(h.from)} – ${month(h.to)}`;

  const top = card(title, table([
    row('Win Rate', pc(h.winRate), h.expectancyR > 0 ? C.green : C.red),
    row('Profit Factor', n2(h.profitFactor), tone(h.profitFactor, 1.3, 1)),
    row('Max Drawdown', `−${h.maxDrawdownPct.toFixed(1)}%`, C.red),
    row('Sharpe Ratio', n2(h.sharpe), tone(h.sharpe, 1, 0)),
    row('Total Trades', num(h.trades)),
    row('Test Period', period),
  ].join('')) + `<div style="border-top:1px solid ${C.line};margin:14px 0 16px;font-size:0;">&nbsp;</div>${heading('Analyst note')}${para(note.note, C.soft, 'margin:0;')}
<div style="margin:12px 0 0;font:12px ${SANS};color:#77777f;">Drawdown and return assume ${h.riskPct}% of the balance risked on each trade.</div>`);

  const verdictBlock = card('Verdict', `<div style="font:800 22px ${SANS};color:${colour};margin:0 0 8px;">${esc(v.title)}</div>${para(v.line)}` + table([
    row('Average per trade, after costs', `${sign(h.expectancyR)}R`, tone(h.expectancyR, 0.0001, 0.0001)),
    row('Total', `${sign(h.totalR, 0)}R  (${sign(h.returnPct, 0)}%)`, tone(h.totalR, 0.0001, 0.0001)),
  ].join('')) + (note.ideas.length ? `<div style="margin:14px 0 0;">${heading('Worth testing next (not yet tested)', C.amber)}${note.ideas.map((i) => para('• ' + i)).join('')}</div>` : ''));

  const list = Object.entries(result.instruments).filter(([, x]) => x.trades > 0).sort((a, b) => b[1].expectancyR - a[1].expectancyR);
  const rows = (requested) => list.filter(([, x]) => x.requested === requested).map(([s, x]) => [[s], [num(x.trades)], [pc(x.winRate, 0)], [sign(x.expectancyR) + 'R', tone(x.expectancyR, 0.0001, 0.0001)], [n2(x.profitFactor)], [`−${x.maxDrawdownPct.toFixed(1)}%`]]);
  const head = ['Market', 'Trades', 'Win', 'Per trade', 'PF', 'Max DD'];
  const ranking = card('Instrument ranking', heading('Your instruments') + grid(head, rows(true)) +
    (rows(false).length ? `<div style="margin:18px 0 0;">${heading('The same rules on our fixed comparison set', C.label)}${grid(head, rows(false))}</div>` : ''));

  const years = card('Year by year', grid(['Year', 'Trades', 'Per trade', 'Total'], Object.entries(result.breakdown.year).map(([y, x]) => [[y], [num(x.trades)], [sign(x.expectancyR) + 'R'], [sign(x.totalR, 1) + 'R', tone(x.totalR, 0.0001, 0.0001)]])));

  const check = (label, value, ok) => [[label], [value, ok == null ? C.text : ok ? C.green : C.red], [ok == null ? '–' : ok ? 'PASS' : 'FAIL', ok == null ? C.label : ok ? C.green : C.red]];
  const enough = h.trades >= 100;
  const robustness = card('Is it luck?', grid(['Check', 'Result', ''], [
    check('Older 70% of the history', sign(c.earlier.expectancyR) + 'R', has(c.earlier.expectancyR) ? c.earlier.expectancyR > 0 : null),
    check('Newest 30% of the history', sign(c.later.expectancyR) + 'R', has(c.later.expectancyR) ? c.later.expectancyR > 0 : null),
    check('Last two years', sign(c.lastTwoYears.expectancyR) + 'R', has(c.lastTwoYears.expectancyR) ? c.lastTwoYears.expectancyR > 0 : null),
    check('Costs 50% higher', sign(c.stress.expectancyR) + 'R', has(c.stress.expectancyR) ? c.stress.expectancyR > 0 : null),
    check('Without the best 5% of trades', sign(c.withoutBest5pctR, 0) + 'R', null),
    check('Without the best year', sign(c.withoutBestYearR, 0) + 'R', c.withoutBestYearR > 0),
    check('Beats random entries, same exits', has(c.randomPercentile) ? pc(c.randomPercentile, 0) : '–', has(c.randomPercentile) ? c.randomPercentile >= 0.95 : null),
    check('Nearby settings still profitable', has(c.neighboursProfitable) ? pc(c.neighboursProfitable, 0) : '–', has(c.neighboursProfitable) ? c.neighboursProfitable >= 0.7 : null),
    check('t-statistic (3 or more wanted)', n2(c.tStat), enough ? c.tStat >= 3 : null),
    check(`Deflated Sharpe (${c.trials} version${c.trials === 1 ? '' : 's'} counted)`, pc(c.dsr, 0), enough && has(c.dsr) ? c.dsr >= 0.95 : null),
  ]) + `<div style="margin:12px 0 0;">${para(c.ci ? `The average trade is very likely (95%) between ${sign(c.ci.lo)}R and ${sign(c.ci.hi)}R.` : 'Too few trades to give a range for the average.', C.label, 'margin:0;font-size:12px;')}</div>`);

  const assumptions = [...spec.assumptions, ...spec.omitted.map((o) => 'Not tested: ' + o)];
  const what = card('Exactly what was tested', para(spec.summary, C.text) +
    (assumptions.length ? assumptions.map((a) => para('• ' + a)).join('') : '') +
    (spec.unavailable_instruments.length ? para(`We have no data for: ${spec.unavailable_instruments.join(', ')}.`, C.amber) : ''));

  const sources = [...new Set(result.data.map((d) => d.source))];
  // stretches without prices are said out loud rather than quietly skipped
  const patched = result.data.filter((d) => d.filled > 0).map((d) => d.symbol);
  const holes = result.data.filter((d) => d.gaps?.length).map((d) => `${d.symbol} ${d.gaps.slice(-3).map(([a, b]) => `${day(a)} to ${day(b)}`).join(', ')}`);
  const how = card('How we tested it', [
    `Prices: ${sources.join(' and ')}, minute by minute (data ${result.data.map((d) => d.fingerprint.slice(0, 6)).join(' ')}).`,
    result.historyYears ? `${spec.timeframe === 'M1' ? '1-minute' : '5-minute'} rules are tested on the last ${result.historyYears} years of prices.` : '',
    patched.length ? `Where the first source had no prices for ${patched.join(', ')}, HistData.com bid prices with the usual spread were used.` : '',
    holes.length ? `No prices at all for: ${holes.join('; ')}.` : '',
    'Signals use completed bars only and are filled at the next minute. Buys pay the ask, sells get the bid, never tighter than IPFX spreads.',
    `Commission, slippage and a ${(SWAP_PER_YEAR * 100).toFixed(0)}% a year charge on overnight positions are taken from every trade.`,
    `If one minute touched both stop and target we counted the stop${c.ambiguous ? ` (${num(c.ambiguous)} times)` : ''}.`,
    c.lookAhead?.passed ? 'Look-ahead check passed: signals computed on cut-off history matched exactly.' : '',
  ].filter(Boolean).map((t) => para('• ' + t)).join(''));

  const legal = [
    'This is an automated test of historical prices for information only. It is not investment advice, and past results do not show what will happen next.',
    'No backtest can know what you had already seen when you wrote the rules. Before relying on it, try the strategy forward on a practice account.',
    'You received this because this address was entered on ipfxcapital.com/backtest.html. Reply to this email with questions.',
  ];
  const body = `<p style="margin:0 0 18px;font:15px/1.6 ${SANS};color:${C.soft};">Hi ${esc(job.first_name.slice(0, 60))}, here is the test of <b style="color:${C.text};">${esc(name)}</b>.</p>` +
    top + verdictBlock + ranking + years + robustness + what + how + footer(legal);

  const text = [
    `Hi ${job.first_name}, here is the test of ${name}.`, '',
    `Win rate ${pc(h.winRate)} | Profit factor ${n2(h.profitFactor)} | Max drawdown -${h.maxDrawdownPct.toFixed(1)}% | Sharpe ${n2(h.sharpe)} | Trades ${h.trades} | ${period}`, '',
    `VERDICT: ${v.title}. ${v.line}`, '', `ANALYST NOTE: ${note.note}`, ...note.ideas.map((i) => '- (untested idea) ' + i), '',
    'BY MARKET', ...list.map(([s, x]) => `${s}${x.requested ? '' : ' (comparison)'}: ${x.trades} trades, ${sign(x.expectancyR)}R a trade`), '',
    'WHAT WAS TESTED', spec.summary, ...assumptions.map((a) => '- ' + a), '', ...legal,
  ].join('\n');
  return { subject: `Your backtest: ${name} — ${v.title}`, html: shell(title, `${v.title}. ${note.note}`.slice(0, 140), body), text };
}

// When the rules cannot be tested as written: say why and ask for what is missing.
export function cannotTestEmail(job, reason) {
  const name = job.strategy_name.slice(0, 60), title = `Backtest request — ${name}`;
  const body = `<p style="margin:0 0 18px;font:15px/1.6 ${SANS};color:${C.soft};">Hi ${esc(job.first_name.slice(0, 60))},</p>` +
    card(title, heading('We need one more thing', C.amber) + para(reason, C.text) + para('Send the request again with that added and we will run it. Rules we can test read like: "On H1, buy when EMA 20 crosses above EMA 50; stop 2 x ATR; target 2R."', C.soft, 'margin:0;') +
      `<div style="margin:18px 0 0;"><a href="https://ipfxcapital.com/backtest.html" style="display:inline-block;background:${C.blue};color:#fff;font:700 14px ${SANS};text-decoration:none;padding:12px 20px;border-radius:10px;">Send it again →</a></div>`) +
    footer(['You received this because this address was entered on ipfxcapital.com/backtest.html.']);
  return { subject: `Your backtest: ${name} — one more detail needed`, html: shell(title, reason, body), text: `Hi ${job.first_name},\n\nWe need one more thing before we can test ${name}:\n${reason}\n\nhttps://ipfxcapital.com/backtest.html` };
}
