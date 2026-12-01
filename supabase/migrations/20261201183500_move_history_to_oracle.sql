-- Owner 1 Dec 2026: "move everything that's using space that can be moved to Oracle".
-- 1. Price ticks: the Oracle hub keeps the 6-hour tick history that serves charts (hub.ipfxcapital.com/candles, 1S/15S...),
--    and from engine deploy 8ac3d5d ticks are no longer written here. The database copy (169 MB) is emptied and its
--    purge job removed. (Re-enable: STORE_TICKS_IN_DB in trading-engine and reschedule the purge.)
-- 2. Feed health log: rows up to id 115628 (29 Aug - 16 Nov 2026, 115,622 rows) were archived to the hub at
--    /srv/ipfx-archive/feed_health_events/feed_health_events_upto_2026-11-17.jsonl.gz (sha256 491ce646...8434, line count
--    checked) and are deleted here. From now on the log keeps 14 days (daily purge).
-- 3. pg_cron run history: purge hourly and keep 6 hours instead of daily/1 day (about 77 MB to about 20 MB).
begin;
set local lock_timeout = '5s';
truncate table public.quote_ticks;
select cron.unschedule(jobid) from cron.job where jobname = 'ipfx-quote-ticks-purge';

delete from public.feed_health_events where id <= 115628;
select cron.unschedule(jobid) from cron.job where jobname = 'ipfx-feed-health-purge';
select cron.schedule('ipfx-feed-health-purge', '51 3 * * *',
  $c$set statement_timeout='120s'; delete from public.feed_health_events where created_at < now() - interval '14 days'$c$);

select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'ipfx-cron-history-purge'), schedule := '27 * * * *',
  command := $c$set statement_timeout='60s'; delete from cron.job_run_details where end_time < now() - interval '6 hours'$c$);
commit;
