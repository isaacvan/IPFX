import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { BarStore, overlapOffset } from '../hub/bars.mjs';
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
