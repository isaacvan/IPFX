-- 9 Dec 2026 (owner, Terms 2.10): a trader whose Infinity v3 run started before the simple Stage 2 (10 Dec 2026) can ask to
-- keep the earlier Stage 2. The owner adds them to infinity_stage2_keep_old before they pass Stage 1; their next Stage 2
-- then skips the one-step amendment. A run started after the amendment gets it regardless.
begin;
create table if not exists public.infinity_stage2_keep_old(
  user_id uuid primary key,
  requested_at timestamptz not null default now(),
  note text);
alter table public.infinity_stage2_keep_old enable row level security;
revoke all on public.infinity_stage2_keep_old from public, anon, authenticated;
grant select, insert, update, delete on public.infinity_stage2_keep_old to service_role;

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
   -- Dated amendments apply to accounts opened at or after their effective time (oldest first, later ones win), including a
   -- Stage 2 or 3 opened from a run that started earlier (Terms 2.9). Terms 2.10: a trader whose run started before the
   -- simple Stage 2 and who asked to keep the earlier Stage 2 (infinity_stage2_keep_old) does not get that amendment.
   run_start:=clock_timestamp();
   if new.stage>1 and exists(select 1 from public.infinity_stage2_keep_old k where k.user_id=new.user_id) then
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
       and not (m.patch ? 'one_step' and m.effective_at>run_start) order by m.effective_at, m.id loop
     stage_rules:=stage_rules||amend.patch;
   end loop;
   new.infinity_rules_snapshot:=stage_rules;
   new.rules_effective_at:=clock_timestamp();
 end if;
 return new;
end $function$;
commit;
