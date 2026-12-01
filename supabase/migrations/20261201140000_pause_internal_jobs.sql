-- 1 Dec 2026 (owner: move heavy work to Oracle, step 1). The database (Micro, 1 GB memory, 2.1 GB of data) stalled again at
-- 12:40 UTC: requests took 11-20 s and prices went ~3 minutes stale, so stop-loss/take-profit edits failed with
-- PORTFOLIO_MARK_UNAVAILABLE. Internal jobs were timing out (brain scan 43 s, A/B ledger 16 s, copy backtest 121 s) and the
-- price-history cleanup read the whole 169 MB table every 5 minutes. Project restarted ~13:45 UTC.
-- These jobs stay off until they run on the Oracle hub (step 2); nothing a trader sees depends on them.
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-brain-scan'), active := false);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-ab-ledger'), active := false);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-e8-copy-backtest'), active := false);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-quote-ticks-purge'), schedule := '17 * * * *');
