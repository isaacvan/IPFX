// Early-warning rules for the IPFX watchdog (11 Dec 2026). Pure functions: given the last state and this minute's readings,
// say what to send. Each rule must hold for a few checks in a row before it alerts (so one slow minute is not news), repeats at
// most every 2 hours while it lasts, and sends one "back to normal" note when it clears.
export const RULES = {
  db_busy:     { checks: 5, title: 'Database is getting busy', fix: 'Keep an eye on it; if it keeps rising, ask Claude to look at what is using it.' },
  api_slow:    { checks: 3, title: 'Supabase is answering slowly', fix: 'Often the first sign of an overload. Ask Claude to check the database.' },
  prices:      { checks: 2, title: 'Prices are delayed', fix: 'Check the Oracle hub and the price feed.' },
  loss_check:  { checks: 3, title: 'The loss-limit check is not running', fix: 'Ask Claude to check the infinity-quote-risk check.' },
  sweep:       { checks: 2, title: 'The backup safety sweep has stopped', fix: 'Check the ipfx-drawdown-sweep job.' },
  risk_engine: { checks: 2, title: 'Oracle risk watcher is falling behind', fix: 'Check the hub /health risk figures.' },
  db_stuck:    { checks: 2, title: 'Database has stuck or blocked queries', fix: 'Ask Claude to look for a long-running query.' },
  connections: { checks: 3, title: 'Database connections are nearly used up', fix: 'Ask Claude to check connection use.' },
  cron:        { checks: 2, title: 'Scheduled database jobs are failing or slow', fix: 'Check cron.job_run_details.' },
  breaches:    { checks: 1, title: 'Many accounts breached in a short time', fix: 'Could be a bad price. Check the breached accounts and the prices.' },
  storage:     { checks: 1, title: 'Database storage is growing', fix: 'Ask Claude to purge old logs.' },
  oracle:      { checks: 3, title: 'Oracle server is running short', fix: 'Check memory and disk on the Oracle server.' },
};
const REPEAT_MS = 2 * 3600_000;

// Spot FX, metals and indices: Sunday 22:00 to Friday 21:00 UTC.
export function marketOpen(d) {
  const day = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (day === 6) return false;
  if (day === 5) return m < 21 * 60;
  if (day === 0) return m >= 22 * 60;
  return true;
}

// readings: { at, hub: health json|null, apiMs: number|null, ops: ops_health json|null, host: { memFreePct, diskUsedPct } }
export function evaluate(prev, readings) {
  const now = readings.at, s = { counts: {}, alerted: {}, ...prev }, open = marketOpen(new Date(now));
  const ops = readings.ops, hub = readings.hub, problems = {};
  // database load: share of one processor spent on queries since the last check
  let busyPct = null;
  if (ops && s.lastOps && ops.stats_reset === s.lastOps.stats_reset && ops.busy_ms >= s.lastOps.busy_ms) {
    const elapsed = Date.parse(ops.at) - Date.parse(s.lastOps.at);
    if (elapsed > 20_000 && elapsed < 600_000) busyPct = Math.round(100 * (ops.busy_ms - s.lastOps.busy_ms) / elapsed);
  }
  if (busyPct != null && busyPct >= 60) problems.db_busy = `queries used ${busyPct}% of a processor this minute (normal is about 10-25%)`;
  if (readings.apiMs != null && readings.apiMs >= 2000) problems.api_slow = `a simple request took ${(readings.apiMs / 1000).toFixed(1)} s (normally under 0.5 s)`;
  if (open) {
    const hubAge = hub?.ingestAgeMs, dbAge = ops?.prices_age_s;
    if ((hubAge != null && hubAge > 15_000) || (dbAge != null && dbAge > 15)) problems.prices = `newest price is ${Math.round(Math.max((hubAge ?? 0) / 1000, dbAge ?? 0))} s old`;
    if (ops && (ops.loss_check_age_s == null || ops.loss_check_age_s > 60 || ops.loss_check_ok === false)) problems.loss_check = ops.loss_check_ok === false ? 'it reports problems pricing some accounts' : `last ran ${ops.loss_check_age_s ?? '?'} s ago`;
  }
  if (ops && (ops.sweep_age_s == null || ops.sweep_age_s > 150)) problems.sweep = `last full pass ${ops.sweep_age_s ?? '?'} s ago`;
  const k = hub?.risk;
  if (k && (k.queue > 10 || k.unresolvedErrors > 0 || (s.lastEnforceErrors != null && k.enforceErrors > s.lastEnforceErrors))) problems.risk_engine = `queue ${k.queue}, unresolved ${k.unresolvedErrors}, check errors ${k.enforceErrors}`;
  if (ops && (ops.waiting_on_locks >= 5 || ops.longest_query_s > 30 || ops.idle_in_tx_s > 60)) problems.db_stuck = `${ops.waiting_on_locks} waiting on locks, longest query ${ops.longest_query_s} s, idle transaction ${ops.idle_in_tx_s} s`;
  if (ops && ops.connections > 45) problems.connections = `${ops.connections} of 60 in use`;
  if (ops && (ops.cron_failed_15m > 3 || ops.cron_slow_15m > 10)) problems.cron = `${ops.cron_failed_15m} failed and ${ops.cron_slow_15m} slow runs in 15 minutes`;
  if (ops && ops.breaches_15m >= 8) problems.breaches = `${ops.breaches_15m} breaches in the last 15 minutes`;
  if (ops && (ops.db_mb > 4000 || ops.http_log_mb > 500)) problems.storage = `database ${ops.db_mb} MB (of 8 GB), request log ${ops.http_log_mb} MB`;
  const h = readings.host;
  if (h && (h.memFreePct < 10 || h.diskUsedPct > 85)) problems.oracle = `${h.memFreePct}% memory free, disk ${h.diskUsedPct}% full`;

  const send = [];
  for (const [rule, cfg] of Object.entries(RULES)) {
    if (problems[rule]) {
      s.counts[rule] = (s.counts[rule] ?? 0) + 1;
      if (s.counts[rule] >= cfg.checks && now - (s.alerted[rule] ?? 0) > REPEAT_MS) {
        send.push({ title: 'Early warning: ' + cfg.title, message: problems[rule] + '. ' + cfg.fix, priority: 'default', tags: 'warning' });
        s.alerted[rule] = now;
      }
    } else {
      if (s.alerted[rule]) send.push({ title: 'Back to normal: ' + cfg.title.toLowerCase(), message: 'This warning has cleared.', priority: 'low', tags: 'white_check_mark' });
      delete s.counts[rule]; delete s.alerted[rule];
    }
  }

  // Running figures for the morning summary.
  const day = s.day ?? { busySum: 0, busyN: 0, busyMax: 0, warnings: 0, slowest: 0 };
  if (busyPct != null) { day.busySum += busyPct; day.busyN++; day.busyMax = Math.max(day.busyMax, busyPct); }
  if (readings.apiMs != null) day.slowest = Math.max(day.slowest, readings.apiMs);
  day.warnings += send.filter((x) => x.priority === 'default').length;
  s.day = day;
  const d = new Date(now), today = d.toISOString().slice(0, 10);
  if (s.digestDay === undefined) s.digestDay = today;   // first run: the first summary comes the next morning
  if (d.getUTCHours() >= 7 && s.digestDay !== today && ops) {
    const avg = day.busyN ? Math.round(day.busySum / day.busyN) : null;
    send.push({ title: 'IPFX daily check', priority: 'low', tags: 'bar_chart', message: [
      Object.keys(problems).length ? 'Open issues: ' + Object.keys(problems).map((r) => RULES[r].title.toLowerCase()).join('; ') + '.' : 'All quiet: nothing needs you.',
      `Database load: average ${avg ?? '?'}%, peak ${day.busyMax}% of a processor.`,
      `Slowest simple request: ${(day.slowest / 1000).toFixed(1)} s. Early warnings sent: ${day.warnings}.`,
      `Breaches in the last 24 h: ${ops.breaches_24h}. Database size: ${ops.db_mb} MB.`,
    ].join('\n') });
    s.digestDay = today; s.day = { busySum: 0, busyN: 0, busyMax: 0, warnings: 0, slowest: 0 };
  }
  if (ops) s.lastOps = { at: ops.at, busy_ms: ops.busy_ms, stats_reset: ops.stats_reset };
  if (k) s.lastEnforceErrors = k.enforceErrors;
  return { state: s, send, busyPct, problems };
}
