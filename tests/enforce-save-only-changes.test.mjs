// 11 Dec 2026: the safety check rewrote every account on every pass, changed or not. It now writes only a real change; a page
// still gets a fresh balance and any status change, and a server pass with nothing to say makes no call at all.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import vm from 'node:vm'; import { stripTypeScriptTypes } from 'node:module';
const source = fs.readFileSync(new URL('../supabase/functions/trading-engine/index.ts', import.meta.url), 'utf8');
const code = stripTypeScriptTypes(source.slice(source.indexOf('async function enforce('), source.indexOf('async function usedMarginUsd(')));
const today = new Date().toISOString().slice(0, 10);

async function run({ acct: over = {}, background = false, row = {}, raced = false } = {}) {
  const acct = { id: 'a', user_id: 'u', challenge_type: 'traditional', phase: 'evaluation', status: 'active', venue: 'ipfx', balance: 10000, starting_balance: 10000,
    day_start_equity: 10000, day_start_date: today, max_drawdown_pct: 10, daily_loss_pct: 5, drawdown_mode: 'static', trailing_peak: 10000, total_paid_out: 0, profit_target_pct: 8, ...over };
  const writes = [], reads = [];
  const db = { rpc: async () => ({ data: null, error: null }), from(table) {
    let patch = null, filters = [];
    const q = { select: () => q, order: () => q, insert: () => q, eq: (k, v) => { filters.push([k, v]); return q; }, update: (p) => { patch = p; return q; },
      maybeSingle: async () => ({ data: { status: acct.status, balance: acct.balance, ...row } }),
      then: (ok) => { if (table === 'trading_accounts') (patch ? writes : reads).push(patch ?? filters);
        return Promise.resolve({ data: table === 'trading_accounts' ? (raced ? [] : [{ status: acct.status, breach_reason: null, balance: acct.balance, ...row }]) : [] }).then(ok); } };
    return q;
  } };
  const ctx = vm.createContext({ Date, Number, Object, String, Math, Promise, JSON, console, INSTRUMENTS: {}, usdPerQuote: async () => 1, warmQuotes: async () => {}, quoteStale: () => false,
    isTradableAccount: () => true, isDemoAccount: (a) => a.phase === 'demo', v2Family: () => false, rulesV2: () => false, futuresSessionEnforced: () => false,
    processPendingOrders: async (_d, _a, open) => open, round2: (n) => Math.round(n * 100) / 100 });
  vm.runInContext(code, ctx);
  return { result: await ctx.enforce(db, acct, background), acct, writes, reads };
}

test('nothing changed, page request: the row is read, not written, and the latest balance comes back', async () => {
  const r = await run({ row: { balance: 10250 } });
  assert.equal(r.writes.length, 0); assert.equal(r.reads.length, 1);
  assert.equal(r.acct.balance, 10250); assert.equal(r.result.equity, 10250);
});
test('nothing changed, server pass: no read and no write', async () => {
  const r = await run({ background: true });
  assert.equal(r.writes.length, 0); assert.equal(r.reads.length, 0); assert.equal(r.result.equity, 10000);
});
test('a status change made meanwhile is still noticed by a page request', async () => {
  const r = await run({ raced: true, row: { status: 'breached', breach_reason: 'daily_loss', balance: 9400 } });
  assert.equal(r.acct.status, 'breached'); assert.equal(r.acct.breach_reason, 'daily_loss'); assert.equal(r.result.equity, 9400);
});
test('a new day, or a moved peak, is written as before (server pass included)', async () => {
  for (const background of [false, true]) {
    const day = await run({ background, acct: { day_start_date: '2026-01-01' } });
    assert.equal(day.writes.length, 1); assert.equal(day.writes[0].day_start_date, today);
    const peak = await run({ background, acct: { drawdown_mode: 'trailing_balance', balance: 10500, day_start_equity: 10500 } });
    assert.equal(peak.writes.length, 1); assert.equal(peak.writes[0].trailing_peak, 10500);
  }
});
test('broker-demo accounts are always saved, because their balance comes from the broker', async () => {
  const r = await run({ acct: { venue: 'broker_demo', venue_equity: 10100 } });
  assert.equal(r.writes.length, 1); assert.equal(r.writes[0].balance, 10000);
});
