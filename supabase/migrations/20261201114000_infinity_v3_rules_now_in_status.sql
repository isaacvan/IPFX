-- 1 Dec 2026: the rules shown before a start or restart (infinity_v2_status().v3_rules) include the dated amendments in
-- force now, so the restart dialog shows Stage 1's 5 winning days. Snapshots of runs are unchanged (assign_version merges
-- the same amendments when a run is created).
begin;
create or replace function public.infinity_v3_rules_now() returns jsonb language plpgsql stable security definer set search_path='' as $$
declare r jsonb; m record;
begin
 select rules into r from public.infinity_rules_versions where id='infinity_v3';
 if r is null then return null; end if;
 for m in select stage, patch from public.infinity_rules_amendments where rules_version='infinity_v3' and effective_at<=clock_timestamp() order by effective_at, id loop
   r:=jsonb_set(r, array['stages', m.stage::text], coalesce(r->'stages'->m.stage::text,'{}'::jsonb)||m.patch);
 end loop;
 return r;
end $$;
revoke all on function public.infinity_v3_rules_now() from public, anon, authenticated;
grant execute on function public.infinity_v3_rules_now() to service_role;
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
 'v3_rules',public.infinity_v3_rules_now(),'v3_terms_version',s.v3_terms_version,
 'v3_terms_url',(select document_url from public.platform_legal_documents where version=s.v3_terms_version),
 'current_version',case when s.infinity_v3_enabled and clock_timestamp()>=s.v3_cutover_at then 'infinity_v3'
   when s.infinity_v2_enabled and clock_timestamp()>=s.cutover_at then 'infinity_v2' else 'infinity_v1' end,
 'current_terms_version',case when s.infinity_v3_enabled and clock_timestamp()>=s.v3_cutover_at then s.v3_terms_version else s.terms_version end,
 'pricing_profiles',(select jsonb_agg(to_jsonb(p) order by p.symbol) from public.infinity_v2_pricing_profiles p))
 from public.infinity_v2_settings s join public.infinity_rules_versions r on r.id='infinity_v2' where s.singleton;
$function$;
commit;
