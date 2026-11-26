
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
