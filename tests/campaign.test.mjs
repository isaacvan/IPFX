// The inactivity email sent from the Oracle server: who it says what to, no double sends, and unsubscribes that stick.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compose, firstName, Store, sendBatch, createServer, makeSync, checkKeys } from '../hub/campaign.mjs';
import { signUnsubToken } from '../supabase/functions/_shared/email-suppression.mjs';

const SECRET = 'x'.repeat(40), NOW = Date.parse('2026-12-14T10:00:00Z');
const env = { CAMPAIGN_UNSUB_SECRET: SECRET };
const temp = (people, extra = {}) => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'mail-')));
  store.write('people.json', JSON.stringify({ at: new Date(NOW - 3_600_000).toISOString(), people, suppressed: [], ...extra }));
  return store;
};
const person = (email, o = {}) => ({ email, name: 'sam lee', traded: true, account: 'old', ...o });
const batch = (store, send, o = {}) => sendBatch({ store, env, count: 100, send, now: () => NOW, pause: async () => {}, ...o });

test('subject names inactivity; the button and next step match where the trader is', () => {
  assert.equal(compose(person('a@b.co'), '#').subject, "Sam, you're inactive: 3 months free");
  assert.equal(compose(person('a@b.co', { name: '' }), '#').subject, "You're inactive: 3 months free");
  const old = compose(person('a@b.co'), '#').text, fresh = compose(person('a@b.co', { traded: false, account: 'v3' }), '#').text;
  const none = compose(person('a@b.co', { traded: false, account: 'none' }), '#').text;
  assert.match(old, /Place my comeback trade: https:\/\/ipfxcapital\.com\/trading\.html/);
  assert.match(old, /Press Restart Challenge/);
  assert.match(fresh, /Place my first trade/);
  assert.doesNotMatch(fresh, /Restart Challenge|comeback/);
  assert.match(none, /Start my free challenge: https:\/\/ipfxcapital\.com\/start-challenge\.html\?type=infinity/);
  for (const t of [old, fresh, none]) {
    assert.match(t, /one challenge trade by 31 December and your first 3 months are free\. If you fail your challenge, the free months end[^]*Payouts come only after Stage 3/);
    assert.doesNotMatch(t, /whole year|waived for 2027/);
  }
});

test('only something that looks like a name is used', () => {
  assert.equal(firstName('PRIYA sharma'), 'Priya');
  assert.equal(firstName('McKenzie'), 'McKenzie');
  for (const bad of ['', 'a', 'x@y.com', '<script>', 'www.site.com', '12345']) assert.equal(firstName(bad), '');
});

test('nobody is sent twice, blocked addresses are skipped, and each has a one-click unsubscribe', async () => {
  const store = temp([person('a@b.co'), person('stop@b.co'), person('c@b.co')], { suppressed: ['stop@b.co'] });
  const out = [];
  const send = async (m) => { out.push(m); return { ok: true }; };
  assert.deepEqual(await batch(store, send, { count: 1 }), { sent: 1, failed: 0, left: 1 });
  assert.deepEqual(await batch(store, send), { sent: 1, failed: 0, left: 0 });
  assert.deepEqual(await batch(store, send), { sent: 0, failed: 0, left: 0 });
  assert.deepEqual(out.map((m) => m.to), ['a@b.co', 'c@b.co']);
  assert.match(out[0].headers['List-Unsubscribe'], /^<https:\/\/hub\.ipfxcapital\.com\/mail\/u\?t=/);
  assert.equal(out[0].headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
});

test('stops when the provider refuses, with an old list, or after the offer ends', async () => {
  const store = temp(Array.from({ length: 9 }, (_, i) => person(`p${i}@b.co`)));
  assert.equal((await batch(store, async () => ({ ok: false, error: 'no' }))).failed, 5);
  await assert.rejects(batch(store, async () => ({ ok: true }), { now: () => NOW + 3 * 86_400_000 }), /export it again/);
  await assert.rejects(batch(store, async () => ({ ok: true }), { now: () => Date.parse('2027-01-02') }), /offer has ended/);
});

test('opening the link changes nothing; pressing the button unsubscribes and tells the database once', async (t) => {
  const store = temp([person('a@b.co')]), told = [];
  const sync = makeSync({ store, rpc: async (name, a) => { told.push([name, a.p_emails]); } });
  const server = createServer({ store, secret: SECRET, sync });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/mail/u?t=${await signUnsubToken('a@b.co', SECRET)}`;
  assert.match(await (await fetch(url)).text(), /Stop news emails to <b>a@b\.co<\/b>/);
  assert.equal(store.load().left.length, 1);
  assert.equal((await fetch(url, { method: 'POST', body: 'List-Unsubscribe=One-Click' })).status, 200);
  await fetch(url, { method: 'POST' });
  await new Promise((r) => setTimeout(r, 30));
  await sync();
  assert.equal(store.load().left.length, 0);
  assert.deepEqual(told, [['hub_add_unsubscribes', ['a@b.co']]]);
  assert.equal((await fetch(url.slice(0, -4) + 'AAAA', { method: 'POST' })).status, 400);
});

test('everyone emailed is reported once, with the time, so billing can honour the waiver', async () => {
  const store = temp([person('a@b.co'), person('c@b.co')]), told = [];
  let fail = true;
  const sync = makeSync({ store, rpc: async (name, a) => { if (fail) throw new Error('down'); told.push([name, a.p_offers]); } });
  await batch(store, async () => ({ ok: true }));
  await assert.rejects(sync(), /down/);
  fail = false;
  assert.equal(await sync(), 2);
  assert.equal(await sync(), 0);
  const at = new Date(NOW).toISOString();
  assert.deepEqual(told, [['hub_add_fee_offers', [{ email: 'a@b.co', at }, { email: 'c@b.co', at }]]]);
});

test('the key check reads Amazon\'s answer and sends nothing', async () => {
  const keys = { AWS_REGION: 'eu-west-2', AWS_ACCESS_KEY_ID: 'AKIAEXAMPLEEXAMPLE00', AWS_SECRET_ACCESS_KEY: 'x'.repeat(40) };
  const answer = (status, type) => async (url, o) => {
    assert.equal(o.method, 'GET');
    return { ok: status === 200, status, headers: { get: () => type }, json: async () => ({ ProductionAccessEnabled: true, SendQuota: { Max24HourSend: 50000 } }) };
  };
  assert.match((await checkKeys(keys, answer(200, ''))).message, /daily limit 50000/);
  assert.equal((await checkKeys(keys, answer(403, 'AccessDeniedException'))).ok, true);
  assert.equal((await checkKeys(keys, answer(403, 'SignatureDoesNotMatch'))).ok, false);
});
