// IPFX Coach (6 Dec 2026): analysis and the Oracle service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decisions, patterns, report, fromRow } from '../hub/coach-analysis.mjs';
import { TradeStore, createServer, makeVerify } from '../hub/coach.mjs';

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0), MIN = 60_000;
let n = 0;
const trade = (o) => ({ id: 'id' + (++n), parent: null, user: 'u1', account: 'a1', symbol: 'EURUSD', side: 'buy', volume: 1, open: 1.1, sl: null, risk: null, pnl: 10,
  openedAt: T0 + n * 60 * MIN, closedAt: T0 + n * 60 * MIN + 20 * MIN, size: 10_000, demo: false, ...o });

test('a basket of identical orders and its partial closes count as one decision', () => {
  const at = T0;
  const a = trade({ id: 'p', openedAt: at, closedAt: at + 10 * MIN, pnl: 5 });
  const part = trade({ parent: 'p', openedAt: at, closedAt: at + 30 * MIN, pnl: 7, volume: 0.5 });
  const stacked = trade({ openedAt: at + 30_000, closedAt: at + 12 * MIN, pnl: -2 });
  const later = trade({ openedAt: at + 5 * MIN, closedAt: at + 8 * MIN, pnl: 1 });
  const d = decisions([part, a, stacked, later]);
  assert.equal(d.length, 2);
  assert.equal(d[0].pnl, 10); assert.equal(d[0].volume, 2.5); assert.equal(d[0].closedAt, at + 30 * MIN);
  assert.equal(d[0].ret, 0.1);
});

// Alternating blocks: normal trades, then trades opened 5 minutes after a loss.
function history({ afterLossPnl, normalPnl, rounds = 15 }) {
  const rows = [];
  let at = T0;
  for (let i = 0; i < rounds; i++) {
    rows.push(trade({ openedAt: at, closedAt: at + 10 * MIN, pnl: -20 - (i % 3), symbol: 'GBPUSD' }));            // a loss
    rows.push(trade({ openedAt: at + 15 * MIN, closedAt: at + 25 * MIN, pnl: afterLossPnl + (i % 5), symbol: 'GBPUSD' }));
    rows.push(trade({ openedAt: at + 300 * MIN, closedAt: at + 320 * MIN, pnl: normalPnl + (i % 4), symbol: 'GBPUSD' }));
    rows.push(trade({ openedAt: at + 600 * MIN, closedAt: at + 620 * MIN, pnl: normalPnl - (i % 4), symbol: 'GBPUSD' }));
    at += 24 * 60 * MIN;
  }
  return rows;
}

test('a real gap after losses is found; no gap says nothing about it', () => {
  const bad = patterns(decisions(history({ afterLossPnl: -60, normalPnl: 40 })));
  const hit = bad.find((p) => p.key === 'after_loss');
  assert.ok(hit, JSON.stringify(bad.map((p) => p.key)));
  assert.equal(hit.good, false); assert.equal(hit.title, 'Trades straight after a loss are costing you');
  assert.match(hit.lines[0], /^Opened within 15 minutes of a loss: \d+ trades, \d+% won, average −/);
  const rows = history({ afterLossPnl: 1, normalPnl: 1 }).map((t, i) => (i % 4 === 0 ? t : { ...t, pnl: [30, -25, 12, -14, 5][(i * 7) % 5] }));
  assert.equal(patterns(decisions(rows)).some((p) => p.key === 'after_loss'), false);
});

test('one enormous trade cannot create a pattern', () => {
  const rows = history({ afterLossPnl: 1, normalPnl: 1 }).map((t, i) => (i % 4 === 0 ? t : { ...t, pnl: [30, -25, 12, -14, 5][(i * 7) % 5] }));
  rows[2] = { ...rows[2], pnl: 500_000 };
  const keys = patterns(decisions(rows)).map((p) => p.key);
  assert.equal(keys.includes('after_loss'), false, String(keys));
});

test('too few trades: a progress figure and no patterns; practice only fills the gap', () => {
  const few = Array.from({ length: 6 }, () => trade({}));
  const r = report(few, { now: T0 + 400 * 60 * MIN });
  assert.equal(r.patterns.length, 0); assert.equal(r.needed, 14); assert.equal(r.includesPractice, false);
  const practice = Array.from({ length: 30 }, () => trade({ account: 'demo', demo: true }));
  const p = report([...few, ...practice], { now: T0 + 400 * 60 * MIN });
  assert.equal(p.includesPractice, true); assert.equal(p.trades, 36);
  const enough = Array.from({ length: 25 }, () => trade({}));
  assert.equal(report([...enough, ...practice]).includesPractice, false);
});

test('tight stops compared with the spread are reported from price distances', () => {
  const rows = Array.from({ length: 24 }, (_, i) => trade({ sl: 1.0996, pnl: i % 2 ? 10 : -10 }));
  const p = patterns(decisions(rows), { EURUSD: 0.0001 }).find((x) => x.key === 'spread_cost');
  assert.ok(p); assert.match(p.lines[0], /about 25% of the distance to your stop/);
});

const row = (id, user, closedAt) => [id, null, user, 'a-' + user, 'EURUSD', 'buy', 1, 1.1, null, null, 5, closedAt - MIN, closedAt, 10000, false];

test('the store reads everything once, then only new trades, and everything again weekly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coach-'));
  let clock = Date.UTC(2026, 11, 7, 12); const calls = [];
  let answer = { rows: [row('t1', 'u1', clock - MIN), row('t2', 'u2', clock - MIN)], spreads: { EURUSD: 0.0001 } };
  const store = new TradeStore({ rpc: async (name, args) => { calls.push([name, args]); return answer; }, dir, now: () => clock });
  try {
    assert.equal(store.due(), true);
    await store.sync();
    assert.deepEqual(calls[0], ['hub_coach_trades', { p_since: null }]);
    assert.equal(store.due(), false);
    clock += 25 * 60 * MIN; answer = { rows: [row('t3', 'u1', clock - MIN)], spreads: {} };
    await store.sync();
    assert.ok(calls[1][1].p_since, 'incremental');
    assert.equal(store.rows.size, 3); assert.equal(store.reportFor('u1').trades, 2); assert.equal(store.reportFor('u2').trades, 1);
    const again = new TradeStore({ rpc: async () => null, dir, now: () => clock }); again.load();
    assert.equal(again.rows.size, 3); assert.equal(again.syncedAt, clock);
    clock += 8 * 24 * 60 * MIN; answer = { rows: [row('t3', 'u1', clock)], spreads: {} };      // u2 was erased
    await store.sync();
    assert.deepEqual(calls[2][1], { p_since: null }); assert.equal(store.rows.size, 1); assert.equal(store.reportFor('u2').trades, 0);
    await assert.rejects(new TradeStore({ rpc: async () => null, dir, now: () => clock }).sync());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a trader only ever gets their own report, and only if allowed in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coach-'));
  const store = new TradeStore({ rpc: async () => ({ rows: [row('t1', 'u1', Date.now() - MIN), row('t2', 'u2', Date.now() - MIN), row('t3', 'u2', Date.now() - MIN)], spreads: {} }), dir });
  const verify = async (token) => ({ 'token-u1': 'u1', 'token-u2': 'u2' })[token] ?? null;
  const open = async (allow) => { const s = createServer({ store, verify, allow }); await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s; };
  const get = (s, path, token, origin = 'https://ipfxcapital.com') => fetch(`http://127.0.0.1:${s.address().port}${path}`, { headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), Origin: origin } });
  let server = await open('u1');
  try {
    assert.equal((await get(server, '/coach/report', 'token-u1')).status, 503, 'before the first read');
    await store.sync();
    assert.equal((await get(server, '/coach/report')).status, 401);
    assert.equal((await get(server, '/coach/report', 'nonsense')).status, 401);
    assert.equal((await get(server, '/coach/report', 'token-u2')).status, 403, 'not on the trial list');
    const ok = await get(server, '/coach/report?user=u2', 'token-u1');
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://ipfxcapital.com');
    assert.equal((await ok.json()).report.orders, 1, 'own trades, whatever the address says');
    assert.equal((await get(server, '/coach/report', 'token-u1', 'https://example.com')).headers.get('access-control-allow-origin'), null);
    assert.equal((await get(server, '/other', 'token-u1')).status, 404);
    server.close(); server = await open('');
    assert.equal((await get(server, '/coach/report', 'token-u1')).status, 403, 'closed by default');
    server.close(); server = await open('all');
    assert.equal((await (await get(server, '/coach/report', 'token-u2')).json()).report.orders, 2);
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('sign-in checks are remembered, and expired or refused tokens are rejected', async () => {
  let asked = 0, clock = 1_000_000_000_000;
  const jwt = (exp) => 'x.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.signaturepadding';
  const verify = makeVerify({ url: 'http://sb', anon: 'k', now: () => clock, fetcher: async () => { asked++; return { ok: true, json: async () => ({ id: 'u1' }) }; } });
  const good = jwt(clock / 1000 + 3600);
  assert.equal(await verify(good), 'u1'); assert.equal(await verify(good), 'u1'); assert.equal(asked, 1);
  assert.equal(await verify(jwt(clock / 1000 - 5)), null); assert.equal(await verify('short'), null); assert.equal(asked, 1);
  const refused = makeVerify({ url: 'http://sb', anon: 'k', now: () => clock, fetcher: async () => ({ ok: false }) });
  assert.equal(await refused(good), null);
});

test('the export is read only, behind the hub secret, and its columns match the reader', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261206120000_coach_trade_export.sql', import.meta.url), 'utf8');
  assert.ok(sql.includes('if not public.hub_check(p_secret)'));
  assert.ok(sql.includes('stable security definer'));
  assert.ok(!/\b(insert|update|delete|cron)\b\s+(into|public|from|\.)/i.test(sql));
  const columns = sql.slice(sql.indexOf('jsonb_agg(jsonb_build_array('), sql.indexOf('from public.trades t join'));
  const order = ['t.id', 't.parent_trade_id', 't.user_id', 't.account_id', 't.symbol', 't.side', 't.volume', 't.open_price', 't.initial_sl', 't.initial_risk_usd', 't.pnl', 't.opened_at', 't.closed_at', 'a.starting_balance', "a.status = 'demo'"];
  const at = order.map((c) => columns.indexOf(c));
  assert.ok(at.every((x, i) => x >= 0 && (!i || x > at[i - 1])), String(at));
  const t = fromRow(order.map((_, i) => i));
  assert.equal(t.size, 13); assert.equal(t.closedAt, 12);
});
