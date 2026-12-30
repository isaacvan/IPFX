// Background test of biquote.io (30 Dec 2026). Runs beside the hub and only listens: it reads the hub's saved EUR/USD
// changes from ticks.json for comparison, and never writes to the hub, the database or any trader's page.
//   node biquote-test.mjs run        env: STATE_DIRECTORY, HUB_TICKS, TEST_UNTIL (ISO time)
//   node biquote-test.mjs report     prints the hours recorded so far
import { appendFileSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BiquoteFeed, BIQUOTE_SYMBOLS } from './biquote-feed.mjs';

export const CRYPTO = new Set(['BTCUSD', 'ETHUSD', 'LTCUSD', 'SOLUSD', 'ADAUSD', 'DOTUSD']);
export const SHIFTS = [-3, -2, -1, 0, 1, 2, 3];
const pct = (a, p) => a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : null;
// Last value at or before each time. t must ascend.
export function valueAt(t, v, at) { let lo = 0, hi = t.length; while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] <= at) lo = m + 1; else hi = m; } return lo ? v[lo - 1] : null; }
// Gap in pips between our EUR/USD and theirs, second by second, with theirs read `shift` seconds later (+ = biquote is behind us).
export function compare(ours, theirs, from, to) {
  const sum = Object.fromEntries(SHIFTS.map((s) => [s, 0])), diffs = [], signed = []; let n = 0;
  for (let at = from; at < to; at += 1000) {
    const o = valueAt(ours.t, ours.m, at), th = SHIFTS.map((s) => valueAt(theirs.t, theirs.m, at + s * 1000));
    if (o == null || th.some((x) => x == null)) continue;
    n++; SHIFTS.forEach((s, i) => { sum[s] += Math.abs(o - th[i]) * 1e4; });
    const d = (th[SHIFTS.indexOf(0)] - o) * 1e4; diffs.push(Math.abs(d)); signed.push(d);
  }
  return { n, sum, diffs, signed };
}

export class Recorder {
  constructor(now = Date.now()) { this.last = new Map(); this.px = new Map(); this.eur = { t: [], m: [] }; this.downAt = now; this.newHour(now); }
  newHour(now) { this.hour = Math.floor(now / 3600_000); this.h = { from: now, sym: {}, lag: [], drops: [], downMs: 0, n: 0, sum: Object.fromEntries(SHIFTS.map((s) => [s, 0])), diffs: [], signed: [] }; }
  quote(q) {
    const s = this.h.sym[q.symbol] ??= { ticks: 0, maxGapS: 0, over8S: 0, over20S: 0, spreads: [], maxMovePct: 0 };
    const prev = this.last.get(q.symbol), old = this.px.get(q.symbol);
    if (prev) { const g = (q.receivedAt - prev) / 1000; s.maxGapS = Math.max(s.maxGapS, g); s.over8S += Math.max(0, g - 8); s.over20S += Math.max(0, g - 20); }
    if (old) s.maxMovePct = Math.max(s.maxMovePct, Math.abs(q.mid / old - 1) * 100);
    this.last.set(q.symbol, q.receivedAt); this.px.set(q.symbol, q.mid);
    s.ticks++; if (s.spreads.length < 5000) s.spreads.push(q.ask - q.bid);
    const age = q.receivedAt - q.sourceTs; if (age < 60_000 && this.h.lag.length < 200_000) this.h.lag.push(age);   // the seed after a (re)connect is old by design
    if (q.symbol === 'EURUSD') { this.eur.t.push(q.receivedAt); this.eur.m.push(q.mid); if (this.eur.t.length > 20_000) { this.eur.t.splice(0, 10_000); this.eur.m.splice(0, 10_000); } }
  }
  state(e, now) {
    if (e.up) { if (this.downAt != null) this.h.downMs += now - this.downAt; this.downAt = null; }
    else if (this.downAt == null) { this.downAt = now; this.h.drops.push({ at: new Date(now).toISOString(), reason: e.reason }); }
  }
  compared(c) { this.h.n += c.n; for (const s of SHIFTS) this.h.sum[s] += c.sum[s]; this.h.diffs.push(...c.diffs); this.h.signed.push(...c.signed); }
  summary(now) {
    const h = this.h, sym = {};
    for (const [k, s] of Object.entries(h.sym)) sym[k] = { ticks: s.ticks, maxGapS: +s.maxGapS.toFixed(1), over8S: Math.round(s.over8S), over20S: Math.round(s.over20S), spread: +(pct(s.spreads, 0.5) ?? 0).toPrecision(4), spread95: +(pct(s.spreads, 0.95) ?? 0).toPrecision(4), maxMovePct: +s.maxMovePct.toFixed(3) };
    const by = Object.fromEntries(SHIFTS.map((s) => [s, h.n ? +(h.sum[s] / h.n).toFixed(3) : null]));
    return { hour: new Date(this.hour * 3600_000).toISOString().slice(0, 13) + 'Z', from: new Date(h.from).toISOString(), to: new Date(now).toISOString(), drops: h.drops, downS: Math.round((h.downMs + (this.downAt != null ? now - this.downAt : 0)) / 1000),
      lagMs: { p50: pct(h.lag, 0.5), p95: pct(h.lag, 0.95), p99: pct(h.lag, 0.99) },
      eurusd: { seconds: h.n, pipsP50: pct(h.diffs, 0.5), pipsP95: pct(h.diffs, 0.95), pipsMax: h.diffs.length ? h.diffs.reduce((a, b) => Math.max(a, b), 0) : null, bias: pct(h.signed, 0.5), meanByShiftS: by }, sym };
  }
}

function run() {
  const dir = process.env.STATE_DIRECTORY || '.', hubTicks = process.env.HUB_TICKS || '/var/lib/ipfx-hub/ticks.json';
  const until = Date.parse(process.env.TEST_UNTIL || '') || Date.now() + 86400_000;
  if (Date.now() > until) { console.log('test finished'); return; }
  const rec = new Recorder(), log = (...a) => console.log(new Date().toISOString(), ...a);
  const feed = new BiquoteFeed({ onQuote: (q) => rec.quote(q), onState: (e) => { rec.state(e, Date.now()); log(e.up ? 'connected' : 'dropped: ' + e.reason); } });
  let done = Date.now();
  const flush = (now) => { appendFileSync(join(dir, 'hours.jsonl'), JSON.stringify(rec.summary(now)) + '\n'); if (rec.downAt != null) rec.downAt = now; rec.newHour(now); };
  const minute = () => {
    const now = Date.now();
    try {
      const j = JSON.parse(readFileSync(hubTicks, 'utf8')), [t, m] = j.s?.EURUSD ?? [[], []];
      const to = Math.min(j.at, now - 5000);                                     // leave room for the +3 s shift
      if (to > done && feed.alive()) rec.compared(compare({ t, m }, rec.eur, Math.max(done, to - 300_000), to));
      done = Math.max(done, to);
    } catch (e) { log('compare failed', String(e.message || e).slice(0, 120)); }
    if (Math.floor(now / 3600_000) !== rec.hour) flush(now);
    writeFileSync(join(dir, 'now.json.tmp'), JSON.stringify(rec.summary(now))); renameSync(join(dir, 'now.json.tmp'), join(dir, 'now.json'));
    if (now > until) { flush(now); log('test finished'); feed.stop(); process.exit(0); }
  };
  feed.start(); setInterval(minute, 60_000);
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { flush(Date.now()); process.exit(0); });
  log('started, until', new Date(until).toISOString(), Object.keys(BIQUOTE_SYMBOLS).length, 'markets');
}
function report() {
  const dir = process.env.STATE_DIRECTORY || '/var/lib/ipfx-biquote-test', rows = [];
  try { rows.push(...readFileSync(join(dir, 'hours.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))); } catch { /* none yet */ }
  try { rows.push({ ...JSON.parse(readFileSync(join(dir, 'now.json'), 'utf8')), current: true }); } catch { /* none yet */ }
  for (const r of rows) {
    const live = Object.entries(r.sym);
    console.log(`${r.hour}${r.current ? ' (so far)' : ''} drops ${r.drops.length} down ${r.downS}s | delay ms p50 ${r.lagMs.p50} p95 ${r.lagMs.p95} | EURUSD vs ours ${r.eurusd.seconds}s: pips p50 ${r.eurusd.pipsP50?.toFixed(2)} p95 ${r.eurusd.pipsP95?.toFixed(2)} max ${r.eurusd.pipsMax?.toFixed(2)} bias ${r.eurusd.bias?.toFixed(2)} byShift ${JSON.stringify(r.eurusd.meanByShiftS)}`);
    console.log('   ' + live.map(([k, s]) => `${k} ${s.ticks}/${s.maxGapS}s`).join('  '));
    const none = Object.keys(BIQUOTE_SYMBOLS).filter((k) => !r.sym[k]); if (none.length) console.log('   no prices: ' + none.join(' '));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) (process.argv[2] === 'report' ? report : run)();
