// The watchdog's early warnings (11 Dec 2026): alert before things go down, not after, without crying wolf.
import test from 'node:test'; import assert from 'node:assert/strict';
import { evaluate, marketOpen } from '../hub/deploy/watchdog/checks.mjs';
const T0 = Date.parse('2026-12-14T10:00:00Z');   // a Monday, market open
const ops = (min, over = {}) => ({ at: new Date(T0 + min * 60_000).toISOString(), busy_ms: 1_000_000 + min * 9_000, stats_reset: 'r', connections: 20, waiting_on_locks: 0,
  longest_query_s: 0, idle_in_tx_s: 0, cron_failed_15m: 0, cron_slow_15m: 0, prices_age_s: 0, loss_check_age_s: 0, loss_check_ok: true, sweep_age_s: 10,
  breaches_15m: 0, breaches_24h: 5, db_mb: 750, http_log_mb: 250, ...over });
const hub = { ingestAgeMs: 50, risk: { queue: 0, unresolvedErrors: 0, enforceErrors: 3 } };
function run(minutes, f) {
  let state, all = [];
  for (let m = 0; m < minutes; m++) {
    const r = evaluate(state, { at: T0 + m * 60_000, hub, apiMs: 200, ops: ops(m), host: { memFreePct: 60, diskUsedPct: 10 }, ...f(m) });
    state = r.state; all.push(...r.send.map((x) => ({ m, ...x })));
  }
  return all;
}

test('a normal day sends nothing', () => { assert.deepEqual(run(30, () => ({})), []); });

test('one slow minute is not news; five busy minutes in a row are, once', () => {
  assert.deepEqual(run(10, (m) => (m === 4 ? { ops: ops(m, { busy_ms: 1_000_000 + m * 9_000 + 50_000 }) } : {})), []);
  const sent = run(20, (m) => ({ ops: ops(m, { busy_ms: 1_000_000 + m * 45_000 }) }));
  assert.equal(sent.length, 1); assert.match(sent[0].title, /Database is getting busy/); assert.match(sent[0].message, /75% of a processor/); assert.equal(sent[0].m, 5);
});

test('a warning repeats at most every 2 hours and says when it clears', () => {
  const sent = run(200, (m) => (m < 150 ? { apiMs: 3000 } : {}));
  assert.deepEqual(sent.map((x) => [x.m, x.title.split(':')[0]]), [[2, 'Early warning'], [123, 'Early warning'], [150, 'Back to normal']]);
});

test('stale prices and a stopped loss check only count while the market is open', () => {
  const stale = (m) => ({ ops: ops(m, { prices_age_s: 40, loss_check_age_s: 300 }), hub: { ...hub, ingestAgeMs: 40_000 } });
  const weekday = run(5, stale).map((x) => x.title);
  assert.ok(weekday.some((t) => /Prices are delayed/.test(t))); assert.ok(weekday.some((t) => /loss-limit check/.test(t)));
  let state; const sat = Date.parse('2026-12-12T12:00:00Z'), out = [];
  for (let m = 0; m < 5; m++) { const r = evaluate(state, { at: sat + m * 60_000, hub: stale(m).hub, apiMs: 200, ops: { ...stale(m).ops, at: new Date(sat + m * 60_000).toISOString() } }); state = r.state; out.push(...r.send); }
  assert.deepEqual(out, []);
});

test('a burst of breaches alerts at once (it can mean a bad price)', () => {
  const sent = run(3, (m) => (m === 1 ? { ops: ops(m, { breaches_15m: 9 }) } : {}));
  assert.equal(sent[0].m, 1); assert.match(sent[0].title, /Many accounts breached/);
});

test('risk watcher errors, stuck queries and a stopped sweep are all caught', () => {
  const t = (f) => run(4, f).filter((x) => x.priority === 'default').map((x) => x.title).join(' | ');
  assert.match(t((m) => ({ hub: { ...hub, risk: { ...hub.risk, enforceErrors: 3 + m } } })), /risk watcher/);
  assert.match(t((m) => ({ ops: ops(m, { longest_query_s: 90 }) })), /stuck or blocked/);
  assert.match(t((m) => ({ ops: ops(m, { sweep_age_s: 400 }) })), /safety sweep/);
  assert.match(t(() => ({ host: { memFreePct: 5, diskUsedPct: 20 } })), /Oracle server/);
});

test('a database restart (reset totals) never looks like a load spike', () => {
  assert.deepEqual(run(10, (m) => ({ ops: ops(m, { stats_reset: m < 5 ? 'a' : 'b', busy_ms: m < 5 ? 9e9 : 1000 + m }) })), []);
});

test('one summary each morning at 07:00 UTC, none on the first evening', () => {
  let state, sent = [];
  for (let h = 0; h < 40; h++) {
    const at = Date.parse('2026-12-14T19:00:00Z') + h * 3600_000;
    const r = evaluate(state, { at, hub, apiMs: 300, ops: { ...ops(0), at: new Date(at).toISOString(), busy_ms: 1e6 + h * 360_000 }, host: { memFreePct: 60, diskUsedPct: 10 } });
    state = r.state; sent.push(...r.send.map((x) => ({ at: new Date(at).toISOString(), ...x })));
  }
  assert.deepEqual(sent.map((x) => x.at), ['2026-12-15T07:00:00.000Z', '2026-12-16T07:00:00.000Z']);
  assert.match(sent[0].message, /All quiet/); assert.match(sent[0].message, /Breaches in the last 24 h: 5/);
});

test('market hours', () => {
  assert.equal(marketOpen(new Date('2026-12-11T20:59:00Z')), true); assert.equal(marketOpen(new Date('2026-12-11T21:00:00Z')), false);
  assert.equal(marketOpen(new Date('2026-12-13T21:59:00Z')), false); assert.equal(marketOpen(new Date('2026-12-13T22:00:00Z')), true);
});
