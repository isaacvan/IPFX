// 2 Dec 2026: the hub marks Infinity v2/v3 positions the way the database does (mid +/- half the reference width), so it can never see an
// account safer than the database does. Found by the 24-hour Oracle drawdown test (an account fell through its daily floor unseen).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Risk } from '../hub/risk.mjs';
import { v2db, uid, read } from './helpers/infinity-v2-db.mjs';

const skip = !process.env.DEMO_TEST_DEPS;
const ACC = '11111111-1111-4111-8111-111111111111';
const today = new Date().toISOString().slice(0, 10);

function make({ version = 'infinity_v3', widths = null, sl = null, tp = null } = {}) {
  const quotes = new Map(), calls = [];
  const r = new Risk({ quotes, mode: 'active', log: () => {}, rpc: async () => null, engine: async (b) => { calls.push(b); return { ok: true, results: [] }; } });
  r.specs = { EURUSD: { contract: 100000, quote: 'USD', digits: 5 } };
  r.refreshAccount = async () => {};
  r.apply({
    accounts: [{ id: ACC, status: 'active', rules_version: version, balance: 100000, starting_balance: 100000, max_drawdown_pct: 10, daily_loss_pct: 5, day_start_equity: 100000, day_start_date: today, drawdown_mode: 'static', total_paid_out: 0, challenge_type: 'infinity' }],
    trades: [{ id: 't1', account_id: ACC, symbol: 'EURUSD', side: 'buy', volume: 1, open_price: 1.1, sl, tp, trail_distance: null, opened_at: new Date().toISOString() }],
    pending: [],
    ...(widths ? { widths, width_max_age_ms: 60000 } : {}),
  }, null);
  const tick = (s, b, a) => { const q = { s, b, a, m: (a + b) / 2, at: Date.now() }; quotes.set(s, q); r.onQuote(q); };
  return { r, calls, tick, quotes };
}
const wide = (w, ageMs = 1000) => ({ EURUSD: { w, at: Date.now() - ageMs } });

test('the missed breach: raw equity is above the flag band, the database mark is inside it, and the hub now flags the account', () => {
  // floor 95,000, band 250 -> flag at 95,250. Raw bid 1.0526 = 95,260 (outside); widened bid 1.05245 = 95,245 (inside).
  const raw = make({ widths: null });
  raw.tick('EURUSD', 1.0526, 1.0527);
  assert.equal(raw.r.queue.has(ACC), false, 'without widths the hub does not see it (the old behaviour)');
  const mirrored = make({ widths: wide(0.0004) });
  mirrored.tick('EURUSD', 1.0526, 1.0527);
  assert.equal(mirrored.r.queue.get(ACC), 'loss_limit');
  const l = mirrored.r.limits(mirrored.r.accounts.get(ACC));
  assert.equal(Math.round(l.equity), 95245);
});

test('only the Infinity v2/v3 database mark is mirrored: v1 and demo accounts keep the raw mark', () => {
  for (const version of ['infinity_v1', null]) {
    const { r, tick } = make({ version, widths: wide(0.0004) });
    tick('EURUSD', 1.0526, 1.0527);
    assert.equal(r.queue.has(ACC), false, String(version));
    assert.equal(Math.round(r.limits(r.accounts.get(ACC)).equity), 95260);
  }
});

test('a width narrower than the feed spread never makes the hub less strict (worst of the two marks)', () => {
  const { r, tick } = make({ widths: wide(0.00002) });          // reference tighter than the feed's 0.0001 spread
  tick('EURUSD', 1.0520, 1.0521);
  assert.equal(Math.round(r.limits(r.accounts.get(ACC)).equity), 95200, 'raw bid mark is the worse one');
});

test('a reference older than the database window plus 35 s is ignored', () => {
  const { r, tick } = make({ widths: wide(0.0004, 60000 + 35000 + 5000) });
  tick('EURUSD', 1.0526, 1.0527);
  assert.equal(r.queue.has(ACC), false);
  assert.equal(r.widthFor('EURUSD', r.accounts.get(ACC)), null);
  const fresh = make({ widths: wide(0.0004, 60000 + 20000) });   // inside the +35 s allowance for a 30 s-old snapshot
  assert.equal(fresh.r.widthFor('EURUSD', fresh.r.accounts.get(ACC)), 0.0004);
});

test('stop loss uses the adverse mark and take profit the favourable one', () => {
  // bid 1.0527 / ask 1.0528 -> mid 1.05275. Reference width 0.0004 gives a widened bid of 1.05255; width 0.00002 gives 1.05274.
  const stop = make({ widths: wide(0.0004), sl: 1.0526 });
  stop.tick('EURUSD', 1.0527, 1.0528);                            // raw bid 1.0527 is above the stop; the widened bid is through it
  assert.equal(stop.r.queue.get(ACC), 'stop_loss');
  const noStop = make({ widths: null, sl: 1.0526 });
  noStop.tick('EURUSD', 1.0527, 1.0528);
  assert.equal(noStop.r.queue.has(ACC), false);
  const target = make({ widths: wide(0.0004), tp: 1.05272 });
  target.tick('EURUSD', 1.0527, 1.0528);                          // widened bid 1.05255 is lower than raw: the target is not reached on the worse mark
  assert.equal(target.r.queue.has(ACC), false);
  const tighter = make({ widths: wide(0.00002), tp: 1.05273 });
  tighter.tick('EURUSD', 1.0527, 1.0528);                         // narrower reference: favourable bid 1.05274 reaches the target the raw bid does not
  assert.equal(tighter.r.queue.get(ACC), 'take_profit');
});

test('a full snapshot replaces the widths; an account snapshot leaves them alone', () => {
  const { r } = make({ widths: wide(0.0004) });
  r.apply({ accounts: [], trades: [], pending: [], widths: { GBPUSD: { w: 0.0002, at: Date.now() } }, width_max_age_ms: 5000 }, null);
  assert.deepEqual(Object.keys(r.widths), ['GBPUSD']); assert.equal(r.widthMaxAgeMs, 5000);
  r.apply({ accounts: [], trades: [], pending: [], widths: null }, ACC);
  assert.deepEqual(Object.keys(r.widths), ['GBPUSD'], 'per-account snapshots carry no widths');
});

test('migration shape: widths only on a full snapshot, same reference rule as infinity_v2_price', () => {
  const sql = read('supabase/migrations/20261202040000_hub_snapshot_widths.sql');
  assert.ok(sql.includes("case when p_account is null then"));
  for (const part of ['e8_monitor_profiles', 'spread_markup', "default_spread_markup", 'reference_max_age_ms', 'e.requested_at >= since', 'e.ask > e.bid']) assert.ok(sql.includes(part), part);
});

test('database: the snapshot width equals what infinity_v2_price marks with', { skip }, async () => {
  const { db } = await v2db();
  try {
    await db.exec(read('supabase/migrations/20261202040000_hub_snapshot_widths.sql'));
    await db.exec("update infinity_v2_settings set reference_max_age_ms=60000 where singleton; insert into e8_monitor_profiles values(1,true);");
    await db.exec("insert into e8_reference_quotes(id,account_id,symbol,bid,ask,received_at,requested_at) values(1,1,'EURUSD',1.0999,1.1003,clock_timestamp(),clock_timestamp()-interval '1 second'),(2,1,'XAUUSD',2000,2000.5,clock_timestamp()-interval '10 minutes',clock_timestamp()-interval '10 minutes')");
    await db.exec("insert into live_quotes(symbol,mid,bid,ask,received_at) values('EURUSD',1.1,1.0999,1.1001,clock_timestamp()) on conflict(symbol) do update set mid=excluded.mid,bid=excluded.bid,ask=excluded.ask,received_at=excluded.received_at");
    const snap = (await db.query("select public.hub_snapshot('x') s")).rows[0].s;
    const price = (await db.query("select public.infinity_v2_price('EURUSD') p")).rows[0].p;
    assert.ok(snap.widths.EURUSD, 'EURUSD has a fresh reference');
    assert.ok(Math.abs(snap.widths.EURUSD.w - price.spread) < 1e-9, snap.widths.EURUSD.w + ' vs ' + price.spread);
    assert.equal(snap.widths.XAUUSD, undefined, 'a reference older than the window is not sent');
    assert.equal(snap.width_max_age_ms, 60000);
    const one = (await db.query("select public.hub_snapshot('x', gen_random_uuid()) s")).rows[0].s;
    assert.equal(one.widths, null, 'an account snapshot carries no widths');
    assert.ok(Array.isArray(one.accounts) && Array.isArray(one.trades) && Array.isArray(one.pending));
  } finally { await db.close(); }
});
