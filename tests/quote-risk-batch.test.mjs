// The cheaper per-price loss check (11 Dec 2026) must reach exactly the same decisions as the one it replaces, for any mix of
// accounts and prices: same breaches, same reasons and amounts, same day starts and drawdown peaks, same health record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { v2db, definition, sqlFile } from './helpers/infinity-v2-db.mjs';

const OLD = definition('20261201200000_risk_breach_shadow_test', 'fn_infinity_on_persisted_quotes');
const NEW = sqlFile('20261211090000_quote_risk_batch_check').replace(/^begin;$/m, '').replace(/^commit;$/m, '');
const SYMS = { EURUSD: [1.1, 100000, 'USD'], XAUUSD: [2000, 100, 'USD'], GBPJPY: [190, 100000, 'JPY'], USDJPY: [150, 100000, 'JPY'],
  GBPUSD: [1.27, 100000, 'USD'], EURGBP: [0.85, 100000, 'GBP'], EURCAD: [1.48, 100000, 'CAD'], USDCAD: [1.36, 100000, 'CAD'] };

function rng(seed) { let s = seed >>> 0; return () => ((s = Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9 >>> 0) / 4294967296); }

async function base() {
  const { db, account } = await v2db();
  const seeds = [];
  for (const version of ['infinity_v1', 'infinity_v2', 'infinity_v3']) {
    const a = await account({ version });
    // one account per trader is enforced, so hand each one to a different (made-up) trader
    await db.exec(`set session_replication_role=replica;update trading_accounts set user_id=gen_random_uuid(),rules_version='${version}' where id='${a.id}';set session_replication_role=origin`);
    seeds.push({ ...a, rules_version: version });
  }
  for (const [s, [, size, cur]] of Object.entries(SYMS)) await db.query('insert into symbol_specs(symbol,contract_size,quote_currency,asset_class) values($1,$2,$3,$4) on conflict do nothing', [s, size, cur, 'forex']);
  return { db, seeds };
}
const INSTALL_TRIGGERS = `create trigger infinity_quote_risk_insert after insert on live_quotes referencing new table as changed_quotes for each statement execute function fn_infinity_on_persisted_quotes();
 create trigger infinity_quote_risk_update after update on live_quotes referencing new table as changed_quotes for each statement execute function fn_infinity_on_persisted_quotes();`;

async function populate(db, seeds, r, n) {
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  await db.exec('set session_replication_role=replica');
  await db.query("delete from trades"); 
  const cols = (await db.query("select string_agg(quote_ident(column_name),',') c from information_schema.columns where table_name='trading_accounts' and table_schema='public' and column_name<>'id'")).rows[0].c;
  for (let i = 0; i < n; i++) {
    const seed = pick(seeds), id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    await db.query(`insert into trading_accounts(id,${cols}) select $1,${cols} from trading_accounts where id=$2`, [id, seed.id]);
    const start = pick([1000, 5000, 100000]), bal = Math.round(start * (0.955 + r() * 0.1) * 100) / 100;
    const mode = pick(['static', 'static', 'trailing_balance', 'trailing_intraday', 'trailing_eod', 'trailing_balance_lock', null]);
    const peak = r() < 0.1 ? null : Math.round(Math.max(start, bal) * (1 + (r() < 0.5 ? 0 : r() * 0.02)) * 100) / 100;
    await db.query(`update trading_accounts set starting_balance=$2,balance=$3,day_start_equity=$4,day_start_date=(clock_timestamp() at time zone 'UTC')::date-$5::int,
      drawdown_mode=$6,trailing_peak=$7,max_drawdown_pct=$8,daily_loss_pct=$9,total_paid_out=$10,status=$11,phase=$12,venue=$13,access_revoked_at=$14 where id=$1`,
    [id, start, bal, r() < 0.04 ? null : Math.round(bal * (1 + (r() - 0.5) * 0.02) * 100) / 100, r() < 0.1 ? 1 : 0, mode, peak, r() < 0.04 ? null : pick([4, 5, 6]), r() < 0.04 ? 0 : pick([2, 2.5, 3]),
      r() < 0.1 ? Math.round(start * 0.01) : 0, r() < 0.05 ? 'breached' : 'active', r() < 0.04 ? 'demo' : 'evaluation', r() < 0.04 ? 'broker_demo' : 'ipfx', r() < 0.04 ? new Date().toISOString() : null]);
    const count = Math.floor(r() * 4);
    for (let k = 0; k < count; k++) {
      const sym = pick(Object.keys(SYMS)), [px, size, cur] = SYMS[sym], usd = cur === 'USD' ? 1 : cur === 'JPY' ? 1 / 150 : cur === 'GBP' ? 1.27 : 1 / 1.36;
      // sized so a 1% market move is worth between 0.2% and 3% of the account
      const vol = Math.max(0.0001, start * (0.002 + r() * 0.028) / (px * 0.01 * size * usd));
      await db.query(`insert into trades(id,account_id,user_id,symbol,side,volume,open_price,status) values(gen_random_uuid(),$1,$2,$3,$4,$5,$6,'open')`,
        [id, seed.user_id, sym, pick(['buy', 'sell']), vol.toFixed(4), (px * (1 + (r() - 0.5) * 0.004)).toFixed(5)]);
    }
  }
  if (r() < 0.8) {
    await db.exec('insert into e8_monitor_profiles values(1,true) on conflict do nothing');
    for (const s of Object.keys(SYMS)) if (r() < 0.7) await db.query(`insert into e8_reference_quotes(id,account_id,symbol,bid,ask,received_at,requested_at) values($1,1,$2,$3,$4,clock_timestamp(),clock_timestamp())`,
      [Math.floor(r() * 1e9), s, SYMS[s][0], SYMS[s][0] * (1 + 0.0002 * r())]);
  }
  await db.exec('set session_replication_role=origin');
}
function priceSteps(r) {
  const steps = [], cur = Object.fromEntries(Object.entries(SYMS).map(([s, [p]]) => [s, p]));
  for (let i = 0; i < 14; i++) {
    const rows = [];
    for (const s of Object.keys(SYMS)) if (i === 0 || r() < 0.45) {
      cur[s] *= 1 + (r() - 0.5) * 0.02;
      const w = cur[s] * 0.00005, crossed = r() < 0.03, age = r() < 0.04 ? 120 : 0;
      rows.push([s, crossed ? cur[s] + w : cur[s] - w, crossed ? cur[s] - w : cur[s] + w, cur[s], age]);
    }
    if (rows.length) steps.push(rows);
  }
  return steps;
}
async function play(db, steps) {
  const beats = [];
  for (const rows of steps) {
    const vals = rows.map(([s, b, a, m, age]) => `('${s}',${m.toFixed(6)},${b.toFixed(6)},${a.toFixed(6)},clock_timestamp()-interval '${age} seconds')`).join(',');
    await db.exec(`insert into live_quotes(symbol,mid,bid,ask,received_at) values${vals} on conflict(symbol) do update set mid=excluded.mid,bid=excluded.bid,ask=excluded.ask,received_at=excluded.received_at`);
    const d = (await db.query("select ok,detail from ab_heartbeats where worker='infinity-quote-risk'")).rows[0];
    if (d) { const { full, ...detail } = d.detail; beats.push({ ok: d.ok, ...detail }); }
  }
  const accounts = (await db.query(`select id,status,breach_reason,breach_equity,breach_floor,day_start_equity,day_start_date::text,trailing_peak,trailing_peak_date::text,balance,access_revoked_reason,access_revoked_at is null open from trading_accounts order by id`)).rows;
  const events = (await db.query('select account_id,reason,trigger_equity,breach_floor from account_breach_events order by account_id')).rows;
  return { beats, accounts, events };
}

test('old and new checks make identical decisions across random accounts and prices', { timeout: 240000 }, async (t) => {
  const { db, seeds } = await base();
  let breaches = 0;
  try {
    for (let round = 1; round <= 12; round++) {
      const r = rng(round * 7919), out = {};
      await db.exec('begin');
      await populate(db, seeds, r, 60);
      await db.exec('delete from live_quotes');
      await db.exec(`alter table live_quotes add column if not exists feed_ts timestamptz`);
      const steps = priceSteps(r);
      for (const [name, sql] of [['old', OLD], ['new', NEW]]) {
        await db.exec('savepoint s'); await db.exec(sql); await db.exec(INSTALL_TRIGGERS);
        out[name] = await play(db, steps);
        await db.exec('rollback to savepoint s');
      }
      await db.exec('rollback');
      assert.deepEqual(out.new, out.old, 'round ' + round);
      breaches += out.old.events.length;
    }
    t.diagnostic(`${breaches} breaches, all identical`);
    assert.ok(breaches > 40, 'the test must actually exercise breaches, got ' + breaches);
  } finally { await db.close(); }
});

test('the combined valuation equals the single-account valuation for every account', { timeout: 120000 }, async () => {
  const { db, seeds } = await base();
  try {
    const r = rng(4242);
    await populate(db, seeds, r, 80); await db.exec('delete from live_quotes');
    await db.exec(NEW); await play(db, priceSteps(r));
    const rows = (await db.query('select a.id, fn_infinity_quote_equity(a.id) one, e.equity many from trading_accounts a left join fn_infinity_quote_equities((select array_agg(id) from trading_accounts)) e on e.account_id=a.id')).rows;
    assert.ok(rows.length > 80);
    for (const x of rows) assert.equal(x.many, x.one, x.id);
  } finally { await db.close(); }
});

test('a healthy account is not locked or fully checked; one near its limit is', async () => {
  const { db, seeds } = await base();
  try {
    await db.exec(NEW); await db.exec(INSTALL_TRIGGERS);
    const a = seeds[2];
    await db.exec(`set session_replication_role=replica;update trading_accounts set trailing_peak=starting_balance where id='${a.id}';
      insert into trades(account_id,user_id,symbol,side,volume,open_price) values('${a.id}','${a.user_id}','XAUUSD','buy',0.01,2000);set session_replication_role=origin;`);
    const price = async (m) => { await db.exec(`update live_quotes set mid=${m},bid=${m}-.1,ask=${m}+.1,received_at=clock_timestamp() where symbol='XAUUSD'`); return (await db.query("select detail from ab_heartbeats where worker='infinity-quote-risk'")).rows[0].detail; };
    let d = await price(2000); assert.equal(d.checked, 1); assert.equal(d.full, 0);
    const { starting_balance: s, daily_loss_pct: p } = (await db.query('select starting_balance::float,daily_loss_pct::float from trading_accounts where id=$1', [a.id])).rows[0];
    const limit = s * p / 100;
    d = await price(2000 - limit * 0.97); assert.equal(d.full, 1, 'near the limit'); assert.equal((await db.query('select status from trading_accounts where id=$1', [a.id])).rows[0].status, 'active');
    await price(2000 - limit - 0.5); assert.equal((await db.query('select breach_reason from trading_accounts where id=$1', [a.id])).rows[0].breach_reason, 'daily_loss');
  } finally { await db.close(); }
});

test('if the combined query fails, every account still gets the full check', async () => {
  const { db, seeds } = await base();
  try {
    await db.exec(NEW); await db.exec(INSTALL_TRIGGERS);
    const a = seeds[2];
    await db.exec(`set session_replication_role=replica;insert into trades(account_id,user_id,symbol,side,volume,open_price) values('${a.id}','${a.user_id}','XAUUSD','buy',0.5,2000);set session_replication_role=origin;
      create or replace function fn_infinity_quote_equities(p_accounts uuid[]) returns table(account_id uuid,equity numeric) language plpgsql as $$begin raise exception 'injected';end$$;`);
    await db.exec(`update live_quotes set mid=1000,bid=999.9,ask=1000.1,received_at=clock_timestamp() where symbol='XAUUSD'`);
    assert.equal((await db.query('select status from trading_accounts where id=$1', [a.id])).rows[0].status, 'breached');
  } finally { await db.close(); }
});

test('public roles cannot call the new valuation', async () => {
  const { db } = await base();
  try { await db.exec(NEW); await db.exec('set role authenticated'); await assert.rejects(db.query("select * from fn_infinity_quote_equities('{}')"), /permission/); } finally { await db.close(); }
});
