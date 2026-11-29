-- Infinity v3: the December 2026 rules (owner decision 26 Nov 2026; plan in docs/infinity-v3/PLAN.md).
-- GATED: nothing changes for anyone until infinity_v2_settings.infinity_v3_enabled is switched on with published terms.
-- v3 is a member of the v2 family: every v2 check now reads public.infinity_v2_family(rules_version), so v1 and v2
-- accounts behave exactly as before. New behaviour is driven only by keys in the v3 rules snapshot.
begin;

-- 1. Versions, settings and drawdown mode --------------------------------------------------------------------------
alter table public.infinity_rules_versions drop constraint if exists infinity_rules_versions_id_check;
alter table public.infinity_rules_versions add constraint infinity_rules_versions_id_check check (id in ('infinity_v1','infinity_v2','infinity_v3'));
alter table public.infinity_v2_settings
  add column if not exists infinity_v3_enabled boolean not null default false,
  add column if not exists v3_cutover_at timestamptz not null default '2026-12-01T00:00:00Z',
  add column if not exists v3_terms_version text references public.platform_legal_documents(version);
alter table public.infinity_v2_settings drop constraint if exists infinity_v3_settings_check;
alter table public.infinity_v2_settings add constraint infinity_v3_settings_check check (not infinity_v3_enabled or (integration_ready and v3_terms_version is not null));
alter table public.trading_accounts drop constraint if exists trading_accounts_drawdown_mode_check;
alter table public.trading_accounts add constraint trading_accounts_drawdown_mode_check
  check (drawdown_mode = any (array['static','trailing_intraday','trailing_eod','trailing_balance','trailing_balance_lock']));

create or replace function public.infinity_v2_family(p_version text) returns boolean
language sql immutable set search_path='' as $$ select coalesce(p_version in ('infinity_v2','infinity_v3'), false) $$;

insert into public.infinity_rules_versions(id, rules) values ('infinity_v3', $json$
{"default_spread_markup":1.15,"group_gap_minutes":15,"max_open_positions":20,"max_pending_orders":20,"min_hold_seconds":300,
 "order_burst_limit":5,"order_burst_window_seconds":10,"reference_max_age_ms":3000,"score_r_cap":5,"sd_floor":0.5,"sl_strikes_max":3,
 "stop_deadline_seconds":30,"stop_pause_seconds":600,"stop_spread_multiple":8,"total_risk_multiple":3,"room_dd_share":0.2,"room_daily_share":0.25,
 "score_basis":"day","lifetime_scoring":true,"inactivity_days":60,
 "uncounted_symbols":["JPN225","BTCUSD","ETHUSD","LTCUSD","SOLUSD","ADAUSD","XRPUSD"],
 "leverage":{"forex":30,"metal":15,"index":15,"future":15,"energy":15,"crypto":1,"default":15},
 "stages":{
  "1":{"starting_balance":50000,"target_pct":8,"daily_loss_pct":2.5,"max_drawdown_pct":6,"drawdown_mode":"static","risk_pct":null,
       "stop_required":false,"risk_limit":false,"daily_profit_cap_pct":2,
       "max_lots_per_order":50,"max_lots_per_order_symbols":{"XAUUSD":20},"max_open_positions":100,"max_pending_orders":100,"max_open_and_pending":100,
       "max_positions_per_day":2000,"max_requests_per_day":2000,"order_burst_limit":20,
       "stop_spread_multiple":1,"stop_pause_seconds":0,"min_hold_seconds":0,
       "one_step":true,"min_counted_trades":0,"min_trading_days":0,"stage_score":null,"lifetime_score":null,"combined_score":null,"best_day_share":null,"top3_share":null},
  "2":{"starting_balance":5000,"target_pct":6,"daily_loss_pct":3,"max_drawdown_pct":8,"drawdown_mode":"static","risk_pct":0.5,
       "min_counted_trades":40,"min_trading_days":10,"stage_score":1.5,"lifetime_score":1.5,"combined_score":null,"best_day_share":0.40,"top3_share":0.50,
       "cooldown_after_loss_seconds":900,"daily_pause_losses":3,"daily_pause_pct":2,"news_blackout_minutes":5,"rollover_blackout":["21:55","22:15"],
       "size_jump_multiple":1.5,"size_jump_lookback":20,"size_jump_min_history":5},
  "3":{"starting_balance":10000,"target_pct":6,"daily_loss_pct":3,"max_drawdown_pct":8,"drawdown_mode":"static","risk_pct":0.5,
       "min_counted_trades":60,"min_trading_days":15,"stage_score":1.5,"lifetime_score":3.0,"combined_score":null,"best_day_share":0.35,"top3_share":0.40,
       "cooldown_after_loss_seconds":900,"daily_pause_losses":3,"daily_pause_pct":2,"news_blackout_minutes":5,"rollover_blackout":["21:55","22:15"],
       "size_jump_multiple":1.5,"size_jump_lookback":20,"size_jump_min_history":5},
  "4":{"starting_balance":25000,"target_pct":0,"daily_loss_pct":4,"max_drawdown_pct":10,"drawdown_mode":"static","risk_pct":0.75,
       "performance_loss_pct":2,"performance_window":40,"min_counted_trades":0,"stage_score":null,"combined_score":null,"best_day_share":null}}}
$json$::jsonb) on conflict (id) do nothing;

-- 2. Helpers -------------------------------------------------------------------------------------------------------
-- Drawdown floor for any mode. trailing_balance_lock: trails the highest closed balance and stops at the starting balance.
create or replace function public.infinity_dd_floor(a public.trading_accounts) returns numeric
language sql stable set search_path='' as $$
 select case coalesce(a.drawdown_mode,'static')
  when 'static' then a.starting_balance*(1-a.max_drawdown_pct/100)
  when 'trailing_balance_lock' then least(greatest(coalesce(a.trailing_peak,a.starting_balance),a.balance,a.starting_balance)-a.starting_balance*a.max_drawdown_pct/100,a.starting_balance)
  else greatest(coalesce(a.trailing_peak,a.starting_balance),a.balance)-a.starting_balance*a.max_drawdown_pct/100 end
  -coalesce(a.total_paid_out,0) $$;

-- Leverage cap divisor for margin. Without a leverage map (v2) it stays 100, as before.
create or replace function public.infinity_v3_leverage(p_rules jsonb, p_symbol text) returns numeric
language sql stable set search_path='' as $$
 select case when p_rules ? 'leverage' then coalesce(
   (p_rules->'leverage'->>(select s.asset_class from public.symbol_specs s where s.symbol=p_symbol))::numeric,
   (p_rules->'leverage'->>'default')::numeric, 15) else 100 end $$;

-- Currencies whose high-impact news blocks a symbol.
create or replace function public.infinity_v3_symbol_currencies(p_symbol text) returns text[]
language sql immutable set search_path='' as $$
 select case
  when p_symbol ~ '^[A-Z]{6}$' and p_symbol !~ '^(XAU|XAG|XPT|XPD|BTC|ETH|LTC|SOL|ADA|XRP)' then array[substr(p_symbol,1,3),substr(p_symbol,4,3)]
  when p_symbol in ('GER40','FRA40') then array['EUR']
  when p_symbol='UK100' then array['GBP']
  when p_symbol='JPN225' then array['JPY','USD']
  else array['USD'] end $$;

-- Stage 2/3 conduct checks. Raises the reason as an exception; does nothing for snapshots without the keys (v2, v3 Stage 1).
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


-- 3. v3 progress ----------------------------------------------------------------------------------------------------
-- Stage 1: one-step rules: closed profit >= target and flat. Nothing else.
-- Stages 2-3: counted trades (v2 grouping), score on trading days (sum of R capped at +score_r_cap per UTC day of the
-- counted trade's first entry), stage score and lifetime score (every v3 Stage 2/3 counted trade the trader has made,
-- failed runs included), minimum counted trades and trading days, best-day and top-3 shares of counted profit,
-- uncounted symbols (their profit never counts, their losses do), identity before Stage 3.
create or replace function public.infinity_v3_day_score(p_days numeric[], p_floor numeric) returns numeric
language sql immutable set search_path='' as $$
 select case when coalesce(array_length(p_days,1),0)<2 then null else
   avg(x)*sqrt(count(*))/greatest(coalesce(stddev_samp(x),0),p_floor) end from unnest(p_days) x $$;

create or replace function public.infinity_v3_progress(p_account uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare a public.trading_accounts; r jsonb; unmet text[]:='{}'; target numeric; profit numeric:=0; best numeric:=0; top3 numeric:=0;
 n int:=0; ndays int:=0; stage_days numeric[]; life_days numeric[]; life_n int:=0; s_score numeric; l_score numeric; hold boolean;
 id_required boolean:=false; out jsonb; cap numeric; sdf numeric; excl text[]; perf boolean:=false; need int; per_day numeric;
 m numeric; sd numeric; thr numeric; d_need numeric;
begin
 select * into a from public.trading_accounts where id=p_account;
 if a.rules_version is distinct from 'infinity_v3' then return jsonb_build_object('applies',false); end if;
 r:=a.infinity_rules_snapshot; cap:=coalesce((r->>'score_r_cap')::numeric,5); sdf:=coalesce((r->>'sd_floor')::numeric,0.5);
 target:=round(a.starting_balance*(r->>'target_pct')::numeric/100,2);
 hold:=coalesce(public.infinity_v2_review_hold(a.id),true);
 excl:=array(select jsonb_array_elements_text(coalesce(r->'uncounted_symbols','[]'::jsonb)));
 if exists(select 1 from public.trades where account_id=a.id and status='open') or exists(select 1 from public.pending_orders where account_id=a.id and status='pending')
 then unmet:=array_append(unmet,'NOT_FLAT'); end if;
 select count(*) filter (where g.valid) into n from public.infinity_v2_groups_result(a.id) g;

 if a.stage=1 then
   -- 28 Nov 2026: profit above daily_profit_cap_pct of the starting balance in one UTC day (by close time) does not count
   -- toward the target; losing days count in full. Without the key it is plain closed profit.
   if (r->>'daily_profit_cap_pct') is not null then
     select coalesce(sum(least(p, a.starting_balance*(r->>'daily_profit_cap_pct')::numeric/100)),0), count(*) filter (where p>0) into profit, ndays
       from (select (t.closed_at at time zone 'UTC')::date d, sum(coalesce(t.pnl,0)) p from public.trades t
              where t.account_id=a.id and t.status='closed' and t.opened_at>=a.rules_effective_at group by 1) z;
   else
     profit:=a.balance-a.starting_balance;
   end if;
   if profit<target or a.balance<a.starting_balance+target then unmet:=array_append(unmet,'PROFIT_TARGET'); end if;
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
  'best_day_share',case when profit>0 then best/profit end,'top3_share',case when profit>0 then top3/profit end,
  'trades_needed',need,'rules',r,'performance_breach',perf,'integrity_hold',hold,'identity_required',id_required,
  'target_baseline',a.starting_balance);
 insert into public.infinity_v2_progress_cache(account_id,result,dirty,updated_at) values(a.id,out,false,clock_timestamp())
 on conflict(account_id) do update set result=excluded.result,dirty=false,updated_at=excluded.updated_at;
 return out;
end $$;
revoke all on function public.infinity_v3_progress(uuid) from public,anon,authenticated;
grant execute on function public.infinity_v3_progress(uuid) to service_role;

CREATE OR REPLACE FUNCTION public.infinity_v2_trade_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts;g public.infinity_v2_groups;root public.trades;p jsonb;scale numeric;mark numeric;eq numeric;
 lim numeric;room numeric;total numeric;margin numeric;group_risk numeric;proposed numeric;other record;r jsonb;widened boolean:=false;wrisk numeric:=0;
begin
 select * into a from public.trading_accounts where id=new.account_id;
 -- A legacy fill already in flight must serialize with a voluntary switch or
 -- restart too. Keep the legacy fast path while new v2 starts are disabled.
 if a.challenge_type='infinity' and (public.infinity_v2_family(a.rules_version) or exists(
   select 1 from public.infinity_v2_settings where singleton and infinity_v2_enabled and clock_timestamp()>=cutover_at)) then
   select * into a from public.trading_accounts where id=new.account_id for update;
 end if;
 if new.status='open' and a.access_revoked_reason='voluntary_infinity_v2_restart' then raise exception 'ACCOUNT_FROZEN';end if;
 if not public.infinity_v2_family(a.rules_version) then return new;end if;
 r:=a.infinity_rules_snapshot;
 if new.parent_trade_id is not null then
   select * into root from public.trades where id=new.parent_trade_id and account_id=a.id;
   if not found or new.status<>'closed' or new.opened_at<>root.opened_at then raise exception 'INVALID_PARTIAL_LINEAGE';end if;
   new.infinity_group_id:=root.infinity_group_id;new.initial_volume:=null;
   new.initial_sl:=null;new.initial_sl_at:=null;new.initial_risk_usd:=null;
   return new;
 end if;
 if tg_op='INSERT' and new.execution_rules_version is distinct from a.rules_version then raise exception 'RULES_CHANGED_REFRESH_REQUIRED';end if;
 if tg_op='UPDATE' and (new.infinity_group_id is distinct from old.infinity_group_id or new.initial_volume is distinct from old.initial_volume
   or new.account_id is distinct from old.account_id or new.open_price is distinct from old.open_price or new.opened_at is distinct from old.opened_at
   or new.symbol is distinct from old.symbol or new.side is distinct from old.side) then raise exception 'OPENING_IDENTITY_IMMUTABLE';end if;
 if new.status<>'open' then return new;end if;
 -- Bookkeeping on an open trade (close request, marks) changes no level or size, so it is allowed on a frozen account:
 -- a breached account must still be able to flatten (9 Nov 2026: the close-request mark was refused with ACCOUNT_FROZEN).
 if tg_op='UPDATE' and new.sl is not distinct from old.sl and new.volume<=old.volume and new.trail_distance is not distinct from old.trail_distance and new.tp is not distinct from old.tp then return new;end if;
 if a.status<>'active' or a.access_revoked_at is not null then raise exception 'ACCOUNT_FROZEN';end if;
 if tg_op='UPDATE' and new.volume>old.volume then raise exception 'POSITION_VOLUME_CANNOT_INCREASE';end if;
 p:=public.infinity_v2_price(new.symbol);
 if p is null or (p->>'spread')::numeric<=0 then raise exception 'LIVE_SPREAD_UNAVAILABLE';end if;
 scale:=public.infinity_v2_usd_scale(new.symbol);
 if scale is null then raise exception 'USD_CONVERSION_UNAVAILABLE';end if;
 mark:=case when new.side='buy' then (p->>'bid')::numeric else (p->>'ask')::numeric end;
 if tg_op='INSERT' then
   if (select count(*) from public.trades where account_id=a.id and status='open')>=(r->>'max_open_positions')::int then raise exception 'MAX_OPEN_POSITIONS';end if;
   -- v3 Stage 1 size limits (28 Nov 2026): lots per order (per-symbol override), open positions plus pending orders,
   -- positions and order requests per UTC day. Snapshots without the keys (v2, Stages 2-4) skip them.
   if (r->>'max_lots_per_order') is not null and new.volume>coalesce((r->'max_lots_per_order_symbols'->>new.symbol)::numeric,(r->>'max_lots_per_order')::numeric)
   then raise exception 'MAX_LOTS_PER_ORDER';end if;
   if (r->>'max_open_and_pending') is not null and (select count(*) from public.trades where account_id=a.id and status='open')
     +(select count(*) from public.pending_orders where account_id=a.id and status='pending' and id is distinct from new.infinity_pending_id)>=(r->>'max_open_and_pending')::int
   then raise exception 'MAX_OPEN_POSITIONS';end if;
   if (r->>'max_positions_per_day') is not null and (select count(*) from public.trades where account_id=a.id and parent_trade_id is null
     and opened_at>=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC')>=(r->>'max_positions_per_day')::int then raise exception 'DAILY_POSITION_LIMIT';end if;
   if (r->>'max_requests_per_day') is not null and new.infinity_pending_id is null and
     (select count(*) from public.trades where account_id=a.id and parent_trade_id is null and infinity_pending_id is null and opened_at>=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC')
    +(select count(*) from public.pending_orders where account_id=a.id and created_at>=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC')>=(r->>'max_requests_per_day')::int
   then raise exception 'DAILY_REQUEST_LIMIT';end if;
   if new.infinity_pending_id is null and ((select count(*) from public.trades where account_id=a.id and parent_trade_id is null and infinity_pending_id is null and opened_at between clock_timestamp()-make_interval(secs=>(r->>'order_burst_window_seconds')::int) and clock_timestamp())+
     (select count(*) from public.pending_orders where account_id=a.id and created_at between clock_timestamp()-make_interval(secs=>(r->>'order_burst_window_seconds')::int) and clock_timestamp())) >= (r->>'order_burst_limit')::int then raise exception 'ORDER_BURST_LIMIT';end if;
   if exists(select 1 from public.infinity_v2_pauses where account_id=a.id and symbol=new.symbol and until_at>clock_timestamp()) then raise exception 'STOP_OUT_PAUSE';end if;
   if new.volume<coalesce((p->>'min_lot')::numeric,0.01) or new.volume<>trunc(new.volume/coalesce((p->>'min_lot')::numeric,0.01))*coalesce((p->>'min_lot')::numeric,0.01) then raise exception 'INVALID_LOT_STEP';end if;
   select * into g from public.infinity_v2_groups x where x.account_id=a.id and x.symbol=new.symbol and x.side=new.side
    and (new.opened_at<=x.last_entry+make_interval(secs=>(r->>'group_gap_minutes')::int*60)
       or exists(select 1 from public.trades t where t.infinity_group_id=x.id and t.status='open')) order by x.last_entry desc limit 1;
   if not found then insert into public.infinity_v2_groups(account_id,symbol,side,last_entry) values(a.id,new.symbol,new.side,new.opened_at) returning * into g;
   else update public.infinity_v2_groups set last_entry=greatest(last_entry,new.opened_at) where id=g.id;end if;
   new.infinity_group_id:=g.id;new.initial_volume:=new.volume;
 else
   -- A stop may be moved either way; it just cannot be taken off. A widened stop is re-checked against the per-trade and total risk limits below.
   if old.sl is not null and new.sl is null then raise exception 'STOP_CANNOT_BE_REMOVED';end if;
   widened:=old.sl is not null and ((new.side='buy' and new.sl<old.sl) or (new.side='sell' and new.sl>old.sl));
   if widened then wrisk:=greatest(coalesce(old.initial_risk_usd,0),abs(new.open_price-new.sl)*coalesce(new.initial_volume,new.volume)*scale);end if;
 end if;
 if tg_op='UPDATE' and (new.sl is distinct from old.sl or new.tp is distinct from old.tp or new.trail_distance is distinct from old.trail_distance) then perform public.infinity_v3_entry_check(a,new.symbol,null,'edit');end if;
 if new.sl is not null and (tg_op='INSERT' or new.sl is distinct from old.sl or new.tp is distinct from old.tp or new.trail_distance is distinct from old.trail_distance) then
   if (case when new.side='buy' then (case when tg_op='INSERT' then new.open_price else mark end)-new.sl
     else new.sl-(case when tg_op='INSERT' then new.open_price else mark end) end) < (p->>'spread')::numeric*(r->>'stop_spread_multiple')::numeric then raise exception 'STOP_TOO_CLOSE';end if;
   if new.initial_sl is null then
     if coalesce((r->>'stop_required')::boolean,true) and clock_timestamp()>new.opened_at+make_interval(secs=>(r->>'stop_deadline_seconds')::int) and coalesce(current_setting('ipfx.auto_stop',true),'')<>'on' then raise exception 'OPENING_STOP_TOO_LATE';end if;
     new.initial_sl:=new.sl;new.initial_sl_at:=case when tg_op='INSERT' then new.opened_at else clock_timestamp() end;
     new.initial_risk_usd:=abs(new.open_price-new.sl)*new.initial_volume*scale;
   end if;
 end if;
 if new.trail_distance is not null and (tg_op='INSERT' or new.trail_distance is distinct from old.trail_distance)
 and new.trail_distance<(p->>'spread')::numeric*(r->>'stop_spread_multiple')::numeric then raise exception 'TRAIL_TOO_CLOSE';end if;
 if tg_op='UPDATE' and old.initial_sl is not null and not widened then return new;end if;
 eq:=public.fn_infinity_quote_equity(a.id);
 if eq is null then raise exception 'PORTFOLIO_MARK_UNAVAILABLE';end if;
 room:=least((eq-public.infinity_dd_floor(a))*coalesce((r->>'room_dd_share')::numeric,0.20),
 (eq-(case when a.day_start_date is distinct from (clock_timestamp() at time zone 'UTC')::date then a.balance else a.day_start_equity end-a.starting_balance*a.daily_loss_pct/100))*coalesce((r->>'room_daily_share')::numeric,0.25));
 lim:=round(greatest(0,least(a.starting_balance*(r->>'risk_pct')::numeric/100,room)),2);
 proposed:=case when new.sl is null then lim else greatest(0,case when new.side='buy' then new.open_price-new.sl else new.sl-new.open_price end)*new.volume*scale end;
 margin:=new.open_price*new.volume*scale/public.infinity_v3_leverage(r,new.symbol);
 total:=proposed;group_risk:=case when widened then wrisk else coalesce(new.initial_risk_usd,lim) end;
 for other in select t.* from public.trades t where t.account_id=a.id and t.id<>new.id and t.parent_trade_id is null
  and (t.status='open' or t.infinity_group_id=new.infinity_group_id) loop
   if other.infinity_group_id=new.infinity_group_id then group_risk:=group_risk+coalesce(other.initial_risk_usd,case when coalesce(current_setting('ipfx.auto_stop',true),'')='on' and other.status='open' then 0 else lim end);end if;
   if other.status='open' then
     scale:=public.infinity_v2_usd_scale(other.symbol);if scale is null then raise exception 'USD_CONVERSION_UNAVAILABLE';end if;
     margin:=margin+other.open_price*other.volume*scale/public.infinity_v3_leverage(r,other.symbol);
     total:=total+case when other.sl is null then lim else greatest(0,case when other.side='buy' then other.open_price-other.sl else other.sl-other.open_price end)*other.volume*scale end;
   end if;
 end loop;
 if margin>eq then raise exception 'INSUFFICIENT_MARGIN';end if;
 if tg_op='INSERT' and new.infinity_pending_id is null then perform public.infinity_v3_entry_check(a,new.symbol,proposed,'open');end if;
 -- v3 Stage 1: no per-trade or total risk limit (size, margin and the loss limits are the only caps).
 if (r->>'risk_limit')::boolean is false then return new;end if;
 if proposed>lim+0.000001 or group_risk>lim+0.000001 then raise exception 'COUNTED_TRADE_RISK_LIMIT';end if;
 if total>lim*(r->>'total_risk_multiple')::numeric+0.000001 then raise exception 'TOTAL_OPEN_RISK_LIMIT';end if;
 if widened then new.initial_risk_usd:=wrisk;end if;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_pending_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts;p jsonb;mark numeric;
begin
 select * into a from public.trading_accounts where id=new.account_id;
 if a.challenge_type='infinity' and (public.infinity_v2_family(a.rules_version) or exists(
   select 1 from public.infinity_v2_settings where singleton and infinity_v2_enabled and clock_timestamp()>=cutover_at)) then
   select * into a from public.trading_accounts where id=new.account_id for update;
 end if;
 if new.status='pending' and a.access_revoked_reason='voluntary_infinity_v2_restart' then raise exception 'ACCOUNT_FROZEN';end if;
 if not public.infinity_v2_family(a.rules_version) or new.status<>'pending' then return new;end if;
 if a.status<>'active' or a.access_revoked_at is not null then raise exception 'ACCOUNT_FROZEN';end if;
 if tg_op='INSERT' then
 if (select count(*) from public.pending_orders where account_id=a.id and status='pending')>=(a.infinity_rules_snapshot->>'max_pending_orders')::int then raise exception 'MAX_PENDING_ORDERS';end if;
 -- v3 Stage 1 size limits (see infinity_v2_trade_guard)
 if (a.infinity_rules_snapshot->>'max_lots_per_order') is not null and new.volume>coalesce((a.infinity_rules_snapshot->'max_lots_per_order_symbols'->>new.symbol)::numeric,(a.infinity_rules_snapshot->>'max_lots_per_order')::numeric)
 then raise exception 'MAX_LOTS_PER_ORDER';end if;
 if (a.infinity_rules_snapshot->>'max_open_and_pending') is not null and (select count(*) from public.trades where account_id=a.id and status='open')
   +(select count(*) from public.pending_orders where account_id=a.id and status='pending')>=(a.infinity_rules_snapshot->>'max_open_and_pending')::int then raise exception 'MAX_PENDING_ORDERS';end if;
 if (a.infinity_rules_snapshot->>'max_requests_per_day') is not null and
   (select count(*) from public.trades where account_id=a.id and parent_trade_id is null and infinity_pending_id is null and opened_at>=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC')
  +(select count(*) from public.pending_orders where account_id=a.id and created_at>=date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC')>=(a.infinity_rules_snapshot->>'max_requests_per_day')::int
 then raise exception 'DAILY_REQUEST_LIMIT';end if;
 if ((select count(*) from public.trades where account_id=a.id and parent_trade_id is null and infinity_pending_id is null and opened_at between clock_timestamp()-make_interval(secs=>(a.infinity_rules_snapshot->>'order_burst_window_seconds')::int) and clock_timestamp())+
 (select count(*) from public.pending_orders where account_id=a.id and created_at between clock_timestamp()-make_interval(secs=>(a.infinity_rules_snapshot->>'order_burst_window_seconds')::int) and clock_timestamp()))>=(a.infinity_rules_snapshot->>'order_burst_limit')::int then raise exception 'ORDER_BURST_LIMIT';end if;
 end if;
 if exists(select 1 from public.infinity_v2_pauses where account_id=a.id and symbol=new.symbol and until_at>clock_timestamp()) then raise exception 'STOP_OUT_PAUSE';end if;
 if tg_op='INSERT' then perform public.infinity_v3_entry_check(a,new.symbol,null,'pending');end if;
 p:=public.infinity_v2_price(new.symbol);
 if p is null then raise exception 'LIVE_SPREAD_UNAVAILABLE';end if;
 if new.sl is not null and (case when new.side='buy' then new.trigger_price-new.sl else new.sl-new.trigger_price end)<(p->>'spread')::numeric*(a.infinity_rules_snapshot->>'stop_spread_multiple')::numeric then raise exception 'STOP_TOO_CLOSE';end if;
 if new.volume<coalesce((p->>'min_lot')::numeric,.01) or new.volume<>trunc(new.volume/coalesce((p->>'min_lot')::numeric,.01))*coalesce((p->>'min_lot')::numeric,.01) then raise exception 'INVALID_LOT_STEP';end if;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION public.fn_enforce_infinity_from_quotes(p_account uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts; eq numeric; peak numeric; day_start numeric; dd_floor numeric; daily_floor numeric;
 today date:=(clock_timestamp() at time zone 'UTC')::date; why text; claimed boolean:=false;
begin
 select * into a from public.trading_accounts where id=p_account for update;
 if not found then return jsonb_build_object('checked',false,'reason','ACCOUNT_NOT_FOUND'); end if;
 if a.challenge_type<>'infinity' or coalesce(a.venue,'ipfx')<>'ipfx' or a.phase='demo' then
  return jsonb_build_object('checked',false,'reason','NOT_IPFX_INFINITY'); end if;
 if a.status<>'active' or a.access_revoked_at is not null then
  return jsonb_build_object('checked',false,'reason','NOT_ACTIVE','status',a.status,'balance',a.balance,
   'breach_reason',a.breach_reason,'day_start_equity',a.day_start_equity,'day_start_date',a.day_start_date,
   'trailing_peak',a.trailing_peak,'trailing_peak_date',a.trailing_peak_date,'access_revoked_at',a.access_revoked_at); end if;
 eq:=public.fn_infinity_quote_equity(a.id);
 if eq is null then return jsonb_build_object('checked',false,'reason','MARK_UNAVAILABLE'); end if;
 if a.starting_balance is null or a.max_drawdown_pct is null or a.daily_loss_pct is null
  or not(coalesce(a.drawdown_mode,'static') in('static','trailing_intraday','trailing_eod','trailing_balance','trailing_balance_lock'))
  or not(a.starting_balance>0 and a.starting_balance<1e20 and a.max_drawdown_pct>0 and a.max_drawdown_pct<=100
   and a.daily_loss_pct>0 and a.daily_loss_pct<=100) then
  return jsonb_build_object('checked',false,'reason','RULES_UNAVAILABLE'); end if;
 peak:=greatest(coalesce(a.trailing_peak,a.starting_balance),a.starting_balance);day_start:=a.day_start_equity;
 if a.day_start_date is distinct from today then
  day_start:=case when public.infinity_v2_family(a.rules_version) then a.balance when a.created_at>='2026-10-01T00:00:00Z' then greatest(a.balance,eq) else eq end;
  if a.drawdown_mode='trailing_eod' then peak:=greatest(peak,eq);end if;
 end if;
 if a.drawdown_mode='trailing_intraday' then peak:=greatest(peak,eq); end if;
 if a.drawdown_mode in('trailing_balance','trailing_balance_lock') then peak:=greatest(peak,a.balance); end if;
 if day_start is null or day_start<=-1e20 or day_start>=1e20 or peak<=-1e20 or peak>=1e20
  or coalesce(a.total_paid_out,0)<0 or coalesce(a.total_paid_out,0)>=1e20 then
  return jsonb_build_object('checked',false,'reason','RULES_UNAVAILABLE'); end if;
 dd_floor:=round(case when coalesce(a.drawdown_mode,'static')='static'
  then a.starting_balance*(1-a.max_drawdown_pct/100)-coalesce(a.total_paid_out,0)
  when a.drawdown_mode='trailing_balance_lock' then least(peak-a.starting_balance*a.max_drawdown_pct/100,a.starting_balance)-coalesce(a.total_paid_out,0)
  else peak-a.starting_balance*a.max_drawdown_pct/100-coalesce(a.total_paid_out,0) end,2);
 daily_floor:=round(day_start-a.starting_balance*a.daily_loss_pct/100,2);
 if eq<=dd_floor then why:='max_drawdown';elsif eq<=daily_floor then why:='daily_loss';end if;
 if a.day_start_date is distinct from today or a.trailing_peak is distinct from peak then
  update public.trading_accounts set day_start_equity=day_start,day_start_date=today,trailing_peak=peak,
   trailing_peak_date=case when a.drawdown_mode='trailing_eod' then today else trailing_peak_date end
  where id=a.id;
 end if;
 if why is not null then
  begin
   claimed:=public.fn_claim_account_breach(a.id,why,eq,case when why='max_drawdown' then dd_floor else daily_floor end);
  exception when others then
   -- A bookkeeping/deadlock error must not erase an observed crossing.
   -- Freeze first without taking a pending-order lock; cleanup retries later.
   update public.trading_accounts set status='breached',breach_reason=why,breached_at=clock_timestamp(),
    breach_equity=eq,breach_floor=case when why='max_drawdown' then dd_floor else daily_floor end,
    access_revoked_at=clock_timestamp(),access_revoked_reason='challenge_rule_breach:'||why,
    mirror_enabled=false,updated_at=clock_timestamp() where id=a.id and status='active';
   claimed:=found;
   begin
    insert into public.account_breach_events(account_id,user_id,challenge_type,stage,reason,trigger_equity,breach_floor)
    values(a.id,a.user_id,a.challenge_type,a.stage,why,eq,case when why='max_drawdown' then dd_floor else daily_floor end)
    on conflict(account_id) do nothing;
   exception when others then null;end;
   insert into public.ab_heartbeats(worker,ok,at,detail) values('infinity-freeze-fallback',false,clock_timestamp(),
    jsonb_build_object('error_code',sqlstate,'account_frozen',claimed,'cleanup_pending',true))
   on conflict(worker) do update set ok=false,at=excluded.at,detail=excluded.detail;
  end;
 end if;
 return jsonb_build_object('checked',true,'claimed',claimed,'equity',eq,'dd_floor',dd_floor,'daily_floor',daily_floor,
  'status',case when why is not null then 'breached' else a.status end,'balance',a.balance,'breach_reason',why,
  'day_start_equity',day_start,'day_start_date',today,'trailing_peak',peak,
  'trailing_peak_date',case when a.drawdown_mode='trailing_eod' then today else a.trailing_peak_date end,
  'breached_at',(select breached_at from public.trading_accounts where id=a.id),
  'breach_equity',(select breach_equity from public.trading_accounts where id=a.id),
  'breach_floor',(select breach_floor from public.trading_accounts where id=a.id),
  'access_revoked_at',(select access_revoked_at from public.trading_accounts where id=a.id));
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_progress(p_account uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts;policy jsonb;stats record;combined record;unmet text[]:='{}';profit numeric;best numeric;target numeric;hold boolean;bad boolean;perf boolean:=false;out jsonb;
 pre_switch numeric;baseline numeric;id_required boolean:=false;
begin
 select * into a from public.trading_accounts where id=p_account;
 if a.rules_version='infinity_v3' then return public.infinity_v3_progress(p_account);end if;
 if not public.infinity_v2_family(a.rules_version) then return jsonb_build_object('applies',false);end if;
 policy:=a.infinity_rules_snapshot;
 select count(*) filter(where valid) n,coalesce(avg(x.r),0) mean,coalesce(stddev_samp(x.r),0) sd,bool_or(not valid) bad into stats from public.infinity_v2_groups_result(a.id) x;
 with recursive chain as(select id,funded_from_account_id,user_id,stage from public.trading_accounts where id=a.id
 union all select p.id,p.funded_from_account_id,p.user_id,p.stage from public.trading_accounts p join chain c on p.id=c.funded_from_account_id
 where p.user_id=a.user_id and p.stage<c.stage)
 select count(*) n,coalesce(avg(g.r),0) mean,coalesce(stddev_samp(g.r),0) sd into combined from chain c
 join public.trading_accounts v on v.id=c.id and public.infinity_v2_family(v.rules_version)
 cross join lateral public.infinity_v2_groups_result(c.id) g where g.valid;
 -- Red-team fixes (30 Oct 2026):
 --  * Switch: only trades opened under v2 count toward the target and best day; the balance test starts from the higher of the
 --    starting balance and the closed balance at the switch, so v1 profit carried over cannot pay for the v2 target.
 --  * Best day: a counted trade's profit (partials included) belongs to the UTC day the counted trade OPENED, so closing one
 --    winner either side of midnight cannot split it into two days.
 select coalesce(sum(d),0),greatest(0,coalesce(max(d),0)) into profit,best from (
 select sum(case when t.pnl>0 and (t.closed_at-t.opened_at)<make_interval(secs=>(policy->>'min_hold_seconds')::int) then 0 else coalesce(t.pnl,0) end) d
 from public.trades t
 left join lateral(select min(g.opened_at) opened from public.trades g where g.account_id=a.id and g.infinity_group_id=t.infinity_group_id) grp on t.infinity_group_id is not null
 where t.account_id=a.id and t.status='closed' and t.opened_at>=a.rules_effective_at
 group by (coalesce(grp.opened,t.opened_at) at time zone 'UTC')::date) days;
 select coalesce(sum(t.pnl),0) into pre_switch from public.trades t where t.account_id=a.id and t.status='closed' and t.opened_at<a.rules_effective_at;
 baseline:=a.starting_balance+greatest(pre_switch,0);
 target:=round(a.starting_balance*(policy->>'target_pct')::numeric/100,2);
 hold:=coalesce(public.infinity_v2_review_hold(a.id),true);
 if exists(select 1 from public.trades where account_id=a.id and status='open') or exists(select 1 from public.pending_orders where account_id=a.id and status='pending') then unmet:=array_append(unmet,'NOT_FLAT');end if;
 if exists(select 1 from public.trades t where t.account_id=a.id and t.parent_trade_id is null and t.status='closed' and t.opened_at>=a.rules_effective_at and t.initial_risk_usd is null and t.close_reason is distinct from 'no_stop_loss') then unmet:=array_append(unmet,'OPENING_RISK_UNAVAILABLE');end if;
 if profit<target or a.balance<baseline+target then unmet:=array_append(unmet,'PROFIT_TARGET');end if;
 if stats.n<(policy->>'min_counted_trades')::int then unmet:=array_append(unmet,'COUNTED_TRADES');end if;
 if policy->>'stage_score' is not null and stats.mean*sqrt(stats.n)/greatest(stats.sd,(policy->>'sd_floor')::numeric)<(policy->>'stage_score')::numeric then unmet:=array_append(unmet,'STAGE_SCORE');end if;
 if policy->>'combined_score' is not null and combined.mean*sqrt(combined.n)/greatest(combined.sd,(policy->>'sd_floor')::numeric)<(policy->>'combined_score')::numeric then unmet:=array_append(unmet,'COMBINED_SCORE');end if;
 if policy->>'best_day_share' is not null and (profit<=0 or best/profit>(policy->>'best_day_share')::numeric) then unmet:=array_append(unmet,'BEST_DAY');end if;
 if hold then unmet:=array_append(unmet,'INTEGRITY_REVIEW');end if;
 -- Stage 3 needs a verified identity (setting stage3_requires_kyc). The account keeps trading; only the pass waits.
 if a.stage=2 and coalesce((select s.stage3_requires_kyc from public.infinity_v2_settings s where s.singleton),true)
    and not exists(select 1 from public.trader_kyc k where k.user_id=a.user_id and k.status='verified') then
   id_required:=true;unmet:=array_append(unmet,'IDENTITY_VERIFICATION');
 end if;
 if a.stage=4 then
   select exists(select 1 from(select sum(g.pnl) over(order by g.closed_at,g.group_id rows between ((policy->>'performance_window')::int-1) preceding and current row) loss,
    count(*) over(order by g.closed_at,g.group_id rows between ((policy->>'performance_window')::int-1) preceding and current row) n from public.infinity_v2_groups_result(a.id) g where g.valid) w
    where w.n=(policy->>'performance_window')::int and w.loss<=-a.starting_balance*(policy->>'performance_loss_pct')::numeric/100) into perf;
   if perf then unmet:=array_append(unmet,'PERFORMANCE_BREACH');end if;
 end if;
 out:=jsonb_build_object('applies',true,'eligible',cardinality(unmet)=0,'unmet',unmet,'n',stats.n,'score',stats.mean*sqrt(stats.n)/greatest(stats.sd,(policy->>'sd_floor')::numeric),
 'combined_score',combined.mean*sqrt(combined.n)/greatest(combined.sd,(policy->>'sd_floor')::numeric),'counted_profit',profit,'target',target,
 'best_day_share',case when profit>0 then best/profit end,'rules',policy,'performance_breach',perf,'integrity_hold',hold,
 'target_baseline',baseline,'identity_required',id_required,
 'run_n',combined.n,'run_score',combined.mean*sqrt(combined.n)/greatest(combined.sd,(policy->>'sd_floor')::numeric));
 insert into public.infinity_v2_progress_cache(account_id,result,dirty,updated_at) values(a.id,out,false,clock_timestamp())
 on conflict(account_id) do update set result=excluded.result,dirty=false,updated_at=excluded.updated_at;
 return out;
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_account_config()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
 if public.infinity_v2_family(new.rules_version) and (tg_op='INSERT' or not public.infinity_v2_family(old.rules_version)) then
 new.min_trading_days:=0;new.min_trades:=0;new.min_profitable_days_pct:=null;new.daily_profit_cap_pct:=null;
 new.profit_target_pct:=(new.infinity_rules_snapshot->>'target_pct')::numeric;
 new.max_risk_per_trade_pct:=(new.infinity_rules_snapshot->>'risk_pct')::numeric;
 if new.rules_version='infinity_v3' then
   new.daily_loss_pct:=(new.infinity_rules_snapshot->>'daily_loss_pct')::numeric;new.max_drawdown_pct:=(new.infinity_rules_snapshot->>'max_drawdown_pct')::numeric;
   new.drawdown_mode:=new.infinity_rules_snapshot->>'drawdown_mode';
   -- v3 Stage 1 needs no stop loss (stop_required false); every other stage keeps the requirement.
   new.require_stop_loss:=coalesce((new.infinity_rules_snapshot->>'stop_required')::boolean,true);
   if tg_op='INSERT' and (new.infinity_rules_snapshot->>'starting_balance') is not null then
     new.starting_balance:=(new.infinity_rules_snapshot->>'starting_balance')::numeric;new.balance:=new.starting_balance;
     new.day_start_equity:=new.starting_balance;new.trailing_peak:=new.starting_balance;
   end if;
 end if;
 end if;return new;
end $function$;

CREATE OR REPLACE FUNCTION public.fn_infinity_monthly_auto_restart()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare month_start timestamptz := date_trunc('month', clock_timestamp() at time zone 'UTC') at time zone 'UTC';
  this_month date := (clock_timestamp() at time zone 'UTC')::date - (extract(day from clock_timestamp() at time zone 'UTC')::int - 1);
  c record; old_app public.challenge_enrolment_requests; new_app uuid; new_acct uuid; p public.challenge_presets;
  terms_v text; privacy_v text; started int := 0; skipped int := 0; failed int := 0; who text;
begin
  select * into p from public.challenge_presets where id = 'infinity_s1';
  select version into terms_v from public.platform_legal_current where kind = 'terms';
  select version into privacy_v from public.platform_legal_current where kind = 'privacy';
  for c in
    select distinct on (a.user_id) a.user_id, a.id as account_id, a.status, a.breached_at
    from public.trading_accounts a
    where a.challenge_type = 'infinity' and coalesce(a.phase, '') <> 'demo'
    order by a.user_id, a.created_at desc
  loop
    -- Only runs that ended in a breach before this month; nothing newer exists for the trader.
    if c.status is distinct from 'breached' or c.breached_at is null or c.breached_at >= month_start then continue; end if;
    -- Each trader once per month; a failed attempt is retried by the later runs that day.
    if exists (select 1 from public.infinity_monthly_restarts r where r.user_id = c.user_id and r.month = this_month and r.outcome in ('started', 'skipped')) then continue; end if;
    begin
      if coalesce((public.fn_infinity_breach_lockout(c.user_id)->>'locked')::boolean, false) then
        insert into public.infinity_monthly_restarts (user_id, old_account_id, month, outcome, detail) values (c.user_id, c.account_id, this_month, 'skipped', 'lockout still active') on conflict (user_id, month) do update set outcome = excluded.outcome, detail = excluded.detail, new_account_id = excluded.new_account_id, created_at = now();
        skipped := skipped + 1; continue;
      end if;
      if not exists (select 1 from public.trader_kyc k where k.user_id = c.user_id and k.status = 'verified')
         or exists (select 1 from public.user_profiles u where u.user_id = c.user_id and u.restricted_jurisdiction)
         or exists (select 1 from public.ab_trader_profiles t where t.person_id = public.ab_person_of(c.user_id) and t.book_state = 'SUSPENDED') then
        insert into public.infinity_monthly_restarts (user_id, old_account_id, month, outcome, detail) values (c.user_id, c.account_id, this_month, 'skipped', 'identity not verified, restricted or suspended') on conflict (user_id, month) do update set outcome = excluded.outcome, detail = excluded.detail, new_account_id = excluded.new_account_id, created_at = now();
        skipped := skipped + 1; continue;
      end if;
      select * into old_app from public.challenge_enrolment_requests
       where user_id = c.user_id and preset_id = 'infinity_s1' and status <> 'withdrawn' order by created_at desc limit 1;
      if found then
        if old_app.status = 'denied' then
          insert into public.infinity_monthly_restarts (user_id, old_account_id, month, outcome, detail) values (c.user_id, c.account_id, this_month, 'skipped', 'application denied') on conflict (user_id, month) do update set outcome = excluded.outcome, detail = excluded.detail, new_account_id = excluded.new_account_id, created_at = now();
          skipped := skipped + 1; continue;
        end if;
        update public.challenge_enrolment_requests set status = 'withdrawn', decision_note = 'Replaced by the automatic monthly Stage 1 restart', updated_at = now()
         where id = old_app.id;
      end if;
      insert into public.challenge_enrolment_requests (user_id, challenge_type, preset_id, status, application_details, reviewed_by, reviewed_at, decision_note)
      values (c.user_id, 'infinity', 'infinity_s1', 'approved',
              coalesce(old_app.application_details, '{}'::jsonb) || jsonb_build_object('source', 'monthly_auto_restart', 'terms_version', terms_v,
                'privacy_notice_version', privacy_v, 'restarted_from_account', c.account_id),
              c.user_id, now(), 'Automatic monthly Stage 1 restart (identity already verified)')
      returning id into new_app;
      insert into public.trading_accounts (user_id, label, preset_id, challenge_type, stage, phase, status, starting_balance, balance, day_start_equity,
        day_start_date, profit_target_pct, max_drawdown_pct, daily_loss_pct, drawdown_mode, trailing_peak, min_trading_days, min_trades,
        max_risk_per_trade_pct, daily_profit_cap_pct, min_profitable_days_pct, require_stop_loss, profit_split_pct, challenge_fee_usd, total_paid_out,
        approval_request_id)
      values (c.user_id, p.label, p.id, p.challenge_type, p.stage, 'evaluation', 'active', p.starting_balance, p.starting_balance, p.starting_balance,
        (now() at time zone 'UTC')::date, p.profit_target_pct, p.max_drawdown_pct, p.daily_loss_pct, p.drawdown_mode, p.starting_balance,
        coalesce(p.min_trading_days, 0), coalesce(p.min_trades, 0), p.max_risk_per_trade_pct, p.daily_profit_cap_pct, p.min_profitable_days_pct,
        coalesce(p.require_stop_loss, false), coalesce(p.profit_split_pct, 0), 0, 0, new_app)
      returning id into new_acct;
      update public.challenge_enrolment_requests set trading_account_id = new_acct, updated_at = now() where id = new_app;
      perform public.accept_qualification_v2(new_acct);
      select u.email into who from auth.users u where u.id = c.user_id;
      if who is not null then
        insert into public.email_events (user_id, template_key, to_email, subject, status, provider, payload)
        values (c.user_id, case when exists(select 1 from public.trading_accounts where id=new_acct and rules_version='infinity_v3') then 'infinity_monthly_restart_v3' when exists(select 1 from public.trading_accounts where id=new_acct and public.infinity_v2_family(rules_version)) then 'infinity_monthly_restart_v2' else 'infinity_monthly_restart' end, who, 'Your new Infinity Stage 1 is ready', 'queued', 'resend',
                jsonb_build_object('vars', jsonb_build_object('trading_url', 'https://ipfxcapital.com/trading.html', 'dashboard_url', 'https://ipfxcapital.com/dashboard.html')));
      end if;
      insert into public.infinity_monthly_restarts (user_id, old_account_id, new_account_id, month, outcome) values (c.user_id, c.account_id, new_acct, this_month, 'started') on conflict (user_id, month) do update set outcome = excluded.outcome, detail = excluded.detail, new_account_id = excluded.new_account_id, created_at = now();
      started := started + 1;
    exception when others then
      failed := failed + 1;
      begin
        insert into public.infinity_monthly_restarts (user_id, old_account_id, month, outcome, detail) values (c.user_id, c.account_id, this_month, 'failed', left(sqlerrm, 300))
        on conflict (user_id, month) do update set outcome = excluded.outcome, detail = excluded.detail, new_account_id = excluded.new_account_id, created_at = now();
      exception when others then null; end;
    end;
  end loop;
  return jsonb_build_object('started', started, 'skipped', skipped, 'failed', failed, 'month', this_month);
end $function$;

CREATE OR REPLACE FUNCTION public.fn_restart_infinity_v2(p_user uuid, p_terms text, p_accept boolean, p_confirm_age boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare s public.infinity_v2_settings;a public.trading_accounts;n public.trading_accounts;p public.challenge_presets;
 previous public.infinity_v2_restarts;month_start timestamptz:=date_trunc('month',clock_timestamp() at time zone 'UTC') at time zone 'UTC';
 privacy text;used int;cap int;stamp timestamptz:=clock_timestamp();reset jsonb;
begin
 perform pg_advisory_xact_lock(hashtextextended('infinity_v2_start:'||p_user::text,0));
 select * into s from public.infinity_v2_settings where singleton;
 if not s.infinity_v2_enabled or stamp<s.cutover_at then raise exception 'V2_NOT_LIVE';end if;
 if not coalesce(p_accept,false) or p_terms is distinct from (case when s.infinity_v3_enabled and stamp>=s.v3_cutover_at then s.v3_terms_version else s.terms_version end) then raise exception 'TERMS_NOT_ACCEPTED';end if;
 select * into previous from public.infinity_v2_restarts where user_id=p_user and month=month_start::date;
 if found then select * into n from public.trading_accounts where id=previous.new_account_id;
 return jsonb_build_object('ok',true,'account',jsonb_build_object('id',n.id,'label',n.label,'starting_balance',n.starting_balance),'attempts_left',0);end if;
 if not exists(select 1 from auth.users where id=p_user and email_confirmed_at is not null) then raise exception 'VERIFY_EMAIL_FIRST';end if;
 if not exists(select 1 from public.trader_identity_private where user_id=p_user) and not exists(select 1 from public.trading_accounts hx where hx.user_id=p_user and hx.challenge_type='infinity' and coalesce(hx.phase,'')<>'demo') then raise exception 'COMPLETE_IDENTITY_FIRST';end if;
 if exists(select 1 from public.user_profiles where user_id=p_user and restricted_jurisdiction) then raise exception 'RESTRICTED_JURISDICTION';end if;
 if not exists(select 1 from public.trader_kyc where user_id=p_user and status in('pending','verified')) and not exists(select 1 from public.trading_accounts hx where hx.user_id=p_user and hx.challenge_type='infinity' and coalesce(hx.phase,'')<>'demo') then raise exception 'COMPLETE_KYC_FIRST';end if;
 if not coalesce(p_confirm_age,false) and not exists(select 1 from public.user_profiles where user_id=p_user and age_confirmed) then raise exception 'CONFIRM_ADULT_AGE';end if;
 if exists(select 1 from public.trader_identity_private where user_id=p_user and date_of_birth>(stamp at time zone 'UTC')::date-interval '18 years') then raise exception 'ADULT_AGE_REQUIRED';end if;
 if coalesce((public.fn_infinity_breach_lockout(p_user)->>'locked')::boolean,true) then raise exception 'BREACH_LOCKOUT_ACTIVE';end if;
 reset:=public.infinity_reset_context(p_user);
 if coalesce((reset->>'reapplication_required')::boolean,false) then raise exception 'APPROVED_REAPPLICATION_REQUIRED';end if;
 select * into a from public.trading_accounts where user_id=p_user and challenge_type='infinity' and coalesce(phase,'')<>'demo'
 and not(id::text in(select jsonb_array_elements_text(coalesce(reset->'retired_account_ids','[]')))) order by created_at desc limit 1 for update;
 if not found then raise exception 'INFINITY_RUN_REQUIRED';end if;
 if exists(select 1 from public.trading_accounts where user_id=p_user and id<>a.id and status='active' and access_revoked_at is null and coalesce(phase,'')<>'demo') then raise exception 'ONE_ACCOUNT_RULE';end if;
 if exists(select 1 from public.trades t join public.trading_accounts v on v.id=t.account_id where v.user_id=p_user and coalesce(v.phase,'')<>'demo' and t.status='open') then raise exception 'CLOSE_OPEN_POSITIONS_FIRST';end if;
 if exists(select 1 from public.pending_orders t join public.trading_accounts v on v.id=t.account_id where v.user_id=p_user and coalesce(v.phase,'')<>'demo' and t.status='pending') then raise exception 'CANCEL_PENDING_ORDERS_FIRST';end if;
 select * into p from public.challenge_presets where id='infinity_s1';
 cap:=coalesce(p.max_attempts_per_month,1);
 select count(*) into used from public.trading_accounts where user_id=p_user and preset_id=p.id and created_at>=month_start;
 if used>=cap then raise exception 'NO_RESTARTS_LEFT: Next restart %',(month_start+interval '1 month');end if;
 select version into privacy from public.platform_legal_current where kind='privacy';
 if privacy is null or not exists(select 1 from public.platform_legal_documents where version=p_terms and kind='terms') then raise exception 'PUBLISHED_TERMS_REQUIRED';end if;
 update public.trading_accounts set status='closed',access_revoked_at=stamp,access_revoked_reason='voluntary_infinity_v2_restart',updated_at=stamp where id=a.id;
 insert into public.trading_accounts(user_id,label,preset_id,challenge_type,stage,phase,status,starting_balance,balance,day_start_equity,day_start_date,
 profit_target_pct,max_drawdown_pct,daily_loss_pct,drawdown_mode,trailing_peak,min_trading_days,min_trades,max_risk_per_trade_pct,daily_profit_cap_pct,min_profitable_days_pct,
 require_stop_loss,profit_split_pct,challenge_fee_usd,total_paid_out,approval_request_id)
 values(p_user,p.label,p.id,'infinity',1,'evaluation','active',p.starting_balance,p.starting_balance,p.starting_balance,(stamp at time zone 'UTC')::date,
 p.profit_target_pct,p.max_drawdown_pct,p.daily_loss_pct,p.drawdown_mode,p.starting_balance,0,0,p.max_risk_per_trade_pct,null,null,true,0,0,0,a.approval_request_id) returning * into n;
 insert into public.platform_legal_acceptances(user_id,terms_version,privacy_version,context) values(p_user,p_terms,privacy,
 jsonb_build_object('programme',case when s.infinity_v3_enabled and stamp>=s.v3_cutover_at then 'infinity_v3' else 'infinity_v2' end,'action','restart','account_id',n.id,'previous_account_id',a.id,'at',stamp));
 insert into public.infinity_v2_restarts(user_id,month,old_account_id,new_account_id) values(p_user,month_start::date,a.id,n.id);
 update public.user_profiles set age_confirmed=true where user_id=p_user and coalesce(p_confirm_age,false);
 return jsonb_build_object('ok',true,'account',jsonb_build_object('id',n.id,'label',n.label,'starting_balance',n.starting_balance),'attempts_left',greatest(0,cap-used-1));
end $function$;

CREATE OR REPLACE FUNCTION public.fn_advance_infinity_stage(p_account uuid, p_expected_user uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts; n public.challenge_presets; child public.trading_accounts;
 progress record; qualification jsonb; risk jsonb; quick numeric; target numeric; children integer;
begin
 select * into a from public.trading_accounts where id=p_account for update;
 if not found or a.user_id is distinct from p_expected_user then raise exception 'ACCOUNT_NOT_FOUND_OR_OWNER_MISMATCH';end if;
 select count(*)into children from public.trading_accounts where funded_from_account_id=a.id;
 if children>1 then raise exception 'AMBIGUOUS_DESCENDANTS';end if;
 if children=1 then
  select * into child from public.trading_accounts where funded_from_account_id=a.id;
  if a.status<>'passed'or child.user_id is distinct from a.user_id then raise exception 'LINEAGE_REVIEW_REQUIRED';end if;
  return jsonb_build_object('ok',true,'already_created',true,'next_account',child.id,'next_stage',child.stage);
 end if;
 if a.challenge_type<>'infinity'or a.stage not between 1 and 3 or a.phase<>'evaluation'
  or (a.status<>'active' and not(public.infinity_v2_family(a.rules_version) and a.status='passed'))or a.access_revoked_at is not null then
  return jsonb_build_object('ok',false,'reason','PARENT_NOT_ELIGIBLE');
 end if;
 if public.infinity_v2_family(a.rules_version) and a.status='passed' then
 risk:=jsonb_build_object('checked',a.balance>=greatest(greatest(coalesce(a.trailing_peak,a.starting_balance),a.balance)-a.starting_balance*a.max_drawdown_pct/100-coalesce(a.total_paid_out,0),a.day_start_equity-a.starting_balance*a.daily_loss_pct/100));
 else risk:=public.fn_enforce_infinity_from_quotes(a.id);end if;
 -- Do not raise after an authoritative freeze: a raised error would roll that freeze back.
 select * into a from public.trading_accounts where id=p_account;
 if (a.status<>'active' and not(public.infinity_v2_family(a.rules_version) and a.status='passed'))or a.access_revoked_at is not null then return jsonb_build_object('ok',false,'reason','ACCOUNT_FROZEN');end if;
 if risk is null or coalesce((risk->>'checked')::boolean,false)=false then
  return jsonb_build_object('ok',false,'reason','RISK_CHECK_UNAVAILABLE');
 end if;
 if exists(select 1 from public.trades where account_id=a.id and status='open')then return jsonb_build_object('ok',false,'reason','OPEN_POSITIONS');end if;
 target:=round(a.starting_balance*(1+a.profit_target_pct/100),2);
 if a.profit_target_pct<=0 or a.balance<target then return jsonb_build_object('ok',false,'reason','TARGET_INCOMPLETE');end if;
 if public.infinity_v2_family(a.rules_version) then
 qualification:=public.infinity_v2_progress(a.id);
 if not coalesce((qualification->>'eligible')::boolean,false) then return jsonb_build_object('ok',false,'reason','V2_QUALIFICATION_INCOMPLETE');end if;
 else
 select * into progress from public.account_progress where account_id=a.id;
 if not found then return jsonb_build_object('ok',false,'reason','PROGRESS_UNAVAILABLE');end if;
 if progress.trading_days<coalesce(a.min_trading_days,0)or progress.trades_closed<coalesce(a.min_trades,0)
  or(a.min_profitable_days_pct is not null and coalesce(progress.profitable_days_pct,0)<a.min_profitable_days_pct)then
  return jsonb_build_object('ok',false,'reason','BASE_QUALIFICATION_INCOMPLETE');
 end if;
 qualification:=public.qualification_progress_v2(a.id);
 if qualification is null or not coalesce((qualification->>'applies')::boolean,false)
  or not coalesce((qualification->>'eligible')::boolean,false)then
  return jsonb_build_object('ok',false,'reason','EXTENDED_QUALIFICATION_INCOMPLETE');
 end if;
 if a.created_at>=timestamptz '2026-10-01 00:00:00+00'then
  select coalesce(sum(pnl),0)into quick from public.trades where account_id=a.id and status='closed'and pnl>0
   and closed_at-opened_at<interval '60 seconds';
  if quick>0 and round(a.balance-quick,2)<target then return jsonb_build_object('ok',false,'reason','SHORT_HOLD_PROFIT');end if;
 end if;
 end if;
 select next.*into n from public.challenge_presets cur join public.challenge_presets next on next.id=cur.next_preset_id where cur.id=a.preset_id;
 if not found or n.challenge_type<>'infinity'or n.stage<>a.stage+1 then raise exception 'NEXT_PRESET_UNAVAILABLE';end if;
 -- INFINITY_S2_LEGACY_TARGET: runs started before Terms 1.9 keep the 6% Stage 2 target.
 if n.id='infinity_s2' and a.stage=1 and a.created_at<timestamptz '2026-10-11 00:00:00+00' then n.profit_target_pct:=6; end if;
 if public.infinity_v2_family(a.rules_version) and a.status='passed' then null;else
 update public.trading_accounts set status='passed',updated_at=now()where id=a.id and status='active';
 if not found then raise exception 'PARENT_STATUS_CHANGED';end if;
 end if;
 update public.pending_orders set status='cancelled' where account_id=a.id and status='pending';
 insert into public.trading_accounts(user_id,label,preset_id,challenge_type,stage,phase,status,starting_balance,balance,
 day_start_equity,day_start_date,profit_target_pct,max_drawdown_pct,daily_loss_pct,drawdown_mode,trailing_peak,
 min_trading_days,min_trades,max_risk_per_trade_pct,daily_profit_cap_pct,min_profitable_days_pct,require_stop_loss,
 profit_split_pct,challenge_fee_usd,funded_from_account_id,total_paid_out)
 values(a.user_id,n.label,n.id,n.challenge_type,n.stage,'evaluation','active',n.starting_balance,n.starting_balance,
 n.starting_balance,(now()at time zone'UTC')::date,n.profit_target_pct,n.max_drawdown_pct,n.daily_loss_pct,n.drawdown_mode,n.starting_balance,
 coalesce(n.min_trading_days,0),coalesce(n.min_trades,0),n.max_risk_per_trade_pct,n.daily_profit_cap_pct,n.min_profitable_days_pct,n.require_stop_loss,
 coalesce(n.profit_split_pct,85),a.challenge_fee_usd,a.id,0)returning *into child;
 -- AFTER INSERT contract trigger is part of the same transaction; any failure rolls everything back.
 return jsonb_build_object('ok',true,'already_created',false,'next_account',child.id,'next_stage',child.stage,
  'phase',child.phase,'review_required',child.stage=4,'execution_enablement_changed',false);
end $function$;

CREATE OR REPLACE FUNCTION public.fn_claim_account_breach(p_account_id uuid, p_reason text, p_trigger_equity numeric, p_breach_floor numeric)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts;
begin
  if (p_reason not in ('max_drawdown','daily_loss','stop_loss_rule') and not(p_reason='performance_rule' and exists(select 1 from public.trading_accounts v where v.id=p_account_id and public.infinity_v2_family(v.rules_version) and v.stage=4)))
     or p_trigger_equity is null or p_breach_floor is null then
    raise exception 'INVALID_BREACH_CLAIM';
  end if;
  select * into a from public.trading_accounts where id=p_account_id for update;
  if not found then raise exception 'ACCOUNT_NOT_FOUND'; end if;
  if a.phase='demo' or a.status='demo' then raise exception 'DEMO_CANNOT_BREACH'; end if;
  if a.status='breached' then
    perform public.fn_ensure_demo_account(a.user_id);
    return false;
  end if;
  if a.status<>'active' then raise exception 'ACCOUNT_NOT_ACTIVE'; end if;
  update public.trading_accounts
     set status='breached', breach_reason=p_reason,
         breached_at=clock_timestamp(), breach_equity=p_trigger_equity,
         breach_floor=p_breach_floor, access_revoked_at=clock_timestamp(),
         access_revoked_reason='challenge_rule_breach:'||p_reason,
         mirror_enabled=false, updated_at=clock_timestamp()
   where id=p_account_id;
  insert into public.account_breach_events(
    account_id,user_id,challenge_type,stage,reason,trigger_equity,breach_floor
  ) values (
    a.id,a.user_id,a.challenge_type,a.stage,p_reason,p_trigger_equity,p_breach_floor
  ) on conflict (account_id) do nothing;
  update public.pending_orders
     set status='cancelled', resolved_at=clock_timestamp()
   where account_id=p_account_id and status='pending';
  perform public.fn_ensure_demo_account(a.user_id);
  return true;
end;
$function$;

CREATE OR REPLACE FUNCTION public.fn_commit_ipfx_partial(p_trade_id uuid, p_account_id uuid, p_user_id uuid, p_expected_volume numeric, p_expected_open_price numeric, p_volume numeric, p_exit numeric, p_pnl numeric, p_costs_enabled boolean, p_commission numeric, p_shortfall numeric, p_slice_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
 if exists(select 1 from public.trading_accounts where id=p_account_id and public.infinity_v2_family(rules_version)) then
 return public.fn_commit_ipfx_partial_v2(p_trade_id,p_account_id,p_user_id,p_expected_volume,p_expected_open_price,p_volume,p_exit,p_pnl,p_costs_enabled,p_commission,p_shortfall,p_slice_id);
 end if;
 return public.fn_commit_ipfx_partial_v1(p_trade_id,p_account_id,p_user_id,p_expected_volume,p_expected_open_price,p_volume,p_exit,p_pnl,p_costs_enabled,p_commission,p_shortfall,p_slice_id);
end $function$;

CREATE OR REPLACE FUNCTION public.fn_infinity_cap_closes_positions(p_account uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts; root public.trading_accounts; hops int := 0; accepted text;
begin
  select * into a from public.trading_accounts where id = p_account;
  if not found or a.challenge_type is distinct from 'infinity' or coalesce(a.phase, '') = 'demo'
     or a.daily_profit_cap_pct is null or public.infinity_v2_family(a.rules_version) then return false; end if;
  root := a;
  while root.funded_from_account_id is not null and hops < 5 loop
    select * into root from public.trading_accounts where id = root.funded_from_account_id;
    if not found then return false; end if;
    hops := hops + 1;
  end loop;
  select r.application_details->>'terms_version' into accepted
    from public.challenge_enrolment_requests r where r.id = root.approval_request_id;
  -- Versions are date-prefixed ("2026-10-12-2.0"), so text order is release order.
  return coalesce(accepted, '') >= '2026-10-12-2.0';
end $function$;

CREATE OR REPLACE FUNCTION public.fn_infinity_counted_profit(p_account uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
 declare p jsonb;begin if exists(select 1 from public.trading_accounts where id=p_account and public.infinity_v2_family(rules_version)) then
 p:=public.infinity_v2_progress(p_account);return jsonb_build_object('applies',true,'counted_usd',p->'counted_profit','target_usd',p->'target','met',(p->>'counted_profit')::numeric>=(p->>'target')::numeric);
 end if;return public.fn_infinity_counted_profit_v1(p_account);end $function$;

CREATE OR REPLACE FUNCTION public.fn_infinity_daily_entry_limit(p_account uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
 begin if exists(select 1 from public.trading_accounts where id=p_account and public.infinity_v2_family(rules_version)) then
 return jsonb_build_object('checked',true,'blocked',false,'applies',false);end if;
 return public.fn_infinity_daily_entry_limit_v1(p_account);end $function$;

CREATE OR REPLACE FUNCTION public.fn_infinity_quick_trade_profit(p_account_id uuid, p_since timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce(sum(t.pnl), 0)
    from public.trades t
   where t.account_id = p_account_id
     and t.status = 'closed'
     and t.pnl > 0
     and t.opened_at >= timestamptz '2026-09-30 23:00:00+00'
     and t.closed_at - t.opened_at < case when exists(select 1 from public.trading_accounts a where a.id=p_account_id and public.infinity_v2_family(a.rules_version) and t.opened_at>=a.rules_effective_at) then
 make_interval(secs=>(select (a.infinity_rules_snapshot->>'min_hold_seconds')::int from public.trading_accounts a where a.id=p_account_id)) else interval '60 seconds' end
     and (p_since is null or t.closed_at > p_since);
$function$;

CREATE OR REPLACE FUNCTION public.fn_infinity_quote_equity(p_account uuid)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 with marks as(
  select a.balance,t.id,
   case when t.id is null then 0
    when s.contract_size>0 and s.contract_size<1e20 and t.volume>0 and t.volume<1e20
     and t.open_price>0 and t.open_price<1e20 and q.bid>0 and q.ask>=q.bid and q.ask<1e20
     and q.received_at between clock_timestamp()-interval '30 seconds' and clock_timestamp()+interval '2 seconds'
    then (case when t.side='buy' then (case when public.infinity_v2_family(a.rules_version) then (public.infinity_v2_price(t.symbol)->>'bid')::numeric else q.bid end)-t.open_price when t.side='sell' then t.open_price-(case when public.infinity_v2_family(a.rules_version) then (public.infinity_v2_price(t.symbol)->>'ask')::numeric else q.ask end) end)*t.volume*s.contract_size*
     case when s.quote_currency='USD' then 1
      when fx.bid>0 and fx.ask>=fx.bid and fx.ask<1e20 and fx.mid between fx.bid and fx.ask
       and fx.received_at between clock_timestamp()-interval '30 seconds' and clock_timestamp()+interval '2 seconds'
      then case when s.quote_currency='GBP' then fx.mid else 1/fx.mid end end end value
  from public.trading_accounts a left join public.trades t on t.account_id=a.id and t.status='open'
  left join public.symbol_specs s on s.symbol=t.symbol
  left join public.live_quotes q on q.symbol=t.symbol
  left join public.live_quotes fx on fx.symbol=case s.quote_currency when 'JPY' then 'USDJPY'
   when 'GBP' then 'GBPUSD' when 'CAD' then 'USDCAD' when 'CHF' then 'USDCHF' end
  where a.id=p_account
 ) select case when balance>-1e20 and balance<1e20 and count(*) filter(where value is null)=0
  then round(balance+coalesce(sum(value),0),2) end from marks group by balance;
$function$;

CREATE OR REPLACE FUNCTION public.fn_owner_advance_infinity_stage(p_account uuid, p_expected_user uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts; n public.challenge_presets; child public.trading_accounts; risk jsonb; children integer;
begin
 if exists(select 1 from public.trading_accounts where id=p_account and public.infinity_v2_family(rules_version)) then return public.fn_advance_infinity_stage(p_account,p_expected_user);end if;
 select * into a from public.trading_accounts where id = p_account for update;
 if not found or a.user_id is distinct from p_expected_user then raise exception 'ACCOUNT_NOT_FOUND_OR_OWNER_MISMATCH'; end if;
 select count(*) into children from public.trading_accounts where funded_from_account_id = a.id;
 if children > 1 then raise exception 'AMBIGUOUS_DESCENDANTS'; end if;
 if children = 1 then
  select * into child from public.trading_accounts where funded_from_account_id = a.id;
  return jsonb_build_object('ok', true, 'already_created', true, 'next_account', child.id, 'next_stage', child.stage);
 end if;
 if a.challenge_type <> 'infinity' or a.stage not between 1 and 3 or a.phase <> 'evaluation' or a.status <> 'active' or a.access_revoked_at is not null then
  return jsonb_build_object('ok', false, 'reason', 'PARENT_NOT_ELIGIBLE');
 end if;
 risk := public.fn_enforce_infinity_from_quotes(a.id);
 select * into a from public.trading_accounts where id = p_account;
 if a.status <> 'active' or a.access_revoked_at is not null then return jsonb_build_object('ok', false, 'reason', 'ACCOUNT_FROZEN'); end if;
 if exists (select 1 from public.trades where account_id = a.id and status = 'open') then return jsonb_build_object('ok', false, 'reason', 'OPEN_POSITIONS'); end if;
 select next.* into n from public.challenge_presets cur join public.challenge_presets next on next.id = cur.next_preset_id where cur.id = a.preset_id;
 if not found or n.challenge_type <> 'infinity' or n.stage <> a.stage + 1 then raise exception 'NEXT_PRESET_UNAVAILABLE'; end if;
 update public.trading_accounts set status = 'passed', updated_at = now() where id = a.id and status = 'active';
 if not found then raise exception 'PARENT_STATUS_CHANGED'; end if;
 update public.pending_orders set status = 'cancelled' where account_id = a.id and status = 'pending';
 insert into public.trading_accounts(user_id, label, preset_id, challenge_type, stage, phase, status, starting_balance, balance,
  day_start_equity, day_start_date, profit_target_pct, max_drawdown_pct, daily_loss_pct, drawdown_mode, trailing_peak,
  min_trading_days, min_trades, max_risk_per_trade_pct, daily_profit_cap_pct, min_profitable_days_pct, require_stop_loss,
  profit_split_pct, challenge_fee_usd, funded_from_account_id, total_paid_out)
 values (a.user_id, n.label, n.id, n.challenge_type, n.stage, 'evaluation', 'active', n.starting_balance, n.starting_balance,
  n.starting_balance, (now() at time zone 'UTC')::date, n.profit_target_pct, n.max_drawdown_pct, n.daily_loss_pct, n.drawdown_mode, n.starting_balance,
  coalesce(n.min_trading_days, 0), coalesce(n.min_trades, 0), n.max_risk_per_trade_pct, n.daily_profit_cap_pct, n.min_profitable_days_pct, n.require_stop_loss,
  coalesce(n.profit_split_pct, 85), a.challenge_fee_usd, a.id, 0) returning * into child;
 return jsonb_build_object('ok', true, 'already_created', false, 'next_account', child.id, 'next_stage', child.stage, 'owner_override', true);
end $function$;

CREATE OR REPLACE FUNCTION public.hub_snapshot(p_secret text, p_account uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare ids uuid[];
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  if p_account is not null then ids := array[p_account];
  else
    select array_agg(distinct x) into ids from (
      select account_id x from public.trades where status = 'open'
      union select account_id from public.pending_orders where status = 'pending') q;
  end if;
  return jsonb_build_object(
    'at', now(),
    'sl_deadline_seconds', (select sl_deadline_seconds from public.ab_settings limit 1),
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
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_auto_stop(p_trade uuid, p_digits integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare t public.trades; a public.trading_accounts; r jsonb; p jsonb; scale numeric; eq numeric; room numeric; lim numeric;
  used numeric; others int; budget numeric; dist numeric; v_sl numeric; mark numeric; f numeric; gap numeric;
begin
  select * into t from public.trades where id = p_trade for update;
  if not found or t.status <> 'open' or t.sl is not null or t.parent_trade_id is not null then
    return jsonb_build_object('ok', false, 'reason', 'NOT_APPLICABLE');
  end if;
  select * into a from public.trading_accounts where id = t.account_id;
  if not public.infinity_v2_family(a.rules_version) then return jsonb_build_object('ok', false, 'reason', 'NOT_V2'); end if;
  if a.status <> 'active' or a.access_revoked_at is not null then return jsonb_build_object('ok', false, 'reason', 'ACCOUNT_FROZEN'); end if;
  r := a.infinity_rules_snapshot;
  -- v3 Stage 1 needs no stop loss: the automatic stop is never placed there.
  if (r->>'stop_required')::boolean is false then return jsonb_build_object('ok', false, 'reason', 'STOP_NOT_REQUIRED'); end if;
  p := public.infinity_v2_price(t.symbol);
  scale := public.infinity_v2_usd_scale(t.symbol);
  if p is null or scale is null or scale <= 0 or (p->>'spread')::numeric <= 0 then return jsonb_build_object('ok', false, 'reason', 'PRICE_UNAVAILABLE'); end if;
  eq := public.fn_infinity_quote_equity(a.id);
  if eq is null then return jsonb_build_object('ok', false, 'reason', 'PRICE_UNAVAILABLE'); end if;
  room := least((eq-(greatest(coalesce(a.trailing_peak,a.starting_balance),a.balance)-a.starting_balance*a.max_drawdown_pct/100-coalesce(a.total_paid_out,0)))*0.20,
    (eq-(case when a.day_start_date is distinct from (clock_timestamp() at time zone 'UTC')::date then a.balance else a.day_start_equity end-a.starting_balance*a.daily_loss_pct/100))*0.25);
  lim := round(greatest(0, least(a.starting_balance*(r->>'risk_pct')::numeric/100, room)), 2);
  select coalesce(sum(o.initial_risk_usd), 0) + lim * count(*) filter (where o.initial_risk_usd is null and o.status <> 'open'),
         count(*) filter (where o.initial_risk_usd is null and o.status = 'open')
    into used, others
    from public.trades o
   where o.infinity_group_id = t.infinity_group_id and o.id <> t.id and o.parent_trade_id is null;
  budget := (lim - used) / (1 + others);
  if budget <= 0 then return jsonb_build_object('ok', false, 'reason', 'NO_RISK_ROOM', 'limit', lim); end if;
  dist := budget / (coalesce(t.initial_volume, t.volume) * scale);
  f := power(10::numeric, greatest(0, least(p_digits, 8)));
  v_sl := case when t.side = 'buy' then ceil((t.open_price - dist) * f) / f else floor((t.open_price + dist) * f) / f end;
  mark := case when t.side = 'buy' then (p->>'bid')::numeric else (p->>'ask')::numeric end;
  gap := case when t.side = 'buy' then mark - v_sl else v_sl - mark end;
  if v_sl <= 0 or gap < (p->>'spread')::numeric * (r->>'stop_spread_multiple')::numeric then
    return jsonb_build_object('ok', false, 'reason', 'NO_VALID_STOP', 'limit', lim, 'budget', round(budget, 2));
  end if;
  perform set_config('ipfx.auto_stop', 'on', true);
  begin
    update public.trades set sl = v_sl where id = t.id and status = 'open' and sl is null;
  exception when others then
    perform set_config('ipfx.auto_stop', '', true);
    return jsonb_build_object('ok', false, 'reason', 'GUARD_REFUSED', 'detail', left(sqlerrm, 120));
  end;
  perform set_config('ipfx.auto_stop', '', true);
  return jsonb_build_object('ok', true, 'sl', v_sl, 'risk_usd', round(abs(t.open_price - v_sl) * coalesce(t.initial_volume, t.volume) * scale, 2), 'limit', lim);
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_new_run_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare p public.challenge_presets;used int;reset jsonb;
begin
 if not public.infinity_v2_family(new.rules_version) or new.stage<>1 then return new;end if;
 perform pg_advisory_xact_lock(hashtextextended('infinity_v2_start:'||new.user_id::text,0));
 if exists(select 1 from public.trading_accounts where user_id=new.user_id and id<>new.id and status='active' and access_revoked_at is null and coalesce(phase,'')<>'demo') then raise exception 'ONE_ACCOUNT_RULE';end if;
 if exists(select 1 from public.trades t join public.trading_accounts a on a.id=t.account_id where a.user_id=new.user_id and coalesce(a.phase,'')<>'demo' and t.status='open') then raise exception 'CLOSE_OPEN_POSITIONS_FIRST';end if;
 if exists(select 1 from public.pending_orders t join public.trading_accounts a on a.id=t.account_id where a.user_id=new.user_id and coalesce(a.phase,'')<>'demo' and t.status='pending') then raise exception 'CANCEL_PENDING_ORDERS_FIRST';end if;
 if coalesce((public.fn_infinity_breach_lockout(new.user_id)->>'locked')::boolean,true) then raise exception 'BREACH_LOCKOUT_ACTIVE';end if;
 select * into p from public.challenge_presets where id='infinity_s1';reset:=public.infinity_reset_context(new.user_id);
 select count(*) into used from public.trading_accounts where user_id=new.user_id and preset_id=p.id
 and created_at>=date_trunc('month',clock_timestamp() at time zone 'UTC') at time zone 'UTC'
;
 if used>=coalesce(p.max_attempts_per_month,1) then raise exception 'MONTHLY_ATTEMPTS_EXHAUSTED';end if;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_payout_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts;p jsonb;
begin
 select * into a from public.trading_accounts where id=new.account_id for update;
 if not public.infinity_v2_family(a.rules_version) then return new;end if;
 if tg_op='UPDATE' and new.status is not distinct from old.status then return new;end if;
 if new.status in('requested','approved','paid') then
 if public.infinity_v2_review_hold(a.id) then raise exception 'INTEGRITY_REVIEW_REQUIRED';end if;
 if a.stage<3 then raise exception 'PAYOUT_LOCKED_BEFORE_STAGE3';end if;
 if a.stage=3 then p:=public.infinity_v2_progress(a.id);if a.status<>'passed' or not coalesce((p->>'eligible')::boolean,false) then raise exception 'STAGE3_COMPLETION_REQUIRED';end if;end if;
 end if;return new;
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_read_progress(p_account uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select case when c.account_id is null or c.dirty or c.updated_at<clock_timestamp()-interval '1 minute' then
 coalesce(c.result,jsonb_build_object('applies',true,'n',0,'score',0,'combined_score',0,'counted_profit',0,'rules',a.infinity_rules_snapshot,
 'target',a.starting_balance*(a.infinity_rules_snapshot->>'target_pct')::numeric/100)) || jsonb_build_object('eligible',false,'scoring_pending',true,'unmet',jsonb_build_array('SCORING_UPDATE_PENDING'))
 else c.result end
 from public.trading_accounts a left join public.infinity_v2_progress_cache c on c.account_id=a.id where a.id=p_account and public.infinity_v2_family(a.rules_version);
$function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_record_review(p_account uuid, p_actor uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts;n int;
begin
 select * into a from public.trading_accounts where id=p_account for update;
 if not public.infinity_v2_family(a.rules_version) then raise exception 'V2_ACCOUNT_REQUIRED';end if;
 if p_actor is null or length(trim(coalesce(p_reason,'')))<10 then raise exception 'REVIEW_REASON_REQUIRED';end if;
 insert into public.infinity_v2_review_clearances(account_id,alert_key,evidence_at,reviewed_by,reason)
 select a.id,e.alert_key,e.evidence_at,p_actor,p_reason from public.infinity_v2_review_evidence(a.id) e on conflict do nothing;
 get diagnostics n=row_count;
 update public.infinity_v2_progress_cache set dirty=true where account_id=a.id;
 return jsonb_build_object('ok',true,'reviewed',n,'still_held',public.infinity_v2_review_hold(a.id));
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_refresh_progress()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a record;n int:=0;
begin
 for a in select v.id from public.trading_accounts v left join public.infinity_v2_progress_cache c on c.account_id=v.id
 where public.infinity_v2_family(v.rules_version) and v.status in('active','passed') and (c.account_id is null or c.dirty or c.updated_at<clock_timestamp()-interval '1 minute')
 order by c.updated_at nulls first limit 100 loop
 perform public.infinity_v2_progress(a.id);n:=n+1;
 end loop;return n;
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_trade_changed()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.trading_accounts;
begin
 select * into a from public.trading_accounts where id=new.account_id;
 if not public.infinity_v2_family(a.rules_version) then return new;end if;
 insert into public.infinity_v2_progress_cache(account_id,result,dirty) values(a.id,'{}',true)
 on conflict(account_id) do update set dirty=true;
 if new.status='closed' and new.close_reason='sl' and (tg_op='INSERT' or old.status is distinct from 'closed') then
 insert into public.infinity_v2_pauses(account_id,symbol,until_at) values(a.id,new.symbol,new.closed_at+make_interval(secs=>(a.infinity_rules_snapshot->>'stop_pause_seconds')::int))
 on conflict(account_id,symbol) do update set until_at=greatest(infinity_v2_pauses.until_at,excluded.until_at);
 end if;
 if a.stage=4 and new.status='closed' and (tg_op='INSERT' or old.status is distinct from 'closed') then
 if coalesce((public.infinity_v2_progress(a.id)->>'performance_breach')::boolean,false) then perform public.fn_claim_account_breach(a.id,'performance_rule',a.balance,a.starting_balance*(1-(a.infinity_rules_snapshot->>'performance_loss_pct')::numeric/100));end if;
 end if;return new;
end $function$;

CREATE OR REPLACE FUNCTION public.qualification_progress_v2(p_account uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
 begin if exists(select 1 from public.trading_accounts where id=p_account and public.infinity_v2_family(rules_version)) then return public.infinity_v2_progress(p_account);end if;
 return public.qualification_progress_infinity_v1(p_account);end $function$;


-- 4. Version assignment: new Stage 1 runs are v3 once v3 is live; later stages inherit their parent's version ----------
CREATE OR REPLACE FUNCTION public.infinity_v2_assign_version()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare parent public.trading_accounts; settings public.infinity_v2_settings; stage_rules jsonb;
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
   new.infinity_rules_snapshot:=stage_rules;
   new.rules_effective_at:=clock_timestamp();
 end if;
 return new;
end $function$;

-- 5. Status: v2 keys unchanged; v3 keys added; current_* says which version a new run gets ------------------------------
CREATE OR REPLACE FUNCTION public.infinity_v2_status()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select jsonb_build_object('v2_enabled',s.infinity_v2_enabled and clock_timestamp()>=s.cutover_at,
 'v2_rules',r.rules,'v2_terms_version',s.terms_version,'cutover_at',s.cutover_at,
 'v2_terms_url',(select document_url from public.platform_legal_documents where version=s.terms_version),
 'v3_enabled',s.infinity_v3_enabled and clock_timestamp()>=s.v3_cutover_at,'v3_cutover_at',s.v3_cutover_at,
 'v3_rules',(select rules from public.infinity_rules_versions where id='infinity_v3'),'v3_terms_version',s.v3_terms_version,
 'v3_terms_url',(select document_url from public.platform_legal_documents where version=s.v3_terms_version),
 'current_version',case when s.infinity_v3_enabled and clock_timestamp()>=s.v3_cutover_at then 'infinity_v3'
   when s.infinity_v2_enabled and clock_timestamp()>=s.cutover_at then 'infinity_v2' else 'infinity_v1' end,
 'current_terms_version',case when s.infinity_v3_enabled and clock_timestamp()>=s.v3_cutover_at then s.v3_terms_version else s.terms_version end,
 'pricing_profiles',(select jsonb_agg(to_jsonb(p) order by p.symbol) from public.infinity_v2_pricing_profiles p))
 from public.infinity_v2_settings s join public.infinity_rules_versions r on r.id='infinity_v2' where s.singleton;
$function$;

revoke all on function public.infinity_v2_family(text),public.infinity_dd_floor(public.trading_accounts),public.infinity_v3_leverage(jsonb,text),
  public.infinity_v3_symbol_currencies(text),public.infinity_v3_day_score(numeric[],numeric) from anon,authenticated;
commit;
