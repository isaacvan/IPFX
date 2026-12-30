// Price feed on the Oracle hub (11 Dec 2026): the hub's loop must price exactly as the engine's pump did, and stand aside safely.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import * as F from '../hub/price-feed.mjs';

const ENGINE = fs.readFileSync(new URL('../supabase/functions/trading-engine/index.ts', import.meta.url), 'utf8');
const FEED_TS = fs.readFileSync(new URL('../supabase/functions/_shared/tradelocker-feed.ts', import.meta.url), 'utf8');
const block = (src, start) => src.slice(src.indexOf(start), src.indexOf('};', src.indexOf(start)));

test('tables match the engine (symbols, digits, classes, filters, TradeLocker budget, pace)', () => {
  const fx = Object.fromEntries([...block(ENGINE, 'const FXCM_SYMBOLS').matchAll(/(\w+): "([^"]+)"/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(F.FXCM_SYMBOLS, fx);
  const inst = Object.fromEntries([...block(ENGINE, 'const INSTRUMENTS').matchAll(/(\w+):\s+I\("[^"]+",\s*(\d+),[^)]*"(forex|metal|index|crypto)"/g)].map((m) => [m[1], [Number(m[2]), m[3]]]));
  const tl = [...block(FEED_TS, 'export const TL_SYMBOLS').matchAll(/(\w+): "/g)].map((m) => m[1]);
  for (const s of new Set([...Object.keys(fx), ...tl])) assert.deepEqual(F.INSTRUMENTS[s], inst[s], s);
  assert.match(ENGINE, new RegExp('BAD_TICK_MAX_MOVE: Record<string, number> = ' + JSON.stringify(F.BAD_TICK_MAX_MOVE).replace(/"/g, '').replace(/:/g, ': ').replace(/,/g, ', ').replace(/[{}]/g, (c) => (c === '{' ? '\\{ ' : ' \\}'))));
  assert.match(ENGINE, /const BAD_TICK_WINDOW_MS = 60_000;/);
  assert.deepEqual(F.TL_PRIORITY, JSON.parse(block(ENGINE, 'const TL_PRIORITY').replace('const TL_PRIORITY = ', '').replace(/\]\s*;[\s\S]*/, ']').replace(/\s+/g, '')));
  assert.match(ENGINE, /const TL_FRESH_MS = 8_000;/); assert.match(ENGINE, /const TL_COVER_S = 5;/); assert.match(ENGINE, /const TL_MIN_RATE = 0\.5, TL_START_RATE = 2;/);
  assert.match(ENGINE, /const PUMP_INTERVAL_MS = 250;/); assert.match(ENGINE, /const ROW_HEARTBEAT_MS = 1000;/); assert.match(ENGINE, /const PUSH_MIN_GAP_MS = 500;/);
  assert.match(FEED_TS + fs.readFileSync(new URL('../supabase/functions/_shared/tradelocker.ts', import.meta.url), 'utf8'), /https:\/\/demo\.tradelocker\.com\/backend-api/);
});

const T = Date.parse('2026-12-14T10:00:05Z');
const xml = (rates) => '<Rates>' + rates.map(([s, b, a, last = '10:00:04']) => `<Rate Symbol="${s}"><Bid>${b}</Bid><Ask>${a}</Ask><Last>${last}</Last></Rate>`).join('') + '</Rates>';

test('FXCM: one download prices every instrument, with broker names mapped and bad rows refused', () => {
  const prev = new Map();
  const { rows, changed } = F.parseFxcm(xml([['EURUSD', 1.1, 1.10002], ['GER30', 18000, 18001.5], ['US30', 44000, 44002], ['XAGUSD', 30, 29.9], ['UNKNOWN', 1, 2]]), prev, T);
  assert.deepEqual(rows.map((r) => r.symbol), ['EURUSD', 'GER40', 'DJI']);
  assert.equal(changed.length, 3);
  assert.deepEqual(rows[0], { symbol: 'EURUSD', mid: 1.10001, bid: 1.1, ask: 1.10002, spread: 0.00002, provider_ts: '2026-12-14T10:00:04.000Z',
    feed_ts: '2026-12-14T10:00:04.000Z', received_at: '2026-12-14T10:00:05.000Z', source: 'fxcm-basic' });
  // same price again: saved as a row (for the heartbeat) but not a change; a 2% forex jump within a minute is dropped
  const again = F.parseFxcm(xml([['EURUSD', 1.1, 1.10002], ['GBPUSD', 1.3, 1.30003]]), prev, T + 250);
  assert.deepEqual(again.changed.map((q) => q.symbol), ['GBPUSD']);
  const jump = F.parseFxcm(xml([['EURUSD', 1.13, 1.13002]]), prev, T + 500);
  assert.equal(jump.rows.length, 0);
  assert.equal(F.parseFxcm(xml([['EURUSD', 1.13, 1.13002]]), prev, T + 61_000).rows.length, 1, 'after a minute the new level is accepted');
});

test('saves: a moved price at once, a quiet one once a second', () => {
  const at = new Map(), r = [{ symbol: 'EURUSD' }, { symbol: 'GBPUSD' }];
  assert.equal(F.rowsToWrite(r, [], at, 1000).length, 2);
  assert.deepEqual(F.rowsToWrite(r, [{ symbol: 'GBPUSD' }], at, 1300).map((x) => x.symbol), ['GBPUSD']);
  assert.deepEqual(F.rowsToWrite(r, [], at, 2000).map((x) => x.symbol), ['EURUSD']);
});

function tlFeed(over = {}) {
  let clock = T; const calls = [];
  const quote = over.quote ?? (async (s, i) => { calls.push(i.symKey); return { bid: 1.1, ask: 1.10004 }; });
  const f = new F.TlFeed({ sess: { accessToken: 'x', accNum: '1' }, rate: 2, maxRate: 8, served: ['EURUSD'], now: () => clock, quote,
    instruments: [{ symKey: 'EURUSD', instrumentId: '1', routeId: 9 }, { symKey: 'XAUUSD', instrumentId: '2', routeId: 9 }, { symKey: 'GBPUSD', instrumentId: '3', routeId: 9 }], ...over });
  return { f, calls, tick: (ms) => { clock += ms; }, now: () => clock };
}
const flush = () => new Promise((r) => setImmediate(r));

test('TradeLocker: serves its instruments while fresh, FXCM takes over after 8 seconds', async () => {
  const { f, tick, now } = tlFeed();
  assert.deepEqual(f.served, ['EURUSD', 'XAUUSD', 'GBPUSD'].slice(0, Math.floor(2 * 0.5 * 5)));
  const fxRow = { symbol: 'EURUSD', mid: 1.10001, bid: 1.1, ask: 1.10002, source: 'fxcm-basic' };
  tick(1000); f.tick([fxRow], []); await flush();
  tick(250); const out = f.tick([fxRow], []);
  assert.equal(out.rows.find((r) => r.symbol === 'EURUSD').source, 'tradelocker');
  assert.ok(out.changed.some((c) => c.source === 'tradelocker'));
  tick(9000); const later = f.tick([fxRow], [], false);
  assert.equal(later.rows.find((r) => r.symbol === 'EURUSD').source, 'fxcm-basic', 'no polling (lease lost) -> stale -> FXCM');
  assert.ok(now() > T);
});

test('TradeLocker: a 429 halves the request rate, a 401 asks for a new pass, an off-market first price is refused', async () => {
  const a = tlFeed({ quote: async () => { throw new Error('TRADELOCKER_HTTP_429'); } });
  a.tick(1000); a.f.tick([], []); await flush();
  assert.ok(a.f.rate < 2 && a.f.rate >= F.TL_MIN_RATE); assert.ok(a.f.stats.r429 >= 1); assert.ok(a.f.pausedUntil > a.now());
  const b = tlFeed({ quote: async () => { throw new Error('TRADELOCKER_HTTP_401'); } });
  b.tick(1000); b.f.tick([], []); await flush();
  assert.equal(b.f.unauthorised, true);
  const c = tlFeed({ quote: async () => ({ bid: 1.2, ask: 1.2001 }) });
  c.tick(1000); c.f.tick([{ symbol: 'EURUSD', mid: 1.1, bid: 1.1, ask: 1.1 }], []); await flush();
  assert.equal(c.f.quotes.has('EURUSD'), false, '9% away from FXCM on a first price: dropped');
});

function hub({ mode = 'live', priceFeed = 'fxcm', granted = false, put = 'ok' } = {}) {
  let clock = T; const calls = [], ingested = [];
  const state = { mode, price_feed: priceFeed, tl_granted: granted, tl: { rate: 2, served: ['EURUSD'] }, hot: [], rt: ['GBPUSD'] };
  const rpc = async (name, args) => { calls.push([name, args]); if (name === 'hub_feed_state') return state; if (name === 'hub_put_quotes') return put; return null; };
  const engine = async () => ({ ok: true, accessToken: 'a', accNum: '1', expiresAt: new Date(clock + 3600_000).toISOString(), maxRate: 8,
    instruments: [{ symKey: 'EURUSD', instrumentId: '1', routeId: 9 }] });
  const feed = new F.PriceFeed({ rpc, engine, ingest: (l) => ingested.push(...l), quotes: new Map(), now: () => clock,
    fetchXml: async () => xml([['EURUSD', 1.1, 1.10002], ['GBPUSD', 1.3, 1.30003]]), tlFetch: async () => ({ ok: true, status: 200, text: async () => '{"d":{"bp":1.1,"ap":1.10003}}' }) });
  return { feed, calls, ingested, state, step: (ms) => { clock += ms; } };
}

test('hub loop: off means nothing at all; live saves prices, feeds screens, and casts only to Realtime viewers', async () => {
  const off = hub({ mode: 'off' });
  await off.feed.refreshState(); await off.feed.tick();
  assert.equal(off.calls.filter(([n]) => n === 'hub_put_quotes').length, 0); assert.equal(off.ingested.length, 0);
  const h = hub();
  await h.feed.refreshState(); await h.feed.tick(); await flush();
  const put = h.calls.find(([n]) => n === 'hub_put_quotes')[1];
  assert.deepEqual(put.p_rows.map((r) => r.symbol), ['EURUSD', 'GBPUSD']);
  assert.deepEqual(put.p_broadcast.map((b) => b.s), ['GBPUSD']);
  assert.deepEqual(h.ingested.map((q) => [q.s, q.d, q.src]), [['EURUSD', 5, 'fxcm-basic'], ['GBPUSD', 5, 'fxcm-basic']]);
});

test('hub loop: the database saying "off" stops saves at once; no state for 20 seconds stops the loop', async () => {
  const h = hub({ put: 'off' });
  await h.feed.refreshState(); await h.feed.tick(); await flush();
  assert.equal(h.feed.mode, 'off');
  const g = hub();
  await g.feed.refreshState(); g.step(21_000); await g.feed.tick();
  assert.equal(g.calls.filter(([n]) => n === 'hub_put_quotes').length, 0);
});

test('hub loop: TradeLocker only with the lease; its instruments are left alone while it starts', async () => {
  const h = hub({ priceFeed: 'tradelocker', granted: false });
  await h.feed.refreshState(); await h.feed.tick(); await flush();
  assert.equal(h.feed.tl, null, 'no lease: no session asked for');
  assert.deepEqual(h.calls.find(([n]) => n === 'hub_put_quotes')[1].p_rows.map((r) => r.symbol), ['GBPUSD'], 'EURUSD reserved while TradeLocker starts');
  h.step(21_000); await h.feed.refreshState(); h.step(250); await h.feed.tick(); await flush();
  assert.ok(h.calls.filter(([n]) => n === 'hub_put_quotes').at(-1)[1].p_rows.some((r) => r.symbol === 'EURUSD' && r.source === 'fxcm-basic'), 'after 20s FXCM fills in');
  const g = hub({ priceFeed: 'tradelocker', granted: true });
  await g.feed.refreshState(); await g.feed.tick(); await flush(); await flush();
  assert.ok(g.feed.tl, 'lease held: session taken');
  for (let i = 0; i < 6; i++) { g.step(300); await g.feed.tick(); await flush(); }
  assert.ok(g.calls.some(([n, a]) => n === 'hub_put_quotes' && a.p_rows.some((r) => r.symbol === 'EURUSD' && r.source === 'tradelocker')));
  g.state.tl_granted = false; g.step(13_000); await g.feed.refreshState();
  assert.equal(g.feed.tlMayPoll(), false, 'lease not renewed: polling stops');
});

test('FXCM down: gold and EURUSD keep fresh prices through rate limits, others stay without one, and FXCM takes back over', async () => {
  let now = 1_000_000, calls = 0;
  const instruments = Object.keys(F.INSTRUMENTS).map((symKey) => ({ symKey }));
  const tl = new F.TlFeed({ sess: {}, instruments, rate: 0.7, maxRate: 8, served: ['EURUSD'], now: () => now,
    // the demo server refuses about one request in thirty, as it did on 30 Dec
    quote: async () => { if (++calls % 30 === 0) throw new Error('TRADELOCKER_HTTP_429'); return { bid: 100 + calls / 1e6, ask: 100.01 + calls / 1e6 }; } });
  const fx = [{ symbol: 'XAUUSD', mid: 100 }, { symbol: 'GBPUSD', mid: 100 }];
  const step = async (rows) => { now += 250; const r = tl.tick(rows, []); await Promise.resolve(); await Promise.resolve(); await new Promise((r2) => setImmediate(r2)); return r.rows.map((x) => x.symbol); };
  for (let i = 0; i < 40; i++) await step(fx);
  assert.equal(tl.solo, false); assert.deepEqual(tl.served, ['EURUSD']);
  for (let i = 0; i < 4 * 75; i++) await step([]);              // FXCM silent past the minute, then time to fill in
  assert.equal(tl.solo, true);
  let ticks = 0, gold = 0, eur = 0; const seen = new Set();
  for (let i = 0; i < 4 * 900; i++) { const s = await step([]); ticks++; gold += s.includes('XAUUSD'); eur += s.includes('EURUSD'); s.forEach((x) => seen.add(x)); }
  assert.ok(gold / ticks > 0.99 && eur / ticks > 0.99, `gold ${gold / ticks} eur ${eur / ticks}`);
  assert.ok(!seen.has('FRA40') && seen.size <= 5, [...seen].join());
  const back = await step(fx);
  assert.equal(tl.solo, false); assert.ok(back.includes('GBPUSD'));
});
