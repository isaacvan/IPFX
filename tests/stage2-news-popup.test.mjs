// The "Stage 2 just got simpler" pop-up (9 Dec 2026): IPFX Markets loads it for every active Infinity v3 Stage 1 or 2
// account, once per browser; the switched Stage 2 account (one-way hash, no id in the public code) gets its own wording.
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

test('who sees it and which wording', async () => {
  const js = read('assets/js/stage2-news.js');
  const target = js.match(/TARGETS = new Set\(\['([0-9a-f]{64})'\]\)/)[1];
  const id = 'test-account', h = crypto.createHash('sha256').update('ipfx-s2-switch:' + id).digest('hex');
  const ctx = { window: {}, document: { getElementById: () => null }, localStorage: { getItem: () => '1', setItem() {} },
    setInterval: () => 0, clearInterval() {}, crypto: globalThis.crypto, TextEncoder, console };
  vm.createContext(ctx); vm.runInContext(js.replace(target, h), ctx);
  const { kindFor } = ctx.window.IPFXStage2News;
  const base = { id: 'someone-else', challenge_type: 'infinity', rules_version: 'infinity_v3', stage: 1, status: 'active' };
  assert.equal(await kindFor(base), 'upcoming');
  assert.equal(await kindFor({ ...base, stage: 2 }), 'current');
  assert.equal(await kindFor({ ...base, stage: 2, id }), 'switched');
  for (const other of [{ stage: 3 }, { rules_version: 'infinity_v2' }, { status: 'breached' }, { challenge_type: 'traditional' }])
    assert.equal(await kindFor({ ...base, ...other }), null, JSON.stringify(other));
  assert.match(js, /upcoming: \{ title: 'Stage 2 just got simpler'/);
  assert.match(js, /Run started before 9 December 14:30 UTC and prefer the earlier \$5,000 Stage 2\?/);
});
