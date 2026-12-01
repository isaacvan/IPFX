-- 1 Dec 2026: the Infinity progress job re-scored every account on the new rules at least once a minute.
-- Measured that evening: 427 accounts, 202 never traded, 61 traded in the last day, 19 with a position open, yet all 427 were
-- recomputed every minute and gave the answer they gave a minute before. Scoring was ~24% of the database's query time.
--
-- Rule: a cached result may stay for about 5 minutes (instead of 1) only when the account CANNOT pass without a new trade:
-- it is not eligible and at least one unmet requirement is decided by closed trades alone (target, counted trades, trading
-- days, scores, best day, top trades). A new trade always marks the cache dirty (infinity_v2_trade_changed), so those rows are
-- rescored within one 10-second run of any trade. Everything else keeps the 1-minute window: eligible accounts, and accounts
-- whose only unmet items can clear without a trade (integrity review, identity check, an open position or pending order).
-- A stale row can therefore never let an account pass; at worst a display item (for example a new review hold) shows up to
-- ~5 minutes later on an account that is far from passing.
-- Results, rules and thresholds are unchanged; only how often idle accounts are recalculated.
begin;

alter table public.infinity_v2_progress_cache add column if not exists fresh_secs integer not null default 60;

-- Sets how long a freshly computed row may be served. 270-329 s for quiet rows (spread by account so they never fall due
-- together), 60 s for everything else, including dirty rows.
create or replace function public.infinity_v2_cache_fresh_secs() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.dirty is not true
     and coalesce((new.result->>'eligible')::boolean, false) is false
     and jsonb_typeof(new.result->'unmet') = 'array'
     and (new.result->'unmet') ?| array['PROFIT_TARGET','COUNTED_TRADES','TRADING_DAYS','STAGE_SCORE','LIFETIME_SCORE','COMBINED_SCORE','BEST_DAY','TOP_TRADES']
  then
    new.fresh_secs := 270 + (abs(hashtext(new.account_id::text)) % 60);
  else
    new.fresh_secs := 60;
  end if;
  return new;
end $$;
revoke all on function public.infinity_v2_cache_fresh_secs() from public;

drop trigger if exists infinity_v2_cache_fresh_secs on public.infinity_v2_progress_cache;
create trigger infinity_v2_cache_fresh_secs before insert or update on public.infinity_v2_progress_cache
  for each row execute function public.infinity_v2_cache_fresh_secs();

CREATE OR REPLACE FUNCTION public.infinity_v2_read_progress(p_account uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select case when c.account_id is null or c.dirty or c.updated_at<clock_timestamp()-make_interval(secs=>coalesce(c.fresh_secs,60)) then
 coalesce(c.result,jsonb_build_object('applies',true,'n',0,'score',0,'combined_score',0,'counted_profit',0,'rules',a.infinity_rules_snapshot,
 'target',a.starting_balance*(a.infinity_rules_snapshot->>'target_pct')::numeric/100)) || jsonb_build_object('eligible',false,'scoring_pending',true,'unmet',jsonb_build_array('SCORING_UPDATE_PENDING'))
 else c.result end
 from public.trading_accounts a left join public.infinity_v2_progress_cache c on c.account_id=a.id where a.id=p_account and public.infinity_v2_family(a.rules_version);
$function$;

CREATE OR REPLACE FUNCTION public.infinity_v2_refresh_progress()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a record;n int:=0;
begin
 for a in select v.id from public.trading_accounts v left join public.infinity_v2_progress_cache c on c.account_id=v.id
 where public.infinity_v2_family(v.rules_version) and v.status in('active','passed') and (c.account_id is null or c.dirty or c.updated_at<clock_timestamp()-make_interval(secs=>coalesce(c.fresh_secs,60)))
 order by c.updated_at nulls first limit 100 loop
 perform public.infinity_v2_progress(a.id);n:=n+1;
 end loop;return n;
end $function$;

commit;
