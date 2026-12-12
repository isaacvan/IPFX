-- Flipped book paper test (owner request 12 Dec 2026). The book itself runs on the Oracle hub (hub/flip-book.mjs) and keeps its
-- records there, so the database only answers this one small read every 10 minutes (about 18 ms):
--   traders  v3 traders whose first 72 hours of trading are over, with the closed result of those 72 hours (losers only)
--            and their v3 account ids, so the hub can tell which live trade events to flip.
--   blocked  every broker account id IPFX already uses (E8 ladder/monitor accounts, book destinations, the price-feed
--            account). The hub refuses to place a paper order on any of them.
create or replace function public.flip_book_traders(p_secret text, p_hours int default 72)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_traders jsonb; v_blocked jsonb;
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  if p_hours is null or p_hours < 1 or p_hours > 720 then raise exception 'bad hours'; end if;
  with v3 as (
    select t.user_id, t.account_id, t.opened_at, t.closed_at, t.pnl, t.status
    from trades t join trading_accounts a on a.id = t.account_id
    where a.rules_version = 'infinity_v3' and a.challenge_type = 'infinity'
      and coalesce(a.phase, '') <> 'demo' and coalesce(a.status, '') <> 'demo' and t.volume > 0
  ), f as (select user_id, min(opened_at) first_at from v3 group by user_id),
  e as (
    select f.user_id, f.first_at,
      coalesce(sum(v.pnl) filter (where v.status = 'closed' and v.closed_at < f.first_at + make_interval(hours => p_hours)), 0) early
    from f join v3 v using (user_id) group by f.user_id, f.first_at
  )
  select coalesce(jsonb_agg(jsonb_build_object('u', e.user_id, 'f', (extract(epoch from e.first_at) * 1000)::bigint, 'e', round(e.early::numeric, 2),
    'a', (select coalesce(jsonb_agg(a.id), '[]'::jsonb) from trading_accounts a where a.user_id = e.user_id and a.rules_version = 'infinity_v3'
          and a.challenge_type = 'infinity' and coalesce(a.phase, '') <> 'demo' and coalesce(a.status, '') <> 'demo'))), '[]'::jsonb)
  into v_traders
  from e where e.early < 0 and e.first_at + make_interval(hours => p_hours) < now();

  select coalesce(jsonb_agg(distinct x.id), '[]'::jsonb) into v_blocked from (
    select account_id::text id from ladder_accounts where account_id is not null
    union select account_id::text from team_book_destinations where account_id is not null
    union select tradelocker_account_id::text from tradelocker_demo_connections
  ) x;
  return jsonb_build_object('traders', v_traders, 'blocked', v_blocked, 'at', now());
end $$;
revoke all on function public.flip_book_traders(text, int) from public, authenticated;
grant execute on function public.flip_book_traders(text, int) to anon, service_role;
