// Infinity v3 simple Stage 2 (Terms 2.8/2.9, 9 Dec 2026), real SQL in PGlite. Needs DEMO_TEST_DEPS like the other v2 database tests.
// The migration's amendments take effect on 10 Dec 2026 00:00 UTC; the tests add the same patches effective now, so they
// behave the same before and after that date.
import test from 'node:test';
import assert from 'node:assert/strict';
import { v2db, uid, sqlFile } from './helpers/infinity-v2-db.mjs';
const skip = !process.env.DEMO_TEST_DEPS;

const acct = async (db, id) => (await db.query('select * from trading_accounts where id=$1', [id])).rows[0];
const backdate = (db, id) => db.exec(`alter table trading_accounts disable trigger infinity_v2_assign_version;
  update trading_accounts set rules_effective_at=clock_timestamp()-interval '60 days' where id='${id}';
  alter table trading_accounts enable trigger infinity_v2_assign_version;`);
// One closed trade in its own group. day = days ago (UTC, by close time); pnl in dollars.
async function closed(db, accountId, { day = 0, pnl = 100, minuteOfDay = 600 } = {}) {
  const opened = `date_trunc('day', clock_timestamp()) - interval '${day} days' + interval '${minuteOfDay} minutes'`;
  const g = (await db.query(`insert into infinity_v2_groups(account_id,symbol,side,last_entry) values($1,'EURUSD','buy',${opened}) returning id`, [accountId])).rows[0].id;
  await db.query(`insert into trades(account_id,user_id,symbol,side,volume,open_price,status,opened_at,closed_at,pnl,close_reason,infinity_group_id,initial_volume,execution_rules_version)
    values($1,$2,'EURUSD','buy',1,1.1,'closed',${opened},${opened}+interval '30 minutes',$3,'manual',$4,1,'infinity_v3')`, [accountId, uid, pnl, g]);
}
async function setup() {
  const env = await v2db();
  const { db } = env;
  await db.exec("update infinity_v2_settings set infinity_v3_enabled=true,v3_terms_version='test-v3',v3_cutover_at=clock_timestamp()-interval '1 day' where singleton");
  await db.exec(sqlFile('20261201110000_infinity_v3_stage1_min_days'));
  await db.exec(sqlFile('20261201114000_infinity_v3_rules_now_in_status'));
  await db.exec(sqlFile('20261209120000_infinity_v3_simple_stage2'));
  await db.exec(sqlFile('20261209130000_simple_stage2_for_all_runs'));
  await db.exec(sqlFile('20261209140000_stage2_keep_old_on_request'));
  return env;
}
// The dated amendments from the migration, made effective now (inserting is allowed; the table is append-only).
const effectiveNow = (db) => db.exec(`insert into infinity_rules_amendments(rules_version,stage,effective_at,patch,note)
  select rules_version,stage,clock_timestamp()-interval '1 minute',patch,'test: '||note from infinity_rules_amendments where effective_at='2026-12-10 00:00:00+00'`);

test('the migration dates both amendments 10 Dec 2026 00:00 UTC and leaves the frozen rules row alone', { skip }, async () => {
  const { db } = await setup();
  try {
    const rows = (await db.query("select stage, patch from infinity_rules_amendments where effective_at='2026-12-10 00:00:00+00' order by stage")).rows;
    assert.deepEqual(rows.map(r => r.stage), [2, 3]);
    const p = rows[0].patch;
    assert.deepEqual([p.starting_balance, p.target_pct, p.max_drawdown_pct, p.daily_loss_pct, p.daily_profit_cap_pct, p.min_trading_days, p.min_day_profit_pct, p.top3_share],
      [100000, 10, 6, 2, 1, 10, 0.5, 0.5]);
    assert.equal(p.no_weekend_holding, true); assert.equal(p.one_step, true); assert.equal(p.stop_required, false); assert.equal(p.risk_limit, false);
    assert.deepEqual(rows[1].patch, { lifetime_score: null });
    const frozen = (await db.query("select rules from infinity_rules_versions where id='infinity_v3'")).rows[0].rules;
    assert.equal(frozen.stages['2'].starting_balance, 5000, 'the version row is never edited');
  } finally { await db.close(); }
});

test('every Stage 2 opened after the change is the simple $100,000 stage, even from an older run; a Stage 2 already open keeps its rules', { skip }, async () => {
  const { db, account } = await setup();
  try {
    const s1 = await account({ version: 'infinity_v3' });
    await backdate(db, s1.id); // a run that started 60 days ago
    const before = await acct(db, (await account({ version: 'infinity_v3', stage: 2, parent: s1.id })).id); // opened before the change
    await effectiveNow(db);
    const after = await acct(db, (await account({ version: 'infinity_v3', stage: 2, parent: s1.id })).id); // opened after it
    assert.equal(Number(before.starting_balance), 5000, 'a Stage 2 already open keeps its rules');
    assert.equal(before.infinity_rules_snapshot.stage_score, 1.5);
    assert.deepEqual([after.starting_balance, after.balance, after.profit_target_pct, after.daily_loss_pct, after.max_drawdown_pct].map(Number), [100000, 100000, 10, 2, 6]);
    assert.equal(after.drawdown_mode, 'static');
    assert.equal(after.max_risk_per_trade_pct, null, 'no per-trade risk limit');
    assert.equal(after.require_stop_loss, false, 'no stop loss needed');
    const r = after.infinity_rules_snapshot;
    assert.equal(r.stage_score, null); assert.equal(r.min_counted_trades, 0); assert.equal(r.news_blackout_minutes, null);
    assert.equal(r.max_lots_per_order, 50); assert.equal(r.max_lots_per_order_symbols.XAUUSD, 20);
    assert.equal(Number((await db.query('select public.infinity_dd_floor(t) f from trading_accounts t where id=$1', [after.id])).rows[0].f), 94000);
    // Stage 1 is unchanged
    const now = (await db.query('select public.infinity_v3_rules_now() r')).rows[0].r;
    assert.deepEqual([now.stages['1'].starting_balance, now.stages['1'].target_pct, now.stages['2'].starting_balance], [50000, 8, 100000]);
    // Any Stage 3 opened after the change has no lifetime score, including one reached from the old $5,000 Stage 2.
    for (const parent of [after, before]) {
      const s3 = await acct(db, (await account({ version: 'infinity_v3', stage: 3, parent: parent.id })).id);
      assert.equal(s3.infinity_rules_snapshot.lifetime_score, null);
      assert.equal(s3.infinity_rules_snapshot.stage_score, 1.5); assert.equal(s3.infinity_rules_snapshot.min_counted_trades, 60);
    }
  } finally { await db.close(); }
});

test('Terms 2.10: a trader on an older run who asked to keep the earlier Stage 2 gets it; a run started after the change does not', { skip }, async () => {
  const { db, account } = await setup();
  try {
    const s1 = await account({ version: 'infinity_v3' });
    await backdate(db, s1.id);
    await effectiveNow(db);
    await db.query('insert into infinity_stage2_keep_old(user_id) values($1)', [uid]);
    const kept = await acct(db, (await account({ version: 'infinity_v3', stage: 2, parent: s1.id })).id);
    assert.equal(Number(kept.starting_balance), 5000, 'older run + request: earlier Stage 2');
    assert.equal(kept.infinity_rules_snapshot.stage_score, 1.5); assert.equal(kept.require_stop_loss, true);
    const s3 = await acct(db, (await account({ version: 'infinity_v3', stage: 3, parent: kept.id })).id);
    assert.equal(s3.infinity_rules_snapshot.lifetime_score, null, 'Stage 3 still drops the lifetime score');
    await db.exec(`alter table trading_accounts disable trigger infinity_v2_assign_version;
      update trading_accounts set rules_effective_at=clock_timestamp() where id='${s1.id}';
      alter table trading_accounts enable trigger infinity_v2_assign_version;`);
    const fresh = await acct(db, (await account({ version: 'infinity_v3', stage: 2, parent: s1.id })).id);
    assert.equal(Number(fresh.starting_balance), 100000, 'a run started after the change gets the simple Stage 2 even with a request');
  } finally { await db.close(); }
});

test('Terms 2.11: the same amendments also take effect 9 Dec 2026 14:30 UTC', { skip }, async () => {
  const { db } = await setup();
  try {
    await db.exec(sqlFile('20261209143000_simple_stage2_starts_now'));
    await db.exec(sqlFile('20261209143000_simple_stage2_starts_now')); // safe to run twice
    const rows = (await db.query("select stage, effective_at, patch from infinity_rules_amendments where note like '%starts 9 Dec 14:30%' order by stage")).rows;
    assert.deepEqual(rows.map(r => [r.stage, new Date(r.effective_at).toISOString()]), [[2, '2026-12-09T14:30:00.000Z'], [3, '2026-12-09T14:30:00.000Z']]);
    const later = (await db.query("select stage, patch from infinity_rules_amendments where effective_at='2026-12-10 00:00:00+00' order by stage")).rows;
    assert.deepEqual(rows.map(r => r.patch), later.map(r => r.patch));
  } finally { await db.close(); }
});

test('simple Stage 2 pass: 10% counted at up to 1% a day, 10 winning days of 0.5%, best 3 trades at most half, identity', { skip }, async () => {
  const { db, account } = await setup();
  try {
    await effectiveNow(db);
    const s1 = await account({ version: 'infinity_v3' });
    const id = (await account({ version: 'infinity_v3', stage: 2, parent: s1.id })).id; await backdate(db, id);
    const prog = async () => (await db.query('select public.infinity_v3_progress($1) p', [id])).rows[0].p;
    const sync = () => db.query('update trading_accounts set balance=100000+(select coalesce(sum(pnl),0) from trades where account_id=$1) where id=$1', [id]);
    // 9 days of +$1,000 (each made of two trades) and one day of +$3,000: only $1,000 of it counts
    for (let d = 2; d <= 10; d++) { await closed(db, id, { day: d, pnl: 600 }); await closed(db, id, { day: d, pnl: 400, minuteOfDay: 700 }); }
    await closed(db, id, { day: 11, pnl: 3000 });
    await sync();
    let p = await prog();
    assert.equal(Number(p.counted_profit), 10000); assert.equal(p.days, 10);
    assert.ok(!p.unmet.includes('PROFIT_TARGET') && !p.unmet.includes('TRADING_DAYS'), JSON.stringify(p.unmet));
    // best 3 trades: 3000 + 600 + 600 = 4,200 of 12,000 closed profit (35%) is inside 50%
    assert.ok(Math.abs(p.top3_share - 4200 / 12000) < 1e-9, String(p.top3_share));
    assert.equal(p.eligible, true, JSON.stringify(p.unmet));
    // a few big winners carrying the profit fail the best-3 rule
    await closed(db, id, { day: 12, pnl: 8000 }); await closed(db, id, { day: 13, pnl: -7000 });
    await sync();
    p = await prog();
    assert.ok(p.unmet.includes('TOP_TRADES'), JSON.stringify(p));
    // identity is still needed before Stage 3
    await db.query("update trader_kyc set status='pending' where user_id=$1", [uid]);
    assert.ok((await prog()).unmet.includes('IDENTITY_VERIFICATION'));
  } finally { await db.close(); }
});

test('simple Stage 2: a winning day needs 0.5% ($500); fewer than 10 such days cannot pass', { skip }, async () => {
  const { db, account } = await setup();
  try {
    await effectiveNow(db);
    const s1 = await account({ version: 'infinity_v3' });
    const id = (await account({ version: 'infinity_v3', stage: 2, parent: s1.id })).id; await backdate(db, id);
    for (let d = 1; d <= 10; d++) await closed(db, id, { day: d, pnl: d <= 9 ? 1000 : 400 }); // the 10th day is under $500
    await closed(db, id, { day: 11, pnl: 1000 }); await closed(db, id, { day: 11, pnl: -700, minuteOfDay: 900 }); // a +$300 day
    await db.query('update trading_accounts set balance=100000+(select sum(pnl) from trades where account_id=$1) where id=$1', [id]);
    const p = (await db.query('select public.infinity_v3_progress($1) p', [id])).rows[0].p;
    assert.equal(p.days, 9, 'days under $500 are not winning days');
    assert.ok(p.unmet.includes('TRADING_DAYS'));
    assert.ok(p.unmet.includes('PROFIT_TARGET'), 'counted 9,000 + 400 + 300 is under 10,000');
  } finally { await db.close(); }
});

test('simple Stage 2 trades like Stage 1: no cool-down, news, rollover or size-jump checks', { skip }, async () => {
  const { db, account } = await setup();
  try {
    await effectiveNow(db);
    const s1 = await account({ version: 'infinity_v3' });
    const s2 = await account({ version: 'infinity_v3', stage: 2, parent: s1.id });
    await db.exec("insert into macro_calendar_events(provider,provider_event_id,event_at,currency,importance,event_name) values('t','1',clock_timestamp()+interval '3 minutes','USD',3,'Payrolls')");
    await db.query(`insert into trades(account_id,user_id,symbol,side,volume,open_price,status,opened_at,closed_at,pnl,execution_rules_version) values($1,$2,'EURUSD','buy',0.1,1.1,'closed',clock_timestamp()-interval '20 minutes',clock_timestamp()-interval '5 minutes',-10,'infinity_v3')`, [s2.id, uid]);
    const weekend = (await db.query('select public.infinity_weekend_window(clock_timestamp()) w')).rows[0].w;
    const run = () => db.exec(`do $$declare a trading_accounts;begin select * into a from trading_accounts where id='${s2.id}';
      perform public.infinity_v3_entry_check(a,'EURUSD',null,'open');end$$`);
    if (weekend) await assert.rejects(run(), /WEEKEND_CLOSED/); else await run();
  } finally { await db.close(); }
});

test('no weekend holding: the window is Friday 20:45 to Sunday 21:00 UTC', { skip }, async () => {
  const { db } = await setup();
  try {
    const w = async (ts) => (await db.query('select public.infinity_weekend_window($1::timestamptz) w', [ts])).rows[0].w;
    assert.equal(await w('2026-12-11 20:44:59+00'), false); // Friday
    assert.equal(await w('2026-12-11 20:45:00+00'), true);
    assert.equal(await w('2026-12-12 12:00:00+00'), true);  // Saturday
    assert.equal(await w('2026-12-13 20:59:59+00'), true);  // Sunday
    assert.equal(await w('2026-12-13 21:00:00+00'), false);
    assert.equal(await w('2026-12-14 09:00:00+00'), false); // Monday
    assert.equal(await w('2026-12-11 22:00:00+01'), true, 'time zones are read as UTC');
  } finally { await db.close(); }
});
