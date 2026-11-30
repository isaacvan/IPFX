// Self-service trading bot API keys (30 Nov 2026): database functions, engine, dashboard and public guide stay in step.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('keys: created by the trader, shown once, stored only as a hash, trade-only, revocable', () => {
  const sql = read('supabase/migrations/20261130230000_self_service_bot_keys.sql');
  assert.match(sql, /public\.fn_sha256\(plain\)/, 'only the hash is stored');
  assert.doesNotMatch(sql, /insert into public\.api_token_pending_reveal/, 'the plaintext is never stored');
  assert.match(sql, /array\['trade:own_account'\]/);
  assert.match(sql, /update public\.api_token set revoked_at = now\(\), rotated_at = now\(\), updated_at = now\(\)\s+where person_id = pid and revoked_at is null;/, 'a new key replaces the old one');
  for (const f of ['create', 'revoke', 'status']) {
    assert.ok(sql.includes(`revoke all on function public.fn_my_bot_key_${f}() from public, anon;`), f);
    assert.ok(sql.includes(`grant execute on function public.fn_my_bot_key_${f}() to authenticated;`), f);
  }
});

test('engine: bot keys reach trading actions only, and record when they were last used', () => {
  const e = read('supabase/functions/trading-engine/index.ts');
  assert.match(e, /\.select\("id, person_id, expires_at, revoked_at, last_used_at"\)/);
  assert.match(e, /Date\.parse\(tokenRow\.last_used_at\) < Date\.now\(\) - 60_000/);
  const allowed = e.match(/const BOT_ALLOWED_ACTIONS = new Set\(\[([\s\S]*?)\]\);/)[1].match(/"([a-z_]+)"/g).map((s) => s.slice(1, -1));
  assert.ok(!allowed.some((a) => /payout|kyc|restart|delete/.test(a)));
  const guide = read('api.html');
  for (const a of allowed) assert.match(guide, new RegExp(`<td><code>${a}</code></td>`), `guide documents ${a}`);
  assert.match(guide, /X-IPFX-Bot-Token/);
  assert.match(guide, /"account_mode": "demo"/);
});

test('dashboard and Markets point traders to the key and the guide; no promise that IPFX runs bots', () => {
  const d = read('dashboard.html');
  assert.match(d, /sb\.rpc\('fn_my_bot_key_create'\)/); assert.match(d, /sb\.rpc\('fn_my_bot_key_revoke'\)/); assert.match(d, /sb\.rpc\('fn_my_bot_key_status'\)/);
  assert.match(d, /id="botKeyCard"/); assert.match(d, /href="\/api\.html"/);
  const t = read('trading.html');
  assert.doesNotMatch(t, /it will execute live on your IPFX account/);
  assert.match(t, /href="\/api\.html"/);
  for (const s of [read('api.html'), d.slice(d.indexOf('botKeyCard') - 100, d.indexOf('botKeyCard') + 1500)]) assert.doesNotMatch(s, /\bE8\b/);
});
