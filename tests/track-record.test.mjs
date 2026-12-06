// Track record card (6 Dec 2026): real SQL in PGlite against the real score cache (needs DEMO_TEST_DEPS).
import test from 'node:test';
import assert from 'node:assert/strict';
import { v2db, uid, read } from './helpers/infinity-v2-db.mjs';
const skip = !process.env.DEMO_TEST_DEPS;
const MIGRATION = 'supabase/migrations/20261206121000_track_record_card.sql';
const MONEY = /balance|equity|profit|pnl|usd|amount|payout/i;

async function setup() {
  const x = await v2db();
  await x.db.exec(`alter table auth.users add column raw_user_meta_data jsonb;
    update auth.users set raw_user_meta_data='{"full_name":"Priya Anand Rao"}' where id='${uid}';
    create table account_deletion_requests(user_id uuid,status text);`);
  await x.db.exec(read(MIGRATION));
  const as = (user) => x.db.exec(`create or replace function auth.uid() returns uuid language sql as 'select ${user ? `''${user}''::uuid` : 'null::uuid'}'`);
  const mine = async (action = 'view', name = false) => (await x.db.query('select public.my_track_record($1,$2) r', [action, name])).rows[0].r;
  const shared = async (token) => (await x.db.query('select public.public_track_record($1) r', [token])).rows[0].r;
  const cache = (id, result) => x.db.query(`insert into infinity_v2_progress_cache(account_id,result,dirty,updated_at) values($1,$2,false,now())
    on conflict(account_id) do update set result=excluded.result`, [id, JSON.stringify(result)]);
  return { ...x, as, mine, shared, cache };
}

test('migration shape: nothing about money is returned, no schedule, only the two functions are reachable', () => {
  const sql = read(MIGRATION);
  const out = sql.slice(sql.indexOf('return jsonb_build_object(\n    \'name\''), sql.indexOf('end $$;'));
  assert.ok(out.length > 100);
  assert.ok(!MONEY.test(out), out.match(MONEY)?.[0]);
  assert.ok(!sql.includes('cron.'));
  assert.ok(sql.includes('revoke all on function public.track_record_card(uuid, boolean) from public, anon, authenticated'));
  assert.ok(sql.includes('revoke all on public.track_record_shares from public, anon, authenticated'));
});

test('preview shares nothing; sharing makes one link; stopping kills it', { skip }, async () => {
  const { db, account, as, mine, shared, cache } = await setup();
  try {
    const a = await account({ version: 'infinity_v2' });
    await cache(a.id, { n: 14, run_n: 14, run_score: 1.2345, counted_profit: 999 });
    await assert.rejects(mine(), /not signed in/);
    await as(uid);
    const preview = await mine();
    assert.equal(preview.token, null); assert.equal(preview.card.counted_trades, 14); assert.equal(preview.card.score, 1.23); assert.equal(preview.card.name, null);
    const s = await mine('share', false);
    assert.match(s.token, /^[0-9a-f]{24}$/);
    const card = await shared(s.token);
    assert.deepEqual(Object.keys(card).sort(), ['as_of', 'counted_trades', 'days_traded', 'name', 'rules', 'run_started', 'score', 'score_state', 'stage', 'status']);
    assert.equal(card.name, null, 'no name unless chosen'); assert.equal(card.status, 'active'); assert.equal(card.stage, 1);
    const named = await mine('share', true);
    assert.equal(named.token, s.token, 'same link'); assert.equal((await shared(s.token)).name, 'Priya R.');
    await db.exec(`update auth.users set raw_user_meta_data='{"full_name":"visit www.spam.com"}'`);
    assert.equal((await shared(s.token)).name, null);
    assert.equal((await mine('stop')).token, null);
    assert.equal(await shared(s.token), null);
    assert.notEqual((await mine('share')).token, s.token, 'a new link, the old one stays dead');
    for (const bad of [null, '', 'x', "' or 1=1 --", 'a'.repeat(24)]) assert.equal(await shared(bad), null);
  } finally { await db.close(); }
});

test('the score is hidden until it means something, and Stage 1 on the new rules says it starts later', { skip }, async () => {
  const { db, account, as, mine, cache } = await setup();
  try {
    await as(uid);
    await assert.rejects(mine('share'), /NOTHING_TO_SHARE/);
    const v2 = await account({ version: 'infinity_v2', created: new Date(Date.now() - 75 * 86400000).toISOString() });
    await cache(v2.id, { run_n: 4, run_score: 3.9 });
    let c = (await mine()).card;
    assert.equal(c.score, null); assert.equal(c.score_state, 'building'); assert.equal(c.counted_trades, 4);
    await db.query("update trading_accounts set status='breached' where id=$1", [v2.id]);
    assert.equal((await mine()).card.status, 'ended');
    const v3 = await account({ version: 'infinity_v3' });
    await cache(v3.id, { n: 12, lifetime_n: 0, score: null });
    c = (await mine()).card;
    assert.equal(c.rules, 'infinity_v3', 'the link follows the newest run'); assert.equal(c.score_state, 'from_stage_2'); assert.equal(c.counted_trades, 12); assert.equal(c.status, 'active');
  } finally { await db.close(); }
});

test('a held or erased account shows nothing, and the view writes nothing', { skip }, async () => {
  const { db, account, as, mine, shared, cache } = await setup();
  try {
    await as(uid);
    const a = await account({ version: 'infinity_v2' }); await cache(a.id, { run_n: 11, run_score: 2 });
    const { token } = await mine('share');
    assert.ok(await shared(token));
    await db.query('update trading_accounts set investigation_hold=true where id=$1', [a.id]);
    assert.equal(await shared(token), null);
    await db.query('update trading_accounts set investigation_hold=false where id=$1', [a.id]);
    await db.query("insert into account_deletion_requests values($1,'pending')", [uid]);
    assert.equal(await shared(token), null);
    const p = (await db.query("select provolatile from pg_proc where proname in ('public_track_record','track_record_card')")).rows;
    assert.deepEqual(p.map((r) => r.provolatile), ['s', 's']);
  } finally { await db.close(); }
});
