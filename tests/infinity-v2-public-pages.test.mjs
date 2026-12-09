// Infinity v2 public pages (1 Nov 2026): Terms 2.3, the Infinity page, homepage, application page, chatbot answers and the
// monthly restart notice must all state the same rules, and the v1 clauses must stay in the Terms for runs started earlier.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';

const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const terms = read('terms.html'), v23 = read('legal/2026-10-31-v2.3/terms.html'), v24 = read('legal/2026-12-01-v2.4/terms.html'), v25 = read('legal/2026-12-01-v2.5/terms.html'), v26 = read('legal/2026-12-01-v2.6/terms.html'), v27 = read('legal/2026-12-08-v2.7/terms.html'), v28 = read('legal/2026-12-09-v2.8/terms.html'), v29 = read('legal/2026-12-09-v2.9/terms.html'), v210 = read('legal/2026-12-09-v2.10/terms.html'), v211 = read('legal/2026-12-09-v2.11/terms.html');
const infinity = read('infinity.html'), index = read('index.html'), start = read('start-challenge.html');
const kb = JSON.parse(read('supabase/seed/support_kb.json')).kb;
const rules = JSON.parse(read('assets/js/infinity-v2-preview.json'));

test('terms.html is Terms 2.4: Infinity v3 in clause 4.6B, v2 in 4.6A, v1 clauses kept for runs started before 1 November', () => {
  assert.equal(terms, v211);
  assert.match(terms, /<h3>5\.5 Comeback fee waiver<\/h3>/);
  assert.match(terms, /<span>Version 2\.11<\/span>/);
  assert.match(terms, /Stage 1 winning day:<\/strong> a UTC calendar day/);
  assert.match(terms, /<td>5 winning days of at least 0\.5% \(US\$250\) each, for runs started from 1 December 2026 11:00 UTC; none for earlier runs<\/td>/);
  assert.match(terms, /<h3>4\.6B Infinity v3 /);
  for (const n of ['4.6B.1', '4.6B.2', '4.6B.3', '4.6B.4', '4.6B.5', '4.6B.6']) assert.match(terms, new RegExp('<h3>' + n.replace(/\./g, '\\.') + ' '));
  assert.match(terms, /<td>Simulated capital<\/td><td>US\$50,000<\/td><td>US\$5,000<\/td><td>US\$10,000<\/td><td>US\$25,000<\/td>/);
  assert.match(terms, /<td>Maximum drawdown \(fixed\)<\/td><td>6% \(floor US\$47,000\)<\/td><td>8%<\/td><td>8%<\/td><td>10%<\/td>/);
  assert.match(terms, /There are no stop-loss strikes\./, 'Terms 2.4 describe the automatic stop (13 Nov 2026)');
  assert.doesNotMatch(terms, /\bE8\b/, 'the copy venue is never named');
  assert.match(v23, /<span>Version 2\.3<\/span>/, 'Terms 2.3 stays published for earlier acceptances');
  assert.match(terms, /<h3>4\.6A Infinity v2 /);
  for (const n of ['4.6A.1', '4.6A.2', '4.6A.3', '4.6A.4', '4.6A.5', '4.6A.6']) assert.match(terms, new RegExp('<h3>' + n.replace('.', '\\.') + ' '));
  assert.match(terms, /Clauses 4\.6\.0 to 4\.6\.6 are the <strong>Infinity v1<\/strong> rules/);
  assert.match(terms, /4\.6\.1 Stage 1 — Evaluation/, 'v1 Stage 1 clause kept');
  assert.match(terms, /60 independent exposure sessions/, 'v1 exposure-session clause kept');
});

test('the Terms 2.3 stage table uses the thresholds saved in the Infinity v2 version row', () => {
  const s = rules.stages;
  assert.equal(s[1].stage_score, 1); assert.equal(s[2].stage_score, 1.65); assert.equal(s[2].combined_score, 2); assert.equal(s[3].combined_score, 2);
  assert.match(terms, /&ge; 1\.0 on Stage 1<\/td><td>&ge; 1\.65 on Stage 2 and &ge; 2\.0 over Stages 1&ndash;2<\/td><td>&ge; 2\.0 over Stages 1&ndash;3/);
  assert.match(terms, /Minimum counted trades in the stage<\/td><td>20<\/td><td>40<\/td><td>50</);
  assert.match(terms, /commission per lot \(round turn\) is charged, currently US\$7\.50/);
});

test('the published document row matches the page served as /legal/2026-10-31-v2.3/terms.html', () => {
  const sha = crypto.createHash('sha256').update(fs.readFileSync(new URL('../legal/2026-10-31-v2.3/terms.html', import.meta.url))).digest('hex');
  const m = read('supabase/migrations/20261031010000_publish_terms_v23_enable_infinity_v2.sql');
  assert.ok(m.includes(sha), 'document hash recorded in the migration');
  assert.match(read('supabase/migrations/20261101190000_legal_terms_v23_current.sql'), /set version='2026-10-31-2\.3' where kind='terms'/);
  // Terms 2.4 (Infinity v3) is published by the go-live migration with its own hash; new applications record 2.4.
  const sha24 = crypto.createHash('sha256').update(fs.readFileSync(new URL('../legal/2026-12-01-v2.4/terms.html', import.meta.url))).digest('hex');
  const golive = read('supabase/migrations/20261130200000_publish_terms_v24_enable_infinity_v3.sql');
  assert.ok(golive.includes(sha24), 'Terms 2.4 hash recorded in the go-live migration');
  assert.match(golive, /set version='2026-12-01-2\.4' where kind='terms'/);
  assert.match(golive, /v3_cutover_at='2026-11-30T17:00:00Z'/);
  assert.match(read('assets/js/checkout-flow.js'), /terms_version: '2026-12-09-2\.11'/);
  assert.match(read('start-challenge.html'), /\/legal\/2026-12-09-v2\.11\/terms\.html/);
  assert.doesNotMatch(read('start-challenge.html'), /2026-10-16-v2\.2|2026-10-31-v2\.3/);
});

test('Infinity page, homepage and application page all state the Infinity v3 requirements', () => {
  for (const [name, html] of [['infinity.html', infinity], ['index.html', index]]) {
    assert.match(html, /\$50,000/, name);
    assert.match(html, /\$100,000/, name);
    assert.match(html, /10 winning days/, name);
    assert.match(html, /no weekend holding/i, name);
    assert.match(html, /60 counted trades over (at least )?15 trading days/, name);
    assert.match(html, /No stop loss or per-trade risk limit (needed|required)/, name);
    assert.doesNotMatch(html, /20 counted trades|consistency score of 1\.0|30 independent sessions|60 independent sessions|1\.40% daily profit cap|40%\+ profitable days/, name + ' has no v1 or v2 requirements');
  }
  assert.match(infinity, /Infinity v3: the rules below apply to every run started or restarted from 30 November 2026/);
  assert.match(infinity, /Every trader gets one free Stage 1 attempt each calendar month/);
  assert.match(infinity, /I started before 30 November 2026\. Which rules apply to me\?/);
  assert.match(infinity, /href="\/infinity-v2\.html"/, 'November runs can still find the v2 rules');
  assert.match(infinity, /id="infinityStage4Card"[\s\S]*\$25K is only the default account we can open automatically/, 'Stage 4 text unchanged');
  assert.doesNotMatch(infinity, /\.phase-card:nth-child/, 'stage styles follow the card ids, not their position');
  assert.match(start, /<td>Minimum counted trades \/ trading days<\/td><td>5 winning days<\/td><td>10 winning days<\/td><td>60 \/ 15<\/td><td>None<\/td>/);
  assert.match(start, /<td>Maximum drawdown \(fixed\)<\/td><td>6% \(\$3,000\)<\/td><td>6% \(\$6,000\)<\/td><td>8% \(\$800\)<\/td><td>10% \(\$2,500\)<\/td>/);
  assert.match(start, /<td>Weekend holding<\/td><td>Allowed<\/td><td>Not allowed \(closes Friday 20:45 UTC\)<\/td>/);
  assert.match(start, /<td>Profit counted per day<\/td><td>Up to 2% \(\$1,000\)<\/td>/);
  assert.match(start, /<strong>Restarts:<\/strong> one free Stage 1 attempt each calendar month\./);
  assert.doesNotMatch(start, /Minimum exposure sessions|Profitable-day requirement|1\.4% \(\$14\)|Infinity v2/);
});

test('chatbot: four Infinity v2 answers exist and every v1 rule answer carries the version note (seed and migration agree)', () => {
  const byId = Object.fromEntries(kb.map((r) => [r.id, r]));
  for (const id of ['infinity-v2-rules', 'infinity-v2-counted-trades', 'infinity-v2-which-rules', 'infinity-v2-restart']) assert.ok(byId[id], id);
  assert.match(byId['infinity-v2-rules'].answer, /\| Counted trades \| 20 \| 40 \| 50 \| none \|/);
  assert.match(byId['infinity-v2-rules'].answer, /\| Consistency score \| 1\.0 \| 1\.65 this stage and 2\.0 overall \| 2\.0 overall \| none \|/);
  assert.match(byId['infinity-v2-restart'].answer, /one free Stage 1 attempt each calendar month/);
  const mig = read('supabase/migrations/20261101200000_support_kb_infinity_v2.sql');
  // infinity-stage1/2/3 and infinity-profit-cap now describe Infinity v3 (migration 20261130120000); the rest keep the v2 note.
  for (const id of ['how-it-works', 'profit-target', 'minimum-days-trades', 'consistency-rules', 'time-limit']) {
    assert.match(byId[id].answer, /\*\*Infinity v2 \(from 1 November 2026\):\*\*/, id + ' seed note');
    assert.ok(mig.includes("$q$" + id + "$q$"), id + ' in migration');
  }
  assert.equal((mig.match(/edited_by_owner is not true/g) || []).length, 5, 'four upserts and the note update never overwrite an owner-edited answer');
});

test('monthly restart notice: only traders on older rules with a restart left, dismissible, opens the same agreement dialog', () => {
  const js = read('assets/js/infinity-restart.js');
  assert.match(js, /acct\.rules_version !== \(isV3\(\) \? 'infinity_v3' : 'infinity_v2'\)/, 'v1 runs (and v2 runs once v3 is live)');
  assert.match(js, /left > 0 && !noteDismissed\(\)/);
  assert.match(js, /Keep my run/); assert.match(js, /Restart on v2/); assert.match(js, /'Restart on ' \+ \(isV3\(\) \? 'v3' : 'v2'\)/);
  assert.match(js, /else \{ note\.hidden = true; open\(\); \}/, 'restart goes through the two-step agree dialog, never directly');
  assert.match(read('trading.html'), /infinity-restart\.js\?v=20261209s2/);
});

test('sign-up / pre-register form records the current published Terms and Privacy versions and links the live pages', () => {
  const signup = read('signup.html');
  assert.match(signup, /terms_version: '2026-12-09-2\.11'/);
  assert.match(signup, /privacy_version: '2026-10-09-1\.3'/);
  assert.doesNotMatch(signup, /terms_version: '1\.1'/);
  assert.match(signup, /agree to the <a href="\/terms\.html"[^>]*>Terms &amp; Conditions<\/a> and <a href="\/privacy\.html"/);
  assert.equal(read('terms.html'), v211, 'the page the form links to is Terms 2.11');
});

test('IPFX Markets v2 view: how-it-works guide, limit meters, first-time prompt, all driven by the account rules', () => {
  const ui = read('assets/js/infinity-v2-ui.js');
  assert.match(ui, /How Infinity v2 works/);
  assert.match(ui, /function guideHtml\(a\)/); assert.match(ui, /function metersHtml\(a\)/); assert.doesNotMatch(ui, /guideFirstTime/, 'no second popup: the read-and-tick step is the first-time moment');
  for (const k of ['stop_deadline_seconds', 'stop_spread_multiple', 'sl_strikes_max', 'total_risk_multiple', 'min_hold_seconds', 'stop_pause_seconds', 'group_gap_minutes', 'daily_loss_pct', 'max_drawdown_pct', 'risk_pct', 'target_pct', 'min_counted_trades', 'best_day_share'])
    assert.ok(ui.includes(k), 'guide reads ' + k + ' from the saved rules');
    assert.match(ui, /#iv2Overall\[hidden\]\{display:none\}/, 'the score chip really hides on v1 and demo accounts');
  assert.match(read('trading.html'), /infinity-v2-ui\.js\?v=20261209s2/);
  const w=read('assets/js/challenge-warnings.js');assert.match(w,/rules_version==='infinity_v2'/);assert.match(w,/stage-read-iv2:/);assert.match(read('trading.html'), /challenge-warnings\.js\?v=20261201a/);
});

test('restart eligibility: traders who already hold an Infinity run skip identity and KYC in both the engine status and the database restart', () => {
  const eng = read('supabase/functions/trading-engine/index.ts');
  assert.match(eng, /const heldInfinityRun = list\.some\(\(a: \{ challenge_type: string \}\) => a\.challenge_type === "infinity"\);/);
  assert.match(eng, /else if \(!identity && !heldInfinityRun\) reason = "Complete your identity and residential address before starting the challenge\."/);
  assert.match(eng, /!\["pending", "verified"\]\.includes\(String\(kyc\?\.status \?\? ""\)\) && !heldInfinityRun/);
  assert.match(eng, /if \(!identity\) return \{ ok: false, status: 409, error: "Complete your identity and residential address before activating a challenge\."/, 'promo-claim activation (new accounts) is unchanged');
  const m = read('supabase/migrations/20261102010000_infinity_restart_existing_traders_skip_identity.sql');
  assert.match(m, /RESTART_IDENTITY_SOURCE_DRIFT/); assert.match(m, /COMPLETE_IDENTITY_FIRST/); assert.match(m, /COMPLETE_KYC_FIRST/);
});

test('chatbot: Infinity v3 answers in the seed match the migration; Stage 4 matches the public page', () => {
  const byId = Object.fromEntries(kb.map((r) => [r.id, r]));
  const mig = read('supabase/migrations/20261130120000_support_kb_infinity_v3.sql') + read('supabase/migrations/20261201115000_support_kb_stage1_min_days.sql') + read('supabase/migrations/20261209132000_support_kb_simple_stage2_all_runs.sql') + read('supabase/migrations/20261209142000_support_kb_stage2_keep_old.sql') + read('supabase/migrations/20261209144000_support_kb_stage2_starts_9dec.sql');
  for (const id of ['infinity-v3-rules', 'infinity-stage1', 'infinity-profit-cap', 'infinity-stage2', 'infinity-stage3', 'infinity-stage4', 'infinity-overview', 'infinity-v2-which-rules', 'infinity-v2-restart', 'infinity-v2-rules', 'infinity-v2-counted-trades']) {
    assert.ok(byId[id], id + ' in seed');
    assert.ok(mig.includes('$q$' + byId[id].answer + '$q$'), id + ': seed answer equals the migration');
  }
  assert.match(byId['infinity-v3-rules'].answer, /\| Account \| \$50,000 \| \$100,000 \| \$10,000 \|/);
  assert.match(byId['infinity-stage2'].answer, /\*\*No weekend holding:\*\* open trades close at \*\*Friday 20:45 UTC\*\*/);
  assert.match(byId['infinity-stage2'].answer, /A Stage 2 opened before 9 December 2026\*\* keeps its rules/);
  assert.match(byId['infinity-stage1'].answer, /\*\*No stop loss\*\* and \*\*no per-trade risk limit\*\*/);
  assert.match(byId['infinity-stage1'].answer, /At least 5 winning days\*\* for runs started from 1 December 2026 11:00 UTC/);
  assert.match(byId['infinity-stage4'].answer, /\$25K is only the default account we can open automatically/);
  assert.doesNotMatch(byId['infinity-stage4'].answer, /A-book|real markets/, 'Stage 4 stays simulated until approved');
  assert.match(mig, /where public\.support_kb\.edited_by_owner is not true/);
  for (const r of kb) assert.doesNotMatch(r.answer, /\bE8\b/, r.id);
});
