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

// ---------- quiet markets ----------
import { QUIET_MS } from '../hub/biquote-feed.mjs';
// Runs the real loop pieces on a fake clock: `bqAt(t, s)` gives a new biquote mid or null, `tlAt(t, s)` the second source's mid.
async function world({ symbols, seconds, bqAt, tlAt, rate = 0.5, up = () => true, each }) {
  const c = { t: T1 }, s = src(c); let asks = 0;
  const tl = new TlFeed({ sess: {}, instruments: symbols.map((symKey) => ({ symKey })), rate, maxRate: rate, served: [], now: () => c.t, soloPriority: BEHIND_BIQUOTE, alwaysSolo: true,
    plan: (x) => s.plan(x), quote: async (_, i) => { asks++; const m = tlAt((c.t - T1) / 1000, i.symKey); return { bid: m - 0.00005 * m / 1.06, ask: m + 0.00005 * m / 1.06 }; } });
  for (let k = 0; k < seconds * 4; k++) {
    c.t += 250; const sec = (c.t - T1) / 1000; s.feed.up = up(sec);
    if (s.feed.up && k % 4 === 0) for (const y of symbols) { const m = bqAt(sec, y); if (m) s.onQuote({ symbol: y, bid: m - 0.00004 * m / 1.06, ask: m + 0.00004 * m / 1.06, mid: m, sourceTs: c.t, receivedAt: c.t }); }
    const out = s.merge(tl.tick([], []), tl.quotes); await new Promise((r) => setImmediate(r));
    each?.(sec, Object.fromEntries(out.rows.map((r) => [r.symbol, r])), out.changed, c.t, s, tl);
  }
  return { s, tl, asks };
}
const wig = (t, n = 0) => 1 + 0.00002 * Math.sin(t / 3 + n);            // the second source always moves a little when open
const ageOf = (r, now) => (now - Date.parse(r.provider_ts)) / 1000;

test('quiet pairs stay current: all 12 forex pairs silent, lowest request rate, US2000 still served', async () => {
  const fx = Object.keys(INSTRUMENTS).filter((x) => cls(x) === 'forex'), syms = [...fx, 'US2000']; let worst = 0, us = 0, n = 0;
  const r = await world({ symbols: syms, seconds: 900, bqAt: (t, y) => y === 'US2000' ? null : t < 300 || y === 'EURUSD' && t % 3 < 1 ? 1.06 * wig(t) : null, tlAt: (t, y) => 1.0601 * wig(t, y.length),
    each: (t, rows, _c, now) => { if (t < 420) return; n++; if (rows.US2000 && now - Date.parse(rows.US2000.feed_ts) <= 8000) us++; for (const y of fx) { assert.equal(rows[y].source, 'biquote'); worst = Math.max(worst, ageOf(rows[y], now)); } } });
  assert.ok(worst < 60, 'oldest price ' + worst); assert.equal(us, n); assert.ok(r.asks <= 900 * 0.5 + 2, 'requests ' + r.asks);
});
test('a closed market is never made current, though both sources show the same frozen price', async () => {
  let checked = 0, confirmedWhileOpen = 0;
  await world({ symbols: ['GER40', 'EURUSD'], seconds: 700, rate: 1, bqAt: (t, y) => y === 'EURUSD' || t < 200 ? (y === 'GER40' ? 26575 : 1.06) * wig(t) : null, tlAt: (t, y) => (y === 'GER40' ? 26575 : 1.06) * wig(y === 'GER40' ? Math.min(t, 300) : t),
    each: (t, rows, _c, now) => {                                                 // biquote silent from 200 s, the market itself closes at 300 s
      if (t > 260 && t < 300 && ageOf(rows.GER40, now) < 60) confirmedWhileOpen++;
      if (t > 300 + 90 + 60) { checked++; assert.ok(ageOf(rows.GER40, now) > 60, 'still current at ' + t); }
    } });
  assert.ok(checked > 900 && confirmedWhileOpen > 150, `${checked} ${confirmedWhileOpen}`);
});
test('when the second source moves on, its price is used at biquote\'s level after two looks, until biquote speaks again', async () => {
  const seen = []; let last;
  await world({ symbols: ['NZDUSD', 'EURUSD'], seconds: 420, rate: 1, bqAt: (t, y) => y === 'EURUSD' ? 1.06 * wig(t) : t < 300 || t > 400 ? (t > 400 ? 0.5355 : 0.535) * wig(t) : null,
    tlAt: (t, y) => y === 'EURUSD' ? 1.06 * wig(t) : (t > 330 ? 0.5355 : 0.535) * 1.0004 * wig(t),                                   // sits 0.04% above biquote
    each: (t, rows, changed) => { const r = rows.NZDUSD; if (t > 300 && r.source !== last) seen.push([Math.round(t), last = r.source, r.mid]); if (r.source === 'tradelocker' && changed.some((c) => c.symbol === 'NZDUSD')) seen.moved = true; } });
  assert.deepEqual(seen.map((x) => x[1]), ['biquote', 'tradelocker', 'biquote']); assert.ok(seen.moved);
  assert.ok(seen[1][0] >= 330 && seen[1][0] <= 375, 'took over at ' + seen[1][0]); assert.ok(Math.abs(seen[1][2] / 0.5355 - 1) < 0.0001, 'level ' + seen[1][2]);
});
test('one odd price from the second source changes nothing, and without a known level it can only confirm', async () => {
  let odd = 0, src2 = 0;
  await world({ symbols: ['NZDUSD', 'EURUSD'], seconds: 500, rate: 1, bqAt: (t, y) => y === 'EURUSD' || t < 300 ? 0.535 * wig(t) : null, tlAt: (t, y) => y === 'NZDUSD' && t > 330 && !odd++ ? 0.5354 : 0.535 * wig(t),
    each: (t, rows) => { if (rows.NZDUSD.source !== 'biquote') src2++; } });
  assert.ok(odd > 1); assert.equal(src2, 0);
  await world({ symbols: ['NZDUSD', 'EURUSD'], seconds: 200, rate: 1, bqAt: (t, y) => y === 'EURUSD' || t < 1.5 ? 0.535 * wig(t) : null, tlAt: (t, y) => (y === 'NZDUSD' ? 0.5353 : 0.535) * wig(t), each: (t, rows) => { if (t > 1) assert.equal(rows.NZDUSD.source, 'biquote'); } });
});
test('biquote dropping hands over to the second source, and coming back takes over again', async () => {
  const at = {};
  await world({ symbols: ['XAUUSD', 'EURUSD', 'US2000'], seconds: 200, rate: 1, up: (t) => t < 100 || t > 160, bqAt: (t, y) => y === 'US2000' ? null : 1.06 * wig(t), tlAt: (t) => 1.06 * wig(t),
    each: (t, rows) => { if ([90, 130, 190].includes(t)) at[t] = [rows.XAUUSD?.source, rows.US2000?.source]; } });
  assert.deepEqual(at, { 90: ['biquote', 'tradelocker'], 130: ['tradelocker', 'tradelocker'], 190: ['biquote', 'tradelocker'] });
});

// ---------- 2 Jan 2027: prices go out as they arrive ----------
const live = async (c, s, extra = {}) => {
  const shown = [], saved = [], quotes = new Map();
  const f = new PriceFeed({ now: () => c.t, biquote: s, fxcm: false, quotes, engine: async () => ({}), ingest: (l) => { for (const q of l) { shown.push(q); quotes.set(q.s, q); } },
    rpc: async (n, a) => { if (n === 'hub_feed_state') return { mode: 'live', price_feed: 'fxcm', rt: [], hot: [] }; if (n === 'hub_put_quotes') { saved.push(...a.p_rows); return 'ok'; } }, ...extra });
  await f.refreshState(); return { f, shown, saved, quotes };
};
test('every biquote price reaches screens at once, in order, and only once; the database still gets the newest', async () => {
  const c = { t: T1 }, s = src(c), { f, shown, saved } = await live(c, s);
  for (const b of [3600, 3604, 3601]) s.onQuote({ symbol: 'XAUUSD', bid: b, ask: b + 0.1, sourceTs: T1, receivedAt: T1 });   // three in one millisecond
  assert.deepEqual(shown.map((q) => q.b), [3600, 3604, 3601], 'the spike to 3604 is not lost');
  assert.ok(shown[0].rt < shown[1].rt && shown[1].rt < shown[2].rt, 'pages skip a price with a repeated time');
  c.t += 250; await f.tick();
  assert.equal(shown.length, 3, 'the loop does not send it again'); assert.deepEqual(saved.map((r) => r.bid), [3601]);
});
test('held, paused and switched-off markets send nothing early', async () => {
  const c = { t: T1 }, s = src(c), { shown, f } = await live(c, s, { hold: ['XAUUSD'] });
  s.onQuote(bq('XAUUSD', 3600, 3600.1, T1)); assert.equal(shown.length, 0);
  s.apart.set('EURUSD', { since: T1, seen: T1 }); s.onQuote(bq('EURUSD', 1.06, 1.0601, T1)); assert.equal(shown.length, 0);
  f.mode = 'off'; s.onQuote(bq('GBPUSD', 1.27, 1.2701, T1)); assert.equal(shown.length, 0);
});
test('the delay report names the slowest market', () => {
  const c = { t: T1 + 1000 }, s = src(c);
  for (let i = 0; i < 12; i++) { s.onQuote({ symbol: 'EURUSD', bid: 1.06 + i * 1e-5, ask: 1.0601 + i * 1e-5, sourceTs: T1, receivedAt: T1 + 200 }); s.onQuote({ symbol: 'JPN225', bid: 50000 + i, ask: 50002 + i, sourceTs: T1, receivedAt: T1 + 7000 }); }
  assert.deepEqual(s.lag('other').slowest, ['JPN225', 7000]); assert.equal(s.lag('crypto'), null);
});
