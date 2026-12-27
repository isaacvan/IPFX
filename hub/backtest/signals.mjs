// Works out, for every completed bar, whether the rules say buy, sell or close. Value i of every series uses bar i and
// earlier only; a higher timeframe shows its last bar that had already closed when bar i closed.
import { createRequire } from 'node:module';
import { bars as makeBars, offset, tradingDay } from './market.mjs';

const require = createRequire(import.meta.url);
const { ta } = require('../../assets/js/ipfx-indicators.js');

const col = (b, k) => b.map((x) => x[k]);
const hl = (b, n) => ({ hi: ta.highest(col(b, 'high'), n), lo: ta.lowest(col(b, 'low'), n) });
const minus = (a, b) => a.map((v, i) => (v == null || b[i] == null ? null : v - b[i]));
export const atr = (b, n) => ta.rma(ta.trueRange(b), n);

function dmi(b, n) {
  const up = b.map((x, i) => { if (!i) return null; const u = x.high - b[i - 1].high, d = b[i - 1].low - x.low; return u > d && u > 0 ? u : 0; });
  const dn = b.map((x, i) => { if (!i) return null; const u = x.high - b[i - 1].high, d = b[i - 1].low - x.low; return d > u && d > 0 ? d : 0; });
  const tr = ta.rma(ta.trueRange(b).map((v, i) => (i ? v : null)), n), u = ta.rma(up, n), d = ta.rma(dn, n);
  const plus = tr.map((t, i) => (t == null || u[i] == null || t === 0 ? null : (100 * u[i]) / t));
  const mi = tr.map((t, i) => (t == null || d[i] == null || t === 0 ? null : (100 * d[i]) / t));
  const dx = plus.map((p, i) => (p == null || mi[i] == null ? null : p + mi[i] === 0 ? 0 : (100 * Math.abs(p - mi[i])) / (p + mi[i])));
  return { plus, minus: mi, adx: ta.rma(dx, n) };
}
export const adx = (b, n) => dmi(b, n).adx;

function supertrend(b, n, mult) {
  const a = atr(b, n), out = new Array(b.length).fill(null);
  let upper = null, lower = null, dir = 1;
  for (let i = 0; i < b.length; i++) {
    if (a[i] == null) continue;
    const mid = (b[i].high + b[i].low) / 2, bu = mid + mult * a[i], bl = mid - mult * a[i], prev = i ? b[i - 1].close : b[i].close;
    upper = upper == null || bu < upper || prev > upper ? bu : upper;
    lower = lower == null || bl > lower || prev < lower ? bl : lower;
    if (b[i].close > upper) dir = 1; else if (b[i].close < lower) dir = -1;
    out[i] = dir > 0 ? lower : upper;
  }
  return out;
}

const PRICE_FIELDS = new Set(['open', 'high', 'low', 'close']);

function indicator(t, b) {
  const n = t.period, c = () => col(b, 'close');
  if (PRICE_FIELDS.has(t.name)) return col(b, t.name);
  switch (t.name) {
    case 'sma': return ta.sma(c(), n);
    case 'ema': return ta.ema(c(), n);
    case 'wma': return ta.wma(c(), n);
    case 'rsi': return ta.rsi(c(), n);
    case 'atr': return atr(b, n);
    case 'adx': return dmi(b, n).adx;
    case 'plus_di': return dmi(b, n).plus;
    case 'minus_di': return dmi(b, n).minus;
    case 'stdev': return ta.stdev(c(), n);
    case 'macd_line': case 'macd_signal': case 'macd_hist': {
      const line = minus(ta.ema(c(), n), ta.ema(c(), t.period2)), sig = ta.ema(line, t.mult >= 1 ? Math.round(t.mult) : 9);
      return t.name === 'macd_line' ? line : t.name === 'macd_signal' ? sig : minus(line, sig);
    }
    case 'bb_mid': return ta.sma(c(), n);
    case 'bb_upper': case 'bb_lower': {
      const m = ta.sma(c(), n), sd = ta.stdev(c(), n), k = (t.mult || 2) * (t.name === 'bb_upper' ? 1 : -1);
      return m.map((v, i) => (v == null || sd[i] == null ? null : v + k * sd[i]));
    }
    case 'stoch_k': case 'stoch_d': {
      const { hi, lo } = hl(b, n);
      const k = b.map((x, i) => (hi[i] == null ? null : hi[i] === lo[i] ? 50 : (100 * (x.close - lo[i])) / (hi[i] - lo[i])));
      return t.name === 'stoch_k' ? k : ta.sma(k, t.period2 >= 1 ? t.period2 : 3);
    }
    case 'williams_r': { const { hi, lo } = hl(b, n); return b.map((x, i) => (hi[i] == null || hi[i] === lo[i] ? null : (-100 * (hi[i] - x.close)) / (hi[i] - lo[i]))); }
    case 'cci': {
      const tp = b.map((x) => (x.high + x.low + x.close) / 3), m = ta.sma(tp, n), dev = ta.dev(tp, n);
      return tp.map((v, i) => (m[i] == null || !dev[i] ? null : (v - m[i]) / (0.015 * dev[i])));
    }
    case 'roc': return b.map((x, i) => (i < n ? null : (100 * (x.close - b[i - n].close)) / b[i - n].close));
    case 'highest_high': return ta.highest(col(b, 'high'), n);
    case 'lowest_low': return ta.lowest(col(b, 'low'), n);
    case 'highest_close': return ta.highest(c(), n);
    case 'lowest_close': return ta.lowest(c(), n);
    case 'supertrend': return supertrend(b, n, t.mult || 3);
    default: throw new Error('unknown indicator ' + t.name);
  }
}

// Today's open and yesterday's range, in trading days (roll at 17:00 New York).
function daySeries(name, b) {
  const out = new Array(b.length).fill(null);
  let day = null, open = null, hi = 0, lo = 0, close = 0, prev = null;
  for (let i = 0; i < b.length; i++) {
    const d = tradingDay(b[i].time);
    if (d !== day) { if (day !== null) prev = { high: hi, low: lo, close }; day = d; open = b[i].open; hi = b[i].high; lo = b[i].low; }
    hi = Math.max(hi, b[i].high); lo = Math.min(lo, b[i].low); close = b[i].close;
    out[i] = name === 'day_open' ? open : prev ? prev[name.slice('prev_day_'.length)] : null;
  }
  return out;
}

// High or low of a daily time window (e.g. the Asian range), known only once the window has ended.
function windowSeries(t, b, zone) {
  const out = new Array(b.length).fill(null), high = t.name === 'window_high';
  const from = t.period * 60, to = t.period2 * 60;
  let day = null, v = null;
  for (let i = 0; i < b.length; i++) {
    const local = b[i].time + offset(zone, b[i].time), d = Math.floor(local / 86400), s = local - d * 86400, endS = s + (b[i].end - b[i].time);
    if (d !== day) { day = d; v = null; }
    if (s >= from && endS <= to) v = v == null ? (high ? b[i].high : b[i].low) : high ? Math.max(v, b[i].high) : Math.min(v, b[i].low);
    if (endS >= to) out[i] = v;
  }
  return out;
}

export function context(q, timeframe, zone = 'UTC', upTo = q.n) {
  const made = new Map(), cache = new Map();
  const get = (tf) => { let m = made.get(tf); if (!m) { m = makeBars(q, tf, upTo); made.set(tf, m); } return m; };
  const main = get(timeframe);
  // index of the last higher-timeframe bar closed by the time signal bar i closed
  const aligned = new Map();
  const align = (tf) => {
    let a = aligned.get(tf);
    if (!a) {
      const h = get(tf).bars;
      a = new Int32Array(main.bars.length);
      for (let i = 0, j = -1; i < main.bars.length; i++) { while (j + 1 < h.length && h[j + 1].end <= main.bars[i].end) j++; a[i] = j; }
      aligned.set(tf, a);
    }
    return a;
  };
  const series = (t) => {
    const tf = t.timeframe === 'signal' || !t.timeframe ? timeframe : t.timeframe;
    const key = [t.type, t.name, t.value, t.period, t.period2, t.mult, t.offset, tf, t.smooth].join('|');
    let out = cache.get(key);
    if (out) return out;
    const n = main.bars.length;
    if (t.type === 'number') out = new Array(n).fill(t.value);
    else {
      const b = get(tf).bars;
      let v = t.name.startsWith('window_') ? windowSeries(t, b, zone === 'any' ? 'UTC' : zone) : /^(day_open|prev_day_)/.test(t.name) ? daySeries(t.name, b) : indicator(t, b);
      if (t.smooth > 1) v = ta.sma(v, t.smooth);
      if (tf === timeframe) out = t.offset ? v.map((_, i) => (i < t.offset ? null : v[i - t.offset])) : v;
      else { const a = align(tf); out = new Array(n); for (let i = 0; i < n; i++) { const j = a[i] - t.offset; out[i] = j >= 0 ? v[j] : null; } }
    }
    cache.set(key, out);
    return out;
  };
  return { q, bars: main.bars, first: main.first, timeframe, series };
}

function operand(o, ctx) {
  const a = ctx.series(o.term);
  if (o.plus.type === 'none' || !o.plus_factor) return a;
  const b = ctx.series(o.plus);
  return a.map((v, i) => (v == null || b[i] == null ? null : v + o.plus_factor * b[i]));
}

function groups(list, ctx) {
  const n = ctx.bars.length, out = new Uint8Array(n);
  for (const g of list) {
    const ok = new Uint8Array(n).fill(1);
    for (const c of g.all) {
      const l = operand(c.left, ctx), r = operand(c.right, ctx);
      for (let i = 0; i < n; i++) {
        if (!ok[i]) continue;
        const x = l[i], y = r[i];
        let hit = false;
        if (x != null && y != null) {
          if (c.op === '>') hit = x > y; else if (c.op === '<') hit = x < y; else if (c.op === '>=') hit = x >= y; else if (c.op === '<=') hit = x <= y;
          else if (i && l[i - 1] != null && r[i - 1] != null) hit = c.op === 'crosses_above' ? l[i - 1] <= r[i - 1] && x > y : l[i - 1] >= r[i - 1] && x < y;
        }
        if (!hit) ok[i] = 0;
      }
    }
    for (let i = 0; i < n; i++) if (ok[i]) out[i] = 1;
  }
  return out;
}

export const minutes = (hhmm) => +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5);

// Everything the simulator needs, per signal bar.
export function buildSignals(spec, ctx) {
  const n = ctx.bars.length;
  const s = {
    long: groups(spec.long_entry, ctx), short: groups(spec.short_entry, ctx),
    longExit: groups(spec.long_exit, ctx), shortExit: groups(spec.short_exit, ctx),
    allowed: new Uint8Array(n), sessionOver: new Uint8Array(n),
    stopAtr: spec.stop.type === 'atr' ? atr(ctx.bars, spec.stop.period) : null,
    targetAtr: spec.target.type === 'atr' ? atr(ctx.bars, spec.target.period) : null,
    trailAtr: spec.trail.type === 'atr' ? atr(ctx.bars, spec.trail.period) : null,
    swing: spec.stop.type === 'swing' ? hl(ctx.bars, spec.stop.period) : null,
    adx: adx(ctx.bars, 14),
  };
  // the longest look-back in the rules decides how many bars are too early to trade on
  const periods = [50, spec.stop.period || 0, spec.target.period || 0];
  for (const g of [...spec.long_entry, ...spec.short_entry]) for (const c of g.all) for (const o of [c.left, c.right]) for (const t of [o.term, o.plus]) {
    if (t.type !== 'indicator' || t.name.startsWith('window_')) continue;
    const per = Math.max(t.period, t.name.startsWith('macd') ? t.period2 : 0) + t.offset + t.smooth;
    periods.push(t.timeframe === 'signal' || t.timeframe === ctx.timeframe ? per : 0);
  }
  s.warmup = Math.min(n, 3 * Math.max(...periods));
  const { zone, from, to, days } = spec.session;
  const a = zone === 'any' ? 0 : minutes(from) * 60, b = zone === 'any' ? 86400 : minutes(to) * 60;
  for (let i = 0; i < n; i++) {
    const t = ctx.bars[i].end, local = t + offset(zone === 'any' ? 'UTC' : zone, t), day = Math.floor(local / 86400), sec = local - day * 86400;
    const weekday = ((day + 3) % 7) + 1; // 1 = Monday
    const inTime = zone === 'any' || (a <= b ? sec >= a && sec < b : sec >= a || sec < b);
    s.allowed[i] = inTime && (!days.length || days.includes(weekday)) ? 1 : 0;
    s.sessionOver[i] = zone !== 'any' && spec.session.close_at_end && !inTime ? 1 : 0;
  }
  return s;
}
