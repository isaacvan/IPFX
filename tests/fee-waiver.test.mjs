// The comeback fee waiver (8 Dec 2026): 3 months of the new fee, ending if the challenge is failed.
//: real SQL in PGlite. Needs DEMO_TEST_DEPS like the other database tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const skip = !process.env.DEMO_TEST_DEPS;
const migration = fs.readFileSync(new URL('../supabase/migrations/20261208100000_fee_waiver_2027.sql', import.meta.url), 'utf8');
const later = fs.readFileSync(new URL('../supabase/migrations/20261208110000_fee_waiver_three_months.sql', import.meta.url), 'utf8');
const id = (n) => `${n}`.repeat(8) + '-1111-4111-8111-111111111111';

test('only an emailed trader who places a challenge trade in time is protected from a membership', { skip }, async () => {
  const { PGlite } = await import(pathToFileURL(process.env.DEMO_TEST_DEPS + '/node_modules/@electric-sql/pglite/dist/index.js').href);
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create schema auth; create schema cron;
      create table cron.job(jobname text primary key, schedule text, command text);
      create function cron.schedule(text,text,text) returns bigint language sql as 'insert into cron.job values($1,$2,$3) on conflict (jobname) do update set schedule=$2, command=$3 returning 1::bigint';
      create table auth.users(id uuid primary key, email text);
      create function public.hub_check(text) returns boolean language sql as 'select $1 = ''good''';
      create table public.trading_accounts(id uuid primary key, user_id uuid, challenge_type text, phase text, breached_at timestamptz);
      create table public.billing_plans(code text primary key);
      insert into public.billing_plans values ('infinity_monthly');
      create table public.email_templates(key text primary key, is_active boolean default true);
      create table public.trades(account_id uuid, user_id uuid, opened_at timestamptz);
      create table public.billing_subscriptions(user_id uuid);
      grant usage on schema public to anon, authenticated, service_role;`);
    // 1 trades in time, 2 only practises, 3 traded before the email, 4 too late, 5 never emailed
    for (const n of [1, 2, 3, 4, 5]) await db.exec(`insert into auth.users values ('${id(n)}','T${n}@Example.invalid');
      insert into public.trading_accounts values ('${id(n)}','${id(n)}','${n === 2 ? 'demo' : 'infinity'}','${n === 2 ? 'demo' : 'evaluation'}');`);
    await db.exec(migration);
    await db.exec(migration); // safe to run twice
    await db.exec(later);
    await db.exec(later);
    const offers = JSON.stringify([1, 2, 3, 4].map((n) => ({ email: `t${n}@example.invalid`, at: '2026-12-10T09:00:00Z' }))
      .concat({ email: 'nobody@example.invalid', at: '2026-12-10T09:00:00Z' }));
    const add = async (secret, list) => (await db.query('select public.hub_add_fee_offers($1,$2::jsonb) n', [secret, list])).rows[0].n;
    await assert.rejects(add('bad', offers), /not authorised/);
    assert.equal(await add('good', offers), 4);
    assert.equal(await add('good', offers), 0);
    const trade = (n, at) => db.exec(`insert into public.trades values ('${id(n)}','${id(n)}','${at}')`);
    await trade(1, '2026-12-31T23:59:00Z');
    await trade(2, '2026-12-11T10:00:00Z');
    await trade(3, '2026-12-09T10:00:00Z');
    await trade(4, '2027-01-01T00:00:00Z');
    await trade(5, '2026-12-11T10:00:00Z');
    const join = (n) => db.exec(`insert into public.billing_subscriptions values ('${id(n)}')`);
    // The block works even before the daily job has run.
    await assert.rejects(join(1), /FEE_WAIVED/);
    for (const n of [2, 3, 4, 5]) await join(n);
    await db.exec('select public.fee_offer_mark_qualified()');
    const waived = async (n, at) => (await db.query('select public.fee_waived($1,$2) w', [id(n), at])).rows[0].w;
    // Until the fee has a start date it cannot run out; then it lasts exactly 3 months.
    assert.equal(await waived(1, '2027-06-01T00:00:00Z'), true);
    await db.exec(`update public.billing_plans set fee_starts_at = '2027-02-01T00:00:00Z'`);
    assert.equal(await waived(1, '2027-04-30T23:00:00Z'), true);
    assert.equal(await waived(1, '2027-05-01T00:00:00Z'), false);
    // A failure from before it was earned changes nothing; one afterwards ends it, and a restart does not bring it back.
    const breach = (at) => db.exec(`update public.trading_accounts set breached_at = '${at}' where id = '${id(1)}'; select public.fee_offer_mark_qualified()`);
    await breach('2026-12-01T00:00:00Z');
    assert.equal(await waived(1, '2027-03-01T00:00:00Z'), true);
    await breach('2027-02-10T00:00:00Z');
    assert.equal(await waived(1, '2027-03-01T00:00:00Z'), false);
    await join(1);
    for (const n of [2, 3, 4, 5]) assert.equal(await waived(n, '2027-06-01T00:00:00Z'), false);
    await db.exec('set role authenticated');
    await assert.rejects(db.query('select * from public.fee_waiver_offers'), /permission denied/);
    await assert.rejects(add('good', offers), /permission denied/);
  } finally { await db.close(); }
});
