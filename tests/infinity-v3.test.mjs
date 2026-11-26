// Infinity v3 (December 2026 rules), real SQL in PGlite. Needs DEMO_TEST_DEPS like the other v2 database tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { v2db, uid } from './helpers/infinity-v2-db.mjs';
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

test('Stage 1 v3 takes the one-step preset: $10,000, 6% target, 3% daily, 4% drawdown locking at the start', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const a = await acct(db, (await account({ version: 'infinity_v3' })).id);
    assert.equal(a.rules_version, 'infinity_v3');
    assert.deepEqual([a.starting_balance, a.balance, a.day_start_equity, a.trailing_peak].map(Number), [10000, 10000, 10000, 10000]);
    assert.deepEqual([a.profit_target_pct, a.daily_loss_pct, a.max_drawdown_pct, a.max_risk_per_trade_pct].map(Number), [6, 3, 4, 2.5]);
    assert.equal(a.drawdown_mode, 'trailing_balance_lock');
    const floor = async (peak, bal) => Number((await db.query(`select public.infinity_dd_floor(a) f from (select (t #= hstore(array['trailing_peak','balance'],array[$1,$2]))::trading_accounts a from trading_accounts t where id=$3) z`.replace('(t #= hstore(array[\'trailing_peak\',\'balance\'],array[$1,$2]))::trading_accounts', 't'), [])).rows[0]?.f ?? NaN);
    // drawdown floor: trails closed balance, then locks at the starting balance
    await db.query('update trading_accounts set trailing_peak=10200,balance=10200 where id=$1', [a.id]);
    assert.equal(Number((await db.query('select public.infinity_dd_floor(t) f from trading_accounts t where id=$1', [a.id])).rows[0].f), 9800);
    await db.query('update trading_accounts set trailing_peak=10500,balance=10300 where id=$1', [a.id]);
    assert.equal(Number((await db.query('select public.infinity_dd_floor(t) f from trading_accounts t where id=$1', [a.id])).rows[0].f), 10000);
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

test('Stage 1 v3 passes on 6% closed profit when flat: no counted-trade minimum, score or consistency', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id; await backdate(db, id);
    await closed(db, id, { r: 2, risk: 300 }); // +$600 in one day, one trade
    await db.query('update trading_accounts set balance=10600 where id=$1', [id]);
    const p = (await db.query('select public.infinity_v2_progress($1) p', [id])).rows[0].p;
    assert.equal(p.version, 'infinity_v3');
    assert.equal(p.eligible, true, JSON.stringify(p.unmet));
    await db.query('update trading_accounts set balance=10599.99 where id=$1', [id]);
    assert.ok((await db.query('select public.infinity_v2_progress($1) p', [id])).rows[0].p.unmet.includes('PROFIT_TARGET'));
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
    await db.exec("insert into macro_calendar_events values('t','1',clock_timestamp()+interval '3 minutes','USD',3,'Payrolls')");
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

test('breach enforcement understands the locking drawdown', { skip }, async () => {
  const { db, account } = await v2db();
  try {
    const id = (await account({ version: 'infinity_v3' })).id;
    await db.query('update trading_accounts set balance=10500,trailing_peak=10500 where id=$1', [id]);
    const r = (await db.query('select public.fn_enforce_infinity_from_quotes($1) r', [id])).rows[0].r;
    assert.equal(r.checked, true);
    assert.equal(Number(r.dd_floor), 10000);
  } finally { await db.close(); }
});
