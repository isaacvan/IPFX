-- Owner decision 1 Dec 2026 ("delete data", confirmed): permanently empty the switched-off Brain's research tables
-- (about 1.36 GB). Tables, functions and grants stay, so nothing that references them breaks; they are just empty.
-- No CASCADE: if any other table still references one of these, the whole statement fails and nothing is deleted.
-- Kept on purpose (live features use them): e8_reference_quotes, e8_monitor_profiles, e8_instrument_evidence and
-- e8_account_snapshots (Infinity pricing and the Costs & E8 page); ab_trader_profiles (copy trading, monthly restart, Treasury);
-- ab_alerts (Stage reviews); ab_trade_ledger (ladder gate); ab_trader_metrics (frozen detector labels).
-- Not reversible except by restoring a whole-database backup (Supabase keeps daily backups for 7 days).
begin;
set local lock_timeout = '5s';
truncate table
  public.trade_quote_windows, public.trade_quote_capture,
  public.ab_e8_trader_perf_decisions, public.ab_e8_trader_perf_history, public.ab_e8_trader_perf_trade_cache,
  public.ab_e8_trader_perf_trader_cache, public.ab_e8_trader_perf_runs, public.ab_e8_trader_perf_cache,
  public.e8_event_quote_demands, public.e8_sim_prices, public.e8_sim_events, public.e8_sim_positions,
  public.ipfx_sim_pending_events, public.ipfx_sim_decision_quotes,
  public.ab_e8_copy_backtest_cache, public.trader_strategy_paper_plans, public.trader_strategy_hypotheses;
commit;
