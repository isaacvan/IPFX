// The "Your Stage 2 just got simpler" pop-up (9 Dec 2026): IPFX Markets loads it, and it shows only for the one switched
// Stage 2 account (matched by a one-way hash, so no account id is in the public code), once per browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
const read = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('IPFX Markets loads the Stage 2 pop-up after the Infinity scripts', () => {
  const html = read('trading.html');
  assert.match(html, /infinity-v2-ui\.js\?v=[^"]+"><\/script>\n<script src="\/assets\/js\/stage2-news\.js\?v=[^"]+"><\/script>/);
});

test('the pop-up states the new Stage 2 rules simply and holds no account id', () => {
  const js = read('assets/js/stage2-news.js');
  for (const s of ['$100K', 'Make <b>$10,000</b>', '<b>$1,000 a day</b>', '<b>10 winning days</b>', '<b>3 best trades</b>', '<b>$2,000 a day</b>', '<b>$94,000</b>', '<b>Friday 20:45 UTC</b>', 'Got it'])
    assert.ok(js.includes(s), s);
  assert.doesNotMatch(js, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/, 'no raw account id');
  assert.doesNotMatch(js, /\bE8\b/);
});

test('due() is true only for the hashed account on an active v3 Stage 2', async () => {
  const js = read('assets/js/stage2-news.js');
  const target = js.match(/TARGETS = new Set\(\['([0-9a-f]{64})'\]\)/)[1];
  const ctx = { window: {}, document: { getElementById: () => null }, localStorage: { getItem: () => '1', setItem() {} },
    setInterval: () => 0, clearInterval() {}, crypto: globalThis.crypto, TextEncoder, console };
  vm.createContext(ctx); vm.runInContext(js, ctx);
  const { due } = ctx.window.IPFXStage2News;
  const base = { challenge_type: 'infinity', rules_version: 'infinity_v3', stage: 2, status: 'active' };
  // an id whose hash matches cannot be built from the hash; check the rule with a stand-in target instead
  const id = 'test-account';
  const h = crypto.createHash('sha256').update('ipfx-s2-switch:' + id).digest('hex');
  vm.runInContext(js.replace(target, h), ctx);
  const due2 = ctx.window.IPFXStage2News.due;
  assert.equal(await due2({ ...base, id }), true);
  assert.equal(await due2({ ...base, id, stage: 1 }), false);
  assert.equal(await due2({ ...base, id, rules_version: 'infinity_v2' }), false);
  assert.equal(await due2({ ...base, id, status: 'breached' }), false);
  assert.equal(await due2({ ...base, id: 'someone-else' }), false);
  assert.equal(await due({ ...base, id }), false, 'the real target is a different account');
});
