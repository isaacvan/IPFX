// IPFX watchdog (runs on the Oracle server once a minute from a systemd timer).
// Checks the hub's own health and that the Supabase API answers, and sends a phone push (ntfy.sh) when things are down
// for 5 checks in a row, again every hour while still down, and once when they recover. It never changes anything.
// Since 11 Dec 2026 it also sends early warnings (checks.mjs) from the database's own figures, before anything goes down,
// and a short summary each morning at 07:00 UTC.
import fs from 'node:fs';
import os from 'node:os';
import { evaluate } from './checks.mjs';
import { businessEvents, due } from './business.mjs';
const ENV = process.env;
const STATE = '/var/lib/ipfx-watchdog/state.json';
const TOPIC = ENV.NTFY_TOPIC, URL_ = ENV.SUPABASE_URL, KEY = ENV.SUPABASE_ANON_KEY;
const timeout = (ms) => AbortSignal.timeout(ms);
const load = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { bad: 0, alertedAt: 0 }; } };
const save = (s) => { fs.mkdirSync('/var/lib/ipfx-watchdog', { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s)); };
async function push(title, message, priority = 'high', tags = null, url = '/team-app/#today') {
  // IPFX Team app notifications (19 Dec 2026), sent by the hub; ntfy stays as the backup when the hub itself is down
  if (ENV.HUB_SECRET) try { await fetch('http://127.0.0.1:' + (ENV.PORT || 8080) + '/internal/push', { method: 'POST', headers: { Authorization: 'Bearer ' + ENV.HUB_SECRET, 'Content-Type': 'application/json' }, body: JSON.stringify({ title, body: message, priority, url }), signal: timeout(10000) }); } catch { /* hub down: ntfy below */ }
  if (!TOPIC) return;
  try { await fetch('https://ntfy.sh/' + TOPIC, { method: 'POST', headers: { Title: title, Priority: priority, Tags: tags ?? (priority === 'high' ? 'warning' : 'white_check_mark') }, body: message, signal: timeout(10000) }); } catch { /* the next run tries again */ }
}
let hub = null, apiMs = null;
async function check() {
  const problems = [];
  try {
    const h = hub = await (await fetch('http://127.0.0.1:' + (ENV.PORT || 8080) + '/health', { signal: timeout(10000) })).json();
    if (!h.risk || h.risk.healthy !== true) problems.push('risk engine unhealthy (queue ' + (h.risk && h.risk.queue) + ', last full check ' + (h.risk && h.risk.lastFullAgoS) + 's ago)');
    if (h.ingestAgeMs != null && h.ingestAgeMs > 60000) problems.push('price feed stale (' + Math.round(h.ingestAgeMs / 1000) + 's)');
  } catch (e) { problems.push('hub not answering'); }
  const t0 = Date.now();
  try {
    const r = await fetch(URL_ + '/rest/v1/challenge_presets?select=id&limit=1', { headers: { apikey: KEY, Authorization: 'Bearer ' + KEY }, signal: timeout(10000) });
    if (r.status >= 500 || r.status === 402 || r.status === 429) problems.push('Supabase API returned ' + r.status);
    else apiMs = Date.now() - t0;
    if (r.status < 500 && r.status !== 402 && r.status !== 429 && Date.now() - t0 > 6000) problems.push('Supabase API slow (' + Math.round((Date.now() - t0) / 1000) + 's)');
  } catch (e) { problems.push('Supabase API not answering'); }
  return problems;
}
const s = load(), problems = await check(), now = Date.now();
// Early warnings: database figures (hub secret) and this server's own memory and disk.
let ops = null;
try {
  const r = await fetch(URL_ + '/rest/v1/rpc/ops_health', { method: 'POST', headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_secret: ENV.HUB_SECRET }), signal: timeout(15000) });
  if (r.ok) ops = await r.json();
} catch (e) { /* the outage check above covers an unreachable database */ }
let host = null;
try { const st = fs.statfsSync('/'); host = { memFreePct: Math.round(100 * os.freemem() / os.totalmem()), diskUsedPct: Math.round(100 * (1 - st.bavail / st.blocks)) }; } catch (e) { /* not fatal */ }
try {
  // The keep-alive service deliberately holds about 3 GB, so free memory is measured from what the system can still hand out.
  const mi = fs.readFileSync('/proc/meminfo', 'utf8'), kb = (k) => Number((mi.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm')) ?? [])[1]);
  if (host && kb('MemAvailable') && kb('MemTotal')) host.memFreePct = Math.round(100 * kb('MemAvailable') / kb('MemTotal'));
} catch (e) { /* not fatal */ }
const early = evaluate(s.early, { at: now, hub, apiMs, ops, host });
s.early = early.state;
for (const m of early.send) await push(m.title, m.message, m.priority, m.tags);
// Business news (passes, funded accounts, payouts, yesterday's figures), once every 5 minutes.
if (due(s.biz, now)) {
  let ev = null;
  try {
    const r = await fetch(URL_ + '/rest/v1/rpc/team_events', { method: 'POST', headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_secret: ENV.HUB_SECRET, p_since: s.biz?.since ?? null }), signal: timeout(15000) });
    if (r.ok) ev = await r.json();
  } catch (e) { /* tried again in 5 minutes */ }
  const biz = businessEvents(s.biz, ev, now);
  s.biz = biz.state;
  for (const m of biz.send) await push(m.title, m.message, m.priority, m.tags, '/team-app/#stages');
}
if (problems.length) {
  s.bad = (s.bad || 0) + 1;
  if (s.bad >= 5 && now - (s.alertedAt || 0) > 3600_000) {
    await push('IPFX is having trouble', problems.join('; ') + '. Fix: Supabase dashboard, Project Settings, General, Restart project.');
    s.alertedAt = now;
  }
} else {
  if (s.alertedAt) await push('IPFX recovered', 'Hub and Supabase API are healthy again.', 'default');
  s.bad = 0; s.alertedAt = 0;
}
save(s);
