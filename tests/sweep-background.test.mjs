// The backup safety pass must not hold up the price feed (4 Dec 2026): the database sends its queued calls in batches and
// waits for every reply, so a 15 s pass delayed the next quote-pump start and pushed prices stopped for several seconds.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';

const engine = fs.readFileSync(new URL('../supabase/functions/trading-engine/index.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const block = engine.slice(engine.indexOf('if (body.action === "sweep") {'), engine.indexOf('// privileged client for writes'));
const code = stripTypeScriptTypes(`async function handle(body, req) {\n${block}\n}`);
const settle = () => new Promise((r) => setImmediate(r));

function harness({ hub = true, edge = true, lease = true, fullDue = true, enforceFails = false, accounts = null, demoDue = false, bulkFails = false, trades = null } = {}) {
  const calls = [], background = [], warnings = [], waiting = [];
  const db = {
    rpc: async (name) => {
      calls.push(name);
      if (name === 'claim_engine_sweep') return { data: lease, error: null };
      if (name === 'engine_sweep_full_due') return { data: fullDue, error: null };
      if (name === 'engine_sweep_demo_due') return { data: demoDue, error: null };
      if (name === 'fn_pass_candidates') return { data: [{ account_id: 'flat-at-target' }], error: null };
      return { data: null, error: null };
    },
    from(table) {
      let id = null;
      const q = {
        select: () => q, order: () => q, eq: (k, v) => { if (k === 'id') id = v; return q; },
        in: async (_k, ids) => (bulkFails ? { data: null, error: { code: 'X' } } : { data: (accounts ?? ids.map((x) => ({ id: x, status: 'active', phase: 'evaluation', challenge_type: 'infinity', access_revoked_at: null }))).filter((a) => ids.includes(a.id)), error: null }),
        range: async () => ({ data: table === 'trades' ? (trades ?? [{ account_id: 'a', symbol: 'EURUSD' }, { account_id: 'b', symbol: 'EURUSD' }]) : [], error: null }),
        maybeSingle: async () => ({ data: { id, status: 'active', access_revoked_at: null }, error: null }),
      };
      return q;
    },
  };
  const enforced = [];
  const context = vm.createContext({
    Date, Math, Set, Number, String, JSON, Promise,
    console: { warn: (...a) => warnings.push(a.join(' ')), error: (...a) => warnings.push(a.join(' ')) },
    Deno: { env: { get: (k) => (k === 'CRON_SECRET' ? 'cron' : 'x') } },
    Response: class { constructor(body) { this.body = JSON.parse(body); } },
    CORS: {}, FULL_SWEEP_WITH_HUB_S: 28, DEMO_SWEEP_WITH_HUB_S: 118, FXCM_SYMBOLS: { EURUSD: 'EURUSD' },
    err: (m, s) => ({ body: { ok: false, error: m }, status: s }),
    createClient: () => db,
    hubRiskCovering: async () => hub,
    evaluateAlerts: async () => { calls.push('alerts'); return 0; },
    isTradableAccount: () => true,
    // each account check hangs until the test releases it, like a slow pass in production
    enforce: (_db, acct) => new Promise((resolve, reject) => waiting.push(() => { enforced.push(acct.id); if (enforceFails) reject(new Error('boom')); else resolve(); })),
  });
  if (edge) context.EdgeRuntime = { waitUntil: (p) => background.push(p) };
  vm.runInContext(code, context);
  const req = { headers: { get: () => 'cron' } };
  const start = () => { const out = { done: false, body: null }; context.handle({ action: 'sweep' }, req).then((r) => { out.done = true; out.body = r.body; }); return out; };
  const finishPass = async () => { for (let i = 0; i < 50; i++) { await settle(); waiting.splice(0).forEach((f) => f()); } };
  return { calls, background, warnings, waiting, enforced, start, finishPass };
}

test('while the hub covers, the caller is answered at once and the full pass still runs to the end', async () => {
  const h = harness(); const r = h.start();
  await settle(); await settle();
  assert.equal(r.done, true, 'reply sent while account checks are still running');
  assert.deepEqual(r.body, { ok: true, sweeping: 'background' });
  assert.equal(h.background.length, 1);
  assert.equal(h.calls.includes('release_engine_sweep'), false, 'the lease is held until the pass ends');
  await h.finishPass(); await h.background[0];
  assert.deepEqual([...h.enforced].sort(), ['a', 'b', 'flat-at-target']);
  assert.equal(h.calls.at(-1), 'release_engine_sweep');
  assert.equal(h.warnings.length, 0);
});

test('without a healthy hub the caller waits for the whole pass, as before', async () => {
  const h = harness({ hub: false }); const r = h.start();
  await settle(); await settle();
  assert.equal(r.done, false);
  assert.equal(h.background.length, 0);
  await h.finishPass();
  assert.equal(r.done, true);
  assert.equal(r.body.checked, 3); assert.equal(r.body.mode, 'no_hub'); assert.equal(h.calls.at(-1), 'release_engine_sweep');
});

test('where background work is not available the pass is awaited', async () => {
  const h = harness({ edge: false }); const r = h.start();
  await settle(); await settle();
  assert.equal(r.done, false);
  await h.finishPass();
  assert.equal(r.body.checked, 3); assert.equal(r.body.mode, 'hub_full');
});

test('the 10 s light pass still checks accounts at their target and leaves the rest for the 30 s pass', async () => {
  const h = harness({ fullDue: false }); h.start();
  await h.finishPass(); await h.background[0];
  assert.deepEqual(h.enforced, ['flat-at-target']);
  assert.ok(h.calls.includes('alerts'));
});

test('a pass already running is still skipped, and nothing is left in the background', async () => {
  const h = harness({ lease: false }); const r = h.start();
  await settle(); await settle();
  assert.deepEqual(r.body, { ok: true, skipped: 'previous sweep still running' });
  assert.equal(h.background.length, 0);
});

test('problems in a background pass are logged and the lease is still released', async () => {
  const h = harness({ enforceFails: true }); h.start();
  await h.finishPass(); await h.background[0];
  assert.equal(h.calls.at(-1), 'release_engine_sweep');
  assert.match(h.warnings.join('\n'), /ACCOUNT_ENFORCE_FAILED/);
});

// 11 Dec 2026: while Oracle covers, practice accounts are checked every 2 minutes and suspended ones not at all.
const MIX = [{ id: 'real', status: 'active', phase: 'evaluation', challenge_type: 'infinity', access_revoked_at: null },
  { id: 'failed', status: 'breached', phase: 'evaluation', challenge_type: 'infinity', access_revoked_at: '2026-12-01' },
  { id: 'suspended', status: 'active', phase: 'evaluation', challenge_type: 'traditional', access_revoked_at: '2026-12-01' },
  { id: 'demo1', status: 'demo', phase: 'demo', challenge_type: 'demo', access_revoked_at: null },
  { id: 'demo2', status: 'demo', phase: 'demo', challenge_type: 'demo', access_revoked_at: null }];
const OPEN = MIX.map((a) => ({ account_id: a.id, symbol: a.id === 'demo2' ? 'CL' : 'EURUSD' }));
const run = async (opts) => { const h = harness({ accounts: MIX, trades: OPEN, ...opts }); h.start(); await h.finishPass(); await h.background[0]; return [...h.enforced].sort(); };

test('between practice turns, only real accounts and markets Oracle has no price for are checked', async () => {
  assert.deepEqual(await run({}), ['demo2', 'failed', 'flat-at-target', 'real']);
});
test('on a practice turn everyone but suspended accounts is checked', async () => {
  assert.deepEqual(await run({ demoDue: true }), ['demo1', 'demo2', 'failed', 'flat-at-target', 'real']);
});
test('if the lookup fails, everyone is checked', async () => {
  assert.deepEqual(await run({ bulkFails: true }), ['demo1', 'demo2', 'failed', 'flat-at-target', 'real', 'suspended']);
});
test('without Oracle, everyone is checked every time', async () => {
  const h = harness({ accounts: MIX, trades: OPEN, hub: false }); h.start(); await h.finishPass();
  assert.equal(h.calls.includes('engine_sweep_demo_due'), false);
  assert.deepEqual([...h.enforced].sort(), ['demo1', 'demo2', 'failed', 'flat-at-target', 'real', 'suspended']);
});
