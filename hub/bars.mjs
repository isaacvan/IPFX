// IPFX's own 1-minute candles (owner, 20 Dec 2026: charts "the same as TradingView ... the same fills", through Oracle so
// nothing extra lands on Supabase). Every price IPFX fills at already reaches the hub; this keeps one-minute OHLC bars of the
// MID price for every instrument, saved per symbol per UTC day under the hub state folder, for KEEP_DAYS.
// hub/candles.mjs serves recent chart history from these bars and uses Yahoo only for older history, lined up where the two
// overlap. The chart then draws at each trader's own sell price (mid minus their half spread), so past candles and fills agree.
import fs from 'node:fs';
import { join } from 'node:path';

const MIN = 60;
export const KEEP_DAYS = 45;
const DAY = 86400;
const dayKey = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const SYM = /^[A-Z0-9]{2,12}$/;

// Forex, metals and indices are shut from Friday 17:00 to Sunday 17:00 New York time, and for the trading days of 25 December and
// 1 January (the engine's spotMarketOpen). A price read then is the last one again, not trading, so it makes no candle.
const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
const shutHours = new Map();
export function marketShut(tMs) {
  const hour = Math.floor(tMs / 3600_000), hit = shutHours.get(hour);
  if (hit !== undefined) return hit;
  const part = (ms) => Object.fromEntries(NY.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const n = part(hour * 3600_000), day = part(hour * 3600_000 + 7 * 3600_000), h = Number(n.hour);
  const shut = n.weekday === 'Sat' || (n.weekday === 'Fri' && h >= 17) || (n.weekday === 'Sun' && h < 17) || ['12/25', '01/01'].includes(day.month + '/' + day.day);
  if (shutHours.size > 5000) shutHours.clear();
  shutHours.set(hour, shut);
  return shut;
}

export class BarStore {
  constructor({ dir = null, allDay = () => false, keepDays = KEEP_DAYS, log = () => {}, now = () => Date.now() } = {}) {
    Object.assign(this, { dir, allDay, keepDays, log, now });
    this.data = new Map();      // symbol -> { t: [], o: [], h: [], l: [], c: [] } (t = minute start, epoch seconds, ascending)
    this.dirty = new Map();     // symbol -> Set(dayKey) to write
  }
  // one price move (ms, mid)
  add(symbol, tMs, mid) {
    if (!SYM.test(symbol) || !Number.isFinite(tMs) || !(mid > 0) || (!this.allDay(symbol) && marketShut(tMs))) return;
    const t = Math.floor(tMs / 1000 / MIN) * MIN;
    let d = this.data.get(symbol);
    if (!d) { d = { t: [], o: [], h: [], l: [], c: [] }; this.data.set(symbol, d); }
    const n = d.t.length - 1;
    if (n >= 0 && t < d.t[n]) return;                       // never rewrite an earlier minute
    if (n >= 0 && t === d.t[n]) { if (mid > d.h[n]) d.h[n] = mid; if (mid < d.l[n]) d.l[n] = mid; d.c[n] = mid; }
    else { d.t.push(t); d.o.push(mid); d.h.push(mid); d.l.push(mid); d.c.push(mid); }
    let s = this.dirty.get(symbol); if (!s) this.dirty.set(symbol, (s = new Set())); s.add(dayKey(t));
  }
  // Fill the store from the tick store's saved hours (first start, or after a gap), without touching minutes already held.
  seedFromTicks(ticks) {
    let n = 0;
    for (const [symbol, d] of ticks.data) {
      const have = this.data.get(symbol), last = have?.t.length ? have.t[have.t.length - 1] : -Infinity;
      for (let i = 0; i < d.t.length; i++) if (Math.floor(d.t[i] / 1000 / MIN) * MIN > last) { this.add(symbol, d.t[i], d.m[i]); n++; }
    }
    return n;
  }
  first(symbol) { const d = this.data.get(symbol); return d?.t.length ? d.t[0] : null; }
  // Bars of `seconds` (60 .. 14400) from `since` (epoch s). Buckets are aligned like hub/candles.mjs aggregate(): floor(t / seconds).
  series(symbol, seconds, since = 0) {
    const d = this.data.get(symbol); if (!d) return [];
    let lo = 0, hi = d.t.length;                             // first minute >= since
    while (lo < hi) { const m = (lo + hi) >> 1; if (d.t[m] < since) lo = m + 1; else hi = m; }
    const out = [];
    for (let i = lo; i < d.t.length; i++) {
      const b = Math.floor(d.t[i] / seconds) * seconds, last = out[out.length - 1];
      if (last && last.t === b) { if (d.h[i] > last.h) last.h = d.h[i]; if (d.l[i] < last.l) last.l = d.l[i]; last.c = d.c[i]; }
      else out.push({ t: b, o: d.o[i], h: d.h[i], l: d.l[i], c: d.c[i], v: 0 });
    }
    return out;
  }
  size() { let n = 0; for (const d of this.data.values()) n += d.t.length; return n; }
  prune() {
    const cut = Math.floor(this.now() / 1000) - this.keepDays * DAY;
    for (const d of this.data.values()) {
      let i = 0; while (i < d.t.length && d.t[i] < cut) i++;
      if (i) for (const k of ['t', 'o', 'h', 'l', 'c']) d[k].splice(0, i);
    }
    if (!this.dir) return;
    const keep = dayKey(cut);
    try {
      for (const s of fs.readdirSync(this.dir)) {
        if (!SYM.test(s)) continue;
        for (const f of fs.readdirSync(join(this.dir, s))) if (/^\d{4}-\d\d-\d\d\.json$/.test(f) && f.slice(0, 10) < keep) fs.rmSync(join(this.dir, s, f), { force: true });
      }
    } catch { /* next time */ }
  }
  // Write the days that changed: one small file per symbol per UTC day, [[t,o,h,l,c], ...].
  save() {
    if (!this.dir || !this.dirty.size) return;
    for (const [symbol, days] of this.dirty) {
      const d = this.data.get(symbol); if (!d) continue;
      for (const day of days) {
        const from = Date.parse(day + 'T00:00:00Z') / 1000, to = from + DAY, rows = [];
        for (let i = 0; i < d.t.length; i++) if (d.t[i] >= from && d.t[i] < to) rows.push([d.t[i], d.o[i], d.h[i], d.l[i], d.c[i]]);
        try {
          const dir = join(this.dir, symbol); fs.mkdirSync(dir, { recursive: true });
          const p = join(dir, day + '.json'); fs.writeFileSync(p + '.tmp', JSON.stringify(rows)); fs.renameSync(p + '.tmp', p);
        } catch (e) { this.log('bar save failed', symbol, day, String(e).slice(0, 80)); continue; }
      }
    }
    this.dirty.clear();
  }
  load() {
    if (!this.dir) return 0;
    const cutDay = dayKey(Math.floor(this.now() / 1000) - this.keepDays * DAY);
    let n = 0;
    try {
      for (const s of fs.readdirSync(this.dir)) {
        if (!SYM.test(s)) continue;
        const files = fs.readdirSync(join(this.dir, s)).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f) && f.slice(0, 10) >= cutDay).sort();
        const d = { t: [], o: [], h: [], l: [], c: [] };
        for (const f of files) {
          let rows; try { rows = JSON.parse(fs.readFileSync(join(this.dir, s, f), 'utf8')); } catch { continue; }
          for (const r of rows) {
            if (!Array.isArray(r) || r.length !== 5 || !r.every(Number.isFinite) || (d.t.length && r[0] <= d.t[d.t.length - 1]) || (!this.allDay(s) && marketShut(r[0] * 1000))) continue;
            d.t.push(r[0]); d.o.push(r[1]); d.h.push(r[2]); d.l.push(r[3]); d.c.push(r[4]); n++;
          }
        }
        if (d.t.length) this.data.set(s, dropGhosts(d, this.now() / 1000));
      }
    } catch { /* first start */ }
    return n;
  }
}

// A bar or three with nothing for an hour on either side is left over from hub restarts while a market was shut (the last price was
// read again and counted as a new one). That is not trading, so it is not loaded. A market that has only just opened is kept.
export function dropGhosts(d, nowS = Infinity, quietS = 3600) {
  const keep = []; let from = 0;
  for (let i = 1; i <= d.t.length; i++) {
    if (i < d.t.length && d.t[i] - d.t[i - 1] < quietS) continue;
    const last = i === d.t.length;
    if (i - from > 3 || (last && nowS - d.t[i - 1] < quietS)) for (let k = from; k < i; k++) keep.push(k);
    from = i;
  }
  if (keep.length === d.t.length) return d;
  return Object.fromEntries(['t', 'o', 'h', 'l', 'c'].map((k) => [k, keep.map((i) => d[k][i])]));
}

// Bad prints in Yahoo's index futures (30 Oct 2026 19:00: an open 4.7% away that was gone by the close). An open over 1% from the
// last close that the bar itself takes back, or a wick over 2% past both open and close, is cut off. Touching bars only.
export function dropSpikes(bars, seconds) {
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], p = bars[i - 1].c;
    if (b.t - bars[i - 1].t > seconds) continue;
    if (Math.abs(b.o / p - 1) > 0.01 && Math.abs(b.c - p) < Math.abs(b.o - p) / 2) { const bad = b.o; b.o = p; if (b.h === bad) b.h = Math.max(p, b.c); if (b.l === bad) b.l = Math.min(p, b.c); }
    const top = Math.max(b.o, b.c), low = Math.min(b.o, b.c);
    if (b.h > top * 1.02) b.h = top;
    if (b.l < low * 0.98) b.l = low;
  }
  return bars;
}

// Round-the-clock futures bars moved onto a cash index's level. Each cash session gives one distance (the median over its bars);
// between sessions it changes evenly, or in one step at the futures' own jump when a contract roll is what moved it.
export function onLevel(fut, cash, seconds, level = (b) => b.c) {
  const at = new Map(fut.map((b, i) => [b.t, i])), runs = [];
  for (const b of cash) {
    const i = at.get(b.t); if (i === undefined) continue;
    const r = runs[runs.length - 1], gap = level(b) - fut[i].c;
    if (r && b.t - fut[r.to].t <= Math.max(2 * seconds, 7200)) { r.to = i; r.gaps.push(gap); } else runs.push({ from: i, to: i, gaps: [gap] });
  }
  if (!runs.length) return [];
  for (const r of runs) r.gap = r.gaps.sort((x, y) => x - y)[r.gaps.length >> 1];
  const move = (b, g) => ({ t: b.t, o: b.o + g, h: b.h + g, l: b.l + g, c: b.c + g, v: b.v || 0 }), out = [];
  for (let i = 0; i < runs[0].from; i++) out.push(move(fut[i], runs[0].gap));
  runs.forEach((r, n) => {
    for (let i = r.from; i <= r.to; i++) out.push(move(fut[i], r.gap));
    const next = runs[n + 1], end = next ? next.from : fut.length, change = next ? next.gap - r.gap : 0;
    let roll = null;
    if (next && Math.abs(change) > fut[r.to].c * 0.003) {
      let size = Math.abs(change) * 0.5;
      for (let i = r.to + 1; i <= end; i++) { const jump = fut[i].o - fut[i - 1].c; if (jump * change < 0 && Math.abs(jump) >= size) { size = Math.abs(jump); roll = i; } }
    }
    for (let i = r.to + 1; i < end; i++) out.push(move(fut[i], !next ? r.gap : roll !== null ? (i < roll ? r.gap : next.gap) : r.gap + change * (fut[i].t - fut[r.to].t) / (fut[end].t - fut[r.to].t)));
  });
  return out.filter((b) => b.h > b.l || b.v > 0);                                 // flat and untraded: the futures were shut
}

// Fill holes in `main` (bars of `seconds`, ascending) with `aux` bars of the same length, moved to main's price level. The distance is
// measured on the nearest shared bars on each side of the hole and changes evenly across it, so the fill meets main at both ends.
// A hole with no shared bars on either side stays empty. Flat bars without volume are a closed market and are never used.
export function fillHoles(main, aux, seconds, { minHoleS = Math.max(1800, seconds * 2), shared = 6, reachS = 4 * 86400 } = {}) {
  if (main.length < 2 || !aux.length) return main;
  const auxAt = new Map(aux.map((b) => [b.t, b]));
  const gapNear = (i, step, edge) => {
    const d = [];
    for (let k = i; k >= 0 && k < main.length && d.length < shared && Math.abs(main[k].t - edge) <= reachS; k += step) { const a = auxAt.get(main[k].t); if (a) d.push(main[k].c - a.c); }
    return d.length ? d.sort((x, y) => x - y)[d.length >> 1] : null;
  };
  const out = []; let j = 0;
  for (let i = 0; i < main.length; i++) {
    out.push(main[i]);
    const next = main[i + 1];
    if (!next || next.t - main[i].t < minHoleS) continue;
    while (j < aux.length && aux[j].t <= main[i].t) j++;
    const inside = [];
    for (; j < aux.length && aux[j].t < next.t; j++) if (!(aux[j].h === aux[j].l && !(aux[j].v > 0))) inside.push(aux[j]);
    if (!inside.length) continue;
    const left = gapNear(i, -1, main[i].t), right = gapNear(i + 1, 1, next.t);
    if (left === null && right === null) continue;
    const from = left ?? right, to = right ?? left, span = next.t - main[i].t;
    for (const a of inside) { const g = from + (to - from) * (a.t - main[i].t) / span; out.push({ t: a.t, o: a.o + g, h: a.h + g, l: a.l + g, c: a.c + g, v: a.v || 0 }); }
  }
  return out;
}

// Line older history up with IPFX's own bars: the median gap between the two at the same bar times (closed bars only).
// Returns null when they do not overlap enough to measure it.
export function overlapOffset(older, own, minMatches = 5) {
  const byT = new Map(older.map((b) => [b.t, b.c]));
  const diffs = [];
  for (let i = own.length - 2; i >= 0 && diffs.length < 120; i--) { const c = byT.get(own[i].t); if (c > 0) diffs.push(own[i].c - c); }
  if (diffs.length < minMatches) return null;
  diffs.sort((a, b) => a - b);
  return diffs[diffs.length >> 1];
}
