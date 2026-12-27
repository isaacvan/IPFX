-- Latest earnings for the public Payouts page (27 Dec 2026, owner: "whenever our traders make profit on the infinity
-- challenge no matter what stage it is shown in the earnings and ... keep their names anonymous ... through Oracle").
-- Read-only and only answers the Oracle hub (hub secret). The hub keeps the answer and serves every visitor from it.
-- Returns the latest trades (date, account size, amount) and daily totals: no name, user, account, trade, stage or instrument.
begin;

create or replace function public.public_earnings(p_secret text)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  return (
    with w as (   -- every winning trade that counts, no names
      select t.closed_at, t.pnl::numeric as pnl, a.starting_balance::int as account, a.user_id,
             coalesce(t.parent_trade_id, t.id) as trade
      from public.trades t join public.trading_accounts a on a.id = t.account_id
      where t.status = 'closed' and t.pnl >= 0.01 and t.closed_at is not null
        and t.closed_at - t.opened_at >= interval '60 seconds'   -- shorter trades do not count under the rules
        and a.challenge_type = 'infinity' and a.phase is distinct from 'demo' and a.status is distinct from 'demo'
        and a.investigation_hold is not true
        and not exists (select 1 from public.admins ad where ad.user_id = a.user_id)   -- the team's own testing
    )
    select jsonb_build_object(
      'rows', (select coalesce(jsonb_agg(jsonb_build_object('date', (q.closed_at at time zone 'utc')::date, 'account', q.account, 'amount', round(q.pnl, 2)) order by q.closed_at desc), '[]'::jsonb)
               from (select * from w where w.pnl >= 500 order by w.closed_at desc limit 100) q),   -- owner: list nothing under US$500
      'days', (select coalesce(jsonb_agg(jsonb_build_object('date', d.day, 'total', round(d.total, 2), 'count', d.n) order by d.day), '[]'::jsonb)
               from (select (w.closed_at at time zone 'utc')::date as day, sum(w.pnl) as total, count(distinct w.trade) as n from w group by 1) d),
      'traders', (select count(distinct w.user_id) from w),
      'top', (   -- the most one trader has made: wins less losses, across their accounts
        select coalesce(round(greatest(max(x.net), 0), 2), 0) from (
          select sum(t.pnl::numeric) as net
          from public.trades t join public.trading_accounts a on a.id = t.account_id
          where t.status = 'closed' and t.closed_at is not null
            and a.challenge_type = 'infinity' and a.phase is distinct from 'demo' and a.status is distinct from 'demo'
            and a.investigation_hold is not true
            and not exists (select 1 from public.admins ad where ad.user_id = a.user_id)
          group by a.user_id) x
      )
    )
  );
end $$;
revoke all on function public.public_earnings(text) from public, anon, authenticated;
grant execute on function public.public_earnings(text) to anon, service_role;

commit;
