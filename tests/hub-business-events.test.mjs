import test from 'node:test';
import assert from 'node:assert/strict';
import { businessEvents, due, EVERY_MS } from '../hub/deploy/watchdog/business.mjs';

const T = Date.UTC(2026, 11, 18, 5, 0, 0);
const ev = (extra = {}) => ({ at: new Date(T).toISOString(), passed: [], funded: [], payouts: [], failed: 0, joined: 0,
  yesterday: { joined: 4, started: 3, failed: 6, passed: 1, active: 1104, idPending: 481 }, ...extra });

test('first look only sets the starting point; later passes, funded accounts and payouts each push once', () => {
  let r = businessEvents(undefined, ev({ passed: [{ email: 'a@x.com', prog: 'infinity', stage: 1, size: 50000, ret: 8.2 }] }), T);
  assert.equal(r.send.length, 0); assert.ok(r.state.since);
  r = businessEvents(r.state, ev({ passed: [{ email: 'a@x.com', prog: 'infinity', stage: 1, size: 50000, ret: 8.2 }], funded: [{ email: 'b@x.com', size: 25000 }],
    payouts: [{ email: 'c@x.com', amount: 600, currency: 'USD' }] }), T + EVERY_MS);
  assert.deepEqual(r.send.map((m) => m.title), ['Stage 1 passed', 'Funded account opened', 'Payout requested']);
  assert.match(r.send[0].message, /Infinity Stage 1 on \$50,000 \(\+8\.20%\)/);
  assert.equal(r.send[2].priority, 'high');
  assert.ok(r.send.every((m) => !/@/.test(m.message + m.title)), 'no emails go to the push service');
});

test('many passes at once become one push; a failed call changes nothing but the time', () => {
  const passed = [1, 2, 3, 4].map((i) => ({ email: i + '@x.com', prog: 'infinity', stage: 1, size: 50000, ret: 8 }));
  const r = businessEvents({ since: 'x', digestDay: '2026-12-18' }, ev({ passed }), T);
  assert.equal(r.send.length, 1); assert.equal(r.send[0].title, '4 traders passed a stage');
  const q = businessEvents({ since: 'x', digestDay: '2026-12-18' }, null, T);
  assert.equal(q.send.length, 0); assert.equal(q.state.since, 'x');
});

test('yesterday figures once a day from 07:00 UTC; checks run every 5 minutes', () => {
  let r = businessEvents({ since: 'x', digestDay: '2026-12-17' }, ev(), T);           // 05:00: not yet
  assert.equal(r.send.length, 0);
  r = businessEvents(r.state, ev(), T + 2 * 3600_000);                                // 07:00
  assert.equal(r.send.length, 1); assert.equal(r.send[0].title, 'IPFX yesterday'); assert.match(r.send[0].message, /Passed a stage: 1\. Failed: 6\./);
  r = businessEvents(r.state, ev(), T + 3 * 3600_000);
  assert.equal(r.send.length, 0);
  assert.equal(due(undefined, T), true); assert.equal(due({ lastAt: T }, T + 60_000), false); assert.equal(due({ lastAt: T }, T + EVERY_MS), true);
});
