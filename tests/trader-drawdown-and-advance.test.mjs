// Team Traders page: intra-trade drawdown check, and the owner-only "Move to next stage" override.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
const fn = fs.readFileSync(new URL('../supabase/functions/admin-console/index.ts', import.meta.url), 'utf8');
const ui = fs.readFileSync(new URL('../assets/js/ws-traders.js', import.meta.url), 'utf8');
const sql = fs.readFileSync(new URL('../supabase/migrations/20261028120000_owner_advance_infinity_stage.sql', import.meta.url), 'utf8');
test('advance_stage is owner-only, needs MFA, writes the audit row first and calls the service-role function', () => {
  assert.match(fn, /"gap_resolve", "advance_stage", "infinity_v2_review"\]\);/);
  assert.match(fn, /"close_account", "set_mirror", "advance_stage", "infinity_v2_review"\]\);/);
  const a = fn.slice(fn.indexOf('if (action === "advance_stage")'), fn.indexOf('if (action === "set_investigation_hold")'));
  assert.ok(a.indexOf('logAdminStrict("advance_stage"') > 0 && a.indexOf('logAdminStrict') < a.indexOf('fn_owner_advance_infinity_stage'));
  assert.match(sql, /revoke all on function public\.fn_owner_advance_infinity_stage\(uuid, uuid\) from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.fn_owner_advance_infinity_stage\(uuid, uuid\) to service_role;/);
});
test('the override still refuses open trades, frozen accounts and non-eligible accounts, but skips the progression boxes', () => {
  for (const k of ["'OPEN_POSITIONS'", "'ACCOUNT_FROZEN'", "'PARENT_NOT_ELIGIBLE'", "'NEXT_PRESET_UNAVAILABLE'"]) assert.ok(sql.includes(k), k);
  assert.doesNotMatch(sql, /qualification_progress_v2|TARGET_INCOMPLETE|account_progress/);
});
test('the drawdown check reports yes/no, the margin and coverage, and reads only recorded lows', () => {
  const body = fn.slice(fn.indexOf('function drawdownCheck('), fn.indexOf('// The same boxes the trader sees'));
  for (const k of ['verdict(worstDaily.margin <= 0)', 'verdict(worstOverall.margin <= 0)', 'trades_not_checked', 'trades_partly_checked', 'closest_margin', 'floating_loss_in_that_trade']) assert.ok(body.includes(k), k);
  assert.match(fn, /drawdown_check: drawdownCheck\(a, ts, lowsByTrade, /);
  assert.match(fn, /from\("ipfx_trade_lows"\)\.select\("trade_id,low_per_lot_usd,low_at,open_price,scanned_until,incomplete"\)/);
});

// Run the real function and the real panel code, not just look at their text.
const check = new Function(stripTypeScriptTypes(fn.slice(fn.indexOf('type TradeLow ='), fn.indexOf('// The same boxes the trader sees'))) + 'return drawdownCheck;')();
const panel = new Function('head', 'cap', 'usd', 'esc', ui.slice(ui.indexOf('function drawdownSection('), ui.indexOf('function readinessSection(')) + 'return drawdownSection;')(
  (t) => t, (t) => `[${t}]`, (v) => '$' + v, String);
const acct = { starting_balance: 100000, max_drawdown_pct: 10, daily_loss_pct: 5, drawdown_mode: 'static' };
const trade = (id, extra = {}) => ({ id, status: 'closed', open_price: 1.1, volume: 1, pnl: 0, opened_at: '2026-10-10T10:00:00Z', closed_at: '2026-10-10T11:00:00Z', ...extra });
const low = (value, extra = {}) => ({ low: value, at: '2026-10-10T10:30:00Z', openPrice: 1.1, scannedUntil: '2026-10-10T11:00:00Z', incomplete: false, ...extra });
const run = (trades, lows, truncated) => { const d = check(acct, trades, new Map(Object.entries(lows)), truncated); return { d, html: panel(d, '') }; };
const answers = (html) => html.match(/\[(No|Unknown|Yes, hit)\]/g) ?? [];

test('"No" needs every trade recorded for its whole life', () => {
  const { d, html } = run([trade('a'), trade('b')], { a: low(-100), b: low(-200) });
  assert.deepEqual([d.daily.hit, d.overall.hit, d.trades_checked], [false, false, 2]);
  assert.deepEqual(answers(html), ['[No]', '[No]']);
});
test('a trade with no record, a part record, a changed entry price or a stale open scan reads Unknown, never No', () => {
  const cases = {
    missing: {}, cutShort: { b: low(-200, { scannedUntil: '2026-10-10T10:40:00Z' }) }, flagged: { b: low(-200, { incomplete: true }) },
    otherEntry: { b: low(-200, { openPrice: 1.2 }) },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const { d, html } = run([trade('a'), trade('b')], { a: low(-100), ...extra });
    assert.deepEqual([d.daily.hit, d.overall.hit], [null, null], name);
    assert.deepEqual(answers(html), ['[Unknown]', '[Unknown]'], name);
  }
  const open = run([trade('a', { status: 'open', closed_at: null })], { a: low(-100) });
  assert.deepEqual([open.d.trades_partly_checked, open.d.daily.hit], [1, null]);
  assert.deepEqual(answers(run([trade('a')], { a: low(-100) }, true).html), ['[Unknown]', '[Unknown]']);
});
test('no records at all reads Unknown; a recorded price that reached the floor still reads hit despite gaps', () => {
  const none = run([trade('a')], {});
  assert.deepEqual([none.d.daily, none.d.overall, none.d.trades_not_checked], [null, null, 1]);
  assert.deepEqual(answers(none.html), ['[Unknown]', '[Unknown]']);
  const hit = run([trade('a'), trade('b')], { a: low(-6000, { incomplete: true }) });
  assert.deepEqual([hit.d.daily.hit, hit.d.overall.hit], [true, null]);
  assert.deepEqual(answers(hit.html), ['[Yes, hit]', '[Unknown]']);
});
test('the panel alone never turns an older server answer with gaps into No', () => {
  const old = { trades_checked: 3, trades_not_checked: 40, mode: 'static', daily_loss_allowance: 5000, overall_drawdown_allowance: 10000,
    daily: { hit: false, closest_margin: 100, floating_loss_in_that_trade: -4900 }, overall: { hit: false, closest_margin: 5100, floating_loss_in_that_trade: -4900 } };
  assert.deepEqual(answers(panel(old, '')), ['[Unknown]', '[Unknown]']);
});
test('the trader panel shows the drawdown rows and the Move to next stage button only for active Stage 1-3 accounts', () => {
  assert.match(ui, /function drawdownSection\(/);
  assert.match(ui, /Move to next stage/);
  assert.match(ui, /\/Stage \[123\]\$\/\.test/);
  assert.match(ui, /advance: \(\) => advance\(b\)/);
});
