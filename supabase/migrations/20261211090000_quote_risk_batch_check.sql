-- Cheaper per-price loss check (11 Dec 2026, owner: "a lot more efficient ... not too much stress on the supabase").
--
-- Every price write (about 6 a second) ran the full, row-locking check on every Infinity account with an open trade in that
-- market, one account at a time, looking the same prices up again for every trade. That was about 73% of all database time.
-- Now one query prices each market once and values every affected account together. Only an account that could need action
-- gets the full check: at or near a loss limit, a new UTC day, a moved drawdown peak, or anything unusual or unpriced.
-- The full check (fn_enforce_infinity_from_quotes) is unchanged and is still the only thing that decides a breach, and the
-- checks still run on every price write. If the combined query ever fails, every account gets the full check as before.
--
-- To go back: re-run fn_infinity_on_persisted_quotes from 20261201200000_risk_breach_shadow_test.sql.
begin;

-- Same valuation as fn_infinity_quote_equity, for many accounts at once (null = a position could not be priced).
create or replace function public.fn_infinity_quote_equities(p_accounts uuid[])
returns table(account_id uuid, equity numeric)
language sql stable security definer set search_path to '' as $function$
 with t as materialized(
  select a.id account_id,a.balance,public.infinity_v2_family(a.rules_version) v2,
   t.id,t.symbol,t.side,t.volume,t.open_price
  from public.trading_accounts a left join public.trades t on t.account_id=a.id and t.status='open'
  where a.id=any(p_accounts)
 ), px as materialized(
  -- one lookup per market, whatever the number of trades in it
  select s.symbol,public.infinity_v2_price(s.symbol) p from (select distinct t.symbol from t where t.v2 and t.id is not null) s
 ), marks as(
  select t.account_id,t.balance,t.id,
   case when t.id is null then 0
    when s.contract_size>0 and s.contract_size<1e20 and t.volume>0 and t.volume<1e20
     and t.open_price>0 and t.open_price<1e20 and q.bid>0 and q.ask>=q.bid and q.ask<1e20
     and q.received_at between clock_timestamp()-interval '30 seconds' and clock_timestamp()+interval '2 seconds'
    then (case when t.side='buy' then (case when t.v2 then (px.p->>'bid')::numeric else q.bid end)-t.open_price
      when t.side='sell' then t.open_price-(case when t.v2 then (px.p->>'ask')::numeric else q.ask end) end)*t.volume*s.contract_size*
     case when s.quote_currency='USD' then 1
      when fx.bid>0 and fx.ask>=fx.bid and fx.ask<1e20 and fx.mid between fx.bid and fx.ask
       and fx.received_at between clock_timestamp()-interval '30 seconds' and clock_timestamp()+interval '2 seconds'
      then case when s.quote_currency='GBP' then fx.mid else 1/fx.mid end end end value
  from t
  left join px on px.symbol=t.symbol
  left join public.symbol_specs s on s.symbol=t.symbol
  left join public.live_quotes q on q.symbol=t.symbol
  left join public.live_quotes fx on fx.symbol=case s.quote_currency when 'JPY' then 'USDJPY'
   when 'GBP' then 'GBPUSD' when 'CAD' then 'USDCAD' when 'CHF' then 'USDCHF' end
 )
 select marks.account_id,case when marks.balance>-1e20 and marks.balance<1e20 and count(*) filter(where marks.value is null)=0
  then round(marks.balance+coalesce(sum(marks.value),0),2) end
 from marks group by marks.account_id,marks.balance;
$function$;
revoke all on function public.fn_infinity_quote_equities(uuid[]) from public,anon,authenticated;
grant execute on function public.fn_infinity_quote_equities(uuid[]) to service_role;

create or replace function public.fn_infinity_on_persisted_quotes()
 returns trigger language plpgsql security definer set search_path to '' as $function$
declare who uuid; result jsonb; checked int:=0; unavailable int:=0; errors int:=0;
 affected uuid[]; full_check uuid[]; changed text[];
 today date:=(clock_timestamp() at time zone 'UTC')::date;
begin
 select array_agg(c.symbol) into changed from changed_quotes c;
 if changed is null then return null;end if;
 perform set_config('ipfx.risk_caller','quote_trigger',true);

 select array_agg(distinct a.id) into affected
 from public.trades t join public.trading_accounts a on a.id=t.account_id
 left join public.symbol_specs s on s.symbol=t.symbol
 where t.status='open' and a.challenge_type='infinity' and a.status='active' and a.access_revoked_at is null
  and coalesce(a.venue,'ipfx')='ipfx'
  and (t.symbol=any(changed) or case s.quote_currency when 'JPY' then 'USDJPY' when 'GBP' then 'GBPUSD'
   when 'CAD' then 'USDCAD' when 'CHF' then 'USDCHF' end=any(changed));

 full_check:=affected;
 if affected is not null then
  begin
   -- Everything that is not clearly fine (a null anywhere included) goes to the full check.
   select array_agg(x.id) into full_check from (
    select a.id,
     e.equity is not null
     and a.phase is distinct from 'demo'
     and a.starting_balance>0 and a.starting_balance<1e20
     and a.max_drawdown_pct>0 and a.max_drawdown_pct<=100 and a.daily_loss_pct>0 and a.daily_loss_pct<=100
     and m.mode in('static','trailing_intraday','trailing_eod','trailing_balance','trailing_balance_lock')
     and a.day_start_date=today and a.day_start_equity>-1e20 and a.day_start_equity<1e20
     and a.trailing_peak=p.peak and p.peak<1e20
     and coalesce(a.total_paid_out,0)>=0 and coalesce(a.total_paid_out,0)<1e20
     -- the full check starts 5% of the daily allowance (at least $1) before the nearest limit
     and e.equity>greatest(
       case m.mode when 'static' then a.starting_balance*(1-a.max_drawdown_pct/100)
        when 'trailing_balance_lock' then least(p.peak-a.starting_balance*a.max_drawdown_pct/100,a.starting_balance)
        else p.peak-a.starting_balance*a.max_drawdown_pct/100 end-coalesce(a.total_paid_out,0),
       a.day_start_equity-a.starting_balance*a.daily_loss_pct/100)
      +greatest(1,a.starting_balance*a.daily_loss_pct/100*0.05) fine
    from public.trading_accounts a
    left join public.fn_infinity_quote_equities(affected) e on e.account_id=a.id
    cross join lateral(select coalesce(a.drawdown_mode,'static') mode) m
    cross join lateral(select greatest(coalesce(a.trailing_peak,a.starting_balance),a.starting_balance,
      case when m.mode='trailing_intraday' then e.equity end,
      case when m.mode in('trailing_balance','trailing_balance_lock') then a.balance end) peak) p
    where a.id=any(affected)) x
   where x.fine is not true;
   checked:=cardinality(affected)-coalesce(cardinality(full_check),0);
  exception when others then
   full_check:=affected;checked:=0;
  end;
 end if;

 for who in select u from unnest(full_check) u order by u
 loop
  begin
   result:=public.fn_enforce_infinity_from_quotes(who);
   if coalesce((result->>'checked')::boolean,false) then checked:=checked+1;
   elsif result->>'reason' in('MARK_UNAVAILABLE','RULES_UNAVAILABLE') then unavailable:=unavailable+1;end if;
  exception when others then errors:=errors+1;
  end;
 end loop;
 perform set_config('ipfx.risk_caller','',true);
 insert into public.ab_heartbeats(worker,ok,at,detail) values('infinity-quote-risk',errors=0 and unavailable=0,clock_timestamp(),
  jsonb_build_object('checked',checked,'full',coalesce(cardinality(full_check),0),'unavailable',unavailable,'errors',errors))
 on conflict(worker) do update set ok=excluded.ok,at=excluded.at,detail=excluded.detail;
 return null;
end $function$;

commit;
