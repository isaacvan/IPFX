-- 4 Dec 2026 (owner decision): pause the cash forecast job. Every run failed since 1 Dec: Stage 1 accounts without a
-- risk-per-trade limit make the forecast sums invalid. Switch back on with:
--   select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-treasury'), active := true);
select cron.alter_job(job_id := (select jobid from cron.job where jobname='ipfx-treasury'), active := false);
