-- 2 Dec 2026: the Oracle risk watcher marked every position at the raw feed bid/ask, but the database marks Infinity v2/v3 positions at
-- mid +/- half a reference width (reference spread x markup), which is wider on some symbols (up to ~3x on BTC, ~1.4x on GBPUSD) and
-- narrower on others. Last night's 24-hour test (risk_shadow_verdict) caught the result: an account fell through its daily floor on the
-- database's equity while the hub's equity was still above the flag band, so the hub never asked the engine to check it.
-- The full snapshot now also carries each symbol's current reference width (same rule as infinity_v2_price) so the hub can mark the same
-- way. Nothing else in the snapshot changes; per-account snapshots do not carry widths.
begin;
-- The snapshot looks at the last minute of reference quotes every 30 s. The table has 200k+ rows and no index on time (only per account and
-- symbol), so that lookup scanned it all (70-190 ms warm, 2-3 s cold). A plain index on time makes it a few rows. Built in a quiet hour.
create index if not exists e8_reference_received_at on public.e8_reference_quotes (received_at);
CREATE OR REPLACE FUNCTION public.hub_snapshot(p_secret text, p_account uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare ids uuid[]; defaults jsonb; max_age numeric; since timestamptz;
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  select rules into defaults from public.infinity_rules_versions where id = 'infinity_v2';
  select reference_max_age_ms / 1000.0 into max_age from public.infinity_v2_settings where singleton;
  max_age := coalesce(max_age, 60); since := clock_timestamp() - make_interval(secs => max_age);
  if p_account is not null then ids := array[p_account];
  else
    select array_agg(distinct x) into ids from (
      select account_id x from public.trades where status = 'open'
      union select account_id from public.pending_orders where status = 'pending') q;
  end if;
  return jsonb_build_object(
    'at', now(),
    'sl_deadline_seconds', (select sl_deadline_seconds from public.ab_settings limit 1),
    'width_max_age_ms', round(max_age * 1000),
    -- Full snapshots only: the reference width the database marks Infinity v2/v3 positions with (same rule as infinity_v2_price).
    'widths', case when p_account is null then coalesce((select jsonb_object_agg(z.symbol, jsonb_build_object('w', z.w, 'at', z.at_ms)) from (
        select distinct on (e.symbol) e.symbol,
          (e.ask - e.bid) * coalesce(p.spread_markup, (defaults->>'default_spread_markup')::numeric) w,
          (extract(epoch from e.received_at) * 1000)::bigint at_ms
        from public.e8_reference_quotes e
        join public.e8_monitor_profiles m on m.account_id = e.account_id and m.enabled
        left join public.infinity_v2_pricing_profiles p on p.symbol = e.symbol
        where e.received_at between since and clock_timestamp() and e.requested_at >= since and e.ask > e.bid
        order by e.symbol, e.received_at desc) z), '{}'::jsonb) end,
    'accounts', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'status', a.status,
        'rules_version',a.rules_version,'v2_stop_deadline_seconds',case when public.infinity_v2_family(a.rules_version) and coalesce((a.infinity_rules_snapshot->>'stop_required')::boolean,true) then (a.infinity_rules_snapshot->>'stop_deadline_seconds')::int end, 'balance', a.balance, 'starting_balance', a.starting_balance,
        'max_drawdown_pct', a.max_drawdown_pct, 'daily_loss_pct', a.daily_loss_pct, 'day_start_equity', a.day_start_equity,
        'day_start_date', a.day_start_date, 'drawdown_mode', a.drawdown_mode, 'trailing_peak', a.trailing_peak,
        'total_paid_out', a.total_paid_out, 'venue', a.venue, 'challenge_type', a.challenge_type,
        'revoked', a.access_revoked_at is not null))
      from public.trading_accounts a where a.id = any(coalesce(ids, '{}'))), '[]'::jsonb),
    'trades', coalesce((select jsonb_agg(jsonb_build_object(
        'id', t.id, 'account_id', t.account_id, 'symbol', t.symbol, 'side', t.side, 'volume', t.volume,
        'open_price', t.open_price, 'sl', t.sl, 'tp', t.tp, 'trail_distance', t.trail_distance, 'opened_at', t.opened_at))
      from public.trades t where t.status = 'open' and t.account_id = any(coalesce(ids, '{}'))), '[]'::jsonb),
    'pending', coalesce((select jsonb_agg(jsonb_build_object(
        'id', o.id, 'account_id', o.account_id, 'symbol', o.symbol, 'side', o.side, 'order_type', o.order_type,
        'trigger_price', o.trigger_price, 'expires_at', o.expires_at))
      from public.pending_orders o where o.status = 'pending' and o.account_id = any(coalesce(ids, '{}'))), '[]'::jsonb)
  );
end $function$
;

commit;
