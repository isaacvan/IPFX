// Membership billing (December 2026): real SQL in PGlite. Needs DEMO_TEST_DEPS like the other database tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const skip = !process.env.DEMO_TEST_DEPS;
const OWNER = 'f77286ef-8b51-47f3-b6b7-a62f541a4239';
const OTHER = '33333333-3333-4333-8333-333333333333';
const migration = fs.readFileSync(new URL('../supabase/migrations/20261206100000_billing_subscriptions.sql', import.meta.url), 'utf8');

async function billingDb() {
  const { PGlite } = await import(pathToFileURL(process.env.DEMO_TEST_DEPS + '/node_modules/@electric-sql/pglite/dist/index.js').href);
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema auth; create schema cron;
    create table cron.job(jobname text primary key, schedule text, command text);
    create function cron.schedule(text,text,text) returns bigint language sql as 'insert into cron.job values($1,$2,$3) on conflict (jobname) do update set schedule=$2, command=$3 returning 1::bigint';
    create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
    grant usage on schema auth, public to anon, authenticated, service_role;
    create table public.email_templates(key text primary key, category text not null check (category in ('checkout','account','payout','compliance','support')),
      subject text not null, preheader text, body_html text not null, body_text text not null, is_active boolean not null default true);
    create table public.email_events(id uuid primary key default gen_random_uuid(), user_id uuid, template_key text references public.email_templates(key),
      to_email text not null, subject text not null, status text not null default 'queued', payload jsonb not null default '{}'::jsonb, sent_at timestamptz, created_at timestamptz not null default now());
    create table public.trading_accounts(id uuid primary key default gen_random_uuid(), user_id uuid, challenge_type text, stage int, created_at timestamptz default now());
    create table public.payouts(id uuid primary key default gen_random_uuid(), user_id uuid, status text, paid_at timestamptz);
    insert into auth.users values ('${OWNER}','owner@example.invalid'), ('${OTHER}','other@example.invalid');`);
  await db.exec(migration);
  await db.exec(migration); // safe to run twice
  const as = (id) => db.exec(`select set_config('test.uid','${id ?? ''}',false)`);
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const call = async (expr, params) => (await one(`select ${expr} as r`, params)).r;
  const ack = (extra = {}) => JSON.stringify({ payment_obligation: true, terms: true, start_now: true, price_minor: 2900, currency: 'usd', terms_version: 'billing-draft-2026-12-06', button: 'Subscribe and pay', ...extra });
  const subscribe = (extra) => call(`public.billing_subscribe('infinity_monthly',$1::jsonb)`, [ack(extra)]);
  const state = () => call('public.get_my_billing()');
  const mails = async (key) => Number((await one('select count(*) n from public.email_events where template_key=$1', [key])).n);
  await as(OWNER);
  return { db, as, one, call, subscribe, state, mails };
}

test('only the owner sees anything; other signed-in people are refused', { skip }, async () => {
  const t = await billingDb();
  try {
    assert.equal((await t.state()).allowed, true);
    assert.equal((await t.state()).owner, true);
    await t.as(OTHER);
    assert.deepEqual(await t.state(), { allowed: false });
    await assert.rejects(t.subscribe(), /NOT_AVAILABLE/);
    await assert.rejects(t.call(`public.billing_owner_numbers()`), /OWNER_ONLY/);
    await assert.rejects(t.call(`public.billing_owner_update_plan('infinity_monthly','{"price_minor":100}'::jsonb)`), /OWNER_ONLY/);
    await assert.rejects(t.call(`public.billing_owner_test('renew')`), /OWNER_ONLY/);
    assert.deepEqual(await t.call('public.get_programme_outcomes()'), { allowed: false });
  } finally { await t.db.close(); }
});

test('signed-in users cannot read the tables or call the processor and scheduler functions directly', { skip }, async () => {
  const t = await billingDb();
  try {
    await t.db.exec('set role authenticated');
    for (const table of ['billing_plans', 'billing_subscriptions', 'billing_payments', 'billing_events', 'billing_testers'])
      await assert.rejects(t.db.query(`select * from public.${table}`), /permission denied/, table);
    await assert.rejects(t.db.query(`select public.billing_apply_provider_event('test','e1','payment_succeeded',gen_random_uuid())`), /permission denied/);
    await assert.rejects(t.db.query('select public.billing_run_due()'), /permission denied/);
    await assert.rejects(t.db.query(`select public.billing_record_charge(gen_random_uuid(),1)`), /permission denied/);
    assert.equal((await t.call('public.get_my_billing()')).allowed, true);
    await t.db.exec('reset role; set role anon');
    await assert.rejects(t.db.query('select public.get_my_billing()'), /permission denied/);
  } finally { await t.db.close(); }
});

test('subscribing needs all three ticks and the price on screen; the consent is stored as shown', { skip }, async () => {
  const t = await billingDb();
  try {
    await assert.rejects(t.subscribe({ payment_obligation: false }), /ACKNOWLEDGEMENT_REQUIRED/);
    await assert.rejects(t.subscribe({ start_now: false }), /ACKNOWLEDGEMENT_REQUIRED/);
    await assert.rejects(t.subscribe({ price_minor: 1900 }), /PLAN_CHANGED/);
    assert.equal((await t.subscribe()).status, 'active');
    await assert.rejects(t.subscribe(), /ALREADY_SUBSCRIBED/);
    const s = await t.state();
    assert.equal(s.subscription.test_mode, true);
    assert.equal(s.subscription.in_cooling_off, true);
    assert.equal(s.payments.length, 1);
    const consent = (await t.one('select consent from public.billing_subscriptions')).consent;
    assert.deepEqual(consent.key_info, s.key_info);
    assert.match(consent.key_info[0].value, /\$29\.00 every month/);
    assert.equal(await t.mails('billing_welcome'), 1);
    const mail = await t.one(`select to_email, subject, payload from public.email_events where template_key='billing_welcome'`);
    assert.equal(mail.to_email, 'owner@example.invalid');
    assert.equal(mail.subject, 'Your IPFX Infinity Membership subscription');
    assert.match(mail.payload.vars.test_note, /no money was taken/);
  } finally { await t.db.close(); }
});

test('cancel keeps access to the end of the paid month, can be undone, and then ends with no further charge', { skip }, async () => {
  const t = await billingDb();
  try {
    await t.subscribe();
    const c = await t.call('public.billing_cancel()');
    assert.ok(new Date(c.access_until) > new Date(Date.now() + 27 * 864e5));
    assert.equal((await t.call('public.billing_cancel()')).already, true);
    assert.equal((await t.state()).subscription.cancel_at_period_end, true);
    assert.equal(await t.mails('billing_cancelled'), 1);
    await t.call('public.billing_resume()');
    assert.equal((await t.state()).subscription.cancel_at_period_end, false);
    await t.call('public.billing_cancel()');
    assert.equal(await t.mails('billing_cancelled'), 1, 'no second email within ten minutes');
    await t.db.query(`select public.billing_set_cancel_reason('Too expensive')`);
    await t.db.exec(`update public.billing_subscriptions set current_period_end = now() - interval '1 minute'`);
    assert.deepEqual(await t.call('public.billing_run_due()'), { reminded: 0, ended: 1, renewed: 0 });
    const s = await t.state();
    assert.equal(s.subscription.status, 'cancelled');
    assert.equal(s.subscription.cancel_reason, 'Too expensive');
    assert.equal(s.payments.length, 1);
  } finally { await t.db.close(); }
});

test('one reminder per renewal, then the test provider renews on the anniversary of joining', { skip }, async () => {
  const t = await billingDb();
  try {
    await t.subscribe();
    assert.equal((await t.call('public.billing_run_due()')).reminded, 0, 'not due yet');
    await t.db.exec(`update public.billing_subscriptions set current_period_end = now() + interval '2 days'`);
    assert.equal((await t.call('public.billing_run_due()')).reminded, 1);
    assert.equal((await t.call('public.billing_run_due()')).reminded, 0);
    assert.equal(await t.mails('billing_renewal_reminder'), 1);
    // joined on 31 January: renews 28 February, then 31 March
    await t.db.exec(`update public.billing_subscriptions set started_at='2027-01-31T12:00:00Z', period_number=1, current_period_end='2027-02-28T12:00:00Z'`);
    await t.db.query(`select public.billing_record_charge(id, price_minor) from public.billing_subscriptions`);
    const s = await t.one('select current_period_start, current_period_end from public.billing_subscriptions');
    assert.equal(new Date(s.current_period_start).toISOString(), '2027-02-28T12:00:00.000Z');
    assert.equal(new Date(s.current_period_end).toISOString(), '2027-03-31T12:00:00.000Z');
  } finally { await t.db.close(); }
});

test('cooling-off refunds in full and ends at once; after 14 days it is refused', { skip }, async () => {
  const t = await billingDb();
  try {
    await t.subscribe();
    const ends = (await t.one('select cooling_off_ends_at - started_at as gap, extract(epoch from cooling_off_ends_at - started_at)/86400 as days from public.billing_subscriptions'));
    assert.ok(Number(ends.days) > 14 && Number(ends.days) <= 15, 'fourteen whole days after the day of joining');
    const r = await t.call('public.billing_cooling_off_cancel()');
    assert.equal(r.refund_minor, 2900);
    const s = await t.state();
    assert.equal(s.subscription.status, 'cancelled');
    assert.deepEqual(s.payments.map((p) => p.kind).sort(), ['charge', 'refund']);
    assert.equal(await t.mails('billing_refund'), 1);
    await t.subscribe();
    await t.call(`public.billing_owner_test('end_cooling_off')`);
    await assert.rejects(t.call('public.billing_cooling_off_cancel()'), /COOLING_OFF_OVER/);
  } finally { await t.db.close(); }
});

test('a real processor: pending until paid, repeats ignored, wrong amount refused, cancel waits for confirmation, late money refunded', { skip }, async () => {
  const t = await billingDb();
  try {
    await t.db.exec(`update public.billing_plans set provider='acme'`);
    const begun = await t.subscribe();
    assert.equal(begun.status, 'pending');
    assert.equal((await t.state()).payments.length, 0, 'nothing is charged or granted by the browser');
    const event = (id, type, data = {}) => t.call(`public.billing_apply_provider_event('acme',$1,$2,$3,$4::jsonb)`, [id, type, begun.subscription_id, JSON.stringify(data)]);
    await assert.rejects(event('e0', 'payment_succeeded', { amount_minor: 100, currency: 'usd' }), /AMOUNT_MISMATCH/);
    await event('e1', 'payment_succeeded', { amount_minor: 2900, currency: 'USD', customer_ref: 'cus_1' });
    assert.equal((await event('e1', 'payment_succeeded', { amount_minor: 2900, currency: 'usd' })).duplicate, true);
    assert.equal((await t.state()).subscription.status, 'active');
    assert.equal((await t.state()).payments.length, 1);
    assert.equal((await t.call('public.billing_run_due()')).renewed, 0);
    await event('e2', 'payment_failed', {});
    assert.equal((await t.state()).subscription.status, 'past_due');
    await event('e3', 'payment_succeeded', { amount_minor: 2900, currency: 'usd' });
    assert.equal((await t.state()).subscription.status, 'active');
    await t.call('public.billing_cancel()');
    assert.equal((await t.one('select provider_action_due d from public.billing_subscriptions')).d, 'cancel_at_period_end');
    assert.equal((await t.call('public.billing_owner_numbers()')).provider_actions_waiting, 1);
    await event('e4', 'payment_succeeded', { amount_minor: 2900, currency: 'usd' });
    assert.equal((await t.one(`select count(*)::int n from public.billing_payments where status='refund_due'`)).n, 1);
    await event('e5', 'refunded', { amount_minor: 2900 });
    assert.equal((await t.one(`select count(*)::int n from public.billing_payments where status='refund_due'`)).n, 0);
    await assert.rejects(t.call(`public.billing_apply_provider_event('someone_else','x1','cancelled',$1)`, [begun.subscription_id]), /UNKNOWN_SUBSCRIPTION/);
  } finally { await t.db.close(); }
});

test('the owner can change the price; existing subscriptions keep what they agreed to', { skip }, async () => {
  const t = await billingDb();
  try {
    await t.subscribe();
    await t.call(`public.billing_owner_update_plan('infinity_monthly','{"price_minor":4900,"currency":"gbp","provider":"acme","is_public":true,"price_confirmed":true}'::jsonb)`);
    const s = await t.state();
    assert.equal(s.plan.price_text, '£49.00');
    assert.equal(s.subscription.price_text, '$29.00');
    const p = await t.one('select provider, is_public from public.billing_plans');
    assert.deepEqual(p, { provider: 'test', is_public: false }, 'the page cannot go live by itself');
    await t.call(`public.billing_owner_test('renew')`);
    assert.equal((await t.state()).payments[0].amount_text, '$29.00');
  } finally { await t.db.close(); }
});

test('outcomes count each person once, in the month they first got there, without test accounts', { skip }, async () => {
  const t = await billingDb();
  try {
    const a = '44444444-4444-4444-8444-444444444444', b = '55555555-5555-4555-8555-555555555555';
    await t.db.exec(`insert into public.trading_accounts(user_id,challenge_type,stage,created_at) values
      ('${a}','infinity',1,'2026-10-10'),('${a}','infinity',1,'2026-11-02'),('${a}','infinity',2,'2026-11-20'),
      ('${b}','infinity',1,'2026-11-03'),('${b}','traditional',2,'2026-11-04'),('${OWNER}','infinity',3,'2026-11-05');
      insert into public.payouts(user_id,status,paid_at) values('${a}','paid','2026-12-01'),('${b}','approved',null);`);
    const o = await t.call('public.get_programme_outcomes()');
    assert.deepEqual(o.total, { started: 2, stage2: 1, stage3: 0, paid: 1 });
    assert.deepEqual(o.months.map((m) => [m.month, m.started, m.stage2, m.paid]), [['2026-12', 0, 0, 1], ['2026-11', 1, 1, 0], ['2026-10', 1, 0, 0]]);
  } finally { await t.db.close(); }
});
