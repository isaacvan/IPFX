-- Owner decision 1 Dec 2026: "remove the IPFX brain in general to save space". The owner chose "switch off, keep data".
-- Every Brain job is paused: classifier, alert scan, A/B ledger, hedge and trade-similarity scans, trader detector,
-- and the E8 copy backtest. No table, function or row is deleted, so the Brain can be switched back on later.
-- Not touched: trading engine, rule checks (ipfx-drawdown-sweep), price pump, Infinity progress, copy trading (Books:
-- book-reconcile, demo-mirror-outbox, equity guard), Treasury, email, housekeeping purges, e8-reference (Costs & E8 page).
-- Paper-validation capture triggers already exit early (ab_validation_settings.mode = 'off').
-- UNDO: select cron.alter_job(job_id := jobid, active := true) from cron.job where jobname in
--   ('ipfx-ab-classifier','ipfx-brain-scan','ipfx-ab-ledger','ipfx-hedge-scan','ipfx-trade-similarity','ipfx-trader-detector');
begin;
select cron.alter_job(job_id := jobid, active := false) from cron.job
 where jobname in ('ipfx-ab-classifier', 'ipfx-brain-scan', 'ipfx-ab-ledger', 'ipfx-hedge-scan',
                   'ipfx-trade-similarity', 'ipfx-trader-detector', 'ipfx-e8-copy-backtest');
commit;
