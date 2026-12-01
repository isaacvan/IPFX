-- 1 Dec 2026 13:30 UTC: from 12:13 UTC the Micro database ran out of memory (about 1 GB of swap, memory
-- commitment 2.5 GB, Disk IO budget nearly gone). pg_cron then could not start jobs in time ("job startup
-- timeout"), including the 10-second risk jobs. Every pg_cron run is its own backend process, and seven
-- jobs fired together at the top of each minute.
-- This relief touches only the owner-only Brain jobs. Trader-facing 10-second jobs are unchanged.
--  * ab-classifier: every minute -> every 2 minutes (even minutes). It was the largest WAL writer
--    (all ~540 metric rows rewritten each run).
--  * brain-scan: every minute -> odd minutes, so it runs 1 minute after the classifier and its
--    3-minute freshness window for B-review alerts still holds.
--  * e8-copy-backtest: paused. It is admin-only, its simulator was removed on 30 Nov, and it was timing out at 120 s.
--    Re-enable with: select cron.alter_job(job_id := 61, active := true);
begin;
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-ab-classifier'), schedule := '*/2 * * * *');
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-brain-scan'), schedule := '1-59/2 * * * *');
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-e8-copy-backtest'), active := false);
commit;
