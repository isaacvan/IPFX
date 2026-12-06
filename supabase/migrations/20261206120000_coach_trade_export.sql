-- 6 Dec 2026: IPFX Coach runs on the Oracle server. This is its only door into the database: a read of closed trades,
-- called once a day with the hub secret (new trades only; everything once a week). Nothing is written and nothing runs on a schedule here.
-- Row order must match fromRow() in hub/coach-analysis.mjs.
begin;
create or replace function public.hub_coach_trades(p_secret text, p_since timestamptz default null)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  return jsonb_build_object(
    'at', now(),
    'spreads', coalesce((select jsonb_object_agg(q.symbol, q.ask - q.bid) from public.live_quotes q where q.ask > q.bid), '{}'::jsonb),
    'rows', coalesce((select jsonb_agg(jsonb_build_array(
          t.id, t.parent_trade_id, t.user_id, t.account_id, t.symbol, t.side, t.volume, t.open_price, t.initial_sl, t.initial_risk_usd, t.pnl,
          (extract(epoch from t.opened_at) * 1000)::bigint, (extract(epoch from t.closed_at) * 1000)::bigint,
          a.starting_balance, (a.status = 'demo' or coalesce(a.phase, '') = 'demo')))
        from public.trades t join public.trading_accounts a on a.id = t.account_id
       where t.status = 'closed' and t.closed_at is not null and (p_since is null or t.closed_at >= p_since)
         and not exists (select 1 from public.account_deletion_requests d where d.user_id = t.user_id and d.status in ('pending', 'scheduled', 'erasing', 'erased'))
      ), '[]'::jsonb));
end $$;
revoke all on function public.hub_coach_trades(text, timestamptz) from public, authenticated;
grant execute on function public.hub_coach_trades(text, timestamptz) to anon;
commit;
