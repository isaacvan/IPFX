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

export class BarStore {
  constructor({ dir = null, keepDays = KEEP_DAYS, log = () => {}, now = () => Date.now() } = {}) {
    Object.assign(this, { dir, keepDays, log, now });
    this.data = new Map();      // symbol -> { t: [], o: [], h: [], l: [], c: [] } (t = minute start, epoch seconds, ascending)
    this.dirty = new Map();     // symbol -> Set(dayKey) to write
  }
  // one price move (ms, mid)
  add(symbol, tMs, mid) {
    if (!SYM.test(symbol) || !Number.isFinite(tMs) || !(mid > 0)) return;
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
            if (!Array.isArray(r) || r.length !== 5 || !r.every(Number.isFinite) || (d.t.length && r[0] <= d.t[d.t.length - 1])) continue;
            d.t.push(r[0]); d.o.push(r[1]); d.h.push(r[2]); d.l.push(r[3]); d.c.push(r[4]); n++;
          }
        }
        if (d.t.length) this.data.set(s, d);
      }
    } catch { /* first start */ }
    return n;
  }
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
