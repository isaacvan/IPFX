-- Fixes found in the 4 Dec 2026 log check.
-- 1. email_suppressions (11 Nov) was never usable by the server: new tables here are not granted to service_role
--    automatically. Every unsubscribe, bounce and complaint failed to save and the outbox read nothing.
-- 2. The Infinity payout screen and Stage 3 payout request recognised the server only through the old
--    request.jwt.claim.role setting, which the API no longer sets, so they answered FORBIDDEN to the server.
--    auth.role() reads both forms. Signed-in users are still limited to their own account.
-- (enforce_programme_launch_on_application uses the old setting too and is deliberately left unchanged:
--  changing it would loosen which programmes can be applied for.)
begin;

grant select, insert, update on public.email_suppressions to service_role;

do $fix$
declare
  anchor constant text := $a$coalesce(current_setting('request.jwt.claim.role',true),'')='service_role'$a$;
  patched constant text := $p$coalesce(auth.role(),'')='service_role'$p$;
  f record; src text;
begin
  for f in select * from (values
    ('public.fn_infinity_payout_preview(uuid)', '3bd063ba32f8df72472cb23074178c58'),
    ('public.fn_request_infinity_stage3_payout(uuid,uuid,text,uuid)', '1b975d5b48b549fece9d116b1fd9cf7f')) v(sig, hash)
  loop
    src := pg_get_functiondef(f.sig::regprocedure);
    if md5(src) <> f.hash then raise exception 'SERVER_ACCESS_SOURCE_DRIFT %', f.sig; end if;
    if array_length(string_to_array(src, anchor), 1) <> 2 then raise exception 'SERVER_ACCESS_ANCHOR %', f.sig; end if;
    execute replace(src, anchor, patched);
  end loop;
end $fix$;

commit;
