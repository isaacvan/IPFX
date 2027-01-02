// Price feed on the hub (11 Dec 2026, owner: move the price feed to Oracle). Until now pg_cron started the trading engine's price
// pump every 10 seconds, which was 8,640 edge-function calls a day. This is the same loop, run here all the time for free:
// it reads FXCM's public rates (through fxcm-relay.mjs) every 250ms, and, while the hub holds the TradeLocker lease, polls the
// firm's TradeLocker demo account for its instruments, with the same request budget, bad-tick filter, served list and FXCM fallback.
// Prices go straight to traders' screens and the risk watcher (ingest), and to the database through hub_put_quotes. That writes
// live_quotes exactly as the pump did, so the per-price loss-limit check in the database is unchanged.
// Fallback: each save keeps a 6-second hold (hub_feed_until). If this loop stops, the hold lapses and pg_cron starts the engine's
// pump again within about 15 seconds. The switch is price_feed_state.hub_feed_mode ('live' or 'off').
// Ported from supabase/functions/trading-engine/index.ts (runQuotePump, pumpFxcmOnce, TradeLockerFeed); tests/hub-price-feed.test.mjs
// checks the tables below still match the engine's.
// 30 Dec 2026: FXCM's page stopped answering on 29 Dec. biquote.io (biquote-feed.mjs) is now the main source, with TradeLocker behind it
// for the markets it can cover; FXCM is only read when `fxcm` is on. Markets in `hold` get no price from any source.
import { fxcmRates } from './fxcm-relay.mjs';
import { BiquoteSource } from './biquote-feed.mjs';

export const FXCM_SYMBOLS = {
  EURUSD: 'EURUSD', GBPUSD: 'GBPUSD', USDJPY: 'USDJPY', AUDUSD: 'AUDUSD',
  USDCAD: 'USDCAD', USDCHF: 'USDCHF', NZDUSD: 'NZDUSD', GBPJPY: 'GBPJPY',
  EURJPY: 'EURJPY', EURGBP: 'EURGBP', EURCAD: 'EURCAD', AUDCAD: 'AUDCAD',
  XAUUSD: 'XAUUSD', XAGUSD: 'XAGUSD',
  SPXUSD: 'SPX500', NSXUSD: 'NAS100', DJI: 'US30', UK100: 'UK100',
  GER40: 'GER30', FRA40: 'FRA40', JPN225: 'JPN225', US2000: 'US2000',
  BTCUSD: 'BTCUSD', ETHUSD: 'ETHUSD', LTCUSD: 'LTCUSD',
};
// digits and class of every instrument this feed can price (FXCM and TradeLocker ones)
export const INSTRUMENTS = {
  EURUSD: [5, 'forex'], GBPUSD: [5, 'forex'], USDJPY: [3, 'forex'], AUDUSD: [5, 'forex'], USDCAD: [5, 'forex'], USDCHF: [5, 'forex'],
  NZDUSD: [5, 'forex'], GBPJPY: [3, 'forex'], EURJPY: [3, 'forex'], EURGBP: [5, 'forex'], EURCAD: [5, 'forex'], AUDCAD: [5, 'forex'],
  XAUUSD: [2, 'metal'], XAGUSD: [3, 'metal'], XPTUSD: [2, 'metal'], XPDUSD: [2, 'metal'],
  SPXUSD: [1, 'index'], NSXUSD: [1, 'index'], DJI: [0, 'index'], UK100: [1, 'index'], GER40: [1, 'index'], FRA40: [1, 'index'],
  JPN225: [0, 'index'], US2000: [1, 'index'],
  BTCUSD: [2, 'crypto'], ETHUSD: [2, 'crypto'], LTCUSD: [2, 'crypto'], ADAUSD: [4, 'crypto'],
  SOLUSD: [2, 'crypto'], DOTUSD: [3, 'crypto'],
};
export const BAD_TICK_MAX_MOVE = { forex: 0.01, metal: 0.03, index: 0.03, crypto: 0.08, future: 0.03 };
export const BAD_TICK_WINDOW_MS = 60_000;
export const TL_PRIORITY = ['EURUSD', 'XAUUSD', 'GBPUSD', 'NSXUSD', 'DJI', 'USDJPY', 'BTCUSD', 'SPXUSD', 'GER40', 'ETHUSD',
  'AUDUSD', 'USDCAD', 'GBPJPY', 'EURJPY', 'XAGUSD', 'USDCHF', 'NZDUSD', 'EURGBP', 'UK100', 'US2000', 'JPN225',
  'FRA40', 'EURCAD', 'AUDCAD', 'XPTUSD', 'XPDUSD', 'ADAUSD'];
export const TL_FRESH_MS = 8_000, TL_COVER_S = 5, TL_MIN_RATE = 0.5, TL_START_RATE = 2;
export const PUMP_INTERVAL_MS = 250, ROW_HEARTBEAT_MS = 1000, PUSH_MIN_GAP_MS = 500;
// A slow FXCM read used to hold every price (TradeLocker ones too) for up to 2.5 s. Now each round waits at most this long;
// the read carries on and its answer is used by the next round.
export const FX_WAIT_MS = 400;
// FXCM stopped answering on 29 Dec 2026 07:50 UTC and only EURUSD, the one instrument TradeLocker was serving, kept a price.
// Once FXCM has given nothing for this long, TradeLocker's whole request budget goes to the busiest instruments, as many as it can
// refresh about every 5 seconds (two at the lowest rate). The lowest rate of the last few minutes decides, so a market does not
// come and go with every rate change. All others stay without a price, so orders on them stay refused.
export const FX_DOWN_MS = 60_000, SOLO_COVER_S = 5, SOLO_RATE_MS = 5 * 60_000;
export const SOLO_PRIORITY = ['XAUUSD', 'EURUSD', 'NSXUSD', 'GBPUSD', 'DJI', 'USDJPY', 'BTCUSD'];
// With biquote as the main source, TradeLocker's budget goes first to what biquote has no price for, then to checking the busiest ones.
export const BEHIND_BIQUOTE = ['US2000', 'XAUUSD', 'EURUSD', 'NSXUSD', 'GBPUSD', 'DJI', 'USDJPY', 'BTCUSD'];
const LATE = Symbol('late');
const TL_BASE = 'https://demo.tradelocker.com/backend-api';
const FXCM_REVERSE = {};
for (const [k, v] of Object.entries(FXCM_SYMBOLS)) (FXCM_REVERSE[v] ??= []).push(k);

export const round6 = (n) => Math.round(n * 1e6) / 1e6;
const maxMove = (sym) => BAD_TICK_MAX_MOVE[INSTRUMENTS[sym]?.[1] ?? 'forex'] ?? 0.03;

export function fxcmTimestamp(last, receivedTs) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(last).trim());
  if (!m) return null;
  const d = new Date(receivedTs);
  d.setUTCHours(Number(m[1]), Number(m[2]), Number(m[3]), 0);
  let ts = d.getTime();
  if (ts > receivedTs + 60_000) ts -= 86_400_000;
  return ts;
}
export function fxcmFeedHeartbeat(xml, receivedTs) {
  let newest = null;
  for (const m of xml.matchAll(/<Last>([^<]+)<\/Last>/g)) {
    const ts = fxcmTimestamp(m[1], receivedTs);
    if (ts !== null && (newest === null || ts > newest)) newest = ts;
  }
  return newest;
}

// The engine's pumpFxcmOnce: every FXCM instrument from one download, with the off-market tick filter.
export function parseFxcm(xml, prev, receivedTs) {
  const feedTs = fxcmFeedHeartbeat(xml, receivedTs);
  const rows = [], changed = [];
  for (const m of xml.matchAll(/<Rate\s+Symbol="([^"]+)">([\s\S]*?)<\/Rate>/g)) {
    const keys = FXCM_REVERSE[m[1]];
    if (!keys) continue;
    const block = m[2];
    const bid = Number(/<Bid>([^<]+)<\/Bid>/.exec(block)?.[1]);
    const ask = Number(/<Ask>([^<]+)<\/Ask>/.exec(block)?.[1]);
    if (!isFinite(bid) || !isFinite(ask) || bid <= 0 || ask <= bid) continue;
    const providerTs = fxcmTimestamp(/<Last>([^<]+)<\/Last>/.exec(block)?.[1] ?? '', receivedTs);
    for (const symbol of keys) {
      if (!INSTRUMENTS[symbol]) continue;
      const q = { symbol, mid: round6((bid + ask) / 2), bid: round6(bid), ask: round6(ask), spread: round6(ask - bid), providerTs, feedTs, receivedTs, source: 'fxcm-basic' };
      const p = prev.get(symbol);
      if (p && p.mid > 0 && receivedTs - p.receivedTs < BAD_TICK_WINDOW_MS && Math.abs(q.mid - p.mid) / p.mid > maxMove(symbol)) continue;
      if (!p || p.bid !== q.bid || p.ask !== q.ask || p.providerTs !== q.providerTs) changed.push(q);
      prev.set(symbol, q);
      rows.push({
        symbol, mid: q.mid, bid: q.bid, ask: q.ask, spread: q.spread,
        provider_ts: providerTs ? new Date(providerTs).toISOString() : null,
        feed_ts: feedTs ? new Date(feedTs).toISOString() : null,
        received_at: new Date(receivedTs).toISOString(), source: 'fxcm-basic',
      });
    }
  }
  return { rows, changed };
}

// A row is saved when its price changed, plus a 1-second heartbeat for the rest (the engine's rowsToWrite).
export function rowsToWrite(rows, changed, lastWriteAt, now) {
  const moved = new Set(changed.map((q) => q.symbol));
  return rows.filter((r) => {
    if (!moved.has(r.symbol) && now - (lastWriteAt.get(r.symbol) ?? 0) < ROW_HEARTBEAT_MS) return false;
    lastWriteAt.set(r.symbol, now);
    return true;
  });
}
export function heartbeatQuotes(rows, changed) {
  const moved = new Set(changed.map((q) => q.symbol));
  const out = [];
  for (const r of rows) {
    const receivedTs = Date.parse(r.received_at ?? '');
    if (moved.has(r.symbol) || !(r.bid > 0) || !(r.ask >= r.bid) || !Number.isFinite(receivedTs)) continue;
    out.push({ symbol: r.symbol, bid: r.bid, ask: r.ask, mid: r.mid, spread: r.spread, providerTs: r.provider_ts ? Date.parse(r.provider_ts) : null,
      feedTs: r.feed_ts ? Date.parse(r.feed_ts) : null, receivedTs, source: r.source });
  }
  return out;
}

// One TradeLocker quote. Throws TRADELOCKER_HTTP_<status> like the engine's client.
export async function tlQuote(fetchImpl, sess, inst) {
  const r = await fetchImpl(`${TL_BASE}/trade/quotes?routeId=${inst.routeId}&tradableInstrumentId=${inst.instrumentId}`, {
    method: 'GET', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sess.accessToken}`, accNum: String(sess.accNum) },
    signal: AbortSignal.timeout(8_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`TRADELOCKER_HTTP_${r.status}`);
  let root = {};
  try { root = JSON.parse(text) ?? {}; } catch { /* treated as no price */ }
  const d = root.d ?? root.data ?? root;
  const bid = Number(d?.bp ?? d?.bid), ask = Number(d?.ap ?? d?.ask);
  return Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid ? { bid, ask } : null;
}

// The engine's TradeLockerFeed, kept running here instead of restarting every 11 seconds.
export class TlFeed {
  constructor({ sess, instruments, rate, maxRate, last429At, served, quote, now = () => Date.now(), soloPriority = SOLO_PRIORITY, alwaysSolo = false, plan = null }) {
    this.soloPriority = soloPriority; this.alwaysSolo = alwaysSolo; this.plan = plan; this.due = null;
    this.sess = sess; this.instruments = instruments; this.quote = quote; this.now = now;
    this.maxRate = maxRate || 8; this.rate = Math.min(this.maxRate, Math.max(TL_MIN_RATE, Number(rate) || TL_START_RATE));
    this.tokens = 0; this.lastRefill = now(); this.pausedUntil = 0; this.inFlight = 0; this.lastRampAt = now(); this.last429At = last429At || 0;
    this.quotes = new Map(); this.lastFetch = new Map(); this.pending = []; this.hot = new Set(); this.served = [];
    this.unauthorised = false;
    this.lastFxAt = now(); this.solo = false; this.lowRates = [];
    this.resetStats();
    this.chooseServed(served ?? []);
  }
  resetStats() { this.stats = { fetches: 0, ok: 0, r429: 0, errors: 0, tlChanges: {}, fxChanges: {}, maxDiffBps: {} }; }
  setHot(list) { this.hot = new Set(list); }
  chooseServed(previous) {
    const mapped = new Set(this.instruments.map((i) => i.symKey));
    const cap = Math.max(1, Math.floor(this.rate * 0.5 * TL_COVER_S));
    const order = [...new Set([...previous.filter((s) => this.hot.has(s)), ...previous, ...TL_PRIORITY.filter((s) => this.hot.has(s)), ...TL_PRIORITY])]
      .filter((s) => mapped.has(s));
    this.served = order.slice(0, cap);
  }
  order(list) { return [...new Set([...this.soloPriority, ...TL_PRIORITY])].filter((s) => list.includes(s)).slice(0, Math.max(1, Math.floor(this.rate * SOLO_COVER_S))); }
  soloServed() {
    const now = this.now();
    this.lowRates = this.lowRates.filter((r) => now - r.at < SOLO_RATE_MS && r.rate < this.rate);
    this.lowRates.push({ at: now, rate: this.rate });
    const cap = Math.max(1, Math.floor(this.lowRates[0].rate * SOLO_COVER_S));
    const mapped = new Set(this.instruments.map((i) => i.symKey));
    this.served = [...new Set([...this.soloPriority, ...TL_PRIORITY])].filter((s) => mapped.has(s)).slice(0, cap);
  }
  pick() {
    const now = this.now();
    let best = null, bestScore = -1;
    if (this.due) {                                                               // biquote's plan: only what is due, urgent ones first
      for (const i of this.instruments) {
        const d = this.due.get(i.symKey), age = now - (this.lastFetch.get(i.symKey) ?? 0);
        if (!d || age < d.every) continue;
        const score = (3 - d.tier) * 1e6 + Math.min(1e5, age / d.every) * (this.hot.has(i.symKey) ? 1.5 : 1);
        if (score > bestScore) { bestScore = score; best = i; }
      }
      return best;
    }
    for (const i of this.instruments) {
      if (!this.served.includes(i.symKey)) continue;
      const score = (now - (this.lastFetch.get(i.symKey) ?? 0)) * (!this.solo && this.hot.has(i.symKey) ? 3 : 1);
      if (score > bestScore) { bestScore = score; best = i; }
    }
    return best;
  }
  async fetchOne(i, fxMid) {
    this.stats.fetches++;
    this.lastFetch.set(i.symKey, this.now());
    try {
      const q = await this.quote(this.sess, i);
      if (!q) return;
      this.stats.ok++;
      const now = this.now();
      if (now - this.lastRampAt >= 5000 && now - this.last429At >= 10_000) { this.rate = Math.min(this.maxRate, this.rate + 0.25); this.lastRampAt = now; }
      const prev = this.quotes.get(i.symKey);
      const mid = (q.bid + q.ask) / 2;
      // Off-market filter against the last TradeLocker price, or (first price after a start) against FXCM's.
      const ref = prev && now - prev.fetchedAt < BAD_TICK_WINDOW_MS ? (prev.bid + prev.ask) / 2 : (!prev && fxMid > 0 ? fxMid : null);
      if (ref && ref > 0 && Math.abs(mid - ref) / ref > maxMove(i.symKey)) return;
      const changed = !prev || prev.bid !== q.bid || prev.ask !== q.ask;
      const near = prev && now - prev.fetchedAt <= 120_000;                        // seen moving = different from a recent look, not from an old one
      this.quotes.set(i.symKey, { bid: q.bid, ask: q.ask, changedAt: changed ? now : prev.changedAt, fetchedAt: now,
        movedAt: near ? (changed ? now : prev.movedAt) : null, still: near && !changed ? prev.still + 1 : 0 });
      if (changed) {
        this.stats.tlChanges[i.symKey] = (this.stats.tlChanges[i.symKey] ?? 0) + 1;
        this.pending.push({ symbol: i.symKey, mid: round6(mid), bid: round6(q.bid), ask: round6(q.ask), spread: round6(q.ask - q.bid), providerTs: now, feedTs: now, receivedTs: now, source: 'tradelocker' });
      }
      if (fxMid && fxMid > 0) {
        const bps = Math.round(Math.abs(mid - fxMid) / fxMid * 1e5) / 10;
        this.stats.maxDiffBps[i.symKey] = Math.max(this.stats.maxDiffBps[i.symKey] ?? 0, bps);
      }
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (msg.includes('TRADELOCKER_HTTP_429')) {
        this.stats.r429++; this.tokens = 0; this.last429At = this.now();
        this.rate = Math.max(TL_MIN_RATE, this.rate * 0.5);
        this.pausedUntil = this.now() + 1500;
      } else {
        this.stats.errors++;
        if (msg.includes('TRADELOCKER_HTTP_401')) this.unauthorised = true;
      }
    }
  }
  // Each loop tick: spend the request budget, then return FXCM's rows with TradeLocker's fresh prices in place of its instruments.
  tick(fxRows, fxChanged, polling = true) {
    const now = this.now();
    this.tokens = Math.min(Math.max(1, this.rate), this.tokens + this.rate * (now - this.lastRefill) / 1000);
    this.lastRefill = now;
    if (fxRows.length) this.lastFxAt = now;
    const solo = this.alwaysSolo || now - this.lastFxAt >= FX_DOWN_MS;
    if (this.plan) { this.due = this.plan(this); this.served = [...this.due].filter(([, d]) => d.tier === 0).map(([s]) => s); }
    else if (solo) this.soloServed();
    else if (this.solo) { this.lowRates = []; this.chooseServed([]); }
    this.solo = solo;
    const fxMid = new Map(fxRows.map((r) => [r.symbol, Number(r.mid)]));
    for (const c of fxChanged) this.stats.fxChanges[c.symbol] = (this.stats.fxChanges[c.symbol] ?? 0) + 1;
    while (polling && !this.unauthorised && now >= this.pausedUntil && this.tokens >= 1 && this.inFlight < 3) {
      const i = this.pick();
      if (!i) break;
      this.tokens -= 1; this.inFlight++;
      this.fetchOne(i, fxMid.get(i.symKey) ?? null).finally(() => { this.inFlight--; });
      this.lastFetch.set(i.symKey, now);
    }
    const served = new Set((this.plan ? [...this.quotes.keys()] : this.served).filter((s) => { const q = this.quotes.get(s); return q && now - q.fetchedAt < TL_FRESH_MS; }));
    const rows = fxRows.filter((r) => !served.has(r.symbol));
    for (const s of served) {
      const q = this.quotes.get(s);
      rows.push({
        symbol: s, mid: round6((q.bid + q.ask) / 2), bid: round6(q.bid), ask: round6(q.ask), spread: round6(q.ask - q.bid),
        provider_ts: new Date(q.changedAt).toISOString(), feed_ts: new Date(q.fetchedAt).toISOString(),
        received_at: new Date(now).toISOString(), source: 'tradelocker',
      });
    }
    const changed = [...fxChanged.filter((c) => !served.has(c.symbol)), ...this.pending.filter((c) => served.has(c.symbol))];
    this.pending = [];
    return { rows, changed };
  }
  report() {
    return { ...this.stats, mode: 'tradelocker', solo: this.solo, rate: this.rate, max_rate: this.maxRate, served: this.served, hot: [...this.hot],
      last_429_at: this.last429At ? new Date(this.last429At).toISOString() : null, at: new Date(this.now()).toISOString(), by: 'hub' };
  }
}

const toIngest = (q) => ({ s: q.symbol, b: q.bid, a: q.ask, m: q.mid, sp: q.spread, pt: q.providerTs, rt: q.receivedTs, ft: q.feedTs ?? null, d: INSTRUMENTS[q.symbol]?.[0], src: q.source });

export class PriceFeed {
  constructor({ rpc, engine, ingest, quotes, log = () => {}, fetchXml = fxcmRates, tlFetch = (u, o) => fetch(u, o), now = () => Date.now(),
    fxcm = true, biquote = null, hold = [] }) {
    Object.assign(this, { rpc, engine, ingest, quotes, log, fetchXml, tlFetch, now, fxcm });
    this.hold = new Set(hold);
    this.biquote = biquote === true ? new BiquoteSource({ now, log, classOf: (s) => INSTRUMENTS[s]?.[1] ?? 'forex', maxMove }) : biquote;
    if (this.biquote) this.biquote.onLive = (q) => this.fast(q);
    this.mode = 'off'; this.priceFeed = null; this.stateOkAt = 0; this.tlGranted = false; this.tlGrantedAt = 0; this.tlState = null;
    this.rt = new Set(); this.hot = []; this.prev = new Map(); this.seeded = false; this.tl = null; this.tlStarting = false;
    this.tlSessionAt = 0; this.tlExpiresAt = 0; this.tlNextTry = 0; this.liveSince = 0;
    this.rowWrittenAt = new Map(); this.hubBeatAt = new Map(); this.lastPushAt = new Map(); this.writeBusy = false; this.running = false;
    this.counters = { ticks: 0, writes: 0, writeErrors: 0, rowsWritten: 0, fxMisses: 0, fxLate: 0, broadcasts: 0, fast: 0, sessions: 0, sessionErrors: 0, lastWriteMs: null, lastError: null };
  }
  live() { return this.mode === 'live' && this.now() - this.stateOkAt < 20_000; }
  summary() {
    return { mode: this.mode, live: this.live(), tl: this.tl ? { rate: this.tl.rate, served: this.tl.served, granted: this.tlGranted } : null,
      biquote: this.biquote ? this.biquote.summary() : null, fxcm: this.fxcm, hold: [...this.hold], ...this.counters };
  }
  start() {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      const t0 = this.now();
      try { await this.tick(); } catch (e) { this.counters.lastError = String(e?.message ?? e).slice(0, 120); }
      const wait = PUMP_INTERVAL_MS - (this.now() - t0);
      this.timer = setTimeout(loop, wait > 0 ? wait : 0);
    };
    this.biquote?.start();
    this.refreshState();
    this.stateTimer = setInterval(() => this.refreshState(), 5_000);
    this.reportTimer = setInterval(() => this.report(), 30_000);
    loop();
  }
  stop() { this.running = false; clearTimeout(this.timer); clearInterval(this.stateTimer); clearInterval(this.reportTimer); this.biquote?.stop(); }

  async refreshState() {
    try {
      const st = await this.rpc('hub_feed_state', { p_want_tl: this.mode === 'live' });
      if (!st) return;
      if (st.mode === 'live' && this.mode !== 'live') { this.liveSince = this.now(); this.seeded = false; this.log('price feed: live on the hub'); }
      if (st.mode !== 'live' && this.mode === 'live') this.log('price feed: switched off, the engine pump takes over');
      this.mode = st.mode; this.priceFeed = st.price_feed; this.stateOkAt = this.now();
      this.rt = new Set(st.rt ?? []); this.hot = st.hot ?? []; this.tlState = st.tl ?? null;
      this.tlGranted = !!st.tl_granted;
      if (this.tlGranted) this.tlGrantedAt = this.now();
      if (this.tl) this.tl.setHot(this.hot);
      if (this.mode !== 'live' || this.priceFeed !== 'tradelocker') this.tl = null;
    } catch (e) { this.counters.lastError = 'state: ' + String(e?.message ?? e).slice(0, 100); }
  }

  // The lease is renewed every 5 seconds for 20; stop polling TradeLocker well before it could lapse.
  tlMayPoll() { return this.tlGranted && this.now() - this.tlGrantedAt < 12_000; }

  async ensureTl() {
    if (this.priceFeed !== 'tradelocker' || !this.tlMayPoll() || this.tlStarting) return;
    const now = this.now();
    const due = !this.tl || this.tl.unauthorised || now - this.tlSessionAt > 20 * 60_000 || (this.tlExpiresAt && this.tlExpiresAt - now < 31 * 60_000 && now - this.tlSessionAt > 60_000);
    if (!due || now < this.tlNextTry) return;
    this.tlStarting = true;
    try {
      const s = await this.engine({ action: 'hub_feed_session' });
      if (!s?.ok || !s.accessToken || !Array.isArray(s.instruments)) throw new Error('session ' + (s?.reason ?? 'missing'));
      this.counters.sessions++;
      this.tlSessionAt = this.now(); this.tlExpiresAt = s.expiresAt ? Date.parse(s.expiresAt) : 0;
      const sess = { accessToken: s.accessToken, accNum: s.accNum };
      if (this.tl) { this.tl.sess = sess; this.tl.unauthorised = false; this.tl.instruments = s.instruments; this.tl.maxRate = s.maxRate || this.tl.maxRate; }
      else {
        this.tl = new TlFeed({ sess, instruments: s.instruments, rate: this.tlState?.rate, maxRate: s.maxRate, served: this.tlState?.served ?? [],
          last429At: this.tlState?.last_429_at ? Date.parse(this.tlState.last_429_at) : 0, quote: (se, i) => tlQuote(this.tlFetch, se, i), now: this.now,
          soloPriority: this.biquote ? BEHIND_BIQUOTE : SOLO_PRIORITY, alwaysSolo: !this.fxcm,
          plan: this.biquote && !this.fxcm ? (tl) => this.biquote.plan(tl) : null });
        this.tl.setHot(this.hot); this.tl.chooseServed(this.tlState?.served ?? []);
      }
    } catch (e) {
      this.counters.sessionErrors++; this.counters.lastError = 'tl: ' + String(e?.message ?? e).slice(0, 100);
      this.tlNextTry = this.now() + 30_000;
    } finally { this.tlStarting = false; }
  }

  seed() {
    for (const [s, q] of this.quotes) {
      if (!FXCM_SYMBOLS[s] || !(q.m > 0)) continue;
      this.prev.set(s, { symbol: s, mid: q.m, bid: q.b, ask: q.a, providerTs: q.pt ?? null, receivedTs: q.rt, source: 'fxcm-basic' });
    }
    this.seeded = true;
  }

  // 2 Jan 2027: a biquote price goes to screens, charts and the risk watcher the moment it arrives, every one of them. Before, the
  // 250 ms loop sent only the newest, so prices were up to a quarter second late and short spikes were missing from highs and lows.
  // Saving to the database stays with the loop. Returns true when the price went out.
  fast(q) {
    if (!this.live() || this.hold.has(q.symbol)) return false;
    const last = this.quotes.get(q.symbol)?.rt ?? 0;
    if (last > q.receivedTs) q.receivedTs = Math.min(last, this.now() + 50);
    if (last === q.receivedTs) q.receivedTs++;                                    // pages skip a second price with the same time
    this.ingest([toIngest(q)]);
    this.counters.fast++;
    return true;
  }

  async tick() {
    if (!this.live()) return;
    if (!this.seeded) this.seed();
    this.counters.ticks++;
    this.ensureTl().catch(() => {});
    let xml = null;
    if (this.fxcm) {
      const read = Promise.resolve().then(() => this.fetchXml()); read.catch(() => {});
      let wait; const late = new Promise((r) => { wait = setTimeout(() => r(LATE), FX_WAIT_MS); });
      try { xml = await Promise.race([read, late]); } catch { this.counters.fxMisses++; } finally { clearTimeout(wait); }
      if (xml === LATE) { xml = null; this.counters.fxLate++; }
    }
    const fx = xml ? parseFxcm(xml, this.prev, this.now()) : { rows: [], changed: [] };
    let out = fx;
    if (this.tl) out = this.tl.tick(fx.rows, fx.changed, this.tlMayPoll());
    else if (this.priceFeed === 'tradelocker' && this.now() - this.liveSince < 20_000 && this.tlState?.served?.length) {
      // While TradeLocker starts, keep its instruments as they are (the engine's last run is still saving them); FXCM fills in after 20s.
      const reserved = new Set(this.tlState.served);
      out = { rows: fx.rows.filter((r) => !reserved.has(r.symbol)), changed: fx.changed.filter((c) => !reserved.has(c.symbol)) };
    }
    if (this.biquote) out = this.biquote.merge(out, this.tl?.quotes);
    if (this.hold.size) out = { rows: out.rows.filter((r) => !this.hold.has(r.symbol)), changed: out.changed.filter((c) => !this.hold.has(c.symbol)) };
    const { rows, changed } = out;
    const now = this.now();
    const batch = changed.filter((q) => !q.sent).concat(heartbeatQuotes(rows.length ? rowsToWrite(rows, changed, this.hubBeatAt, now) : [], changed));
    if (batch.length) this.ingest(batch.map(toIngest));
    if (this.writeBusy) return;
    const toWrite = rows.length ? rowsToWrite(rows, changed, this.rowWrittenAt, now) : [];
    const cast = changed.filter((q) => this.rt.has(q.symbol) && now - (this.lastPushAt.get(q.symbol) ?? 0) >= PUSH_MIN_GAP_MS);
    for (const q of cast) this.lastPushAt.set(q.symbol, now);
    if (!toWrite.length && !cast.length) return;
    this.writeBusy = true;
    const t0 = this.now();
    this.rpc('hub_put_quotes', { p_rows: toWrite, p_broadcast: cast.length ? cast.map((q) => ({ s: q.symbol, b: q.bid, a: q.ask, m: q.mid, sp: q.spread, pt: q.providerTs, rt: q.receivedTs, d: INSTRUMENTS[q.symbol]?.[0] })) : null })
      .then((r) => {
        this.counters.writes++; this.counters.rowsWritten += toWrite.length; this.counters.broadcasts += cast.length; this.counters.lastWriteMs = this.now() - t0;
        if (r === 'off') this.mode = 'off';
      })
      .catch((e) => { this.counters.writeErrors++; this.counters.lastError = 'write: ' + String(e?.message ?? e).slice(0, 100); })
      .finally(() => { this.writeBusy = false; });
  }

  async report() {
    if (this.mode !== 'live') return;
    const tl = this.tl && this.tlMayPoll() ? this.tl.report() : null;
    try { await this.rpc('hub_feed_report', { p_report: { at: new Date(this.now()).toISOString(), ...this.summary(), tl } }); } catch { /* next report */ }
    if (this.tl) this.tl.resetStats();
  }
}
