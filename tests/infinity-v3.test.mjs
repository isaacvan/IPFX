// Infinity v3 (December 2026 rules), real SQL in PGlite. Needs DEMO_TEST_DEPS like the other v2 database tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { v2db, uid, read } from './helpers/infinity-v2-db.mjs';
const skip = !process.env.DEMO_TEST_DEPS;

const enableV3 = (db) => db.exec("update infinity_v2_settings set infinity_v3_enabled=true,v3_terms_version='test-v3',v3_cutover_at=clock_timestamp()-interval '1 day' where singleton");
const acct = async (db, id) => (await db.query('select * from trading_accounts where id=$1', [id])).rows[0];
// Test accounts start "60 days ago" so back-dated sample trades fall inside their rules period.
const backdate = (db, id) => db.exec(`alter table trading_accounts disable trigger infinity_v2_assign_version;
  update trading_accounts set rules_effective_at=clock_timestamp()-interval '60 days' where id='${id}';
  alter table trading_accounts enable trigger infinity_v2_assign_version;`);

// Closed counted trade with its own group, as the engine leaves it. day = days ago (UTC), r = result in R at $risk.
async function closed(db, accountId, { day = 0, r = 1, risk = 25, symbol = 'EURUSD', holdMin = 30, minuteOfDay = 600 } = {}) {
  const opened = `date_trunc('day', clock_timestamp()) - interval '${day} days' + interval '${minuteOfDay} minutes'`;
  const g = (await db.query(`insert into infinity_v2_groups(account_id,symbol,side,last_entry) values($1,$2,'buy',${opened}) returning id`, [accountId, symbol])).rows[0].id;
  await db.query(`insert into trades(account_id,user_id,symbol,side,volume,open_price,sl,status,opened_at,closed_at,pnl,close_reason,infinity_group_id,initial_volume,initial_sl,initial_sl_at,initial_risk_usd,execution_rules_version)
    values($1,$2,$3,'buy',0.1,1.1,1.0975,'closed',${opened},${opened}+make_interval(mins=>$4),$5,'manual',$6,0.1,1.0975,${opened},$7,'infinity_v3')`,
    [accountId, uid, symbol, holdMin, r * risk, g, risk]);
}

test('v3 is gated: with v3 off a new Stage 1 run is still v2', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const a = await acct(db, (await account()).id);
    assert.equal(a.rules_version, 'infinity_v2');
    assert.equal(Number(a.starting_balance), 1000);
  } finally { await db.close(); }
});

test('Stage 1 v3 (28 Nov 2026): $50,000, 8% target, 2.5% daily, 6% fixed drawdown, no stop or risk limit', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const a = await acct(db, (await account({ version: 'infinity_v3' })).id);
    assert.equal(a.rules_version, 'infinity_v3');
    assert.deepEqual([a.starting_balance, a.balance, a.day_start_equity, a.trailing_peak].map(Number), [50000, 50000, 50000, 50000]);
    assert.deepEqual([a.profit_target_pct, a.daily_loss_pct, a.max_drawdown_pct].map(Number), [8, 2.5, 6]);
    assert.equal(a.max_risk_per_trade_pct, null, 'no per-trade risk limit');
    assert.equal(a.drawdown_mode, 'static');
    assert.equal(a.infinity_rules_snapshot.stop_required, false);
    assert.equal(a.infinity_rules_snapshot.daily_profit_cap_pct, 2);
    assert.equal(a.require_stop_loss, false, 'the order ticket and stop edits must not demand a stop on Stage 1');
    await db.query('update trading_accounts set balance=52000 where id=$1', [a.id]);
    assert.equal(Number((await db.query('select public.infinity_dd_floor(t) f from trading_accounts t where id=$1', [a.id])).rows[0].f), 47000, 'fixed: never trails');
  } finally { await db.close(); }
});

test('existing v2 runs keep their rules after v3 goes live', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const v2 = await account();
    await enableV3(db);
    const a = await acct(db, v2.id);
    assert.equal(a.rules_version, 'infinity_v2');
    assert.equal(Number(a.starting_balance), 1000);
    const status = (await db.query('select public.infinity_v2_status() s')).rows[0].s;
    assert.equal(status.current_version, 'infinity_v3');
    assert.equal(status.current_terms_version, 'test-v3');
  } finally { await db.close(); }
});

test('Stage 1 v3 pass: profit above 2% in a day does not count toward the 8% target; losing days count in full', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id; await backdate(db, id);
    const prog = async () => (await db.query('select public.infinity_v2_progress($1) p', [id])).rows[0].p;
    await closed(db, id, { day: 5, r: 4, risk: 1000 }); // +$4,000 in one day: only $1,000 (2%) counts
    await db.query('update trading_accounts set balance=54000 where id=$1', [id]);
    let p = await prog();
    assert.equal(p.version, 'infinity_v3'); assert.equal(Number(p.counted_profit), 1000);
    assert.ok(p.unmet.includes('PROFIT_TARGET'), 'a one-day lottery win cannot pass');
    for (const day of [4, 3, 2]) await closed(db, id, { day, r: 1, risk: 1000 }); // three more $1,000 days
    await db.query('update trading_accounts set balance=57000 where id=$1', [id]);
    p = await prog(); assert.equal(Number(p.counted_profit), 4000); assert.equal(p.eligible, true, JSON.stringify(p.unmet));
    await closed(db, id, { day: 1, r: -1, risk: 500 }); // a losing day counts in full
    await db.query('update trading_accounts set balance=56500 where id=$1', [id]);
    p = await prog(); assert.equal(Number(p.counted_profit), 3500); assert.ok(p.unmet.includes('PROFIT_TARGET'));
  } finally { await db.close(); }
});

test('Stage 1 v3 size limits: 50 lots per order (20 on gold); no stop needed, no risk limit; never an automatic stop', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id;
    const open = (symbol, volume, price, sl = null) => db.query(`insert into trades(account_id,user_id,symbol,side,volume,open_price,sl,execution_rules_version) values($1,$2,$3,'buy',$4,$5,$6,'infinity_v3') returning *`, [id, uid, symbol, volume, price, sl]);
    await assert.rejects(open('EURUSD', 50.01, 1.10005), /MAX_LOTS_PER_ORDER/);
    await assert.rejects(open('XAUUSD', 20.01, 2000.1), /MAX_LOTS_PER_ORDER/);
    const t = (await open('EURUSD', 1, 1.10005)).rows[0]; // no stop
    assert.equal(t.status, 'open');
    const big = (await open('EURUSD', 2, 1.10005, 1.08)).rows[0]; // a $4,000 (8%) risk stop: allowed on Stage 1
    assert.equal(big.status, 'open');
    const auto = (await db.query('select public.infinity_v2_auto_stop($1,5) r', [t.id])).rows[0].r;
    assert.equal(auto.reason, 'STOP_NOT_REQUIRED');
    await assert.rejects(open('EURUSD', 50, 1.10005), /INSUFFICIENT_MARGIN/, 'leverage 1:30 is the real size limit');
  } finally { await db.close(); }
});

test('Stage 2 v3 is $5,000 with a fixed 8% drawdown, and its pass needs trades, days, day score, lifetime score and spread-out profit', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const s1 = await account({ version: 'infinity_v3' });
    const s2 = await account({ version: 'infinity_v3', stage: 2, parent: s1.id }); await backdate(db, s2.id);
    const a = await acct(db, s2.id);
    assert.equal(a.rules_version, 'infinity_v3');
    assert.deepEqual([a.starting_balance, a.profit_target_pct, a.daily_loss_pct, a.max_drawdown_pct, a.max_risk_per_trade_pct].map(Number), [5000, 6, 3, 8, 0.5]);
    assert.equal(a.drawdown_mode, 'static');
    // 12 days x 4 counted trades, mostly winners: +$300 overall
    for (let d = 1; d <= 12; d++) for (let k = 0; k < 4; k++) await closed(db, s2.id, { day: d, r: k === 3 ? -1 : 1.2, risk: 25, minuteOfDay: 300 + k * 60 });
    await db.query('update trading_accounts set balance=5000+(select sum(pnl) from trades where account_id=$1) where id=$1', [s2.id]);
    let p = (await db.query('select public.infinity_v3_progress($1) p', [s2.id])).rows[0].p;
    assert.equal(p.n, 48); assert.equal(p.days, 12);
    assert.ok(p.score > 1.5, 'day score ' + p.score);
    assert.ok(!p.unmet.includes('COUNTED_TRADES') && !p.unmet.includes('TRADING_DAYS') && !p.unmet.includes('STAGE_SCORE'), JSON.stringify(p.unmet));
    // identity is required before Stage 3
    await db.query("update trader_kyc set status='pending' where user_id=$1", [uid]);
    p = (await db.query('select public.infinity_v3_progress($1) p', [s2.id])).rows[0].p;
    assert.ok(p.unmet.includes('IDENTITY_VERIFICATION'));
    await db.query("update trader_kyc set status='verified' where user_id=$1", [uid]);
    // a failed earlier Stage 2 run full of losses stays on the lifetime record
    const old = await account({ version: 'infinity_v3', stage: 2, parent: s1.id }); await backdate(db, old.id);
    for (let d = 20; d <= 40; d++) await closed(db, old.id, { day: d, r: -1, risk: 25 });
    p = (await db.query('select public.infinity_v3_progress($1) p', [s2.id])).rows[0].p;
    assert.ok(p.unmet.includes('LIFETIME_SCORE'), 'lifetime ' + p.lifetime_score);
    assert.ok(p.trades_needed > 0);
  } finally { await db.close(); }
});

test('a lottery pass is refused: one huge trade breaks the top-3 and best-day limits', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const s1 = await account({ version: 'infinity_v3' });
    const s2 = await account({ version: 'infinity_v3', stage: 2, parent: s1.id }); await backdate(db, s2.id);
    for (let d = 1; d <= 12; d++) for (let k = 0; k < 4; k++) await closed(db, s2.id, { day: d, r: 0.1, risk: 25, minuteOfDay: 300 + k * 60 });
    await closed(db, s2.id, { day: 0, r: 10, risk: 25 });
    await db.query('update trading_accounts set balance=5000+(select sum(pnl) from trades where account_id=$1) where id=$1', [s2.id]);
    const p = (await db.query('select public.infinity_v3_progress($1) p', [s2.id])).rows[0].p;
    assert.ok(p.unmet.includes('TOP_TRADES') || p.unmet.includes('BEST_DAY'), JSON.stringify(p.unmet));
  } finally { await db.close(); }
});

test('uncounted symbols: profit never counts, losses do', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const s1 = await account({ version: 'infinity_v3' });
    const s2 = await account({ version: 'infinity_v3', stage: 2, parent: s1.id }); await backdate(db, s2.id);
    await closed(db, s2.id, { day: 1, r: 4, risk: 25, symbol: 'JPN225' });
    await closed(db, s2.id, { day: 2, r: -1, risk: 25, symbol: 'JPN225' });
    const p = (await db.query('select public.infinity_v3_progress($1) p', [s2.id])).rows[0].p;
    assert.equal(Number(p.counted_profit), -25);
    assert.equal(p.n, 0);
  } finally { await db.close(); }
});

test('Stage 2/3 conduct checks: cool-down, daily pause, rollover window, news blackout, size jump; Stage 1 has none', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const s1 = await account({ version: 'infinity_v3' });
    const s2 = await account({ version: 'infinity_v3', stage: 2, parent: s1.id });
    const check = (id, symbol = 'EURUSD', risk = 'null', kind = 'open', tweak = '') => db.exec(`do $$declare a trading_accounts;begin select * into a from trading_accounts where id='${id}';${tweak}
      perform public.infinity_v3_entry_check(a,'${symbol}',${risk},'${kind}');end$$`);
    await check(s2.id); // clean
    // rollover window (move the window onto the current time)
    await assert.rejects(check(s2.id, 'EURUSD', 'null', 'open', `a.infinity_rules_snapshot:=jsonb_set(a.infinity_rules_snapshot,'{rollover_blackout}',jsonb_build_array(to_char((clock_timestamp() at time zone 'UTC')-interval '1 minute','HH24:MI'),to_char((clock_timestamp() at time zone 'UTC')+interval '2 minutes','HH24:MI')));`), /ROLLOVER_WINDOW/);
    // news: high-impact USD event in 3 minutes blocks EURUSD opens and edits, not GER40
    await db.exec("insert into macro_calendar_events(provider,provider_event_id,event_at,currency,importance,event_name) values('t','1',clock_timestamp()+interval '3 minutes','USD',3,'Payrolls')");
    await assert.rejects(check(s2.id), /NEWS_BLACKOUT/);
    await assert.rejects(check(s2.id, 'EURUSD', 'null', 'edit'), /NEWS_BLACKOUT/);
    await check(s1.id); // Stage 1 allows news
    await db.exec('delete from macro_calendar_events');
    // cool-down after a losing trade
    await db.query(`insert into trades(account_id,user_id,symbol,side,volume,open_price,status,opened_at,closed_at,pnl,execution_rules_version) values($1,$2,'EURUSD','buy',0.1,1.1,'closed',clock_timestamp()-interval '20 minutes',clock_timestamp()-interval '5 minutes',-10,'infinity_v3')`, [s2.id, uid]);
    await assert.rejects(check(s2.id), /LOSS_COOLDOWN/);
    await check(s1.id);
    // daily pause after 3 losing counted trades today (cool-down expired)
    await db.exec(`update trades set closed_at=clock_timestamp()-interval '20 minutes' where account_id='${s2.id}'`);
    for (let i = 0; i < 2; i++) await db.query(`insert into trades(account_id,user_id,symbol,side,volume,open_price,status,opened_at,closed_at,pnl,execution_rules_version) values($1,$2,'EURUSD','buy',0.1,1.1,'closed',clock_timestamp()-interval '40 minutes',clock_timestamp()-interval '30 minutes',-10,'infinity_v3')`, [s2.id, uid]);
    await assert.rejects(check(s2.id), /DAILY_PAUSE/);
    // size jump: after 5 trades at $10 risk, $16 is refused and $15 allowed
    const s2b = await account({ version: 'infinity_v3', stage: 2, parent: s1.id });
    for (let i = 0; i < 5; i++) await db.query(`insert into trades(account_id,user_id,symbol,side,volume,open_price,status,opened_at,closed_at,pnl,initial_volume,initial_sl,initial_sl_at,initial_risk_usd,execution_rules_version) values($1,$2,'EURUSD','buy',0.1,1.1,'closed',clock_timestamp()-interval '3 days'+make_interval(mins=>$3),clock_timestamp()-interval '3 days'+make_interval(mins=>$3+5),5,0.1,1.099,clock_timestamp()-interval '3 days'+make_interval(mins=>$3),10,'infinity_v3')`, [s2b.id, uid, i * 30]);
    await check(s2b.id, 'EURUSD', '15');
    await assert.rejects(check(s2b.id, 'EURUSD', '16'), /SIZE_JUMP_LIMIT/);
  } finally { await db.close(); }
});

test('leverage caps the margin: FX at 1:30 for v3, unchanged 1:100 for v2', { skip }, async () => {
  const { db } = await v2db();
  try {
    const lev = async (rules, sym) => Number((await db.query('select public.infinity_v3_leverage($1::jsonb,$2) l', [rules, sym])).rows[0].l);
    const v3 = (await db.query("select rules||(rules->'stages'->'1') r from infinity_rules_versions where id='infinity_v3'")).rows[0].r;
    const v2 = (await db.query("select rules||(rules->'stages'->'1') r from infinity_rules_versions where id='infinity_v2'")).rows[0].r;
    assert.equal(await lev(v3, 'EURUSD'), 30);
    assert.equal(await lev(v3, 'XAUUSD'), 15);
    assert.equal(await lev(v2, 'EURUSD'), 100);
  } finally { await db.close(); }
});

test('breach enforcement uses the fixed 6% drawdown on Stage 1', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id;
    await db.query('update trading_accounts set balance=52000,trailing_peak=52000 where id=$1', [id]);
    const r = (await db.query('select public.fn_enforce_infinity_from_quotes($1) r', [id])).rows[0].r;
    assert.equal(r.checked, true);
    assert.equal(Number(r.dd_floor), 47000);
  } finally { await db.close(); }
});

test('engine-globals test helper matches the engine definitions', () => {
  const src = read('supabase/functions/trading-engine/index.ts');
  assert.match(src, /const v2Family = \(v\?: string \| null\) => v === "infinity_v2" \|\| v === "infinity_v3";/);
  assert.match(src, /const v2StopDeadline = \(a: any\): number \| null => a\?\.infinity_rules_snapshot\?\.stop_required === false \? null : Number\(a\?\.infinity_rules_snapshot\?\.stop_deadline_seconds\);/);
});

test('Stage 2 keeps the stop requirement; automatic Stage 4 is looser than Stage 3 (owner, 28 Nov 2026); payout unchanged', { skip }, async () => {
  const { db } = await v2db();
  try {
    const r = (await db.query("select rules from infinity_rules_versions where id='infinity_v3'")).rows[0].rules;
    const s3 = r.stages['3'], s4 = r.stages['4'];
    assert.deepEqual([s4.starting_balance, s4.daily_loss_pct, s4.max_drawdown_pct, s4.drawdown_mode, s4.risk_pct], [25000, 4, 10, 'static', 0.75]);
    assert.ok(s4.daily_loss_pct > s3.daily_loss_pct && s4.max_drawdown_pct > s3.max_drawdown_pct && s4.risk_pct > s3.risk_pct, 'more lenient than Stage 3');
    assert.deepEqual([s4.performance_loss_pct, s4.performance_window], [2, 40]);
    assert.equal(s3.payout_in_halves, undefined, 'payout works as today');
    assert.equal(r.stages['2'].stop_required, undefined, 'Stage 2 needs stops');
  } finally { await db.close(); }
});

test('news calendar from the hub: saved for the blackout, replaced within its span, refused without the hub secret', { skip }, async () => {
  const { db } = await v2db();
  try {
    await db.exec(read('supabase/migrations/20261129100000_news_calendar_hub_feed.sql'));
    // the test database's hub_check accepts anything; make it check a known secret like the live one does
    await db.exec("create or replace function public.hub_check(p text) returns boolean language sql as $$ select p = 'good-secret' $$");
    const secret = 'good-secret';
    await assert.rejects(db.query('select public.news_hub_save($1,$2)', ['wrong-secret', JSON.stringify([])]), /not authorised/);
    const t0 = Date.now() + 3600_000;
    const ev = [{ at: t0, cur: 'USD', title: 'Non-Farm Payrolls' }, { at: t0 + 7200_000, cur: 'EUR', title: 'ECB rate' }];
    assert.equal((await db.query('select public.news_hub_save($1,$2) n', [secret, JSON.stringify(ev)])).rows[0].n, 2);
    assert.equal((await db.query('select public.news_hub_save($1,$2) n', [secret, JSON.stringify(ev.slice(0, 1).concat([{ at: t0 + 7200_000, cur: 'GBP', title: 'BoE' }]))])).rows[0].n, 2);
    const rows = (await db.query("select currency from macro_calendar_events where provider='faireconomy' order by event_at,currency")).rows.map((x) => x.currency);
    assert.deepEqual(rows, ['USD', 'GBP'], 'the moved EUR event is gone');
  } finally { await db.close(); }
});
