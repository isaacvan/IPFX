// Owner copying of a trader without stops (20261204090000): the loss cap supplies the broker stop and, with the owner's daily
// limit on, allows one copy to risk up to the cap. Rehearsed against exact copies of the live functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ongoingDb, owner, person, source, tradeId } from './helpers/ongoing-copy-db.mjs';
import { ongoingSizing } from '../supabase/functions/_shared/ongoing-execution.ts';
import { bookOpenFixture } from './helpers/book-open-fixture.mjs';

const skip = !process.env.DEMO_TEST_DEPS;
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const migration = read('../supabase/migrations/20261204090000_owner_copy_without_trader_stop.sql');
const live = read('./fixtures/owner-copy-live-functions-20261203.sql').split('--@@\n').slice(1);

const spec = { lotSize: 100, minLot: 0.01, maxLot: 50, lotStep: 0.01, quotingCurrency: 'USD' };
const gold = { contract_size: 100, quote_currency: 'USD' };
const fx = { contract_size: 100000, quote_currency: 'USD' };

test('sizing: a trade with no stop gets a broker stop where 0.1 lots loses the $140 cap, both directions', () => {
  for (const [side, entry] of [['buy', 3597.06], ['sell', 3668.26], ['buy', 3632.41]]) {
    const s = ongoingSizing(spec, gold, 100, 0.1, side, entry, null, 100, 140, null);
    assert.equal(s.lots, 0.1);
    assert.ok(Math.abs(Math.abs(entry - s.stop) - 14) < 1e-9, 'stop is $14 of gold price away');
    assert.ok(side === 'buy' ? s.stop < entry : s.stop > entry);
    assert.equal(s.risk, 140);
  }
  const eur = ongoingSizing({ ...spec, lotSize: 100000 }, fx, 100000, 0.1, 'buy', 1.08944, null, 100, 140, null);
  assert.equal(eur.risk, 140);
  assert.ok(Math.abs(1.08944 - eur.stop - 0.014) < 1e-9);
});

test('sizing: the trader stop still tightens the broker stop, and no stop without a cap is refused', () => {
  const tight = ongoingSizing(spec, gold, 100, 0.1, 'buy', 3600, 3598, 100, 140, null);
  assert.equal(tight.stop, 3594); assert.equal(tight.risk, 60);
  const wide = ongoingSizing(spec, gold, 100, 0.1, 'buy', 3649.03, 3617.46, 100, 140, null);
  assert.equal(wide.risk, 140, 'a wide trader stop never raises the copy past the cap');
  assert.throws(() => ongoingSizing(spec, gold, 100, 0.1, 'buy', 3600, null, 100, null, null), /NO_SOURCE_STOP_NEEDS_LOSS_CAP/);
  assert.throws(() => ongoingSizing(spec, gold, 100, 0.1, 'buy', 3600, null, 100, 140, { usd: 50, multiple: 1.5 }), /NO_SOURCE_STOP_NEEDS_LOSS_CAP/);
  assert.throws(() => ongoingSizing(spec, gold, 100, 0.1, 'buy', 3600, NaN, 100, 140, null), /UNVERIFIED/);
});

test('executor: only an owner copy with a loss cap may proceed without a stop', () => {
  const x = read('../supabase/functions/book-executor/index.ts');
  assert.match(x, /const capOnly = trial\?\.ongoing === true && t\.sl == null && Number\(trial\.position_loss_cap_usd\) > 0;/);
  assert.match(x, /if \(!capOnly && \(!\(traderRisk > 0\) \|\| t\.sl == null\)\) return \{ ok: true, skipped: "no stop loss: risk not measurable" \};/);
  assert.match(x, /t\.sl==null\?null:Number\(t\.sl\)/);
});

test('the real executor open, fake broker: a no-stop trade is sent once at 0.1 lots with the stop $14 away', async () => {
  const noStop = { trade: { sl: null }, riskUsd: null, ongoing: true };
  const f = bookOpenFixture({ ...noStop, trial: { broker_lots: .1, position_loss_cap_usd: 140, max_trade_risk_usd: 100 } });
  await f.run();
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].qty, .1);
  assert.equal(f.posts[0].sl, 3986);
  assert.equal(f.posts[0].side, 'buy');
  assert.equal(f.requests.find((x) => x.name === 'ab_reserve_risk').args.p_risk_usd, 140);
  assert.equal(f.requests.find((x) => x.table === 'book_orders' && x.verb === 'insert').value.multiplier, 1);
  const short = bookOpenFixture({ ...noStop, trade: { sl: null, side: 'sell' }, trial: { broker_lots: .1, position_loss_cap_usd: 140 } });
  await short.run();
  assert.equal(short.posts[0].sl, 4014);
  // No cap, or not an owner copy: nothing is sent.
  for (const o of [{ ...noStop, trial: { broker_lots: .1 } }, { trade: { sl: null }, riskUsd: null, trial: { position_loss_cap_usd: 140 } }, { trade: { sl: null }, riskUsd: null, ordinary: true }]) {
    const g = bookOpenFixture(o); await g.run(); assert.equal(g.posts.length, 0, JSON.stringify(o));
  }
});

async function liveDb() {
  const f = await ongoingDb();
  await f.db.exec(`alter table book_orders add column updated_at timestamptz default now(),add column idempotency_key text unique,add column price_scale_per_lot numeric,add column risk_release_applied boolean default false;
    create table cost_fills(id bigint generated always as identity,account_id bigint,ref text,raw jsonb);
    create table finalize_log(id bigint);create function fn_finalize_book_exit(bigint)returns void language sql as 'insert into public.finalize_log values($1)';`);
  await f.db.exec(read('../supabase/migrations/20261015230000_ongoing_owner_limits.sql'));
  await f.db.exec(read('../supabase/migrations/20261016000000_ab_risk_plan.sql'));
  for (const col of ['crowd_max int', 'dd_halve_usd numeric', 'dd_quarter_usd numeric', 'dd_stop_usd numeric']) await f.db.exec(`alter table ab_risk_limits add column if not exists ${col}`);
  await f.db.exec('create table if not exists ab_equity_guard(account_id bigint,today_net numeric,read_at timestamptz)');
  await f.db.exec(`update ab_risk_limits set per_trade_max_pct=.05,per_trade_max_usd=25,open_risk_max_usd=200,per_trader_open_max_usd=25,daily_loss_stop_usd=400,
    daily_profit_cap_usd=1000,symbol_net_lots_max=2,room_multiple=2.5,min_fill_fraction=.2,crowd_max=2,dd_halve_usd=1500,dd_quarter_usd=2000,dd_stop_usd=2500 where book='a'`);
  await f.db.exec('set check_function_bodies = off');
  for (const sql of live) await f.db.exec(sql);
  await f.connect(); await f.select(); await f.control('on');
  return f;
}
const version = (f) => f.q('select version from ongoing_copy_connections where id=1').then((r) => r.version);
const limits = async (f, posOn, dayOn) => {
  await f.q(`select ongoing_copy_limits(1,$1,'${owner}',.01,$2,140,$3,450,'Synthetic owner limits')r`, [await version(f), posOn, dayOn]);
  await f.q(`select ongoing_copy_trader_lots(1,'${person}',.1,'${owner}','Synthetic trader lots')`);
};
const add = (f, i, sl = null, side = 'buy') => f.db.query(`insert into trades values($1,'${source}','${person}','XAUUSD',$3,null,null,'open',clock_timestamp(),1,$2)`, [tradeId(i), sl, side]);
const reserve = (f, i, risk, side = 'buy') => f.q(`select ab_reserve_risk('l3',$1,'${person}','XAUUSD',$3,$2)r`, [tradeId(i), risk, side === 'buy' ? .1 : -.1]).then((x) => x.r);
const access = (f, i) => f.q(`select ongoing_copy_access('l3',$1,false)r`, [tradeId(i)]).then((x) => x.r);

test('before the change the live rules refuse both: no-stop trades, and a $140 copy', { skip }, async () => {
  const f = await liveDb();
  try {
    await limits(f, true, true);
    await add(f, 1); assert.equal((await f.claim(1)).r.reason, 'NEW_ELIGIBLE_SOURCE_WITH_STOP_REQUIRED');
    await add(f, 2, 3590); assert.equal((await f.claim(2)).r.ok, true);
    const r = await reserve(f, 2, 140); assert.equal(r.ok, false); assert.match(r.reason, /risk room/);
  } finally { await f.db.close(); }
});

test('after the change: no-stop trade is admitted at 0.1 lots and may risk $140; the $450 daily limit still stops it', { skip }, async () => {
  const f = await liveDb();
  try {
    await f.db.exec(migration);
    await limits(f, true, true);
    await add(f, 1); const c = (await f.claim(1)).r;
    assert.equal(c.ok, true); assert.equal(Number(c.broker_lots), .1); assert.equal(Number(c.position_loss_cap_usd), 140);
    assert.equal(await access(f, 1), true);
    let r = await reserve(f, 1, 140); assert.equal(r.ok, true); assert.equal(Number(r.allowed_usd), 140);
    // $320 already lost today: only $130 of the $450 is left, so another $140 copy is refused.
    await f.db.exec(`delete from ab_risk_reservations; insert into book_daily_pnl values('l3',(now() at time zone 'utc')::date,-320)`);
    await add(f, 2); await f.claim(2); r = await reserve(f, 2, 140); assert.equal(Number(r.allowed_usd), 130, 'the database offers only what is left');
    // The executor sends an owner copy only when the whole amount is reserved, so this one is not sent.
    assert.match(read('../supabase/functions/book-executor/index.ts'), /if\(trial&&\(Number\(res\.allowed_usd\)\+1e-8<wanted\|\|/);
    await f.db.exec(`delete from ab_risk_reservations; delete from book_daily_pnl; insert into book_daily_pnl values('l3',(now() at time zone 'utc')::date,-280)`);
    await add(f, 3); await f.claim(3); r = await reserve(f, 3, 140); assert.equal(r.ok, true, 'two full losses leave room for a third');
    // A copy may never ask for more than the cap.
    await f.db.exec('delete from ab_risk_reservations; delete from book_daily_pnl');
    await add(f, 4); await f.claim(4); r = await reserve(f, 4, 400); assert.equal(r.ok === true && Number(r.allowed_usd) > 140, false);
  } finally { await f.db.close(); }
});

test('after the change: with the loss cap or the daily limit off, the old protections apply', { skip }, async () => {
  const f = await liveDb();
  try {
    await f.db.exec(migration);
    await limits(f, false, true);
    await add(f, 1); assert.equal((await f.claim(1)).r.reason, 'NEW_ELIGIBLE_SOURCE_WITH_STOP_REQUIRED');
    await limits(f, true, false);
    await add(f, 2); assert.equal((await f.claim(2)).r.ok, true);
    const r = await reserve(f, 2, 140); assert.equal(r.ok, false, 'no daily limit of your own, no larger copy');
    await limits(f, true, true);
    await add(f, 3); await f.claim(3); await limits(f, false, true);
    assert.equal(await access(f, 3), false, 'switching the cap off before dispatch blocks a no-stop order');
  } finally { await f.db.close(); }
});

test('the migration refuses to run over changed live functions and cannot run twice', { skip }, async () => {
  const f = await liveDb();
  try {
    await f.db.exec(migration);
    await assert.rejects(f.db.exec(migration), /NO_STOP_CLAIM_SOURCE_DRIFT/);
  } finally { await f.db.close(); }
});
