// 1 Dec 2026: the progress job skips accounts that cannot pass without a new trade. Real SQL in PGlite (needs DEMO_TEST_DEPS).
import test from 'node:test';
import assert from 'node:assert/strict';
import { v2db, uid, read } from './helpers/infinity-v2-db.mjs';
const skip = !process.env.DEMO_TEST_DEPS;

const backdate = (db, id) => db.exec(`alter table trading_accounts disable trigger infinity_v2_assign_version;
  update trading_accounts set rules_effective_at=clock_timestamp()-interval '60 days' where id='${id}';
  alter table trading_accounts enable trigger infinity_v2_assign_version;`);
async function closed(db, accountId, { day = 0, r = 1, risk = 1000 } = {}) {
  const opened = `date_trunc('day', clock_timestamp()) - interval '${day} days' + interval '600 minutes'`;
  const g = (await db.query(`insert into infinity_v2_groups(account_id,symbol,side,last_entry) values($1,'EURUSD','buy',${opened}) returning id`, [accountId])).rows[0].id;
  await db.query(`insert into trades(account_id,user_id,symbol,side,volume,open_price,sl,status,opened_at,closed_at,pnl,close_reason,infinity_group_id,initial_volume,initial_sl,initial_sl_at,initial_risk_usd,execution_rules_version)
    values($1,$2,'EURUSD','buy',0.1,1.1,1.0975,'closed',${opened},${opened}+interval '30 minutes',$3,'manual',$4,0.1,1.0975,${opened},$5,'infinity_v3')`,
    [accountId, uid, r * risk, g, risk]);
}
const age = (db, id, secs) => db.query('update infinity_v2_progress_cache set updated_at=clock_timestamp()-make_interval(secs=>$2) where account_id=$1', [id, secs]);
const cache = async (db, id) => (await db.query('select * from infinity_v2_progress_cache where account_id=$1', [id])).rows[0];
const read1 = async (db, id) => (await db.query('select public.infinity_v2_read_progress($1) p', [id])).rows[0].p;
const fresh = async (db, id) => (await db.query('select public.infinity_v2_progress($1) p', [id])).rows[0].p;
const refresh = async (db) => (await db.query('select public.infinity_v2_refresh_progress() n')).rows[0].n;

test('migration shape: per-row freshness, the reader and the job both use it, no wall-clock rule left', () => {
  const sql = read('supabase/migrations/20261201213000_progress_skip_quiet_accounts.sql');
  assert.ok(sql.includes('fresh_secs'));
  assert.ok(sql.includes('make_interval(secs=>coalesce(c.fresh_secs,60))'));
  assert.ok(!sql.includes("interval '1 minute'"), 'both functions must use the per-row window');
  const start = sql.indexOf('?| array');
  const list = sql.slice(start, sql.indexOf('then', start));
  for (const code of ['INTEGRITY_REVIEW', 'IDENTITY_VERIFICATION', 'NOT_FLAT']) {
    assert.ok(!list.includes(code), code + ' can clear without a trade, so it must not make an account quiet');
  }
});

test('an account far from passing is quiet: served up to ~5 minutes, not rescored by the job', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id; await backdate(db, id);
    await fresh(db, id);
    const c = await cache(db, id);
    assert.ok(c.fresh_secs >= 270 && c.fresh_secs <= 329, 'quiet window ' + c.fresh_secs);
    assert.equal(c.dirty, false);
    await age(db, id, 120); // older than the old 1-minute rule
    const p = await read1(db, id);
    assert.notEqual(p.scoring_pending, true, 'served from cache, no "updating"');
    assert.equal(p.unmet.includes('PROFIT_TARGET'), true);
    assert.equal(await refresh(db), 0, 'the job leaves it alone');
    await age(db, id, 400); // past its window
    assert.equal((await read1(db, id)).scoring_pending, true);
    assert.equal(await refresh(db), 1, 'the job rescores it once the window ends');
    assert.equal((await cache(db, id)).dirty, false);
  } finally { await db.close(); }
});

test('a new trade makes a quiet account fresh at once: dirty, rescored by the next job run, new profit shown', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id; await backdate(db, id);
    await fresh(db, id); await age(db, id, 120);
    await closed(db, id, { day: 1, r: 1 }); // +$1,000
    await db.query('update trading_accounts set balance=51000 where id=$1', [id]);
    assert.equal((await cache(db, id)).dirty, true, 'the trade marks it dirty');
    assert.equal((await read1(db, id)).scoring_pending, true, 'never serves the pre-trade answer');
    assert.equal(await refresh(db), 1);
    const p = await read1(db, id);
    assert.equal(p.scoring_pending, undefined); assert.equal(Number(p.counted_profit), 1000);
  } finally { await db.close(); }
});

test('an account that can pass keeps the 1-minute window: nothing stale can ever approve a stage', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id; await backdate(db, id);
    for (const day of [5, 4, 3, 2]) await closed(db, id, { day, r: 1 }); // four $1,000 days
    await db.query('update trading_accounts set balance=54000 where id=$1', [id]);
    const p = await fresh(db, id);
    assert.equal(p.eligible, true, JSON.stringify(p.unmet));
    assert.equal((await cache(db, id)).fresh_secs, 60);
    await age(db, id, 90);
    assert.equal((await read1(db, id)).scoring_pending, true);
    assert.equal(await refresh(db), 1);
  } finally { await db.close(); }
});

test('only items that can clear without a trade (integrity review) keep the 1-minute window', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id; await backdate(db, id);
    for (const day of [5, 4, 3, 2]) await closed(db, id, { day, r: 1 });
    await db.query('update trading_accounts set balance=54000, investigation_hold=true where id=$1', [id]);
    const p = await fresh(db, id);
    assert.deepEqual(p.unmet, ['INTEGRITY_REVIEW']);
    assert.equal((await cache(db, id)).fresh_secs, 60, 'a hold can be lifted without a trade, so it is rescored every minute');
  } finally { await db.close(); }
});

test('the skipped answer equals a full recalculation', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id; await backdate(db, id);
    await closed(db, id, { day: 3, r: 1 }); await closed(db, id, { day: 2, r: -0.5 });
    await db.query('update trading_accounts set balance=50500 where id=$1', [id]);
    await fresh(db, id); await age(db, id, 200);
    const served = await read1(db, id), recomputed = await fresh(db, id);
    assert.deepEqual(served, recomputed);
  } finally { await db.close(); }
});
