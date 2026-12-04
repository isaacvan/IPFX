// 4 Dec 2026: Reject did not stop accounts (a column that does not exist), and a review screen for identity checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const between = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
const admin = read('supabase/functions/admin-console/index.ts');
const ui = read('assets/js/ws-queues.js');

// The live trading_accounts columns these actions touch. Filtering on anything else is an error, as it is in the database.
const COLUMNS = new Set(['id', 'user_id', 'status', 'phase', 'access_revoked_at', 'access_revoked_reason', 'updated_at']);
function fakeDb({ accounts, failAccounts = false }) {
  const log = [];
  const from = (table) => {
    const filters = []; let patch = null, bad = failAccounts && table === 'trading_accounts';
    const q = {
      update(p) { patch = p; return q; },
      upsert(row) { log.push(['upsert', table, row.status]); return Promise.resolve({ error: null }); },
      eq(c, v) { if (!COLUMNS.has(c)) bad = true; filters.push((r) => r[c] === v); return q; },
      is(c, v) { if (!COLUMNS.has(c)) bad = true; filters.push((r) => r[c] === v); return q; },
      select() {
        if (bad) return Promise.resolve({ data: null, error: { message: 'column does not exist' } });
        const rows = accounts.filter((r) => filters.every((f) => f(r)));
        rows.forEach((r) => Object.assign(r, patch));
        return Promise.resolve({ data: rows.map((r) => ({ id: r.id })), error: null });
      },
    };
    return q;
  };
  return { from, log };
}
async function setStatus(status, db) {
  const code = stripTypeScriptTypes('async function run(body){' + between(admin, '  if (action === "set_kyc_status") {', '  if (action === "advance_stage")') + '}');
  const emails = [];
  const c = vm.createContext({
    action: 'set_kyc_status', db, user: { id: 'owner' }, IDENTITY_STOP_REASON: 'identity_check_rejected',
    logAdmin: async () => {}, sendLifecycleEmail: async (_d, key) => emails.push(key),
    err: (error, code2 = 400) => ({ ok: false, error, status: code2 }), json: (j) => j,
  });
  vm.runInContext(code, c);
  return { out: await c.run({ user_id: 't', status, note: 'blurry' }), emails };
}
const account = (over) => ({ id: 'a1', user_id: 't', status: 'active', phase: 'evaluation', access_revoked_at: null, access_revoked_reason: null, ...over });

test('rejecting stops the active account only; verifying gives back exactly that one', async () => {
  const accounts = [account(), account({ id: 'demo', status: 'demo', phase: 'demo' }), account({ id: 'old', status: 'breached' }), account({ id: 'x', user_id: 'someone-else' })];
  const no = await setStatus('rejected', fakeDb({ accounts }));
  assert.equal(no.out.accounts_stopped, 1);
  assert.deepEqual(accounts.filter((a) => a.access_revoked_at).map((a) => a.id), ['a1']);
  assert.deepEqual(no.emails, ['kyc_rejected']);
  const yes = await setStatus('verified', fakeDb({ accounts }));
  assert.equal(yes.out.accounts_restored, 1);
  assert.equal(accounts.filter((a) => a.access_revoked_at).length, 0);
  assert.deepEqual(yes.emails, ['kyc_approved']);
});

test('if the account cannot be changed, the check is not decided and nobody is emailed', async () => {
  for (const status of ['rejected', 'verified']) {
    const db = fakeDb({ accounts: [account()], failAccounts: true });
    const r = await setStatus(status, db);
    assert.equal(r.out.ok, false);
    assert.deepEqual(db.log, [], 'identity status untouched');
    assert.deepEqual(r.emails, []);
  }
});

test('the queue says so rather than silently dropping the "already trading" marks', () => {
  const queue = between(admin, 'if (action === "kyc_queue")', 'if (action === "chatbot_overview")');
  assert.match(queue, /if \(liveError\) return err\(/);
  assert.doesNotMatch(queue, /is_demo/);
});

test('review screen: Verify stays off until the typed details and the front of an ID are on screen', () => {
  const c = vm.createContext({});
  vm.runInContext(between(ui, '  const DOC_ORDER', '  let rv = null;') + 'globalThis.api={latestDocs,docKind,ageFrom,canVerify};', c);
  const { latestDocs, docKind, ageFrom, canVerify } = c.api;
  const d = (type, state) => ({ type, state });
  assert.equal(canVerify({ details: null, docs: [d('id_front', 'shown')] }), false);
  assert.equal(canVerify({ details: {}, docs: [d('proof_of_address', 'shown')] }), false, 'no ID');
  assert.equal(canVerify({ details: {}, docs: [d('id_front', 'file')] }), false, 'a file that was never opened');
  assert.equal(canVerify({ details: {}, docs: [d('id_front', 'error')] }), false);
  assert.equal(canVerify({ details: {}, docs: [d('id_front', 'shown'), d('id_back', 'loading')] }), false);
  assert.equal(canVerify({ details: {}, docs: [d('id_front', 'shown'), d('proof_of_address', 'shown')] }), true);
  assert.equal(canVerify({ details: {}, docs: [d('passport', 'shown')] }), true);
  assert.deepEqual(Array.from(latestDocs([{ doc_type: 'proof_of_address', id: 'p' }, { doc_type: 'id_front', id: 'new' }, { doc_type: 'id_front', id: 'older' }]), (x) => x.id), ['new', 'p']);
  assert.equal(docKind('https://x/y/front.JPG?token=a.pdf'), 'image');
  assert.equal(docKind('https://x/y/bill.pdf?token=1'), 'pdf');
  assert.equal(docKind('https://x/y/photo.heic?token=1'), 'file');
  assert.equal(ageFrom('2008-12-05', new Date('2026-12-04T12:00:00Z')), 17);
  assert.equal(ageFrom('2008-12-04', new Date('2026-12-04T12:00:00Z')), 18);
});

test('the identity list is not rebuilt every 15 seconds, and never behind the review screen', () => {
  assert.match(ui, /auto === true && tab === 'kyc' && data\.kyc && Date\.now\(\) - kycAt < 300000/);
  assert.match(ui, /!document\.querySelector\('\.os-scrim, \.kyc-rv'\)\) load\(true\)/);
});
