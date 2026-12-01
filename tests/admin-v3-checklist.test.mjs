// Admin "Stage requirements" for Infinity v3 runs (1 Dec 2026): built only from infinity_v3_progress, never from the
// older v1 checklist (best day 35%, "max $0.00 a day counts"), so it always matches the real pass check.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const src = fs.readFileSync(new URL('../supabase/functions/admin-console/index.ts', import.meta.url), 'utf8');
test('v3 runs use the database progress check, before any older checklist', () => {
  const v3 = src.indexOf('if (a.rules_version === "infinity_v3") {'), v2 = src.indexOf('if(a.rules_version === "infinity_v2") {'), old = src.indexOf('Profit they really must reach');
  assert.ok(v3 > 0 && v3 < v2 && v2 < old);
  const block = src.slice(v3, v2);
  assert.match(block, /db\.rpc\("infinity_v2_progress", \{ p_account: a\.id \}\)/);
  assert.match(block, /ready: p\.eligible === true/);
  assert.match(block, /a day counts\)/);
  assert.match(block, /winning days/);
  for (const code of ['PROFIT_TARGET', 'TRADING_DAYS', 'NOT_FLAT', 'INTEGRITY_REVIEW', 'IDENTITY_VERIFICATION']) assert.ok(block.includes('ok("' + code + '")'), code);
});
