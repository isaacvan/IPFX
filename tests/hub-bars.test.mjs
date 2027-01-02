import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { BarStore, overlapOffset, fillHoles, onLevel, dropSpikes, dropGhosts, marketShut } from '../hub/bars.mjs';
import { TickStore, createCandles } from '../hub/candles.mjs';

const T0 = Date.UTC(2026, 11, 21, 9, 0, 0);   // Monday 09:00 UTC

test('1-minute mid bars: OHLC per minute, never rewritten, saved per day and read back', () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'bars-'));
  const b = new BarStore({ dir, now: () => T0 + 600_000 });
  b.add('EURUSD', T0 + 1000, 1.1000); b.add('EURUSD', T0 + 20_000, 1.1010); b.add('EURUSD', T0 + 50_000, 1.0990); b.add('EURUSD', T0 + 59_000, 1.1005);
  b.add('EURUSD', T0 + 61_000, 1.1007); b.add('EURUSD', T0 + 30_000, 9.9);   // an older minute is ignored
  assert.deepEqual(b.series('EURUSD', 60), [{ t: T0 / 1000, o: 1.1, h: 1.101, l: 1.099, c: 1.1005, v: 0 }, { t: T0 / 1000 + 60, o: 1.1007, h: 1.1007, l: 1.1007, c: 1.1007, v: 0 }]);
  assert.equal(b.series('EURUSD', 300).length, 1);
  b.save();
  const c = new BarStore({ dir, now: () => T0 + 600_000 });
  assert.equal(c.load(), 2);
  assert.deepEqual(c.series('EURUSD', 60), b.series('EURUSD', 60));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the gap to older history is measured where both have the same closed bars (median), not at the live price', () => {
  const own = [], older = [];
  for (let i = 0; i < 30; i++) { own.push({ t: 1000 + i * 60, c: 2000 + i }); older.push({ t: 1000 + i * 60, c: 1990 + i }); }
  older.splice(-10);                                   // older source is 10 minutes behind
  assert.equal(overlapOffset(older, own), 10);
  assert.equal(overlapOffset(older.slice(0, 2), own), null);
});

test('chart history: recent bars are IPFX mid prices, older Yahoo bars moved by the measured gap; marked basis mid', async () => {
  const now = T0 + 3 * 3600_000;
  const own = new BarStore({ now: () => now });
  // IPFX has the last 2 hours at 1.2000 + i*0.0001 per minute; Yahoo has 5 hours at 0.0020 lower, but its last 15 minutes are missing (delayed)
  for (let i = 0; i < 120; i++) own.add('EURUSD', now - (120 - i) * 60_000, 1.2 + i * 0.0001);
  const yahooBars = [];
  for (let i = 0; i < 300 - 15; i++) { const t = (now - (300 - i) * 60_000) / 1000; const c = 1.2 + (i - 180) * 0.0001 - 0.002; yahooBars.push([t, c]); }
  const fetchImpl = async () => ({ ok: true, json: async () => ({ chart: { result: [{ timestamp: yahooBars.map((x) => x[0]), indicators: { quote: [{ open: yahooBars.map((x) => x[1]), high: yahooBars.map((x) => x[1]), low: yahooBars.map((x) => x[1]), close: yahooBars.map((x) => x[1]), volume: yahooBars.map(() => 0) }] } }] } }) });
  const handle = createCandles({ store: new TickStore(), bars: own, fetchImpl, now: () => now });
  const r = await handle('EURUSD', '1');
  assert.equal(r.status, 200);
  assert.equal(r.body.basis, 'mid');
  const last = r.body.bars.at(-1), firstOwn = r.body.bars.find((b) => b.t === r.body.own_from);
  assert.ok(Math.abs(last.c - (1.2 + 119 * 0.0001)) < 1e-9, 'latest bar is the IPFX price');
  const before = r.body.bars[r.body.bars.indexOf(firstOwn) - 1];
  assert.ok(Math.abs(firstOwn.o - before.c - 0.0001) < 1e-6, 'older history joins without a step (moved by +0.0020, not by the delay)');
});

const bar = (t, c, v = 1) => ({ t, o: c, h: c + 1, l: c - 1, c, v });
test('a hole in our bars is filled at our level, meeting it at both ends; closed markets stay empty', () => {
  const main = [], aux = [];
  for (let i = 0; i < 100; i++) { const t = i * 300; aux.push(bar(t, 1000 + i)); if (i < 40 || i >= 70) main.push(bar(t, 1000 + i + (i < 40 ? 10 : 16))); }
  const out = fillHoles(main, aux, 300);
  assert.equal(out.length, 100); assert.ok(out.every((b, i) => b.t === i * 300));
  assert.ok(Math.abs(out[40].c - 1050) < 0.5 && Math.abs(out[69].c - 1085) < 0.5);
  const shut = aux.map((b) => ({ ...b, h: b.c, l: b.c, o: b.c, v: 0 }));
  assert.equal(fillHoles(main, shut, 300).length, 70, 'flat, untraded bars are a shut market');
  assert.equal(fillHoles(main, aux.filter((b) => b.t >= 40 * 300 && b.t < 70 * 300), 300).length, 70, 'no shared bars: level unknown, left empty');
});
test('index futures take the cash level in each session, and a contract roll is one step', () => {
  const H = 3600, fut = [], cash = [];
  for (let i = 0; i < 48; i++) { const roll = i >= 20 ? 60 : 0; fut.push(bar(i * H, 5000 + roll)); if (i < 7 || i >= 40) cash.push(bar(i * H, 4990)); }
  const out = onLevel(fut, cash, H);
  assert.equal(out.length, 48); assert.ok(out.every((b) => Math.abs(b.c - 4990) < 1e-9), 'no slope and no step left');
  assert.deepEqual(onLevel(fut, [], H), []);
});
test('bad prints and restart leftovers are removed, real moves are kept', () => {
  const a = dropSpikes([{ t: 0, o: 100, h: 101, l: 99, c: 100, v: 1 }, { t: 60, o: 105, h: 105, l: 99.5, c: 100.5, v: 1 }, { t: 120, o: 100.5, h: 104, l: 100, c: 103.5, v: 1 }], 60);
  assert.deepEqual([a[1].o, a[1].h, a[2].h, a[2].c], [100, 100.5, 104, 103.5]);
  const t = [0, 60, 120, 180, 20000, 20060, 90000], f = t.map(() => 1);
  assert.deepEqual(dropGhosts({ t, o: f, h: f, l: f, c: f }, 200000).t, [0, 60, 120, 180]);
  assert.deepEqual(dropGhosts({ t, o: f, h: f, l: f, c: f }, 90030).t, [0, 60, 120, 180, 90000], 'a market that has just opened');
});
test('an old copy of Yahoo history is shown at once and renewed behind it, with one download for everyone', async () => {
  let at = T0, calls = 0, release; const gate = () => new Promise((r) => { release = r; });
  let wait = Promise.resolve();
  const ts = Array.from({ length: 50 }, (_, i) => T0 / 1000 - (50 - i) * 60), px = ts.map((_, i) => 1 + i / 1000);
  const H = createCandles({ store: new TickStore(), now: () => at, fetchImpl: async () => { calls++; await wait; return { ok: true, json: async () => ({ chart: { result: [{ timestamp: ts, indicators: { quote: [{ open: px, high: px, low: px, close: px, volume: px }] } }] } }) }; } });
  await Promise.all([H('AUDCAD', '1'), H('AUDCAD', '1')]); assert.equal(calls, 1);
  at += 120_000; wait = gate();
  const r = await H('AUDCAD', '1'); assert.equal(r.status, 200); assert.equal(calls, 2); release();
});

test('no candles while a market is shut: weekends, Christmas Day and New Year, summer and winter time; crypto always', () => {
  const at = (s) => Date.parse(s + 'Z');
  for (const [s, shut] of [['2027-01-02T19:15', true], ['2027-01-03T21:59', true], ['2027-01-03T22:00', false], ['2026-12-31T21:59', false], ['2026-12-31T22:00', true], ['2027-01-01T12:00', true],
    ['2026-12-24T21:59', false], ['2026-12-24T22:00', true], ['2026-07-03T20:59', false], ['2026-07-03T21:00', true], ['2026-07-05T21:00', false], ['2026-12-29T03:00', false]]) assert.equal(marketShut(at(s)), shut, s);
  const b = new BarStore({ allDay: (s) => s === 'BTCUSD' });
  for (const s of ['US2000', 'BTCUSD']) b.add(s, at('2027-01-02T19:15'), 100);
  assert.deepEqual([b.series('US2000', 60).length, b.series('BTCUSD', 60).length], [0, 1]);
});
