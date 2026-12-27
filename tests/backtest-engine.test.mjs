// The hub backtester (hub/backtest): fills and costs worked by hand, no look-ahead, and the statistics on made-up prices
// where the right answer is known.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { toColumns, writeSeries, readSeries } from '../hub/backtest/store.mjs';
import { parseFxcm, parseHistData, findGaps, fillRows } from '../hub/backtest/fetch-data.mjs';
import { quotes, bars, tradingDay, offset } from '../hub/backtest/market.mjs';
import { context, buildSignals } from '../hub/backtest/signals.mjs';
import { simulate } from '../hub/backtest/engine.mjs';
import { instrument, validateSpec } from '../hub/backtest/spec.mjs';
import { evaluate, feedback, lookAheadCheck, neighbours, equity, recent } from '../hub/backtest/evaluate.mjs';
import { reportEmail } from '../hub/backtest/report.mjs';
import { rng } from '../research/strategy-engine/stats.mjs';

const utc = (s) => Date.parse(s + 'Z') / 1000;
const none = { type: 'none', name: '', value: 0, period: 0, period2: 0, mult: 0, offset: 0, timeframe: 'signal', smooth: 0 };
export const num = (value) => ({ term: { ...none, type: 'number', value }, plus: none, plus_factor: 0 });
export const price = (name, extra = {}) => ({ term: { ...none, type: 'price', name, ...extra }, plus: none, plus_factor: 0 });
export const ind = (name, period, extra = {}) => ({ term: { ...none, type: 'indicator', name, period, ...extra }, plus: none, plus_factor: 0 });
export const when = (left, op, right) => [{ all: [{ left, op, right }] }];
export const spec = (over = {}) => ({
  status: 'ok', reason: '', summary: 'test', instruments: ['EURUSD'], unavailable_instruments: [], timeframe: 'M1', direction: 'both',
  long_entry: [], short_entry: [], long_exit: [], short_exit: [], stop: { type: 'pips', value: 10, period: 0 },
  target: { type: 'rr', value: 2, period: 0 }, trail: { type: 'none', value: 0, period: 0 }, breakeven_at_r: 0, max_bars: 0, max_trades_per_day: 0,
  session: { zone: 'any', from: '00:00', to: '24:00', days: [], close_at_end: false }, risk_percent: 0, assumptions: [], omitted: [], ...over,
});

// minutes from [o, h, l, c] mid prices with a fixed spread
function minutes(list, start = utc('2024-03-04T10:00:00'), spread = 0.0002) {
  const rows = list.map(([o, h, l, c], i) => [start + i * 60, o - spread / 2, h - spread / 2, l - spread / 2, c - spread / 2, o + spread / 2, h + spread / 2, l + spread / 2, c + spread / 2]);
  return toColumns(rows, true).cols;
}
const flat = (p) => [p, p + 0.00005, p - 0.00005, p];
// Buy when a bar closes above 1.1000. 60 quiet bars first, so the engine's warm-up (at least 150 bars) is passed.
function trade(after, over = {}) {
  const lead = Array.from({ length: 160 }, () => flat(1.0990));
  const q = quotes(minutes([...lead, [1.0990, 1.1006, 1.0990, 1.1005], ...after]), 0.0002);
  const s = spec({ long_entry: when(price('close'), '>', num(1.1000)), ...over });
  const ctx = context(q, 'M1');
  return simulate(ctx, s, buildSignals(s, ctx), instrument('EURUSD'));
}
const slip = (p) => p * 0.3 / 10_000;
const commission = (p) => (6 / 100_000) * p / 1.15;
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('a buy fills at the next open on the ask, and pays slippage and commission', () => {
  const { trades: [t] } = trade([flat(1.1010), [1.1012, 1.1050, 1.1011, 1.1045], flat(1.1045)]);
  const entry = 1.1011 + slip(1.1011); // ask = mid 1.1010 + 1 pip
  close(t.entry, entry, 1e-6);
  assert.equal(t.reason, 'target');
  close(t.exit, entry + 0.0020);
  close(t.r, (0.0020 - commission(entry)) / 0.0010, 1e-4);
});

test('a minute touching stop and target counts as the stop, and is counted', () => {
  const { trades: [t], stats } = trade([flat(1.1010), [1.1010, 1.1050, 1.0980, 1.1000], flat(1.1000)]);
  assert.equal(t.reason, 'stop');
  assert.equal(stats.ambiguous, 1);
  assert.ok(t.r < -1, 'a stopped trade loses more than 1R once costs are in');
});

test('a gap through the stop fills where the price went, not at the stop', () => {
  const { trades: [t] } = trade([flat(1.1010), [1.0951, 1.0955, 1.0950, 1.0952], flat(1.0952)]);
  assert.equal(t.reason, 'stop_gap');
  close(t.exit, 1.0950 - slip(1.095), 1e-5); // bid at the open
  assert.ok(t.r < -5);
});

test('a buy is stopped by the bid, not the middle price', () => {
  const entry = 1.1011 + slip(1.1011), stop = entry - 0.0010;
  // the low's middle price stays above the stop but its bid goes under it
  const { trades: [t] } = trade([flat(1.1010), [1.1010, 1.1011, stop + 0.00005, 1.1008], flat(1.1008)]);
  assert.equal(t.reason, 'stop');
});

test('a night held is charged, Wednesday three times', () => {
  const lead = Array.from({ length: 160 }, () => flat(1.0990));
  const start = utc('2024-03-06T17:00:00'); // a Wednesday; the 17:00 New York roll is 22:00 UTC
  const a = minutes([...lead, [1.0990, 1.1006, 1.0990, 1.1005], flat(1.1010)], start);
  const rows = [];
  for (let i = 0; i < a.n; i++) rows.push([a.time[i], a.bo[i], a.bh[i], a.bl[i], a.bc[i], a.ao[i], a.ah[i], a.al[i], a.ac[i]]);
  rows.push([utc('2024-03-07T09:00:00'), 1.1030, 1.1040, 1.1029, 1.1035, 1.1032, 1.1042, 1.1031, 1.1037]);
  rows.push([utc('2024-03-07T09:01:00'), 1.1035, 1.1036, 1.1034, 1.1035, 1.1037, 1.1038, 1.1036, 1.1037]);
  const q = quotes(toColumns(rows, true).cols, 0.0002);
  const s = spec({ long_entry: when(price('close'), '>', num(1.1000)) });
  const ctx = context(q, 'M1');
  const [t] = simulate(ctx, s, buildSignals(s, ctx), instrument('EURUSD')).trades;
  assert.equal(t.nights, 3);
});

test('a higher timeframe shows only bars that had closed', () => {
  const rows = [];
  for (let i = 0; i < 3 * 1440; i++) { const p = 1 + Math.floor(i / 60) / 1000; rows.push([utc('2024-03-04T00:00:00') + i * 60, p, p, p, p]); }
  const q = quotes(toColumns(rows, false).cols, 0.0002);
  const ctx = context(q, 'M15');
  const h1 = ctx.series({ ...none, type: 'price', name: 'close', timeframe: 'H1' });
  const at = (s) => ctx.bars.findIndex((b) => b.end === utc(s));
  close(h1[at('2024-03-04T02:45:00')], 1.001 + 0.0001, 1e-6); // the 01:00 bar; 02:00 is still forming
  close(h1[at('2024-03-04T03:00:00')], 1.002 + 0.0001, 1e-6);
});

test('the trading day rolls at 17:00 New York, summer and winter', () => {
  assert.equal(offset('NewYork', utc('2024-01-15T12:00:00')), -5 * 3600);
  assert.equal(offset('NewYork', utc('2024-07-15T12:00:00')), -4 * 3600);
  assert.equal(offset('London', utc('2024-03-31T02:00:00')), 3600);
  assert.equal(tradingDay(utc('2024-01-15T21:59:00')) + 1, tradingDay(utc('2024-01-15T22:00:00')));
  assert.equal(tradingDay(utc('2024-07-15T20:59:00')) + 1, tradingDay(utc('2024-07-15T21:00:00')));
});

test('source files are read with their own clocks, and prices survive the disk format', () => {
  const fx = parseFxcm(Buffer.from('DateTime,BidOpen,BidHigh,BidLow,BidClose,AskOpen,AskHigh,AskLow,AskClose\n03/03/2024 22:03:00.000,1.1,1.2,1.0,1.1,1.3,1.4,1.2,1.3\n'));
  assert.deepEqual(fx[0], [utc('2024-03-03T22:03:00'), 1.1, 1.2, 1, 1.1, 1.3, 1.4, 1.2, 1.3]);
  const hd = parseHistData('20240103 170000;2000.5;2001;2000;2000.7;0\n');
  assert.equal(hd[0][0], utc('2024-01-03T22:00:00'));
  // the second source's clock: New York summer time up to 2018, European from 2019
  const at = (stamp) => parseHistData(`${stamp} 170000;1;1;1;1;0\n`)[0][0];
  assert.equal(at('20160320'), utc('2016-03-20T21:00:00'));
  assert.equal(at('20160705'), utc('2016-07-05T21:00:00'));
  assert.equal(at('20230320'), utc('2023-03-20T22:00:00'));
  assert.equal(at('20230705'), utc('2023-07-05T21:00:00'));
  const { cols, issues } = toColumns([hd[0], hd[0], [hd[0][0] + 60, 5, 4, 6, 5]], false);
  assert.deepEqual([cols.n, issues.duplicates, issues.invalid], [1, 1, 1]);
  const path = join(fs.mkdtempSync(join(os.tmpdir(), 'bt-')), 'x.bin');
  writeSeries(path, cols);
  const back = readSeries(path);
  assert.deepEqual([back.n, back.hasAsk, back.time[0]], [1, false, hd[0][0]]);
  close(back.bc[0], 2000.7, 1e-3);
});

// ---------------------------------------------------------------- made-up markets
// A random walk; `drift` adds trending spells that last about `spell` minutes, which a moving-average cross can catch.
function market(years, { seed = 1, drift = 0, spell = 3 * 1440 } = {}) {
  const r = rng(seed), rows = [];
  let p = 1.1, dir = 1;
  const gauss = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  for (let t = utc('2018-01-01T00:00:00'); t < utc('2018-01-01T00:00:00') + years * 365.25 * 86400; t += 60) {
    if (((t / 86400 + 4) % 7 | 0) >= 5) continue; // no weekends
    if (r() < 1 / spell) dir = r() < 0.5 ? -1 : 1;
    const o = p, c = p + 0.00008 * gauss() + dir * drift, h = Math.max(o, c) + Math.abs(gauss()) * 0.00003, l = Math.min(o, c) - Math.abs(gauss()) * 0.00003;
    rows.push([t, o, h, l, c]); p = c;
  }
  return { q: quotes(toColumns(rows, false).cols, 0.0002), meta: { source: 'histdata', from: rows[0][0], to: rows.at(-1)[0], rows: rows.length, fingerprint: 'test', missing: [] } };
}
const cross = spec({
  timeframe: 'H1', stop: { type: 'atr', value: 2, period: 14 }, target: { type: 'rr', value: 2, period: 0 },
  long_entry: when(ind('ema', 20), 'crosses_above', ind('ema', 50)), short_entry: when(ind('ema', 20), 'crosses_below', ind('ema', 50)),
});
const only = (m) => (s) => (s === 'EURUSD' ? m : null);

test('signals on cut-off history match the full history', () => {
  const { q } = market(1, { seed: 3 });
  const s = spec({ ...cross, long_entry: when(ind('ema', 20), 'crosses_above', ind('sma', 30, { timeframe: 'D1' })), short_entry: when(price('close'), '<', ind('window_low', 0, { period2: 420 })), session: { zone: 'London', from: '07:00', to: '16:00', days: [1, 2, 3, 4, 5], close_at_end: true } });
  const ctx = context(q, 'H1', 'London');
  const result = lookAheadCheck(q, validateSpec(s), ctx, buildSignals(s, ctx));
  assert.equal(result.passed, true);
  assert.ok(result.compared > 1000);
});

test('on a random walk the strategy loses about what trading costs, and is not called an edge', () => {
  const m = market(4, { seed: 11 });
  const out = evaluate(validateSpec(structuredClone(cross)), { load: only(m), randomCount: 20 });
  assert.ok(out.headline.trades > 150, String(out.headline.trades));
  assert.ok(Math.abs(out.headline.expectancyR + out.checks.avgCostR) < 0.2, `${out.headline.expectancyR} against costs ${out.checks.avgCostR}`);
  assert.notEqual(out.verdict.key, 'strong');
  assert.equal(out.checks.lookAhead.passed, true);
});

test('a planted trend is found', () => {
  const m = market(5, { seed: 5, drift: 0.000012, spell: 2 * 1440 });
  const out = evaluate(validateSpec({ ...structuredClone(cross), timeframe: 'M15' }), { load: only(m), randomCount: 40 });
  assert.ok(out.headline.expectancyR > 0.1, String(out.headline.expectancyR));
  assert.ok(out.checks.tStat > 2);
  assert.ok(out.checks.randomPercentile > 0.9, String(out.checks.randomPercentile));
  assert.ok(['strong', 'promising'].includes(out.verdict.key), out.verdict.key + ' ' + out.headline.trades);
  const note = feedback(out);
  assert.ok(note.note.startsWith(out.verdict.line));
  const mail = reportEmail({ first_name: '<b>Al</b>', strategy_name: 'Cross <script>' }, cross, out, note);
  assert.ok(!mail.html.includes('<script>') && !mail.html.includes('<b>Al</b>'), 'their words are escaped');
  for (const part of ['Win Rate', 'Profit Factor', 'Max Drawdown', 'Sharpe Ratio', 'Total Trades', 'Test Period', 'Analyst note']) assert.ok(mail.html.includes(part), part);
  assert.ok(!/NaN|undefined|Infinity/.test(mail.html), 'no unfinished numbers');
  if (process.env.BACKTEST_PREVIEW) fs.writeFileSync(process.env.BACKTEST_PREVIEW, mail.html);
});

test('counting more versions lowers the deflated Sharpe ratio', () => {
  const m = market(4, { seed: 5, drift: 0.000002 });
  const one = evaluate(structuredClone(cross), { load: only(m), randomCount: 5 });
  const many = evaluate(structuredClone(cross), { load: only(m), randomCount: 5, trials: [0.05, -0.02, 0.09, 0.01, -0.06, 0.08] });
  assert.ok(many.checks.dsr < one.checks.dsr);
});

test('nearby settings move one thing at a time', () => {
  const list = neighbours(cross);
  assert.deepEqual([...new Set(list.map((x) => x.what))], ['ema:20', 'ema:50', 'stop', 'target']);
  assert.equal(list[0].spec.long_entry[0].all[0].left.term.period, 16);
  assert.equal(list[0].spec.short_entry[0].all[0].left.term.period, 16);
  assert.equal(cross.long_entry[0].all[0].left.term.period, 20, 'the original is left alone');
});

test('rules that cannot be run are refused', () => {
  assert.throws(() => validateSpec(spec({ instruments: [] , long_entry: when(price('close'), '>', num(1)) })), /no instrument/);
  assert.throws(() => validateSpec(spec()), /no entry rule/);
  assert.throws(() => validateSpec(spec({ long_entry: when(ind('ema', 0), '>', num(1)) })), /length/);
  assert.throws(() => validateSpec(spec({ status: 'cannot_test', reason: 'Order flow is not available.' })), /Order flow/);
});

test('gaps longer than a holiday are found and filled from the second source only inside the gap', () => {
  const day = 86400, times = [0, 60, 3 * day, 3 * day + 60, 20 * day];
  assert.deepEqual(findGaps(times), [[3 * day + 60, 20 * day]]);
  const hist = [[3 * day, 1, 2, 0.5, 1.5], [10 * day, 1, 2, 0.5, 1.5], [20 * day, 1, 2, 0.5, 1.5]];
  assert.deepEqual(fillRows(findGaps(times), hist), [[10 * day, 1, 2, 0.5, 1.5, 1, 2, 0.5, 1.5]]);
});

test('drawdown is that of an account risking a share of its balance, so it cannot pass 100%', () => {
  const t0 = Date.parse('2024-03-04T12:00:00Z') / 1000;
  const losses = Array.from({ length: 400 }, (_, i) => ({ exitTime: t0 + i * 86400, r: -1 }));
  const eq = equity([{ trades: losses, marks: new Map(), worst: new Map() }], losses.map((t) => tradingDay(t.exitTime - 60)), 0.5);
  assert.ok(Math.abs(eq.maxDrawdownPct - 100 * (1 - 0.995 ** 400)) < 1e-6, String(eq.maxDrawdownPct));
  assert.ok(eq.returnPct > -100 && eq.returnPct < -80);
});

test('fine timeframes are cut to their most recent years', () => {
  const day = 86400, cols = toColumns(Array.from({ length: 10 }, (_, i) => [i * 100 * day, 1, 1, 1, 1]), false).cols;
  const cut = recent(cols, 1);
  assert.deepEqual([cut.n, cut.time[0], cut.bc.length], [4, 600 * day, 4]);
  assert.equal(recent(cols, undefined).n, 10);
});
