-- Database outage 30 Nov 2026 18:20-21:33 UTC (Micro compute, 1 GB). Cause: the scheduled jobs inside Postgres. Nine run every
-- 10 seconds, and before the launch traffic they already used about 20% of a core around the clock. That is above what
-- the burstable Micro CPU sustains, so once the launch traffic arrived the jobs slowed and overlapped: by 20:30 they wanted
-- ~8x the CPU time available, memory went to 2.35 GB committed and every connection timed out. Trader traffic was small
-- (~40 trades in the window).
-- Free fix, no trader-facing change:
--  1. Internal-only jobs run less often: brain anti-cheating scan and the E8 rule simulator every minute (was 10 s), the
--     E8 reference monitor every 30 s (was 10 s). Alerts and research results arrive up to a minute later; nothing a
--     trader sees uses them.
--  2. Every frequent job gets a statement timeout. A slow run is cut off instead of piling up, so a slowdown can no
--     longer spiral into a full outage. Normal runs take well under 1 s (worst seen before the outage: 6.5 s for progress).
-- Trader-facing jobs (Infinity progress, equity guard, drawdown sweep, quote pump, venue sync, pending cleanup) keep
-- their 10-second schedule.
begin;
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-brain-scan'),
  schedule := '* * * * *', command := $c$set statement_timeout='45s'; select public.ab_alerts_scan()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-e8-simulator'),
  schedule := '* * * * *', command := $c$set statement_timeout='45s'; select public.e8_sim_tick()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-e8-reference'),
  schedule := '30 seconds', command := $c$set statement_timeout='20s'; select public.kick_e8_reference()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-infinity-v2-progress'),
  command := $c$set statement_timeout='9s'; select public.infinity_v2_refresh_progress()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-equity-guard'),
  command := $c$set statement_timeout='9s'; select public.kick_equity_guard()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-ab-ledger'),
  command := $c$set statement_timeout='45s'; select public.ab_ledger_tick()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-ab-classifier'),
  command := $c$set statement_timeout='45s'; select public.kick_ab_classifier()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-book-reconcile'),
  command := $c$set statement_timeout='45s'; select public.kick_book_reconcile()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-demo-mirror-outbox'),
  command := $c$set statement_timeout='45s'; select public.kick_demo_mirror_outbox()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-e8-copy-backtest'),
  command := $c$set statement_timeout='120s'; select public.ab_e8_copy_backtest_refresh()$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-quote-ticks-purge'),
  command := $c$set statement_timeout='120s'; delete from public.quote_ticks where ts < now() - interval '6 hours'$c$);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-hedge-scan'),
  command := $c$set statement_timeout='120s'; select public.ab_hedge_scan()$c$);
commit;
