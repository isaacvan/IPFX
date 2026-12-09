-- Infinity v3 simple Stage 2 (owner decision 9 Dec 2026, Terms 2.8). Runs whose Stage 1 starts from 10 Dec 2026 00:00 UTC
-- (new runs and restarts) get a Stage 2 that uses the same one-step checks as Stage 1 on a US$100,000 account: 10% target, 6% fixed drawdown, 2% daily loss, profit
-- counted up to 1% a day, 10 winning days of at least 0.5%, the 3 best trades at most 50% of the profit, no stop loss or
-- risk limit (Stage 1 size limits), no weekend holding, and identity before Stage 3. Runs started earlier keep the
-- Stage 2 and 3 they signed up for (Terms section 18); Stage 3 of the new runs has no lifetime score (below). Simulated
-- against today's Stage 2 (results in the owner's Stage 2 rules doc; the trader data behind them stays off the repo).
begin;

create or replace function public.infinity_weekend_window(p_at timestamptz) returns boolean
language sql immutable set search_path='' as $$
 select case extract(isodow from p_at at time zone 'UTC')::int
  when 5 then (p_at at time zone 'UTC')::time>=time '20:45'
  when 6 then true
  when 7 then (p_at at time zone 'UTC')::time<time '21:00'
  else false end
$$;
revoke all on function public.infinity_weekend_window(timestamptz) from public, anon, authenticated;
grant execute on function public.infinity_weekend_window(timestamptz) to service_role;

create or replace function public.infinity_v3_entry_check(a public.trading_accounts, p_symbol text, p_risk numeric, p_kind text)
returns void language plpgsql stable security definer set search_path='' as $$
declare r jsonb:=a.infinity_rules_snapshot; now_ts timestamptz:=clock_timestamp(); today date:=(clock_timestamp() at time zone 'UTC')::date;
 mins int; losses int; eq numeric; day_start numeric; med numeric; hist int; t time:=(clock_timestamp() at time zone 'UTC')::time;
begin
 if a.rules_version is distinct from 'infinity_v3' then return; end if;
 mins:=(r->>'news_blackout_minutes')::int;
 if mins is not null and coalesce(current_setting('ipfx.auto_stop',true),'')<>'on' and exists(select 1 from public.macro_calendar_events e
   where e.importance>=3 and e.currency=any(public.infinity_v3_symbol_currencies(p_symbol))
   and e.event_at between now_ts-make_interval(mins=>mins) and now_ts+make_interval(mins=>mins)) then
   raise exception 'NEWS_BLACKOUT';
 end if;
 if p_kind='edit' then return; end if;
 -- Terms 2.8: no weekend holding on rules that say so. No new orders or pending orders from Friday 20:45 to Sunday 21:00 UTC;
 -- the engine closes open positions and cancels pending orders in the same window.
 if coalesce((r->>'no_weekend_holding')::boolean,false) and public.infinity_weekend_window(now_ts) then raise exception 'WEEKEND_CLOSED'; end if;
 if r ? 'rollover_blackout' and t>=(r->'rollover_blackout'->>0)::time and t<(r->'rollover_blackout'->>1)::time then raise exception 'ROLLOVER_WINDOW'; end if;
 if (r->>'cooldown_after_loss_seconds') is not null and exists(select 1 from public.trades x where x.account_id=a.id and x.status='closed'
   and coalesce(x.pnl,0)<0 and x.closed_at>now_ts-make_interval(secs=>(r->>'cooldown_after_loss_seconds')::int)) then raise exception 'LOSS_COOLDOWN'; end if;
 if (r->>'daily_pause_losses') is not null then
   select count(distinct coalesce(x.infinity_group_id,x.id)) into losses from public.trades x where x.account_id=a.id and x.status='closed'
     and coalesce(x.pnl,0)<0 and (x.closed_at at time zone 'UTC')::date=today;
   if losses>=(r->>'daily_pause_losses')::int then raise exception 'DAILY_PAUSE'; end if;
 end if;
 if (r->>'daily_pause_pct') is not null then
   eq:=public.fn_infinity_quote_equity(a.id);
   day_start:=case when a.day_start_date is distinct from today then a.balance else a.day_start_equity end;
   if eq is not null and day_start-eq>=a.starting_balance*(r->>'daily_pause_pct')::numeric/100 then raise exception 'DAILY_PAUSE'; end if;
 end if;
 if (r->>'size_jump_multiple') is not null and p_risk is not null and p_risk>0 then
   select count(*), percentile_cont(0.5) within group (order by z.initial_risk_usd) into hist, med from (
     select x.initial_risk_usd from public.trades x where x.account_id=a.id and x.parent_trade_id is null and x.initial_risk_usd>0
     order by x.opened_at desc limit coalesce((r->>'size_jump_lookback')::int,20)) z;
   if hist>=coalesce((r->>'size_jump_min_history')::int,5) and p_risk>med*(r->>'size_jump_multiple')::numeric+0.01 then raise exception 'SIZE_JUMP_LIMIT'; end if;
 end if;
end $$;
revoke all on function public.infinity_v3_entry_check(public.trading_accounts,text,numeric,text) from public,anon,authenticated;

CREATE OR REPLACE FUNCTION public.infinity_v3_progress(p_account uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts; r jsonb; unmet text[]:='{}'; target numeric; profit numeric:=0; best numeric:=0; top3 numeric:=0;
 n int:=0; ndays int:=0; stage_days numeric[]; life_days numeric[]; life_n int:=0; s_score numeric; l_score numeric; hold boolean;
 id_required boolean:=false; out jsonb; cap numeric; sdf numeric; excl text[]; perf boolean:=false; need int; per_day numeric;
 m numeric; sd numeric; thr numeric; d_need numeric; raw numeric:=0; simple boolean;
begin
 select * into a from public.trading_accounts where id=p_account;
 if a.rules_version is distinct from 'infinity_v3' then return jsonb_build_object('applies',false); end if;
 r:=a.infinity_rules_snapshot; simple:=a.stage=1 or coalesce((r->>'one_step')::boolean,false); cap:=coalesce((r->>'score_r_cap')::numeric,5); sdf:=coalesce((r->>'sd_floor')::numeric,0.5);
 target:=round(a.starting_balance*(r->>'target_pct')::numeric/100,2);
 hold:=coalesce(public.infinity_v2_review_hold(a.id),true);
 excl:=array(select jsonb_array_elements_text(coalesce(r->'uncounted_symbols','[]'::jsonb)));
 if exists(select 1 from public.trades where account_id=a.id and status='open') or exists(select 1 from public.pending_orders where account_id=a.id and status='pending')
 then unmet:=array_append(unmet,'NOT_FLAT'); end if;
 select count(*) filter (where g.valid) into n from public.infinity_v2_groups_result(a.id) g;

 if simple then
   -- Stage 1, and from 10 Dec 2026 (Terms 2.8) Stage 2 runs whose rules say one_step: the same simple checks.
   -- 28 Nov 2026: profit above daily_profit_cap_pct of the starting balance in one UTC day (by close time) does not count
   -- toward the target; losing days count in full. Without the key it is plain closed profit.
   if (r->>'daily_profit_cap_pct') is not null then
     select coalesce(sum(least(p, a.starting_balance*(r->>'daily_profit_cap_pct')::numeric/100)),0),
            count(*) filter (where p>0 and p>=a.starting_balance*coalesce((r->>'min_day_profit_pct')::numeric,0)/100) into profit, ndays
       from (select (t.closed_at at time zone 'UTC')::date d, sum(coalesce(t.pnl,0)) p from public.trades t
              where t.account_id=a.id and t.status='closed' and t.opened_at>=a.rules_effective_at group by 1) z;
   else
     profit:=a.balance-a.starting_balance;
   end if;
   if profit<target or a.balance<a.starting_balance+target then unmet:=array_append(unmet,'PROFIT_TARGET'); end if;
   -- 1 Dec 2026 amendment (runs created from then): at least min_trading_days winning days (UTC close day), each with closed
   -- profit of at least min_day_profit_pct of the starting balance. Snapshots without the amendment (minimum 0) are unchanged.
   if ndays<coalesce((r->>'min_trading_days')::int,0) then unmet:=array_append(unmet,'TRADING_DAYS'); end if;
   -- Terms 2.8 one-step Stage 2: the 3 most profitable trades (a trade = entries on one instrument and direction joined
   -- within the group gap, partial closes included) may make at most top3_share of the closed profit of the stage.
   if a.stage>1 and (r->>'top3_share') is not null then
     select coalesce(sum(coalesce(t.pnl,0)),0) into raw from public.trades t
      where t.account_id=a.id and t.status='closed' and t.opened_at>=a.rules_effective_at;
     select coalesce(sum(z.p),0) into top3 from (select sum(coalesce(t.pnl,0)) p from public.trades t
      where t.account_id=a.id and t.status='closed' and t.opened_at>=a.rules_effective_at
      group by coalesce(t.infinity_group_id,t.id) having sum(coalesce(t.pnl,0))>0 order by 1 desc limit 3) z;
     if raw<=0 or top3>(r->>'top3_share')::numeric*raw then unmet:=array_append(unmet,'TOP_TRADES'); end if;
   end if;
   if a.stage=2 and coalesce((select s.stage3_requires_kyc from public.infinity_v2_settings s where s.singleton),true)
      and not exists(select 1 from public.trader_kyc k where k.user_id=a.user_id and k.status='verified') then
     id_required:=true; unmet:=array_append(unmet,'IDENTITY_VERIFICATION');
   end if;
 elsif a.stage in (2,3) then
   -- counted profit by day of the counted trade's first entry; short holds and uncounted symbols add losses only
   with legs as (
     select t.pnl, t.symbol, coalesce(grp.opened,t.opened_at) opened, t.infinity_group_id gid,
       (t.pnl>0 and ((t.closed_at-t.opened_at)<make_interval(secs=>coalesce((r->>'min_hold_seconds')::int,0)) or t.symbol=any(excl))) zeroed
     from public.trades t
     left join lateral(select min(x.opened_at) opened from public.trades x where x.account_id=a.id and x.infinity_group_id=t.infinity_group_id) grp on t.infinity_group_id is not null
     where t.account_id=a.id and t.status='closed' and t.opened_at>=a.rules_effective_at),
   days as (select (opened at time zone 'UTC')::date d, sum(case when zeroed then 0 else coalesce(pnl,0) end) p from legs group by 1),
   grp as (select gid, sum(case when zeroed then 0 else coalesce(pnl,0) end) p from legs where gid is not null group by 1)
   select coalesce((select sum(p) from days),0), greatest(0,coalesce((select max(p) from days),0)),
          coalesce((select sum(p) from (select p from grp where p>0 order by p desc limit 3) z),0)
   into profit, best, top3;
   -- per-day capped R for this stage
   select array_agg(dr order by d), count(*) into stage_days, ndays from (
     select (o.opened at time zone 'UTC')::date d, sum(least(g.r,cap)) dr
     from public.infinity_v2_groups_result(a.id) g join public.infinity_v2_groups s on s.id=g.group_id
     join lateral(select min(t.opened_at) opened from public.trades t where t.infinity_group_id=g.group_id) o on true
     where g.valid and not (s.symbol=any(excl)) group by 1) z;
   n:=(select count(*) from public.infinity_v2_groups_result(a.id) g join public.infinity_v2_groups s on s.id=g.group_id where g.valid and not (s.symbol=any(excl)));
   -- lifetime: every v3 Stage 2/3 account of this trader (failed runs included)
   select array_agg(dr order by d), coalesce(sum(k),0) into life_days, life_n from (
     select (o.opened at time zone 'UTC')::date d, sum(least(g.r,cap)) dr, count(*) k
     from public.trading_accounts v
     cross join lateral public.infinity_v2_groups_result(v.id) g
     join public.infinity_v2_groups s on s.id=g.group_id
     join lateral(select min(t.opened_at) opened from public.trades t where t.infinity_group_id=g.group_id) o on true
     where v.user_id=a.user_id and v.rules_version='infinity_v3' and v.stage in (2,3) and g.valid and not (s.symbol=any(excl)) group by 1) z;
   s_score:=public.infinity_v3_day_score(stage_days,sdf); l_score:=public.infinity_v3_day_score(life_days,sdf);
   if profit<target or a.balance<a.starting_balance+target then unmet:=array_append(unmet,'PROFIT_TARGET'); end if;
   if n<coalesce((r->>'min_counted_trades')::int,0) then unmet:=array_append(unmet,'COUNTED_TRADES'); end if;
   if ndays<coalesce((r->>'min_trading_days')::int,0) then unmet:=array_append(unmet,'TRADING_DAYS'); end if;
   if (r->>'stage_score') is not null and coalesce(s_score,-99)<(r->>'stage_score')::numeric then unmet:=array_append(unmet,'STAGE_SCORE'); end if;
   if (r->>'lifetime_score') is not null and coalesce(l_score,-99)<(r->>'lifetime_score')::numeric then unmet:=array_append(unmet,'LIFETIME_SCORE'); end if;
   if (r->>'best_day_share') is not null and (profit<=0 or best/profit>(r->>'best_day_share')::numeric) then unmet:=array_append(unmet,'BEST_DAY'); end if;
   if (r->>'top3_share') is not null and (profit<=0 or top3/profit>(r->>'top3_share')::numeric) then unmet:=array_append(unmet,'TOP_TRADES'); end if;
   if a.stage=2 and coalesce((select s.stage3_requires_kyc from public.infinity_v2_settings s where s.singleton),true)
      and not exists(select 1 from public.trader_kyc k where k.user_id=a.user_id and k.status='verified') then
     id_required:=true; unmet:=array_append(unmet,'IDENTITY_VERIFICATION');
   end if;
   -- estimate of counted trades still needed at the current edge (largest of the minimum and both score thresholds)
   per_day:=case when ndays>0 then n::numeric/ndays else 3 end; need:=greatest(0,coalesce((r->>'min_counted_trades')::int,0)-n);
   select avg(x), stddev_samp(x) into m, sd from unnest(coalesce(stage_days,'{}'::numeric[])) x;
   thr:=(r->>'stage_score')::numeric;
   if thr is not null and m>0 then d_need:=power(thr*greatest(coalesce(sd,0),sdf)/m,2); need:=greatest(need,ceil(d_need*per_day)::int-n); end if;
   select avg(x), stddev_samp(x) into m, sd from unnest(coalesce(life_days,'{}'::numeric[])) x;
   thr:=(r->>'lifetime_score')::numeric;
   if thr is not null and m>0 then d_need:=power(thr*greatest(coalesce(sd,0),sdf)/m,2); need:=greatest(need,ceil(d_need*per_day)::int-life_n); end if;
 elsif a.stage=4 then
   select exists(select 1 from(select sum(g.pnl) over(order by g.closed_at,g.group_id rows between ((r->>'performance_window')::int-1) preceding and current row) loss,
    count(*) over(order by g.closed_at,g.group_id rows between ((r->>'performance_window')::int-1) preceding and current row) k from public.infinity_v2_groups_result(a.id) g where g.valid) w
    where w.k=(r->>'performance_window')::int and w.loss<=-a.starting_balance*(r->>'performance_loss_pct')::numeric/100) into perf;
   if perf then unmet:=array_append(unmet,'PERFORMANCE_BREACH'); end if;
 end if;
 if hold then unmet:=array_append(unmet,'INTEGRITY_REVIEW'); end if;
 out:=jsonb_build_object('applies',true,'version','infinity_v3','eligible',cardinality(unmet)=0,'unmet',unmet,'n',n,'score',s_score,
  'combined_score',l_score,'run_n',life_n,'run_score',l_score,'lifetime_n',life_n,'lifetime_score',l_score,'score_basis','day',
  'days',ndays,'min_days',(r->>'min_trading_days')::int,'counted_profit',profit,'target',target,
  'best_day_share',case when profit>0 then best/profit end,'top3_share',case when simple and a.stage>1 then case when raw>0 then top3/raw end when profit>0 then top3/profit end,
  'trades_needed',need,'rules',r,'performance_breach',perf,'integrity_hold',hold,'identity_required',id_required,
  'target_baseline',a.starting_balance);
 insert into public.infinity_v2_progress_cache(account_id,result,dirty,updated_at) values(a.id,out,false,clock_timestamp())
 on conflict(account_id) do update set result=excluded.result,dirty=false,updated_at=excluded.updated_at;
 return out;
end $function$;

-- A run keeps the later stages it signed up for: Stage 2+ amendments apply to runs whose Stage 1 started from their time.
CREATE OR REPLACE FUNCTION public.infinity_v2_assign_version()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare parent public.trading_accounts; settings public.infinity_v2_settings; stage_rules jsonb; amend record; run_start timestamptz;
begin
 if tg_op='UPDATE' then
   if new.rules_version is distinct from old.rules_version then
     if old.rules_version is distinct from 'infinity_v1' or new.rules_version is distinct from 'infinity_v2'
        or not exists(select 1 from public.infinity_v2_switches s where s.account_id=old.id and s.user_id=old.user_id
          and s.switched_at=new.rules_effective_at) then raise exception 'RULES_VERSION_IMMUTABLE';end if;
   elsif new.rules_effective_at is distinct from old.rules_effective_at or new.infinity_rules_snapshot is distinct from old.infinity_rules_snapshot then
     raise exception 'RULES_SNAPSHOT_IMMUTABLE';
   end if;
   return new;
 end if;
 if new.challenge_type is distinct from 'infinity' then return new;end if;
 select * into settings from public.infinity_v2_settings where singleton;
 if new.stage>1 then
   select * into parent from public.trading_accounts where id=new.funded_from_account_id;
   if not found then
     if settings.infinity_v2_enabled then raise exception 'INFINITY_PARENT_REQUIRED';end if;
     new.rules_version:='infinity_v1';
   else
     if (settings.infinity_v2_enabled or public.infinity_v2_family(parent.rules_version)) and (parent.challenge_type<>'infinity' or parent.user_id is distinct from new.user_id
       or new.stage<>parent.stage+1) then raise exception 'INFINITY_PARENT_REQUIRED';end if;
     new.rules_version:=parent.rules_version;
   end if;
 else
   new.rules_version:=case
     when settings.infinity_v3_enabled and clock_timestamp()>=settings.v3_cutover_at then 'infinity_v3'
     when settings.infinity_v2_enabled and clock_timestamp()>=settings.cutover_at then 'infinity_v2'
     else 'infinity_v1' end;
 end if;
 if public.infinity_v2_family(new.rules_version) then
   select rules || (rules->'stages'->new.stage::text) into stage_rules from public.infinity_rules_versions where id=new.rules_version;
   if stage_rules is null then raise exception 'V2_RULES_MISSING';end if;
   -- Dated amendments apply to runs created at or after their effective time (oldest first, later ones win). From
   -- 9 Dec 2026 (Terms 2.8, section 18): an amendment to Stage 2 or later applies only to runs whose Stage 1 started at
   -- or after its effective time, so a run keeps the later stages it signed up for.
   run_start:=clock_timestamp();
   if new.stage>1 then
     with recursive chain as (
       select t.id, t.stage, t.funded_from_account_id, t.rules_effective_at, 1 depth from public.trading_accounts t where t.id=new.funded_from_account_id
       union all
       select t.id, t.stage, t.funded_from_account_id, t.rules_effective_at, c.depth+1 from public.trading_accounts t join chain c on t.id=c.funded_from_account_id
        where c.stage>1 and c.depth<10)
     select coalesce((select c.rules_effective_at from chain c where c.stage=1 order by c.depth limit 1), parent.rules_effective_at, '-infinity'::timestamptz)
       into run_start;
   end if;
   for amend in select m.patch from public.infinity_rules_amendments m
     where m.rules_version=new.rules_version and m.stage=new.stage and m.effective_at<=clock_timestamp()
       and (m.stage=1 or m.effective_at<=run_start) order by m.effective_at, m.id loop
     stage_rules:=stage_rules||amend.patch;
   end loop;
   new.infinity_rules_snapshot:=stage_rules;
   new.rules_effective_at:=clock_timestamp();
 end if;
 return new;
end $function$;

-- The rules key list stays append-only: one dated Stage 2 amendment, merged into runs created from its effective time.
insert into public.infinity_rules_amendments(rules_version, stage, effective_at, patch, note)
select 'infinity_v3', 2, '2026-12-10 00:00:00+00', '{"one_step":true,"starting_balance":100000,"target_pct":10,"max_drawdown_pct":6,"drawdown_mode":"static","daily_loss_pct":2,
  "daily_profit_cap_pct":1,"min_trading_days":10,"min_day_profit_pct":0.5,"top3_share":0.5,"no_weekend_holding":true,
  "best_day_share":null,"stage_score":null,"lifetime_score":null,"combined_score":null,"min_counted_trades":0,
  "risk_pct":null,"risk_limit":false,"stop_required":false,"min_hold_seconds":0,"stop_pause_seconds":0,"stop_spread_multiple":1,
  "uncounted_symbols":[],"order_burst_limit":20,"max_lots_per_order":50,"max_lots_per_order_symbols":{"XAUUSD":20},
  "max_open_positions":100,"max_pending_orders":100,"max_open_and_pending":100,"max_requests_per_day":2000,"max_positions_per_day":2000,
  "daily_pause_pct":null,"daily_pause_losses":null,"cooldown_after_loss_seconds":null,"news_blackout_minutes":null,"rollover_blackout":null,
  "size_jump_multiple":null,"size_jump_lookback":null,"size_jump_min_history":null}'::jsonb,
  'Owner 9 Dec 2026: simple one-step Stage 2 on US$100,000 (Terms 2.8)'
where not exists (select 1 from public.infinity_rules_amendments where rules_version='infinity_v3' and stage=2 and effective_at='2026-12-10 00:00:00+00');

-- Stage 3's lifetime score was built from Stage 2's scored (stop-loss) trades, which the simple Stage 2 no longer has. Stage 3
-- of runs started from the same time drops the lifetime score; every other Stage 3 requirement stays (stage score 1.5, 60
-- counted trades, 15 trading days, best day 35%, top 3 wins 40%, 0.5% risk with a stop). Simulated: Stage 2 + Stage 3
-- together still pass fewer losing and break-even traders than today's Stage 2 + Stage 3.
insert into public.infinity_rules_amendments(rules_version, stage, effective_at, patch, note)
select 'infinity_v3', 3, '2026-12-10 00:00:00+00', '{"lifetime_score":null}'::jsonb,
  'Owner 9 Dec 2026: Stage 3 has no lifetime score once Stage 2 is the simple one-step stage (Terms 2.8)'
where not exists (select 1 from public.infinity_rules_amendments where rules_version='infinity_v3' and stage=3 and effective_at='2026-12-10 00:00:00+00');

commit;
