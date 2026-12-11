-- Early warnings (11 Dec 2026, owner: "alerts before things go down, not after"). The Oracle watchdog reads this once a
-- minute with the hub secret and sends a phone alert when something is drifting towards trouble. Read-only: it only reports
-- figures, never changes anything. Totals are running totals; the watchdog works out per-minute rates itself.
begin;
create or replace function public.ops_health(p_secret text)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare r jsonb;
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  select jsonb_build_object(
    'at', clock_timestamp(),
    -- database work since its last restart (ms) and how many statements, for a load percentage per minute
    'busy_ms', (select round(sum(total_exec_time)) from extensions.pg_stat_statements),
    'statements', (select sum(calls) from extensions.pg_stat_statements),
    'stats_reset', (select stats_reset from extensions.pg_stat_statements_info),
    'connections', (select count(*) from pg_stat_activity),
    'active', (select count(*) from pg_stat_activity where state = 'active' and pid <> pg_backend_pid()),
    'waiting_on_locks', (select count(*) from pg_stat_activity where wait_event_type = 'Lock'),
    'longest_query_s', (select coalesce(round(max(extract(epoch from clock_timestamp() - query_start))), 0) from pg_stat_activity
       where state = 'active' and pid <> pg_backend_pid() and backend_type = 'client backend' and query not ilike '%pg_sleep%'),
    'idle_in_tx_s', (select coalesce(round(max(extract(epoch from clock_timestamp() - state_change))), 0) from pg_stat_activity where state like 'idle in transaction%'),
    'cron_failed_15m', (select count(*) from cron.job_run_details where status = 'failed' and start_time > clock_timestamp() - interval '15 minutes'),
    'cron_slow_15m', (select count(*) from cron.job_run_details where start_time > clock_timestamp() - interval '15 minutes' and end_time - start_time > interval '8 seconds'),
    'prices_age_s', (select round(extract(epoch from clock_timestamp() - max(received_at))) from public.live_quotes),
    'loss_check_age_s', (select round(extract(epoch from clock_timestamp() - at)) from public.ab_heartbeats where worker = 'infinity-quote-risk'),
    'loss_check_ok', (select ok from public.ab_heartbeats where worker = 'infinity-quote-risk'),
    'sweep_age_s', (select round(extract(epoch from clock_timestamp() - last_full_at)) from public.engine_sweep_lease where id),
    'breaches_15m', (select count(*) from public.account_breach_events where triggered_at > clock_timestamp() - interval '15 minutes'),
    'breaches_24h', (select count(*) from public.account_breach_events where triggered_at > clock_timestamp() - interval '24 hours'),
    'db_mb', (select round(pg_database_size(current_database()) / 1048576.0)),
    'http_log_mb', (select round(pg_total_relation_size('net._http_response') / 1048576.0))
  ) into r;
  return r;
end $$;
revoke all on function public.ops_health(text) from public, anon, authenticated;
grant execute on function public.ops_health(text) to anon, service_role;
commit;
