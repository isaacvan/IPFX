// biquote.io price source and its background test (30 Dec 2026).
import test from 'node:test'; import assert from 'node:assert/strict';
import { BiquoteFeed, BIQUOTE_SYMBOLS, parseFrames, toQuote } from '../hub/biquote-feed.mjs';
import { Recorder, compare, valueAt } from '../hub/biquote-test.mjs';
import { INSTRUMENTS } from '../hub/price-feed.mjs';
const RS = '\x1e', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class FakeWs { static all = []; constructor() { this.sent = []; this.closed = false; FakeWs.all.push(this); } send(x) { this.sent.push(x); } close() { this.closed = true; } say(o) { this.onmessage({ data: (typeof o === 'string' ? o : JSON.stringify(o)) + RS }); } }
const tick = (o = {}) => ({ type: 1, target: 'ReceiveTick', arguments: [{ symbol: 'US500', bid: 7336, ask: 7336.5, timestamp: '2026-12-30T21:00:00Z', ...o }] });

test('every mapped market is one IPFX prices, and each source name is used once', () => {
  const delayed = ['SOLUSD', 'ADAUSD', 'DOTUSD', 'XPTUSD', 'XPDUSD'];      // priced from delayed data today, so not in the hub feed's table
  for (const s of Object.keys(BIQUOTE_SYMBOLS)) assert.ok(INSTRUMENTS[s] || delayed.includes(s), s);
  assert.deepEqual(Object.keys(INSTRUMENTS).filter((s) => !BIQUOTE_SYMBOLS[s]), ['US2000']);
  assert.equal(new Set(Object.values(BIQUOTE_SYMBOLS)).size, Object.keys(BIQUOTE_SYMBOLS).length);
});
test('quotes are renamed to ours; bad ones are refused', () => {
  const by = new Map([['US500', 'SPXUSD']]), ok = tick().arguments[0];
  assert.deepEqual(toQuote(ok, by, 5), { symbol: 'SPXUSD', bid: 7336, ask: 7336.5, mid: 7336.25, sourceTs: Date.parse('2026-12-30T21:00:00Z'), receivedAt: 5 });
  for (const bad of [{ bid: 0 }, { ask: 7000 }, { bid: 'x' }, { symbol: 'NOPE' }, { timestamp: null }]) assert.equal(toQuote({ ...ok, ...bad }, by, 5), null, JSON.stringify(bad));
  assert.equal(toQuote(undefined, by, 5), null);
  assert.deepEqual(parseFrames('{"a":1}' + RS + 'broken' + RS + '{"b":2}' + RS), [{ a: 1 }, { b: 2 }]);
});
test('connects, subscribes, reconnects after a drop and ignores the old socket', async () => {
  FakeWs.all = []; const got = [], st = [];
  const f = new BiquoteFeed({ WebSocketImpl: FakeWs, retryMs: 10, onQuote: (q) => got.push(q), onState: (s) => st.push(s) });
  f.start(); const a = FakeWs.all[0]; a.onopen(); a.say('{}');
  assert.match(a.sent[0], /"protocol":"json"/); assert.deepEqual(JSON.parse(a.sent[1].slice(0, -1)).arguments[0], Object.values(BIQUOTE_SYMBOLS));
  assert.equal(f.alive(), false); a.say({ type: 3, invocationId: '1', result: null }); assert.equal(f.alive(), true);
  a.say(tick()); assert.equal(got[0].symbol, 'SPXUSD');
  a.onclose({ code: 1006 }); assert.equal(f.alive(), false); await sleep(30);
  assert.equal(FakeWs.all.length, 2); a.say(tick()); assert.equal(got.length, 1);
  const b = FakeWs.all[1]; b.onopen(); b.say('{}'); b.say({ type: 3, invocationId: '1' }); b.say(tick()); assert.equal(got.length, 2);
  assert.deepEqual(st.map((s) => s.up), [true, false, true]); f.stop();
});
test('a line that goes silent, or refuses the subscription, is dropped and retried', async () => {
  FakeWs.all = []; const st = [];
  const f = new BiquoteFeed({ WebSocketImpl: FakeWs, silentMs: 40, retryMs: 5, onState: (s) => st.push(s) });
  f.start(); await sleep(150); assert.ok(FakeWs.all.length >= 2); assert.equal(st[0].reason, 'silent'); assert.ok(FakeWs.all[0].closed); f.stop();
  FakeWs.all = []; const g = new BiquoteFeed({ WebSocketImpl: FakeWs, retryMs: 5, onState: (s) => st.push(s) });
  g.start(); FakeWs.all[0].onopen(); FakeWs.all[0].say('{}'); FakeWs.all[0].say({ type: 3, invocationId: '1', error: 'no' });
  assert.equal(st.at(-1).reason, 'subscribe no'); assert.equal(g.alive(), false); g.stop();
});
test('the comparison finds how far biquote is behind us', () => {
  const t = [], m = [], bt = [], T0 = 1_800_000_000_000;
  for (let i = 0; i < 300; i++) { t.push(T0 + i * 1000); m.push(1.06 + Math.sin(i) * 1e-3); bt.push(T0 + i * 1000 + 2000); }
  const c = compare({ t, m }, { t: bt, m }, T0 + 10_000, T0 + 200_000);
  assert.equal(c.n, 190); assert.ok(c.sum[2] < 1e-9); assert.ok(c.sum[0] > 1);
  assert.equal(valueAt([10, 20], [1, 2], 5), null); assert.equal(valueAt([10, 20], [1, 2], 20), 2);
});
test('the recorder counts gaps, drops and downtime', () => {
  const T0 = 1_800_000_000_000, r = new Recorder(T0); r.state({ up: true }, T0 + 1000);
  const q = (at, bid) => ({ symbol: 'XAUUSD', bid, ask: bid + 0.2, mid: bid + 0.1, sourceTs: at - 300, receivedAt: at });
  r.quote(q(T0 + 2000, 3500)); r.quote(q(T0 + 32_000, 3507)); r.state({ up: false, reason: 'silent' }, T0 + 40_000); r.state({ up: false, reason: 'again' }, T0 + 41_000); r.state({ up: true }, T0 + 50_000);
  const s = r.summary(T0 + 60_000);
  assert.equal(s.drops.length, 1); assert.equal(s.downS, 11); assert.equal(s.lagMs.p50, 300);
  assert.deepEqual([s.sym.XAUUSD.ticks, s.sym.XAUUSD.maxGapS, s.sym.XAUUSD.over8S, s.sym.XAUUSD.over20S, s.sym.XAUUSD.maxMovePct], [2, 30, 22, 10, 0.2]);
});

// ---------- biquote as the live source ----------
import fs from 'node:fs';
import { BiquoteSource, BIQUOTE_OFFSET, DISAGREE_MS } from '../hub/biquote-feed.mjs';
import { PriceFeed, TlFeed, BEHIND_BIQUOTE, BAD_TICK_MAX_MOVE } from '../hub/price-feed.mjs';
const T1 = Date.parse('2026-12-30T14:00:00Z');
const cls = (s) => INSTRUMENTS[s]?.[1] ?? 'forex';
const src = (clock) => { const feed = { up: true, alive() { return this.up; }, start() {}, stop() {} }; return new BiquoteSource({ feed, now: () => clock.t, classOf: cls, maxMove: (s) => BAD_TICK_MAX_MOVE[cls(s)] }); };
const bq = (symbol, bid, ask, at) => ({ symbol, bid, ask, mid: (bid + ask) / 2, sourceTs: at, receivedAt: at + 400 });
const second = (symbol, mid) => ({ rows: [{ symbol, mid, bid: mid, ask: mid, source: 'tradelocker' }], changed: [{ symbol, mid, source: 'tradelocker' }] });

test('biquote prices win, the second source covers what biquote lacks and everything when the line drops', () => {
  const c = { t: T1 }, s = src(c); s.onQuote(bq('EURUSD', 1.06, 1.0601, T1)); c.t += 500;
  const base = { rows: [...second('EURUSD', 1.06004).rows, ...second('US2000', 2500).rows], changed: [...second('EURUSD', 1.06004).changed, ...second('US2000', 2500).changed] };
  let out = s.merge(base);
  assert.deepEqual(out.rows.map((r) => [r.symbol, r.source]), [['EURUSD', 'biquote'], ['US2000', 'tradelocker']]);
  assert.deepEqual(out.changed.map((r) => [r.symbol, r.source]), [['EURUSD', 'biquote'], ['US2000', 'tradelocker']]);
  assert.equal(s.merge(base).changed.length, 1);                                   // an unchanged price is not a change again
  s.feed.up = false; out = s.merge(base); assert.ok(out.rows.every((r) => r.source === 'tradelocker')); assert.equal(out.rows.length, 2);
});
test('a quiet market stays confirmed by its group; crypto never vouches for forex, and a frozen source goes stale', () => {
  const c = { t: T1 }, s = src(c); s.onQuote(bq('EURGBP', 0.83, 0.8301, T1)); s.onQuote(bq('BTCUSD', 48000, 48010, T1));
  s.onQuote(bq('EURUSD', 1.06, 1.0601, T1 + 30_000)); c.t = T1 + 31_000;
  let r = Object.fromEntries(s.merge({ rows: [], changed: [] }).rows.map((x) => [x.symbol, x]));
  assert.equal(r.EURGBP.feed_ts, new Date(T1 + 30_000).toISOString()); assert.equal(r.EURGBP.provider_ts, new Date(T1).toISOString());
  s.onQuote(bq('BTCUSD', 48001, 48011, T1 + 90_000)); c.t = T1 + 90_500;
  r = Object.fromEntries(s.merge({ rows: [], changed: [] }).rows.map((x) => [x.symbol, x]));
  assert.equal(r.EURUSD.feed_ts, new Date(T1 + 30_000).toISOString()); assert.equal(r.BTCUSD.feed_ts, new Date(T1 + 90_000).toISOString());
});
test('jumps, older prices and index distances are handled', () => {
  const c = { t: T1 }, s = src(c); s.onQuote(bq('XAUUSD', 3527, 3527.2, T1)); s.onQuote(bq('XAUUSD', 3900, 3900.2, T1 + 1000));
  assert.equal(s.quotes.get('XAUUSD').bid, 3527); assert.equal(s.stats.badTicks, 1);
  s.onQuote(bq('XAUUSD', 3528, 3528.2, T1 - 5000)); assert.equal(s.quotes.get('XAUUSD').bid, 3527);
  s.onQuote(bq('XAUUSD', 3700, 3700.2, T1 + 70_000)); assert.equal(s.quotes.get('XAUUSD').bid, 3700);   // a real move is accepted after a minute
  s.onQuote(bq('DJI', 50012.5, 50013.4, T1)); assert.equal(s.quotes.get('DJI').bid, 50012.5 + BIQUOTE_OFFSET.DJI);
});
test('two sources that stay apart pause that market only, until they agree again', () => {
  const c = { t: T1 }, s = src(c); s.onQuote(bq('EURUSD', 1.06, 1.0601, T1)); s.onQuote(bq('GBPUSD', 1.27, 1.2701, T1));
  assert.equal(s.merge(second('EURUSD', 1.07)).rows.length, 2); c.t += DISAGREE_MS;
  const out = s.merge(second('EURUSD', 1.07)); assert.deepEqual(out.rows.map((r) => r.symbol), ['GBPUSD']); assert.deepEqual([...s.paused], ['EURUSD']);
  assert.equal(s.merge(second('EURUSD', 1.0601)).rows.length, 2); assert.equal(s.paused.size, 0);
});
test('hub loop: biquote prices are saved and shown, held markets get nothing, FXCM is not read', async () => {
  const c = { t: T1 }, s = src(c), saved = [], shown = []; let fx = 0;
  const f = new PriceFeed({ now: () => c.t, biquote: s, fxcm: false, hold: ['XAUUSD'], quotes: new Map(), engine: async () => ({}), fetchXml: async () => { fx++; return ''; }, ingest: (l) => shown.push(...l),
    rpc: async (n, a) => { if (n === 'hub_feed_state') return { mode: 'live', price_feed: 'fxcm', rt: [], hot: [] }; if (n === 'hub_put_quotes') { saved.push(...a.p_rows); return 'ok'; } } });
  await f.refreshState(); s.onQuote(bq('GBPUSD', 1.27, 1.2701, T1)); s.onQuote(bq('XAUUSD', 3527, 3527.2, T1)); c.t += 300; await f.tick();
  assert.equal(fx, 0); assert.deepEqual(saved.map((r) => [r.symbol, r.source]), [['GBPUSD', 'biquote']]); assert.deepEqual(shown.map((r) => r.s), ['GBPUSD']);
  assert.deepEqual(f.summary().hold, ['XAUUSD']);
});
test('the engine and the database accept biquote as a live source', () => {
  const e = fs.readFileSync(new URL('../supabase/functions/trading-engine/index.ts', import.meta.url), 'utf8');
  assert.equal(e.match(/q\.source === "ctrader" \|\| q\.source === "biquote"/g).length, 2);
  assert.match(fs.readFileSync(new URL('../supabase/migrations/20261230230000_biquote_price_source.sql', import.meta.url), 'utf8'), /'biquote','biquote\.io/);
});
test('the second source always serves US2000, which biquote has no price for, even at its lowest rate', async () => {
  const c = { t: T1 }, instruments = ['EURUSD', 'XAUUSD', 'US2000', 'GBPUSD'].map((symKey) => ({ symKey }));
  const tl = new TlFeed({ sess: {}, instruments, rate: 0.5, served: ['EURUSD'], now: () => c.t, soloPriority: BEHIND_BIQUOTE, alwaysSolo: true,
    quote: async (_, i) => i.symKey === 'US2000' ? { bid: 2650, ask: 2650.6 } : { bid: 1.06, ask: 1.0601 } });
  let fresh = 0, n = 0;
  for (let k = 0; k < 240; k++) {
    c.t += 250; const out = tl.tick([], []); await new Promise((r) => setImmediate(r));
    if (k > 40) { n++; if (out.rows.some((r) => r.symbol === 'US2000')) fresh++; }
  }
  assert.deepEqual(tl.served.slice(0, 2), ['US2000', 'XAUUSD']); assert.equal(fresh, n);
});
