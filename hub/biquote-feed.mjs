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
const round6 = (n) => Math.round(n * 1e6) / 1e6;

export class BiquoteSource {
  constructor({ classOf, maxMove, badTickMs = 60_000, offsets = BIQUOTE_OFFSET, now = () => Date.now(), log = () => {}, feed = null, ...opts }) {
    Object.assign(this, { classOf, maxMove, badTickMs, offsets, now, log });
    this.quotes = new Map(); this.pending = new Map(); this.apart = new Map(); this.paused = new Set();
    this.stats = { ticks: 0, badTicks: 0, drops: 0, lastDrop: null };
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
    if (!prev || prev.bid !== bid || prev.ask !== ask) this.pending.set(x.symbol, q);
    this.quotes.set(x.symbol, q);
  }
  // The newest source time in the group: crypto trades all day, so it must not vouch for forex, metals and indices.
  #newest() {
    const out = { crypto: null, other: null };
    for (const q of this.quotes.values()) { const g = this.classOf(q.symbol) === 'crypto' ? 'crypto' : 'other'; if (out[g] === null || q.providerTs > out[g]) out[g] = q.providerTs; }
    return out;
  }
  // Rows and changes for the feed loop. Biquote's price is used wherever it has one; `base` (the second source) covers the rest.
  merge(base) {
    const now = this.now(), pending = this.pending; this.pending = new Map();
    if (!this.feed.alive()) return base;                                          // line down: the second source carries on alone
    const newest = this.#newest(), second = new Map(base.rows.map((r) => [r.symbol, r])), rows = [], changed = [], mine = new Set();
    this.paused = new Set();
    for (const [s, q] of this.quotes) {
      mine.add(s);
      const other = second.get(s), cls = this.classOf(s);
      if (other && Math.abs(q.mid - other.mid) / other.mid > (DISAGREE_MAX[cls] ?? 0.0015)) {
        if (!this.apart.has(s)) this.apart.set(s, now);
        if (now - this.apart.get(s) >= DISAGREE_MS) { this.paused.add(s); continue; }
      } else this.apart.delete(s);
      const feedTs = newest[cls === 'crypto' ? 'crypto' : 'other'];
      rows.push({ symbol: s, mid: q.mid, bid: q.bid, ask: q.ask, spread: q.spread, provider_ts: new Date(q.providerTs).toISOString(),
        feed_ts: new Date(feedTs).toISOString(), received_at: new Date(now).toISOString(), source: 'biquote' });
      if (pending.has(s)) changed.push({ ...q, feedTs });
    }
    for (const r of base.rows) if (!mine.has(r.symbol)) rows.push(r);
    for (const c of base.changed) if (!mine.has(c.symbol)) changed.push(c);
    return { rows, changed };
  }
  summary() {
    const n = this.#newest(), age = (t) => t === null ? null : this.now() - t;
    return { alive: this.feed.alive(), markets: this.quotes.size, ageMs: age(n.other), cryptoAgeMs: age(n.crypto), paused: [...this.paused], ...this.stats };
  }
}
