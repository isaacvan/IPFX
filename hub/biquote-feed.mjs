// biquote.io live prices (free, no key). One WebSocket speaking SignalR's JSON protocol, reconnecting by itself.
// Terms: use and display inside our product is allowed; their quotes must not be served from a public API of ours.
// Prices are only pushed when bid or ask changes, so a quiet market is silent; `alive()` says whether the line itself is up.
const RS = '\x1e';
export const BIQUOTE_URL = 'wss://biquote.io/hubs/tick';
// IPFX symbol -> biquote symbol. US2000 is listed there but had no prices on 30 Dec 2026, so it is left out.
export const BIQUOTE_SYMBOLS = {
  EURUSD: 'EURUSD', GBPUSD: 'GBPUSD', USDJPY: 'USDJPY', AUDUSD: 'AUDUSD', NZDUSD: 'NZDUSD', USDCAD: 'USDCAD', USDCHF: 'USDCHF',
  EURGBP: 'EURGBP', EURJPY: 'EURJPY', GBPJPY: 'GBPJPY', AUDCAD: 'AUDCAD', EURCAD: 'EURCAD',
  XAUUSD: 'XAUUSD', XAGUSD: 'XAGUSD', XPTUSD: 'XPTUSD', XPDUSD: 'XPDUSD',
  SPXUSD: 'US500', DJI: 'US30', NSXUSD: 'USTEC', GER40: 'DE30', UK100: 'UK100', FRA40: 'FR40', JPN225: 'JP225',
  BTCUSD: 'BTCUSD', ETHUSD: 'ETHUSD', LTCUSD: 'LTCUSD', SOLUSD: 'SOLUSD', ADAUSD: 'ADAUSDT', DOTUSD: 'DOTUSDT',
};

export function parseFrames(raw) {
  const out = [];
  for (const p of String(raw).split(RS)) { if (!p) continue; try { out.push(JSON.parse(p)); } catch { /* a broken frame is skipped */ } }
  return out;
}
export function toQuote(x, bySource, receivedAt) {
  const symbol = bySource.get(x?.symbol), bid = Number(x?.bid), ask = Number(x?.ask), sourceTs = Date.parse(x?.timestamp);
  if (!symbol || !(bid > 0) || !(ask >= bid) || !Number.isFinite(sourceTs)) return null;
  return { symbol, bid, ask, mid: (bid + ask) / 2, sourceTs, receivedAt };
}

export class BiquoteFeed {
  constructor({ url = BIQUOTE_URL, symbols = BIQUOTE_SYMBOLS, onQuote = () => {}, onState = () => {}, WebSocketImpl = WebSocket,
    now = () => Date.now(), silentMs = 25_000, retryMs = 1000, maxRetryMs = 30_000 } = {}) {
    Object.assign(this, { url, symbols, onQuote, onState, WebSocketImpl, now, silentMs, retryMs, maxRetryMs });
    this.bySource = new Map(Object.entries(symbols).map(([k, v]) => [v, k]));
    this.ready = false; this.lastMessageAt = 0; this.wait = retryMs; this.stopped = false; this.ws = null;
  }
  alive() { return this.ready && this.now() - this.lastMessageAt < this.silentMs; }
  start() {
    this.stopped = false; this.#connect();
    this.timer = setInterval(() => {
      if (!this.ws) return;
      if (this.now() - this.lastMessageAt > this.silentMs) return this.#drop('silent');
      if (this.ready) try { this.ws.send('{"type":6}' + RS); } catch { this.#drop('send failed'); }
    }, Math.min(10_000, this.silentMs / 2));
  }
  stop() { this.stopped = true; clearInterval(this.timer); clearTimeout(this.retry); const ws = this.ws; this.ws = null; this.ready = false; try { ws?.close(); } catch { /* */ } }
  #drop(reason) {
    const ws = this.ws; if (!ws) return;
    const was = this.ready; this.ws = null; this.ready = false;
    try { ws.close(); } catch { /* */ }
    this.onState({ up: false, was, reason });
    if (this.stopped) return;
    this.retry = setTimeout(() => this.#connect(), this.wait);
    this.wait = Math.min(this.maxRetryMs, this.wait * 2);
  }
  #connect() {
    const ws = this.ws = new this.WebSocketImpl(this.url);
    this.lastMessageAt = this.now();
    const mine = (fn) => (e) => { if (this.ws === ws) fn(e); };                 // late events of a dropped socket are ignored
    ws.onopen = mine(() => ws.send('{"protocol":"json","version":1}' + RS));
    ws.onerror = mine((e) => this.#drop('error ' + String(e?.message || '').slice(0, 100)));
    ws.onclose = mine((e) => this.#drop(`closed ${e?.code ?? ''} ${String(e?.reason || '').slice(0, 80)}`.trim()));
    ws.onmessage = mine((e) => {
      const at = this.now(); this.lastMessageAt = at;
      for (const m of parseFrames(e.data)) {
        if (m.type === undefined) {                                             // handshake answer: {} or {error}
          if (m.error) return this.#drop('handshake ' + m.error);
          ws.send(JSON.stringify({ type: 1, invocationId: '1', target: 'Subscribe', arguments: [Object.values(this.symbols)] }) + RS);
        } else if (m.type === 3 && m.invocationId === '1') {
          if (m.error) return this.#drop('subscribe ' + String(m.error).slice(0, 100));
          this.ready = true; this.wait = this.retryMs; this.onState({ up: true });
        } else if (m.type === 7) return this.#drop('server closed ' + String(m.error || '').slice(0, 100));
        else if (m.type === 1 && m.target === 'ReceiveTick') {
          const q = toQuote(m.arguments?.[0], this.bySource, at); if (q) this.onQuote(q);
        }
      }
    });
  }
}

// ---------- biquote as the main live price source (30 Dec 2026, owner: use biquote now) ----------
// Some of biquote's indices sit a steady distance from the prices IPFX has always shown (measured against our own saved prices,
// 20-29 Dec 2026). The distance is taken off so open trades and charts carry on at the same level.
export const BIQUOTE_OFFSET = { SPXUSD: -7.3, DJI: -39, JPN225: 74 };
// If the second source has a fresh price for the same market and the two stay further apart than this, the market is paused.
export const DISAGREE_MAX = { forex: 0.0015, metal: 0.004, index: 0.005, crypto: 0.008 };
export const DISAGREE_MS = 15_000;
// Quiet markets (31 Dec 2026). biquote only sends a price when it changes, and the engine refuses orders on a price older than 60 seconds.
// Once a market has been silent for QUIET_MS it is checked against the second source. A match makes biquote's price current again; if the
// second source has moved on (seen twice), its newer price is used, shifted to biquote's level. A closed market looks the same on both
// sides, so nothing counts unless the second source has itself been seen moving within LIVE_MS.
export const QUIET_MS = 20_000, LIVE_MS = 90_000;
export const MATCH_MAX = { forex: 0.0001, metal: 0.0003, index: 0.0003, crypto: 0.0008 };
const FAST_MS = 4_000, FIRST_LOOKS_MS = 5_000, CHECK_MS = 20_000, FROZEN_MS = 90_000, LEVEL_MIN = 5, LEVEL_KEEP = 15, APART_KEEP_MS = 30_000;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

export class BiquoteSource {
  constructor({ classOf, maxMove, badTickMs = 60_000, offsets = BIQUOTE_OFFSET, now = () => Date.now(), log = () => {}, feed = null, ...opts }) {
    Object.assign(this, { classOf, maxMove, badTickMs, offsets, now, log });
    this.quotes = new Map(); this.pending = new Map(); this.apart = new Map(); this.paused = new Set();
    this.levels = new Map(); this.moved = new Map(); this.confirmed = new Set(); this.shown = new Map();
    this.stats = { ticks: 0, badTicks: 0, drops: 0, lastDrop: null };
    this.onLive = null; this.lags = { crypto: [], other: [] };
    this.feed = feed ?? new BiquoteFeed({ ...opts, now, onQuote: (q) => this.onQuote(q), onState: (s) => {
      if (!s.up) { this.stats.drops++; this.stats.lastDrop = `${new Date(now()).toISOString()} ${s.reason}`; }
      log(s.up ? 'biquote connected' : 'biquote dropped: ' + s.reason);
    } });
  }
  start() { this.feed.start(); }
  stop() { this.feed.stop(); }
  onQuote(x) {
    const off = this.offsets[x.symbol] ?? 0, bid = round6(x.bid + off), ask = round6(x.ask + off), mid = round6((bid + ask) / 2);
    const providerTs = Math.min(x.sourceTs, x.receivedAt), prev = this.quotes.get(x.symbol);
    if (prev && providerTs < prev.providerTs) return;                             // never step back in time
    if (prev && x.receivedAt - prev.receivedTs < this.badTickMs && Math.abs(mid - prev.mid) / prev.mid > this.maxMove(x.symbol)) { this.stats.badTicks++; return; }
    this.stats.ticks++;
    const q = { symbol: x.symbol, mid, bid, ask, spread: round6(ask - bid), providerTs, receivedTs: x.receivedAt, source: 'biquote' };
    const fresh = !prev || prev.bid !== bid || prev.ask !== ask;
    this.quotes.set(x.symbol, q);
    const age = x.receivedAt - x.sourceTs, lags = this.lags[this.classOf(x.symbol) === 'crypto' ? 'crypto' : 'other'];
    if (age < 60_000) { lags.push([x.receivedAt, age, x.symbol]); if (lags.length > 6000) lags.splice(0, 3000); }
    // Straight to screens, unless the market is paused or the line has only just handed over an old price.
    if (fresh) { if (!this.paused.has(x.symbol) && !this.apart.has(x.symbol) && age < QUIET_MS && this.onLive?.(q)) q.sent = true; this.pending.set(x.symbol, q); }
  }
  // The newest source time in the group: crypto trades all day, so it must not vouch for forex, metals and indices.
  #newest() {
    const out = { crypto: null, other: null };
    for (const q of this.quotes.values()) { const g = this.classOf(q.symbol) === 'crypto' ? 'crypto' : 'other'; if (out[g] === null || q.providerTs > out[g]) out[g] = q.providerTs; }
    return out;
  }
  // How far the second source normally sits from biquote (a share of the price), or null until it has been seen often enough.
  level(s) {
    const l = this.levels.get(s)?.list;
    return l && l.length >= LEVEL_MIN ? [...l].sort((a, b) => a - b)[l.length >> 1] : null;
  }
  // What the second source should look at now: { symbol: { every, tier } }, the lowest tier first.
  plan(tl) {
    const now = this.now(), out = new Map(), fast = { every: FAST_MS, tier: 0 };
    if (!this.feed.alive()) { tl.soloServed(); for (const s of tl.served) out.set(s, fast); return out; }
    const missing = [];
    for (const { symKey: s } of tl.instruments) {
      const q = this.quotes.get(s), t = tl.quotes.get(s);
      if (!q) { missing.push(s); continue; }
      const age = now - q.providerTs, level = this.levels.get(s);
      if (this.apart.has(s) || this.moved.has(s)) out.set(s, fast);
      else if (age >= QUIET_MS) {
        const live = t?.movedAt && now - t.movedAt <= LIVE_MS;
        out.set(s, { every: live ? CHECK_MS : (t?.still ?? 0) >= 3 ? FROZEN_MS : FIRST_LOOKS_MS, tier: 1 });
      } else if (age < 4_000 && now - (level?.at ?? 0) >= ((level?.list.length ?? 0) < LEVEL_MIN ? 20_000 : 120_000)) out.set(s, { every: FAST_MS, tier: 2 });
    }
    for (const s of tl.order(missing)) out.set(s, fast);
    return out;
  }
  // The quiet-market check for one symbol: the biquote price as it is, the same price confirmed, or the second source's newer one.
  #check(s, q, t, now) {
    const plain = { ...q, seenAt: q.providerTs };
    this.confirmed.delete(s);
    if (!t) { this.moved.delete(s); return plain; }
    const diff = (t.bid + t.ask) / 2 / q.mid - 1, cls = this.classOf(s);
    if (Math.abs(t.fetchedAt - q.providerTs) < 5_000 && Math.abs(diff) < (DISAGREE_MAX[cls] ?? 0.0015)) {
      const l = this.levels.get(s) ?? { list: [], at: 0 };
      if (l.at !== t.fetchedAt) { l.list.push(diff); l.at = t.fetchedAt; if (l.list.length > LEVEL_KEEP) l.list.shift(); this.levels.set(s, l); }
    }
    if (t.fetchedAt <= q.providerTs || now - q.providerTs < QUIET_MS) { this.moved.delete(s); return plain; }
    const level = this.level(s), live = t.movedAt !== null && t.movedAt !== undefined && now - t.movedAt <= LIVE_MS;
    if (Math.abs(diff - (level ?? 0)) <= (MATCH_MAX[cls] ?? 0.0001)) {
      this.moved.delete(s);
      if (!live) return plain;
      this.confirmed.add(s);
      return { ...q, seenAt: t.fetchedAt };
    }
    const m = this.moved.get(s) ?? { looks: 0, at: 0 };
    if (level === null || (!live && m.looks < 2)) { this.moved.delete(s); return plain; }
    if (m.at !== t.fetchedAt) { m.looks++; m.at = t.fetchedAt; this.moved.set(s, m); }
    if (m.looks < 2) return plain;
    const bid = round6(t.bid / (1 + level)), ask = round6(t.ask / (1 + level));
    return { symbol: s, bid, ask, mid: round6((bid + ask) / 2), spread: round6(ask - bid), providerTs: t.changedAt, seenAt: t.changedAt, feedTs: t.fetchedAt, receivedTs: t.fetchedAt, source: 'tradelocker' };
  }
  // Rows and changes for the feed loop. Biquote's price is used wherever it has one; `base` (the second source) covers the rest.
  merge(base, tlQuotes = null) {
    const now = this.now(), pending = this.pending; this.pending = new Map();
    if (!this.feed.alive()) return base;                                          // line down: the second source carries on alone
    const newest = this.#newest(), second = new Map(base.rows.map((r) => [r.symbol, r])), rows = [], changed = [], mine = new Set();
    this.paused = new Set();
    for (const [s, q] of this.quotes) {
      mine.add(s);
      const other = second.get(s), cls = this.classOf(s);
      if (other) {
        if (Math.abs(q.mid - other.mid) / other.mid <= (DISAGREE_MAX[cls] ?? 0.0015)) this.apart.delete(s);
        else this.apart.set(s, { since: this.apart.get(s)?.since ?? now, seen: now });
      } else if (now - (this.apart.get(s)?.seen ?? now) > APART_KEEP_MS) this.apart.delete(s);   // the second source went away
      if (this.apart.has(s) && now - this.apart.get(s).since >= DISAGREE_MS) { this.paused.add(s); continue; }
      const p = this.#check(s, q, tlQuotes?.get(s), now), feedTs = p.feedTs ?? newest[cls === 'crypto' ? 'crypto' : 'other'];
      rows.push({ symbol: s, mid: p.mid, bid: p.bid, ask: p.ask, spread: p.spread, provider_ts: new Date(p.seenAt).toISOString(),
        feed_ts: new Date(feedTs).toISOString(), received_at: new Date(now).toISOString(), source: p.source });
      const was = this.shown.get(s), key = p.bid + '/' + p.ask;
      if (pending.has(s) || (was !== undefined && was !== key)) { const { seenAt, ...c } = p; changed.push({ ...c, providerTs: seenAt, feedTs }); }
      this.shown.set(s, key);
    }
    for (const r of base.rows) if (!mine.has(r.symbol)) rows.push(r);
    for (const c of base.changed) if (!mine.has(c.symbol)) changed.push(c);
    return { rows, changed };
  }
  // How old biquote's prices are on arrival, last 5 minutes. Its times are whole seconds, so about 0.5 s of this is rounding.
  lag(group) {
    const at = (l, p) => l[Math.floor(l.length * p)], recent = this.lags[group].filter(([t]) => this.now() - t < 300_000), by = new Map();
    if (!recent.length) return null;
    for (const [, ms, s] of recent) { if (!by.has(s)) by.set(s, []); by.get(s).push(ms); }
    let slowest = null;
    for (const [s, l] of by) { l.sort((x, y) => x - y); if (l.length >= 10 && (!slowest || at(l, 0.5) > slowest[1])) slowest = [s, at(l, 0.5)]; }
    const all = recent.map(([, ms]) => ms).sort((x, y) => x - y);
    return { n: all.length, p50: at(all, 0.5), p95: at(all, 0.95), slowest };
  }
  summary() {
    const n = this.#newest(), age = (t) => t === null ? null : this.now() - t;
    return { alive: this.feed.alive(), markets: this.quotes.size, lag: this.lag('other'), cryptoLag: this.lag('crypto'), ageMs: age(n.other), cryptoAgeMs: age(n.crypto), paused: [...this.paused],
      confirmed: [...this.confirmed], moved: [...this.moved].filter(([, m]) => m.looks >= 2).map(([s]) => s), levels: [...this.levels.values()].filter((l) => l.list.length >= LEVEL_MIN).length, ...this.stats };
  }
}
