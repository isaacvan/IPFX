-- 9 Dec 2026, owner: every Infinity v3 Stage 2 opened from 10 Dec 2026 00:00 UTC gets the simple Stage 2, including runs
-- whose Stage 1 started earlier (Terms 2.9). Undoes the run-start rule added in 20261209120000: a dated amendment again
-- applies to every account opened at or after its effective time. A Stage 2 already open keeps its rules.
begin;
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
   -- Dated amendments apply to accounts opened at or after their effective time (oldest first, later ones win). Owner
   -- 9 Dec 2026 (Terms 2.9): this includes a Stage 2 or 3 opened from a run that started before the amendment.
   for amend in select m.patch from public.infinity_rules_amendments m
     where m.rules_version=new.rules_version and m.stage=new.stage and m.effective_at<=clock_timestamp() order by m.effective_at, m.id loop
     stage_rules:=stage_rules||amend.patch;
   end loop;
   new.infinity_rules_snapshot:=stage_rules;
   new.rules_effective_at:=clock_timestamp();
 end if;
 return new;
end $function$;
commit;
