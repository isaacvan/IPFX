-- Owner decision 30 Nov 2026 ("remove the e8 sim"), after the 18:20-21:33 UTC database outage. The E8 simulator was the
-- second-heaviest scheduled job (~0.7 s every run) and its capture triggers ran on every trade, pending order and order event.
-- Nothing trader-facing, no risk check and no copy decision reads it (copy gate, ledger, alerts, Infinity progress and the
-- quote risk trigger were checked); only the admin E8 monitor / Brain live-activity views do, and they now show history only.
-- Removed: the cron job and the six triggers that feed it. Kept: all recorded data and the append-only guards, so history is
-- intact. To bring it back: re-enable the triggers below and cron.schedule('ipfx-e8-simulator','* * * * *', ...e8_sim_tick()).
begin;
set local lock_timeout = '3s';
select cron.unschedule('ipfx-e8-simulator');
alter table public.trades disable trigger e8_sim_capture;
alter table public.trades disable trigger e8_close_intent_capture;
alter table public.e8_sim_events disable trigger e8_event_quote_capture;
alter table public.order_audit_events disable trigger ipfx_sim_decision_capture;
alter table public.pending_orders disable trigger ipfx_sim_pending_capture;
alter table public.ipfx_sim_pending_events disable trigger e8_pending_quote_capture;
commit;
