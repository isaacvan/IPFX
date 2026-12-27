// From a rule specification to a verdict. The rules are tested exactly as given and never optimised; every variation run
// here is a check on the result, not a search for a better one. Each check answers one bias in BIASES.md.
import fs from 'node:fs';
import crypto from 'node:crypto';
import * as S from '../../research/strategy-engine/stats.mjs';
import { readSeries, seriesPath } from './store.mjs';
import { SOURCE_NAMES } from './fetch-data.mjs';
import { instrument } from './spec.mjs';
import { quotes, tradingDay, TF_SECONDS } from './market.mjs';
import { context, buildSignals } from './signals.mjs';
import { simulate, SWAP_PER_YEAR } from './engine.mjs';

export const BASKET = ['EURUSD', 'USDJPY', 'GBPJPY', 'XAUUSD']; // shown for every strategy, whatever was asked for
export const DEFAULT_RISK = 0.5;
const YEAR = 365.25 * 86400;
const mean = (x) => (x.length ? S.sum(x) / x.length : null);

export function specHash(spec) {
  const rules = [spec.timeframe, spec.long_entry, spec.short_entry, spec.long_exit, spec.short_exit, spec.stop, spec.target, spec.trail,
    spec.breakeven_at_r, spec.max_bars, spec.max_trades_per_day, spec.session];
  return crypto.createHash('sha256').update(JSON.stringify(rules)).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------- numbers from a set of runs
// Daily results in R: closed trades plus what is open at each day's end. The drawdown is that of an account risking
// riskPct of its current balance on each trade (so it can never pass 100%), and also sees the worst open loss of the day.
export function equity(runs, days, riskPct = DEFAULT_RISK) {
  const closed = new Map(), mark = new Map(), worst = new Map();
  for (const run of runs) {
    for (const t of run.trades) { const d = tradingDay(t.exitTime - 60); closed.set(d, (closed.get(d) || 0) + t.r); }
    for (const [d, v] of run.marks) mark.set(d, (mark.get(d) || 0) + v);
    for (const [d, v] of run.worst) worst.set(d, (worst.get(d) || 0) + v);
  }
  const f = riskPct / 100;
  let cum = 0, prev = 0, balance = 1, peak = 1, dd = 0;
  const daily = [];
  for (const d of days) {
    const before = balance;
    cum += closed.get(d) || 0;
    balance *= Math.max(0, 1 + f * (closed.get(d) || 0));
    const e = cum + (mark.get(d) || 0), value = balance * Math.max(0, 1 + f * (mark.get(d) || 0));
    const low = Math.max(0, Math.min(value, before * (1 + f * (worst.get(d) || 0))));
    dd = Math.max(dd, 1 - low / peak);
    peak = Math.max(peak, value);
    daily.push(e - prev); prev = e;
  }
  return { daily, maxDrawdownPct: 100 * dd, returnPct: 100 * (balance - 1) };
}

// Annualised Sharpe ratio of daily results, marked down when one day's result carries into the next (Lo 2002).
export function annualSharpe(daily) {
  const sd = S.std(daily);
  if (!(sd > 0)) return 0;
  const m = S.mean(daily), n = daily.length, L = 5;
  let adj = 1;
  for (let k = 1; k <= L && k < n; k++) {
    let c = 0;
    for (let i = k; i < n; i++) c += (daily[i] - m) * (daily[i - k] - m);
    adj += 2 * (1 - k / (L + 1)) * (c / ((n - 1) * sd * sd));
  }
  return (m / sd) * Math.sqrt(252 / Math.max(1, adj)); // never marked up
}

export function brief(trades) {
  const r = trades.map((t) => t.r), wins = r.filter((x) => x > 0), lost = -S.sum(r.filter((x) => x <= 0));
  return {
    trades: r.length, winRate: r.length ? wins.length / r.length : null, expectancyR: mean(r), totalR: S.sum(r),
    profitFactor: lost > 0 ? S.sum(wins) / lost : null,
  };
}
const split = (trades, key) => {
  const g = {};
  for (const t of trades) (g[key(t)] ??= []).push(t);
  return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, brief(v)]));
};
const sessionOf = (t) => { const h = Math.floor((t.entryTime % 86400) / 3600); return h < 7 ? 'Asia (00–07 UTC)' : h < 13 ? 'London (07–13 UTC)' : h < 21 ? 'New York (13–21 UTC)' : 'Late (21–24 UTC)'; };

// ---------------------------------------------------------------- variations
const BOUNDED = new Set(['rsi', 'stoch_k', 'stoch_d', 'adx', 'cci', 'williams_r']);
// Nearby settings: each indicator length, level, stop and target moved down and up on its own.
export function neighbours(spec) {
  const edits = new Map(); // what -> function(copy, factor)
  const eachCondition = (s, fn) => { for (const k of ['long_entry', 'short_entry', 'long_exit', 'short_exit']) for (const g of s[k]) for (const c of g.all) fn(c); };
  eachCondition(spec, (c) => {
    for (const o of [c.left, c.right]) for (const t of [o.term, o.plus]) {
      if (t.type !== 'indicator' || t.name.startsWith('window_') || !(t.period > 1)) continue;
      const { name, period } = t;
      edits.set(`${name}:${period}`, (s, f) => eachCondition(s, (cc) => { for (const oo of [cc.left, cc.right]) for (const tt of [oo.term, oo.plus]) if (tt.name === name && tt.period === period) tt.period = Math.max(2, Math.round(period * f)); }));
    }
    if (c.left.term.type === 'indicator' && BOUNDED.has(c.left.term.name) && c.right.term.type === 'number' && c.right.term.value !== 0) {
      const { name } = c.left.term, v = c.right.term.value;
      edits.set(`level:${name}:${v}`, (s, f) => eachCondition(s, (cc) => { if (cc.left.term.name === name && cc.right.term.type === 'number' && cc.right.term.value === v) cc.right.term.value = v * (f < 1 ? 0.9 : 1.1); }));
    }
  });
  if (spec.stop.type === 'swing') edits.set('stop', (s, f) => { s.stop.period = Math.max(2, Math.round(s.stop.period * f)); });
  else edits.set('stop', (s, f) => { s.stop.value *= f; });
  if (spec.target.type !== 'none') edits.set('target', (s, f) => { s.target.value *= f; });
  const out = [];
  for (const [what, edit] of [...edits].slice(0, 8)) for (const f of [0.8, 1.25]) { const s = structuredClone(spec); edit(s, f); out.push({ what, factor: f, spec: s }); }
  return out;
}

// The same exits with entries at random moments: what luck and the exit rules alone would have made.
function randomRuns(ctx, spec, sig, inst, real, count, seed) {
  const eligible = []; for (let i = sig.warmup; i < ctx.bars.length; i++) if (sig.allowed[i]) eligible.push(i);
  const held = S.sum(real.trades.map((t) => (t.exitTime - t.entryTime) / TF_SECONDS[spec.timeframe]));
  const p = Math.min(0.9, real.trades.length / Math.max(1, eligible.length - held));
  const longShare = real.trades.filter((t) => t.side > 0).length / real.trades.length;
  const random = S.rng(seed), out = [];
  for (let run = 0; run < count; run++) {
    const long = new Uint8Array(ctx.bars.length), short = new Uint8Array(ctx.bars.length);
    for (const i of eligible) if (random() < p) (random() < longShare ? long : short)[i] = 1;
    out.push(simulate(ctx, spec, { ...sig, long, short }, inst).trades);
  }
  return out;
}

// Signals computed on history cut off early must equal those computed on all of it, up to the cut.
export function lookAheadCheck(q, spec, full, fullSig) {
  let compared = 0;
  for (const share of [0.4, 0.65, 0.9]) {
    const cut = context(q, spec.timeframe, spec.session.zone, Math.floor(q.n * share));
    const sig = buildSignals(spec, cut);
    for (const k of ['long', 'short', 'longExit', 'shortExit', 'allowed']) for (let i = 0; i < cut.bars.length; i++) {
      if (sig[k][i] !== fullSig[k][i]) return { passed: false, at: full.bars[i].end, field: k };
      compared++;
    }
  }
  return { passed: true, compared };
}

// ---------------------------------------------------------------- data
// The finest timeframes are tested on their most recent years only (the whole history does not fit in the server's
// memory). Fixed per timeframe before any result is seen, and said in the report.
export const HISTORY_YEARS = { M1: 4, M5: 8 };
// The columns from `years` before the last minute onwards.
export function recent(cols, years) {
  if (!years) return cols;
  const start = cols.time[cols.n - 1] - years * YEAR;
  let lo = 0, hi = cols.n - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cols.time[mid] < start) lo = mid + 1; else hi = mid; }
  const out = { n: cols.n - lo, hasAsk: cols.hasAsk };
  for (const [k, v] of Object.entries(cols)) if (ArrayBuffer.isView(v)) out[k] = v.subarray(lo);
  return out;
}

export function loadInstrument(dataDir, symbol, years) {
  const path = seriesPath(dataDir, symbol);
  if (!fs.existsSync(path)) return null;
  const meta = JSON.parse(fs.readFileSync(path.replace(/\.bin$/, '.json'), 'utf8'));
  const cols = recent(readSeries(path), years), from = cols.time[0];
  return { q: quotes(cols, instrument(symbol).spread), meta: { ...meta, from, rows: cols.n, gaps: (meta.gaps ?? []).filter((g) => g[1] > from) } };
}

// ---------------------------------------------------------------- the whole test
// trials: the Sharpe ratios of the other strategies this person has submitted (they are charged for).
export function evaluate(spec, { dataDir, trials = [], load = (s) => loadInstrument(dataDir, s, HISTORY_YEARS[spec.timeframe]), randomCount = null, log = () => {} }) {
  const risk = spec.risk_percent > 0 ? spec.risk_percent : DEFAULT_RISK;
  const wanted = spec.instruments, all = [...new Set([...wanted, ...BASKET])];
  const perInstrument = {}, runs = [], stressRuns = [], random = [], near = [];
  const days = new Set(), data = [];
  let lookAhead = null, ambiguous = 0, tight = 0, from = Infinity, to = 0;
  const variations = neighbours(spec);
  const count = randomCount ?? { M1: 20, M5: 40, M15: 60 }[spec.timeframe] ?? 100;

  for (const symbol of all) {
    const got = load(symbol);
    if (!got) continue;
    const { q, meta } = got, inst = instrument(symbol), main = wanted.includes(symbol);
    log('testing', symbol, q.n, 'minutes');
    const ctx = context(q, spec.timeframe, spec.session.zone);
    const sig = buildSignals(spec, ctx);
    const run = simulate(ctx, spec, sig, inst);
    const mine = [...new Set(Array.from(q.time, tradingDay))];
    const eq = equity([run], mine, risk);
    perInstrument[symbol] = { ...brief(run.trades), requested: main, maxDrawdownPct: eq.maxDrawdownPct, sharpe: annualSharpe(eq.daily), from: meta.from, to: meta.to };
    data.push({ symbol, source: SOURCE_NAMES[meta.source] ?? meta.source, from: meta.from, to: meta.to, minutes: meta.rows, fingerprint: meta.fingerprint, missing: meta.missing?.length ?? 0, filled: meta.filled ?? 0, gaps: meta.gaps ?? [] });
    if (!main) continue;

    runs.push(run); mine.forEach((d) => days.add(d));
    from = Math.min(from, meta.from); to = Math.max(to, meta.to);
    ambiguous += run.stats.ambiguous; tight += run.stats.skippedTightStop;
    lookAhead ??= lookAheadCheck(q, spec, ctx, sig);
    stressRuns.push(simulate(ctx, spec, sig, inst, { costMultiplier: 1.5 }));
    if (run.trades.length >= 20) random.push(randomRuns(ctx, spec, sig, inst, run, count, 1000 + random.length));
    // variations keep the timeframe and zone, so they reuse the bars already built
    variations.forEach((v, n) => { (near[n] ??= []).push(...simulate(ctx, v.spec, buildSignals(v.spec, ctx), inst).trades); });
  }
  if (!runs.length) throw new Error('no price data for any requested instrument');

  const trades = runs.flatMap((r) => r.trades).sort((a, b) => a.exitTime - b.exitTime);
  const calendar = [...days].sort((a, b) => a - b);
  const eq = equity(runs, calendar, risk);
  const headline = {
    ...brief(trades), sharpe: annualSharpe(eq.daily), maxDrawdownPct: eq.maxDrawdownPct, returnPct: eq.returnPct, riskPct: risk,
    from, to, years: (to - from) / YEAR,
  };

  const r = trades.map((t) => t.r), cutoff = from + 0.7 * (to - from);
  const byYear = split(trades, (t) => new Date(t.exitTime * 1000).getUTCFullYear());
  const sorted = [...r].sort((a, b) => b - a), bestYear = Math.max(0, ...Object.values(byYear).map((y) => y.totalR));
  const sharpeDaily = S.sharpe(eq.daily);
  const sharpes = [...trials, sharpeDaily];
  const mines = random.length ? Array.from({ length: random[0].length }, (_, n) => mean(random.flatMap((list) => list[n]).map((t) => t.r)) ?? 0) : [];
  const nearShare = near.length ? near.filter((list) => mean(list.map((t) => t.r)) > 0).length / near.length : null;
  const checks = {
    tStat: r.length > 1 ? S.tStat(r) : 0,
    ci: r.length > 20 ? S.bootstrapMeanCI(r, { meanBlock: 5 }) : null,
    psr: eq.daily.length > 2 && trades.length > 1 ? S.psrOf(eq.daily) : null,
    dsr: trades.length > 1 ? (sharpes.length > 1 ? S.dsr(eq.daily, sharpes.length, S.variance(sharpes)) : S.psrOf(eq.daily)) : null,
    trials: sharpes.length,
    earlier: brief(trades.filter((t) => t.entryTime < cutoff)),
    later: brief(trades.filter((t) => t.entryTime >= cutoff)),
    lastTwoYears: brief(trades.filter((t) => t.entryTime >= to - 2 * YEAR)),
    stress: brief(stressRuns.flatMap((x) => x.trades)),
    withoutBest5pctR: S.sum(sorted.slice(Math.ceil(sorted.length * 0.05))),
    withoutBestYearR: S.sum(r) - bestYear,
    randomPercentile: mines.length && headline.expectancyR != null ? mines.filter((m) => m < headline.expectancyR).length / mines.length : null,
    randomRuns: mines.length, randomExpectancyR: mines.length ? mean(mines) : null,
    neighbours: near.length, neighboursProfitable: nearShare,
    lookAhead, ambiguous, skippedTightStop: tight,
    avgCostR: mean(trades.map((t) => t.costR)),
  };
  const breakdown = {
    year: byYear, side: split(trades, (t) => (t.side > 0 ? 'Buys' : 'Sells')), session: split(trades, sessionOf),
    adx: split(trades.filter((t) => t.adx != null), (t) => (t.adx > 25 ? 'ADX above 25' : 'ADX 25 or below')),
  };
  return {
    headline, checks, breakdown, instruments: perInstrument, data, verdict: verdict(headline, checks), sharpeDaily,
    hash: specHash(spec), timeframe: spec.timeframe, historyYears: HISTORY_YEARS[spec.timeframe] ?? null, assumptionsOfEngine: { swapPerYear: SWAP_PER_YEAR },
  };
}

export function verdict(h, c) {
  if (c.lookAhead && !c.lookAhead.passed) throw new Error('look-ahead check failed: the result cannot be trusted');
  if (h.trades < 100 || h.years < 3) return { key: 'thin', title: 'Not enough evidence', line: `${h.trades} trades over ${h.years.toFixed(1)} years is too few to tell skill from luck.` };
  if (!(h.expectancyR > 0)) return { key: 'none', title: 'No edge after costs', line: 'On average each trade lost money once spread, slippage and commission were paid.' };
  const strong = c.tStat >= 3 && c.dsr >= 0.95 && c.later.expectancyR > 0 && c.lastTwoYears.expectancyR > 0 && c.stress.expectancyR > 0 &&
    c.randomPercentile >= 0.95 && c.neighboursProfitable >= 0.7 && c.withoutBestYearR > 0;
  if (strong) return { key: 'strong', title: 'Edge holds up', line: 'It passed every check we run. That is rare, and still no promise about the future.' };
  if (c.tStat >= 2 && c.later.expectancyR > 0 && c.stress.expectancyR > 0) return { key: 'promising', title: 'Promising, not proven', line: 'Profitable after costs, but it did not pass every check.' };
  return { key: 'weak', title: 'Weak: could be luck', line: 'Profitable on paper, but by too little to rule out chance.' };
}

// ---------------------------------------------------------------- the written note
const pct = (x) => Math.round(x * 100) + '%';
const R = (x) => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2) + 'R';
const join = (a) => (a.length < 2 ? a[0] : a.slice(0, -1).join(', ') + ' and ' + a.at(-1));

// Sentences chosen by fixed thresholds, so the advice cannot be bent to flatter a result.
export function feedback(result) {
  const { headline: h, checks: c, breakdown: b, instruments } = result;
  const note = [result.verdict.line], ideas = [];
  const asked = Object.entries(instruments).filter(([, v]) => v.requested && v.trades >= 30).sort((x, y) => y[1].expectancyR - x[1].expectancyR);
  const good = asked.filter(([, v]) => v.expectancyR > 0.02).slice(0, 2), bad = asked.filter(([, v]) => v.expectancyR < 0).slice(-1);
  if (asked.length > 1 && (good.length || bad.length)) {
    note.push([good.length ? `Strongest on ${join(good.map(([s]) => s))}` : '', bad.length ? `${good.length ? 'weakest' : 'Weakest'} on ${bad[0][0]} (${R(bad[0][1].expectancyR)} a trade)` : ''].filter(Boolean).join(', ') + '.');
  }
  const losing = Object.entries(b.year).filter(([, v]) => v.totalR < 0).map(([y]) => y);
  if (losing.length && h.expectancyR > 0) note.push(`It lost money in ${join(losing.slice(-4))}.`);
  const gap = (groups, label, idea) => {
    const list = Object.entries(groups).filter(([, v]) => v.trades >= 50).sort((x, y) => y[1].expectancyR - x[1].expectancyR);
    if (list.length < 2 || list[0][1].expectancyR - list.at(-1)[1].expectancyR < 0.08 || list[0][1].expectancyR <= 0) return;
    ideas.push(`${label(list[0], list.at(-1))} ${idea(list[0][0])}`);
  };
  gap(b.adx, (x, y) => `Trades with ${x[0]} averaged ${R(x[1].expectancyR)} against ${R(y[1].expectancyR)}.`, (k) => `Try an ADX filter (${k === 'ADX above 25' ? 'ADX > 25' : 'ADX < 25'}).`);
  gap(b.session, (x, y) => `${x[0]} entries averaged ${R(x[1].expectancyR)}, ${y[0]} ${R(y[1].expectancyR)}.`, () => 'Try limiting the trading hours.');
  gap(b.side, (x, y) => `${x[0]} averaged ${R(x[1].expectancyR)}, ${y[0].toLowerCase()} ${R(y[1].expectancyR)}.`, () => 'Try a higher-timeframe trend filter.');
  if (c.avgCostR > 0.12) ideas.push(`Costs take ${c.avgCostR.toFixed(2)}R from every trade. A wider stop or a higher timeframe would shrink that share.`);
  if (h.maxDrawdownPct > 5 && h.expectancyR > 0) ideas.push(`The worst fall was ${h.maxDrawdownPct.toFixed(1)}% at ${h.riskPct}% risk, beyond a 5% drawdown limit. About ${Math.max(0.05, Math.floor((h.riskPct * 4) / h.maxDrawdownPct * 20) / 20).toFixed(2)}% risk would have kept it near 4%.`);
  if (c.neighboursProfitable != null && c.neighboursProfitable < 0.5 && h.expectancyR > 0) note.push(`Only ${pct(c.neighboursProfitable)} of nearby settings also made money, so the result leans on exact numbers.`);
  if (c.randomPercentile != null && h.expectancyR > 0 && c.randomPercentile < 0.9) note.push(`Random entries with the same exits did as well ${pct(1 - c.randomPercentile)} of the time.`);
  return { note: note.join(' '), ideas: ideas.slice(0, 3) };
}
