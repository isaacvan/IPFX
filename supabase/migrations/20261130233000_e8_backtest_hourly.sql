-- Owner decision 30 Nov 2026: drop the Oracle job move (after removing the E8 simulator, what was left to move was ~2% of DB
-- time). Instead the E8 copy backtest (~7.5 s per run, admin-only output) refreshes hourly instead of every 10 minutes.
begin;
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-e8-copy-backtest'), schedule := '19 * * * *');
commit;
