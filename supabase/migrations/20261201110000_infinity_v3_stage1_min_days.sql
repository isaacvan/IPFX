-- Infinity v3 Stage 1 minimum winning days (owner decision 1 Dec 2026, after a large-lot gambling pattern was seen).
-- Stage 1 runs created from 1 Dec 2026 11:00 UTC need 5 winning days, each with at least 0.5% of the starting balance in
-- closed profit, as well as the 8% target with its 2%-a-day cap. Runs created earlier keep their snapshot unchanged.
-- infinity_rules_versions stays frozen (audit of what each version said); changes now go in an append-only, dated
-- amendments table that infinity_v2_assign_version merges into the snapshot of runs created after the effective time.
begin;
create table if not exists public.infinity_rules_amendments(
  id bigserial primary key,
  rules_version text not null check (rules_version in ('infinity_v2','infinity_v3')),
  stage int not null check (stage between 1 and 4),
  effective_at timestamptz not null,
  patch jsonb not null check (jsonb_typeof(patch)='object'),
  note text not null,
  created_at timestamptz not null default now());
alter table public.infinity_rules_amendments enable row level security;
revoke all on public.infinity_rules_amendments from public, anon, authenticated;
grant select on public.infinity_rules_amendments to service_role;
drop trigger if exists infinity_rules_amendments_frozen on public.infinity_rules_amendments;
create trigger infinity_rules_amendments_frozen before update or delete on public.infinity_rules_amendments
for each row execute function public.infinity_v2_append_only();
insert into public.infinity_rules_amendments(rules_version, stage, effective_at, patch, note)
select 'infinity_v3', 1, '2026-12-01 11:00:00+00', '{"min_trading_days":5,"min_day_profit_pct":0.5}',
  'Owner 1 Dec 2026: Stage 1 needs 5 winning days of at least 0.5% each (Terms 2.6)'
where not exists (select 1 from public.infinity_rules_amendments where rules_version='infinity_v3' and stage=1 and effective_at='2026-12-01 11:00:00+00');

CREATE OR REPLACE FUNCTION public.infinity_v2_assign_version()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare parent public.trading_accounts; settings public.infinity_v2_settings; stage_rules jsonb; amend record;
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
   -- Dated amendments apply to runs created at or after their effective time (oldest first, later ones win).
   for amend in select m.patch from public.infinity_rules_amendments m
     where m.rules_version=new.rules_version and m.stage=new.stage and m.effective_at<=clock_timestamp() order by m.effective_at, m.id loop
     stage_rules:=stage_rules||amend.patch;
   end loop;
   new.infinity_rules_snapshot:=stage_rules;
   new.rules_effective_at:=clock_timestamp();
 end if;
 return new;
end $function$;

CREATE OR REPLACE FUNCTION public.infinity_v3_progress(p_account uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
end $function$;
commit;
