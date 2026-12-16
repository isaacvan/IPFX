import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlipBook, TlDemo, DEFAULTS, configFrom, parseEnv, sizeFor, stopFor, pnlUsd, exitType, feeFor, mirrorPlan, mirrorMove } from '../hub/flip-book.mjs';

const U1 = '11111111-1111-4111-8111-111111111111', U2 = '22222222-2222-4222-8222-222222222222';
const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', AV1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
let n = 0;
const tid = () => `dddddddd-dddd-4ddd-8ddd-${String(++n).padStart(12, '0')}`;
const T0 = Date.UTC(2026, 11, 14, 10, 0, 0);

function book({ traders, now, style = 'fixed' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-'));
  const clock = { t: now ?? T0 };
  const quotes = new Map([['XAUUSD', { b: 4000.0, a: 4000.3, at: clock.t }], ['EURUSD', { b: 1.1, a: 1.10002, at: clock.t }]]);
  const fb = new FlipBook({ quotes, rpc: async () => ({}), stateDir: dir, envPath: path.join(dir, 'none.env'), now: () => clock.t });
  fb.cfg = { ...DEFAULTS, style };              // the first tests cover the 12-15 Dec 'fixed' rules; mirror tests ask for it
  fb.traders = new Map(Object.entries(traders ?? {
    [U1]: { f: T0 - 5 * 86400_000, e: -250, a: new Set([A1]) },
    [U2]: { f: T0 - 5 * 86400_000, e: -150, a: new Set([A2]) },
  }));
  const setQ = (s, b, a) => quotes.set(s, { b, a, at: clock.t });
  return { fb, clock, quotes, setQ, dir };
}
const openEv = (u, a, extra = {}) => ({ k: 'open', id: tid(), u, a, s: 'XAUUSD', sd: 'buy', v: 1, p: 4000.3, sc: 100, ct: 100, te: T0, ...extra });

test('rules default to the agreed setup and read overrides from the env file', () => {
  assert.equal(DEFAULTS.lots, 0.3); assert.equal(DEFAULTS.lossOver, 100); assert.equal(DEFAULTS.hours, 72);
  assert.equal(DEFAULTS.style, 'mirror'); assert.equal(DEFAULTS.maxLots, 1); assert.equal(DEFAULTS.safetyStop, 300);
  assert.equal(configFrom({ FLIP_STYLE: 'fixed' }).style, 'fixed'); assert.equal(configFrom({ FLIP_STYLE: 'x' }).style, 'mirror');
  assert.equal(DEFAULTS.maxOpen, 3); assert.equal(DEFAULTS.perTrader, 1); assert.equal(DEFAULTS.dropAfter, 200); assert.equal(DEFAULTS.dailyStop, 400);
  const c = configFrom(parseEnv('FLIP_LOTS=0.15\nFLIP_MAX_OPEN="2"\n# comment\nFLIP_MODE=off\nFLIP_TL_PASSWORD=x=y'));
  assert.equal(c.lots, 0.15); assert.equal(c.maxOpen, 2); assert.equal(c.mode, 'off');
  assert.equal(parseEnv('FLIP_TL_PASSWORD=x=y').FLIP_TL_PASSWORD, 'x=y');
  assert.equal(configFrom({ FLIP_LOTS: '50' }).lots, 5);
});

test('drawdown ladder halves, quarters and stops', () => {
  const c = { ...DEFAULTS };
  assert.equal(sizeFor(c, 0, 0), 0.3);
  assert.equal(sizeFor(c, -1600, 0), 0.15);
  assert.equal(sizeFor(c, 0, 2100), 0.08);
  assert.equal(sizeFor(c, 500, 3000), 0);
});

test('each flipped trade gets the nearer of the trader take-profit or the $ cap as its stop', () => {
  // flipped sell at 4000; cap $100 at 0.3 lots of gold (100 oz) = 3.33 away
  assert.equal(stopFor({ side: 'sell', open: 4000, lots: 0.3, scale: 100, cap: 100, traderTp: null, digits: 2 }), 4003.33);
  assert.equal(stopFor({ side: 'sell', open: 4000, lots: 0.3, scale: 100, cap: 100, traderTp: 4002, digits: 2 }), 4002);
  assert.equal(stopFor({ side: 'sell', open: 4000, lots: 0.3, scale: 100, cap: 100, traderTp: 4010, digits: 2 }), 4003.33);
  assert.equal(stopFor({ side: 'buy', open: 4000, lots: 0.3, scale: 100, cap: 100, traderTp: 3999, digits: 2 }), 3999);
  assert.equal(pnlUsd('sell', 4000, 3990, 0.3, 100), 300);
});

test('flips only eligible v3 losers after their first 72 hours, opposite way, one per trader, max open', () => {
  const { fb } = book({ traders: {
    [U1]: { f: T0 - 5 * 86400_000, e: -250, a: new Set([A1]) },
    [U2]: { f: T0 - 3600_000, e: -500, a: new Set([A2]) },          // still inside the first 72 hours
  } });
  fb.onIntent(openEv(U1, AV1));                                   // a v1/v2 account of the same person: ignored
  assert.equal(fb.openCount(), 0);
  fb.onIntent(openEv(U2, A2));
  assert.equal(fb.openCount(), 0); assert.equal(fb.s.skipped.inside_first_72h, 1);
  const ev = openEv(U1, A1); fb.onIntent(ev);
  const p = fb.s.positions[ev.id];
  assert.equal(p.side, 'sell'); assert.equal(p.lots, 0.3); assert.equal(p.open, 4000.0); assert.equal(p.stop, 4003.33);
  fb.onIntent(openEv(U1, A1));
  assert.equal(fb.openCount(), 1); assert.equal(fb.s.skipped.one_per_trader, 1);
});

test('small first-72h losers are not flipped; max open is respected', () => {
  const tr = {};
  const users = [1, 2, 3, 4, 5].map((i) => `${String(i).repeat(8)}-1111-4111-8111-111111111111`);
  users.forEach((u, i) => { tr[u] = { f: T0 - 5 * 86400_000, e: i === 4 ? -50 : -300, a: new Set([u.replace(/^.{8}/, 'eeeeeeee')]) }; });
  const { fb } = book({ traders: tr });
  for (const u of users) fb.onIntent(openEv(u, u.replace(/^.{8}/, 'eeeeeeee')));
  assert.equal(fb.openCount(), 3);
  assert.equal(fb.s.skipped.max_open, 1);
  assert.equal(fb.s.skipped.first_72h_loss_too_small, 1);
});

test('closes with the trader (part-closes follow), books the result, drops a trader at -$200', () => {
  const { fb, setQ } = book();
  const ev = openEv(U1, A1); fb.onIntent(ev);                     // flipped sell at 4000.0
  setQ('XAUUSD', 4001.0, 4001.3);
  fb.onIntent({ k: 'partial', id: ev.id, f: 0.5, p: 4001.0 });     // half bought back at 4001.3: -1.3 x 0.15 x 100 = -19.5
  assert.equal(fb.openCount(), 1);
  setQ('XAUUSD', 4002.0, 4002.3);
  fb.onIntent({ k: 'close', id: ev.id, p: 4002.0, r: 'manual' });  // rest at 4002.3: -2.3 x 0.15 x 100 = -34.5
  assert.equal(fb.openCount(), 0);
  assert.equal(fb.s.cum, -55.8); assert.equal(fb.s.perTrader[U1], -55.8);       // -54 plus E8 commission 0.3 lot x $6
  const lines = fs.readFileSync(fb.logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1); assert.equal(lines[0].paper_usd, -54); assert.equal(lines[0].fee, -1.8); assert.equal(lines[0].trader, U1.slice(0, 8));
  // a big loss drops the trader
  const ev2 = openEv(U1, A1); fb.onIntent(ev2);
  setQ('XAUUSD', 4003.0, 4003.2);
  fb.onIntent({ k: 'close', id: ev2.id, p: 4003.0, r: 'tp' });   // sold at 4002.0, bought at 4003.2: -36
  setQ('XAUUSD', 4004.9, 4005.0);                                  // not this one; next trade gets stopped
  const ev3 = openEv(U1, A1); fb.onIntent(ev3);                    // sold at 4004.9, stop 4008.23
  setQ('XAUUSD', 4008.3, 4008.6);                                  // bought back at 4008.6: -111, total -201
  fb.tick();
  assert.equal(fb.openCount(), 0); assert.equal(fb.stats.stopped, 1);
  assert.ok(fb.s.dropped.includes(U1), 'trader dropped after losing $200 flipped');
  fb.onIntent(openEv(U1, A1));
  assert.equal(fb.s.skipped.trader_dropped, 1);
});

test('daily stop blocks new trades after a $400 losing day; the result survives a restart', () => {
  const { fb, dir, clock } = book();
  fb.s.days[new Date(T0).toISOString().slice(0, 10)] = -401;
  fb.onIntent(openEv(U2, A2));
  assert.equal(fb.s.skipped.daily_stop, 1);
  fb.s.days = {}; fb.onIntent(openEv(U2, A2)); fb.save();
  const again = new FlipBook({ quotes: fb.quotes, rpc: async () => ({}), stateDir: dir, envPath: path.join(dir, 'none.env'), now: () => clock.t });
  again.load();
  assert.equal(again.openCount(), 1);
});

test('a trade that left the position watcher while its account is watched is closed', () => {
  const { fb, clock } = book();
  const risk = { lastFull: clock.t, trades: new Map(), accounts: new Map([[A1, {}]]) };
  fb.risk = risk;
  const ev = openEv(U1, A1); fb.onIntent(ev);
  clock.t += 16_000; risk.lastFull = clock.t; fb.quotes.get('XAUUSD').at = clock.t;
  fb.syncFromRisk(); assert.equal(fb.openCount(), 1);
  clock.t += 16_000; risk.lastFull = clock.t; fb.quotes.get('XAUUSD').at = clock.t;
  fb.syncFromRisk(); assert.equal(fb.openCount(), 0);
});

test('demo account: demo server only, and an account IPFX already uses is refused', async () => {
  const urls = [];
  const fetchImpl = async (url, init) => {
    urls.push(url);
    const ok = (d) => ({ ok: true, status: 200, text: async () => JSON.stringify(d) });
    if (url.endsWith('/auth/jwt/token')) return ok({ d: { accessToken: 'a', refreshToken: 'r' } });
    if (url.endsWith('/auth/jwt/all-accounts')) return ok({ d: { accounts: [{ id: '900001', accNum: '1', accountBalance: '50000' }] } });
    return ok({ d: {} });
  };
  const login = { email: 'e', password: 'p', server: 's' };
  await assert.rejects(new TlDemo({ login, fetchImpl }).ready(new Set()), /FLIP_TL_ACCOUNT_ID is not set/);
  const d = new TlDemo({ login: { ...login, accountId: '900001' }, fetchImpl });
  await assert.rejects(d.ready(new Set(['900001'])), /already used by IPFX/);
  await assert.rejects(new TlDemo({ login: { ...login, accountId: '900001', block: ['900001'] }, fetchImpl }).ready(new Set()), /already used by IPFX/);
  await assert.rejects(new TlDemo({ login: { ...login, server: 'E8X', accountId: '900001' }, fetchImpl }).ready(new Set()), /looks like an E8/);
  assert.equal(d.ok, false);
  assert.ok(urls.every((u) => u.startsWith('https://demo.tradelocker.com/backend-api/')));
});

test('demo account: places the flipped order with its stop and records the fill', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    const ok = (d) => ({ ok: true, status: 200, text: async () => JSON.stringify(d) });
    if (url.endsWith('/auth/jwt/token')) return ok({ d: { accessToken: 'a', refreshToken: 'r' } });
    if (url.endsWith('/auth/jwt/all-accounts')) return ok({ d: { accounts: [{ id: '700', accNum: '2', accountBalance: '10000' }] } });
    if (url.endsWith('/instruments')) return ok({ d: { instruments: [{ name: 'XAUUSD', tradableInstrumentId: 55, routes: [{ id: 9, type: 'INFO' }, { id: 7, type: 'TRADE' }] }] } });
    if (url.endsWith('/trade/config')) return ok({ d: { ordersHistoryConfig: { columns: [{ id: 'id' }, { id: 'status' }, { id: 'avgPrice' }, { id: 'positionId' }, { id: 'isOpen' }, { id: 'strategyId' }] } } });
    if (url.endsWith('/orders') && init.method === 'POST') { sent.push(JSON.parse(init.body)); return ok({ d: { orderId: '123' } }); }
    if (url.endsWith('/ordersHistory')) return ok({ d: { ordersHistory: [['123', 'Filled', 3999.9, '456', 'true', 'x']] } });
    return ok({ d: {} });
  };
  const d = new TlDemo({ login: { email: 'e', password: 'p', server: 's', accountId: '700' }, fetchImpl });
  await d.ready(new Set());
  const fill = await d.open({ id: tid(), s: 'XAUUSD', side: 'sell', lots: 0.3, stop: 4003.33 });
  assert.equal(sent[0].side, 'sell'); assert.equal(sent[0].qty, 0.3); assert.equal(sent[0].routeId, 7); assert.equal(sent[0].stopLoss, 4003.33);
  assert.equal(fill.positionId, '456'); assert.equal(fill.px, 3999.9);
});

test('trade history: closed flips like a broker history (average exit after a part-close, fee), open flips at the live price', () => {
  const { fb, clock, setQ, dir } = book();
  fs.writeFileSync(path.join(dir, 'none.env'), 'FLIP_FEE_PER_LOT=6\n'); fb.envPath = path.join(dir, 'none.env'); fb.readEnv();
  const e1 = openEv(U1, A1);                          // trader buys -> flip sells 0.3 at the bid 4000.0
  fb.onIntent(e1);
  clock.t += 60_000; setQ('XAUUSD', 3998.0, 3998.3);
  fb.onIntent({ k: 'partial', id: e1.id, s: 'XAUUSD', p: 3998, f: 0.5, r: 'partial' });   // half closed at the ask 3998.3
  clock.t += 60_000; setQ('XAUUSD', 3996.0, 3996.3);
  fb.onIntent({ k: 'close', id: e1.id, s: 'XAUUSD', p: 3996, r: 'tp' });                     // rest at 3996.3
  const e2 = openEv(U2, A2, { sd: 'sell' });          // trader sells -> flip buys at the ask 3996.3
  fb.onIntent(e2);
  setQ('XAUUSD', 3997.3, 3997.6);
  const v = fb.trades('7d');
  assert.equal(v.closed.length, 1);
  const c = v.closed[0];
  assert.equal(c.side, 'sell'); assert.equal(c.lots, 0.3); assert.equal(c.open, 4000);
  assert.equal(c.close, 3997.3);                                  // (3998.3 + 3996.3) / 2
  assert.equal(c.pnl, 81); assert.equal(c.fee, -1.8); assert.equal(c.net, 79.2);
  assert.equal(c.exitType, 'Trader take profit'); assert.equal(c.trader, U1.slice(0, 8));
  assert.deepEqual([v.summary.trades, v.summary.pnl, v.summary.fee, v.summary.net, v.summary.amount], [1, 81, -1.8, 79.2, 0.3]);
  assert.equal(v.open.length, 1);
  assert.equal(v.open[0].side, 'buy'); assert.equal(v.open[0].mark, 3997.3); assert.equal(v.open[0].pnl, 30);
  assert.equal(v.summary.openPnl, 30);
  assert.equal(fb.trades('today').closed.length, 1);
  clock.t += 8 * 86_400_000;
  assert.equal(fb.trades('7d').closed.length, 0); assert.equal(fb.trades('all').closed.length, 1);
  assert.equal(fb.trades('bogus').range, '7d');
  assert.equal(exitType('flip_stop'), 'Stop loss'); assert.equal(exitType('stop_loss_rule'), 'Trader closed (stop loss rule)');
});

test('E8 commission per lot by instrument type; one server rate overrides it', () => {
  const c = configFrom({});
  assert.equal(feeFor(c, 'XAUUSD', 0.1), -0.6); assert.equal(feeFor(c, 'XAUUSD', 0.2), -1.2);   // as in the E8 trade history
  assert.equal(feeFor(c, 'EURUSD', 0.3), -1.8); assert.equal(feeFor(c, 'SPXUSD', 0.3), 0); assert.equal(feeFor(c, 'BTCUSD', 0.3), 0);
  assert.equal(feeFor(configFrom({ FLIP_FEE_PER_LOT: '0' }), 'XAUUSD', 0.3), 0);
  assert.equal(feeFor(configFrom({ FLIP_FEE_PER_LOT: '7' }), 'SPXUSD', 1), -7);
});

test('mirror plan: stop at the trader take-profit sized to lose $100, target at the trader stop, safety stop without a take-profit', () => {
  const base = { side: 'sell', open: 4000, scale: 100, risk: 100, lots: 0.3, maxLots: 1, safety: 300, digits: 2 };   // trader bought gold
  assert.deepEqual(mirrorPlan({ ...base, traderTp: 4010, traderSl: 3990 }), { lots: 0.1, stop: 4010, target: 3990 });
  assert.deepEqual(mirrorPlan({ ...base, traderTp: 4001, traderSl: 3995 }), { lots: 1, stop: 4001, target: 3995 });
  assert.deepEqual(mirrorPlan({ ...base, traderTp: 4000.5, traderSl: null }), { lots: 1, stop: 4000.5, target: null });   // capped at 1 lot
  assert.deepEqual(mirrorPlan({ ...base, traderTp: null, traderSl: 3990 }), { lots: 0.3, stop: 4010, target: 3990 });      // $300 safety at 0.3 lots
  assert.deepEqual(mirrorPlan({ ...base, traderTp: 4500, traderSl: null }), { lots: 0.01, stop: 4300, target: null });     // far take-profit: safety stop
  assert.equal(mirrorPlan({ ...base, traderTp: 3999, traderSl: 4005 }).target, null);                                     // levels on the wrong side ignored
  assert.equal(mirrorPlan({ ...base, traderTp: 3999 }).stop, 4010);
  const buy = mirrorPlan({ ...base, side: 'buy', traderTp: 3992, traderSl: 4012 });                                        // trader sold
  assert.deepEqual(buy, { lots: 0.12, stop: 3992, target: 4012 });
  const moved = mirrorMove({ side: 'sell', open: 4000, lots: 0.1, scale: 100, digits: 2 }, { traderTp: 4050, traderSl: 3985, safety: 300 });
  assert.deepEqual(moved, { stop: 4030, target: 3985 });                                                                    // never past $300
});

test('mirror book: sized flip, closes at the trader stop level, follows changes, halves risk on the ladder', () => {
  const { fb, setQ } = book({ style: 'mirror' });
  const ev = openEv(U1, A1, { tp: 4010.0, sl: 3990.0 });            // flip sells 0.1 at 4000.0, stop 4010, target 3990
  fb.onIntent(ev);
  const p = fb.s.positions[ev.id];
  assert.deepEqual([p.side, p.lots, p.open, p.stop, p.target], ['sell', 0.1, 4000, 4010, 3990]);
  setQ('XAUUSD', 4004.0, 4004.3); fb.tick();                       // past the old $100 stop: still open
  assert.equal(fb.openCount(), 1);
  fb.onIntent({ k: 'modify', id: ev.id, s: 'XAUUSD', sl: 3995.0, tp: 4008.0 });
  assert.deepEqual([p.stop, p.target], [4008, 3995]);
  setQ('XAUUSD', 3994.7, 3995.0); fb.tick();                       // the trader's stop level: the flip takes profit at the ask 3995.0
  assert.equal(fb.openCount(), 0); assert.equal(fb.stats.targets, 1);
  const row = JSON.parse(fs.readFileSync(fb.logPath, 'utf8').trim());
  assert.equal(row.paper_usd, 50); assert.equal(row.fee, -0.6); assert.equal(row.tp, 3995); assert.equal(row.style, 'mirror');
  assert.equal(fb.trades('all').closed[0].exitType, 'Take profit'); assert.equal(fb.trades('all').closed[0].tp, 3995);
  const e2 = openEv(U2, A2, { tp: 4010.0, sl: 3990.0 }); fb.s.cum = -1600; fb.s.peak = 0;
  setQ('XAUUSD', 4000.0, 4000.3); fb.onIntent(e2);
  assert.equal(fb.s.positions[e2.id].lots, 0.05);                  // 1,500 below the best point: $50 risk
  assert.equal(fb.trades('all').book.nextRisk, 50);
  const e3 = openEv(U1, A1); fb.onIntent(e3);                       // no take-profit: 0.15 lots, $150 safety stop
  assert.deepEqual([fb.s.positions[e3.id].lots, fb.s.positions[e3.id].stop, fb.s.positions[e3.id].target], [0.15, 4010, null]);
});
