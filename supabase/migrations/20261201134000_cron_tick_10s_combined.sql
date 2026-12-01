-- 1 Dec 2026: free fix for the Micro memory squeeze (see 20261201133000_cron_memory_relief).
-- Every pg_cron run is its own Postgres backend. Four light trader-facing jobs ran every 10 seconds as four
-- separate backends: drawdown sweep, venue sync, equity guard and failed-pending cleanup. They now run as
-- ONE job, at the same 10-second rhythm, with the same calls in the same form. The job keeps the name
-- ipfx-drawdown-sweep, so the Brain's "rule checks stopped" watchdog keeps watching it unchanged.
-- Each step runs in its own sub-block, so one failing step never stops or rolls back the others.
-- quote-pump (watched separately), infinity-v2-progress (9 s timeout) and e8-reference (30 s) stay as their own jobs.
-- The trading-engine cron secret moves into Vault, copied from the existing job, so it never appears in git.
-- Rollback: select cron.alter_job(job_id := jobid, active := true) from cron.job where jobname in
--   ('ipfx-venue-sync','ipfx-equity-guard','ipfx-failed-pending-cleanup');
--   and restore ipfx-drawdown-sweep's command to the net.http_post 'sweep' call (from 20261004170000 onward).
begin;

do $v$
declare s text;
begin
  if not exists (select 1 from vault.secrets where name = 'ipfx_engine_cron_secret') then
    select substring(command from $re$'x-cron-secret',\s*'([0-9a-f]+)'$re$) into s
      from cron.job where jobname = 'ipfx-drawdown-sweep';
    if s is null then raise exception 'engine cron secret not found in ipfx-drawdown-sweep'; end if;
    perform vault.create_secret(s, 'ipfx_engine_cron_secret', 'x-cron-secret for trading-engine cron calls');
  end if;
end $v$;

create or replace function public.ipfx_tick_10s() returns void
language plpgsql security definer set search_path = '' as $$
declare
  secret text;
  url constant text := 'https://agulweemteoeagscmppy.supabase.co/functions/v1/trading-engine';
  hdr jsonb;
begin
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'ipfx_engine_cron_secret' limit 1;
  if secret is null then raise warning 'ipfx_tick_10s: Vault secret missing, engine calls skipped'; end if;
  hdr := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', secret);

  -- 1. drawdown sweep (risk enforcement first)
  if secret is not null then
    begin
      perform net.http_post(url := url, headers := hdr, body := jsonb_build_object('action', 'sweep'), timeout_milliseconds := 30000);
    exception when others then raise warning 'ipfx_tick_10s sweep: %', sqlerrm; end;
  -- 2. venue sync (only when a venue is connected)
    begin
      if exists (select 1 from public.venue_connections where status in ('connected', 'error')) then
        perform net.http_post(url := url, headers := hdr, body := jsonb_build_object('action', 'venue_sync'), timeout_milliseconds := 20000);
      end if;
    exception when others then raise warning 'ipfx_tick_10s venue_sync: %', sqlerrm; end;
  end if;

  -- 3. equity guard (has its own early exit and Vault secret)
  begin
    perform public.kick_equity_guard();
  exception when others then raise warning 'ipfx_tick_10s equity_guard: %', sqlerrm; end;

  -- 4. failed pending cleanup, last, so that a slow run (statement timeout) can't undo the steps above
  begin
    perform public.fn_cleanup_failed_pending();
  exception
    when query_canceled then raise warning 'ipfx_tick_10s cleanup: timed out';
    when others then raise warning 'ipfx_tick_10s cleanup: %', sqlerrm;
  end;
end $$;

revoke all on function public.ipfx_tick_10s() from public, anon, authenticated;
grant execute on function public.ipfx_tick_10s() to service_role;

select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'ipfx-drawdown-sweep'),
  command := $c$set statement_timeout='9s'; select public.ipfx_tick_10s()$c$);
select cron.alter_job(job_id := jobid, active := false) from cron.job
 where jobname in ('ipfx-venue-sync', 'ipfx-equity-guard', 'ipfx-failed-pending-cleanup');

commit;
