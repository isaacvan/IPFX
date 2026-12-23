import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlipShadow, BOOKS, RULE, addsToLoser, judge } from '../hub/flip-shadow.mjs';

const U1 = '11111111-1111-4111-8111-111111111111', U2 = '22222222-2222-4222-8222-222222222222', U3 = '33333333-3333-4333-8333-333333333333';
const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', A3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
let n = 0;
const tid = () => `dddddddd-dddd-4ddd-8ddd-${String(++n).padStart(12, '0')}`;
const T0 = Date.UTC(2026, 11, 23, 10, 0, 0);

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-'));
  const clock = { t: T0 };
  const quotes = new Map([['XAUUSD', { b: 4000.0, a: 4000.3, at: T0 }], ['EURUSD', { b: 1.1, a: 1.10002, at: T0 }], ['NSXUSD', { b: 20000, a: 20001, at: T0 }]]);
  // control: U1 lost $250 in their first 72h (control pick); U2 is v3 but not a control pick; U3 is not v3
  const control = { cfg: { lossOver: 100, hours: 72, feePerLot: null }, env: {}, logPath: path.join(dir, 'flip-trades.jsonl'),
    traders: new Map([[U1, { f: T0 - 5 * 86400_000, e: -250, a: new Set([A1]) }]]), v3: new Set([A1, A2]) };
  const sh = new FlipShadow({ quotes, control, stateDir: dir, now: () => clock.t });
  const setQ = (s, b, a) => quotes.set(s, { b, a, at: clock.t });
  return { sh, clock, quotes, setQ, dir, control };
}
const ev = (k, u, a, extra = {}) => ({ k, id: tid(), u, a, s: 'XAUUSD', sd: 'buy', v: 1, p: 4000.3, sc: 100, ct: 100, te: T0 - 300, ...extra });
const B = (sh, k) => sh.s.books[k];

test('three books, half risk and double slots for A and B; decision rule written down', () => {
  assert.deepEqual(BOOKS.map((b) => b.key), ['A', 'B', 'C']);
  for (const k of ['A', 'B']) { const b = BOOKS.find((x) => x.key === k); assert.equal(b.risk, 50); assert.equal(b.safety, 150); assert.equal(b.maxOpen, 6); assert.equal(b.perTrader, 2); }
  assert.equal(BOOKS.find((x) => x.key === 'C').risk, 100);
  assert.equal(RULE.days, 28); assert.equal(RULE.flips, 300);
});

test('A flips every v3 gold/NAS100 trade, never EURUSD or a non-v3 account; C only the control pick', () => {
  const { sh } = setup();
  sh.onIntent(ev('open', U1, A1, { tp: 4010, sl: 3995 }));
  sh.onIntent(ev('open', U2, A2, { tp: 4010 }));
  sh.onIntent(ev('open', U3, A3, { tp: 4010 }));
  sh.onIntent(ev('open', U2, A2, { s: 'EURUSD', p: 1.10002, sc: 100000 }));
  sh.onIntent(ev('open', U2, A2, { s: 'NSXUSD', p: 20001, sc: 1, tp: 20100 }));
  assert.equal(Object.keys(B(sh, 'A').positions).length, 3);          // U1 gold, U2 gold, U2 NAS100
  assert.equal(Object.keys(B(sh, 'C').positions).length, 1);          // U1 only
  const p = Object.values(B(sh, 'A').positions)[0];
  assert.equal(p.side, 'sell'); assert.equal(p.open, 4000.0); assert.equal(p.target, 3995);
  assert.equal(p.lots, 0.05);                                         // $50 to the trader's take-profit $10 away (10 * 100 * 0.05)
  assert.equal(p.delayMs, 300);
});

test('B flips only an entry that adds to a losing position of the same trader, account, instrument and direction', () => {
  const { sh } = setup();
  sh.onIntent(ev('open', U2, A2, { p: 4005 }));                       // first buy at 4005: nothing to add to
  assert.equal(Object.keys(B(sh, 'B').positions).length, 0);
  sh.onIntent(ev('open', U2, A2, { p: 4010 }));                       // buys higher: adding to a winner (vs 4005)
  assert.equal(Object.keys(B(sh, 'B').positions).length, 0);
  sh.onIntent(ev('open', U2, A2, { p: 4000.3, tp: 4010 }));           // buys lower while 4005 and 4010 are open: adding to losers
  assert.equal(Object.keys(B(sh, 'B').positions).length, 1);
  sh.onIntent(ev('open', U2, A2, { p: 3990, sd: 'sell' }));           // other direction: not adding
  assert.equal(Object.keys(B(sh, 'B').positions).length, 1);
  assert.equal(addsToLoser({ x: { a: A2, s: 'XAUUSD', sd: 'sell', p: 3990 } }, { a: A2, s: 'XAUUSD', sd: 'sell', p: 3995 }), true);
  assert.equal(addsToLoser({ x: { a: A1, s: 'XAUUSD', sd: 'sell', p: 3990 } }, { a: A2, s: 'XAUUSD', sd: 'sell', p: 3995 }), false);
});

test('a flip the limits skip becomes a ghost and still gets a result; ghosts never count in the book', () => {
  const { sh, setQ } = setup();
  const evs = [1, 2, 3].map(() => ev('open', U2, A2, { tp: 4010 }));
  for (const e of evs) sh.onIntent(e);
  assert.equal(Object.keys(B(sh, 'A').positions).length, 2);          // 2 per trader
  assert.equal(Object.keys(B(sh, 'A').ghosts).length, 1);
  assert.equal(B(sh, 'A').skipped.per_trader, 1);
  setQ('XAUUSD', 3990, 3990.3);                                       // trader's gold falls $10: our sells gain
  for (const e of evs) sh.onIntent({ ...e, k: 'close', r: 'sl' });
  const A = B(sh, 'A');
  assert.equal(A.ghostTrades, 1); assert.ok(A.ghostNet > 0);
  assert.equal(Object.keys(A.positions).length + Object.keys(A.ghosts).length, 0);
  const rows = fs.readFileSync(sh.logPath, 'utf8').trim().split('\n').map(JSON.parse).filter((r) => r.book === 'A');
  assert.equal(rows.length, 3); assert.equal(rows.filter((r) => r.ghost === 'per_trader').length, 1);
  assert.equal(A.cum, Math.round(rows.filter((r) => !r.ghost).reduce((a, r) => a + r.net, 0) * 100) / 100);
});

test('stop follows the trader; own stop and target close the flip; events are journalled with stop, target and delay', () => {
  const { sh, setQ, clock } = setup();
  const o = ev('open', U2, A2, { tp: 4010, sl: 3990 });
  sh.onIntent(o);
  sh.onIntent({ ...o, k: 'modify', tp: 4005, sl: 3990 });
  const p = B(sh, 'A').positions[o.id];
  assert.equal(p.stop, 4005); assert.equal(p.target, 3990);
  clock.t += 1000; setQ('XAUUSD', 4005.0, 4005.3); sh.tick();         // our sell's stop at the trader's new take-profit
  assert.equal(B(sh, 'A').positions[o.id], undefined);
  assert.ok(B(sh, 'A').cum < 0);
  const j = fs.readFileSync(sh.eventsPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(j.map((r) => r.k), ['open', 'modify']);
  assert.equal(j[1].tp, 4005); assert.equal(j[0].delayMs, 300); assert.equal(j[0].bid, 4000);
});

test('state survives a restart', () => {
  const { sh, dir, control, quotes, clock } = setup();
  const o = ev('open', U2, A2, { tp: 4010 }); sh.onIntent(o); sh.dirty = true; sh.save();
  const again = new FlipShadow({ quotes, control, stateDir: dir, now: () => clock.t }); again.load();
  assert.ok(again.s.books.A.positions[o.id]); assert.ok(again.s.open[o.id]);
});

test('decision rule: collecting until 28 days and 300 flips; then all three checks', () => {
  const rows = (vals) => vals.map((net) => ({ net }));
  assert.equal(judge(rows([10, 10]), 0, T0, T0 + 30 * 86400_000).verdict, 'collecting');
  const good = rows(Array.from({ length: 300 }, (_, i) => (i % 3 ? 5 : -4)));
  assert.equal(judge(good, 100, T0, T0 + 29 * 86400_000).verdict, 'meets the rule');
  assert.equal(judge(good, 10_000, T0, T0 + 29 * 86400_000).verdict, 'fails the rule');            // does not beat the control
  const lateOnly = rows([...Array(150).fill(-1), ...Array(150).fill(3)]);
  assert.equal(judge(lateOnly, 0, T0, T0 + 29 * 86400_000).verdict, 'fails the rule');            // first half negative
});

test('summary carries the rule, per-book results and the control since the same start', () => {
  const { sh, control } = setup();
  fs.writeFileSync(control.logPath, JSON.stringify({ closed_at: new Date(T0 + 1000).toISOString(), paper_usd: 40, fee: -1 }) + '\n'
    + JSON.stringify({ closed_at: new Date(T0 - 86400_000).toISOString(), paper_usd: 999, fee: 0 }) + '\n');
  sh.clock = null;
  const s = sh.summary();
  assert.equal(s.controlNet, 39); assert.equal(s.paperOnly, true); assert.equal(s.books.length, 3);
  assert.equal(s.books[0].rule.verdict, 'collecting'); assert.equal(s.books[2].rule, null);
});
