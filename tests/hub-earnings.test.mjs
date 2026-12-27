import test from 'node:test';
import assert from 'node:assert/strict';
import { createEarnings } from '../hub/earnings.mjs';

const row = { date: '2026-12-25', account: 50000, stage: 'Stage 1', amount: 698, user_id: 'secret', symbol: 'EURUSD' };
const full = { rows: [row], days: [{ date: '2026-12-25', total: 900, count: 3, user_id: 'secret' }], traders: 2, top: 698, names: ['secret'] };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('only the listed fields leave the server', async () => {
  const e = createEarnings({ rpc: async () => full });
  assert.equal(e.snapshot().ok, false);
  await e.refresh();
  assert.deepEqual(e.snapshot().rows, [{ date: '2026-12-25', account: 50000, amount: 698 }]);
  assert.deepEqual(e.snapshot().days, [{ date: '2026-12-25', total: 900, count: 3 }]);
  assert.equal(JSON.stringify(e.snapshot()).includes('secret'), false);
});

test('a failed read keeps the last good copy', async () => {
  let fail = false;
  const e = createEarnings({ rpc: async () => { if (fail) throw new Error('down'); return full; } });
  await e.refresh(); fail = true; await e.refresh();
  assert.equal(e.snapshot().rows.length, 1);
  assert.equal(e.snapshot().ok, true);
});

test('many closing trades cause one read, not one each', async () => {
  let calls = 0;
  const e = createEarnings({ rpc: async () => { calls++; return full; }, gapMs: 60, settleMs: 10 });
  for (let i = 0; i < 50; i++) e.poke();
  await wait(40);
  assert.equal(calls, 1);
  e.poke(); await wait(15);
  assert.equal(calls, 1, 'waits out the gap');
  await wait(60);
  assert.equal(calls, 2);
});

test('visitors reading the copy never reach the database', async () => {
  let calls = 0;
  const e = createEarnings({ rpc: async () => { calls++; return full; } });
  await e.refresh();
  for (let i = 0; i < 1000; i++) e.snapshot();
  assert.equal(calls, 1);
});
