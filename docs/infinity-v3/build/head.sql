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
  "1":{"starting_balance":10000,"target_pct":6,"daily_loss_pct":3,"max_drawdown_pct":4,"drawdown_mode":"trailing_balance_lock","risk_pct":2.5,
       "room_dd_share":0.9,"room_daily_share":0.9,"total_risk_multiple":4,"stop_spread_multiple":1,"stop_pause_seconds":0,"min_hold_seconds":0,
       "one_step":true,"min_counted_trades":0,"min_trading_days":0,"stage_score":null,"lifetime_score":null,"combined_score":null,"best_day_share":null,"top3_share":null},
  "2":{"starting_balance":5000,"target_pct":6,"daily_loss_pct":3,"max_drawdown_pct":8,"drawdown_mode":"static","risk_pct":0.5,
       "min_counted_trades":40,"min_trading_days":10,"stage_score":1.5,"lifetime_score":1.5,"combined_score":null,"best_day_share":0.40,"top3_share":0.50,
       "cooldown_after_loss_seconds":900,"daily_pause_losses":3,"daily_pause_pct":2,"news_blackout_minutes":5,"rollover_blackout":["21:55","22:15"],
       "size_jump_multiple":1.5,"size_jump_lookback":20,"size_jump_min_history":5},
  "3":{"starting_balance":10000,"target_pct":6,"daily_loss_pct":3,"max_drawdown_pct":8,"drawdown_mode":"static","risk_pct":0.5,
       "min_counted_trades":60,"min_trading_days":15,"stage_score":1.5,"lifetime_score":3.0,"combined_score":null,"best_day_share":0.35,"top3_share":0.40,
       "cooldown_after_loss_seconds":900,"daily_pause_losses":3,"daily_pause_pct":2,"news_blackout_minutes":5,"rollover_blackout":["21:55","22:15"],
       "size_jump_multiple":1.5,"size_jump_lookback":20,"size_jump_min_history":5,"payout_in_halves":true,"payout_second_half_trades":40},
  "4":{"starting_balance":25000,"target_pct":0,"daily_loss_pct":2,"max_drawdown_pct":4,"drawdown_mode":"trailing_balance","risk_pct":0.25,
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
