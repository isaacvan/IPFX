-- Queue "IPFX Markets now works on your phone" (template ipfx_phone_ready).
-- Run ONLY after the owner approves the preview (docs/email-preview/phone-ready-preview.html).
-- Audience: every account with a confirmed email that is not on the do-not-email list and has not been erased, once each.
-- The outbox sends about 60 every 5 minutes, so ~2,500 emails take about 3.5 hours.
begin;

insert into public.email_events (user_id, template_key, to_email, subject, status, provider, payload)
select u.id, 'ipfx_phone_ready', u.email, 'IPFX Markets now works on your phone', 'queued', 'ses',
       jsonb_build_object('campaign', 'phone-ready-2026-12')
  from auth.users u
 where u.email is not null and u.deleted_at is null and u.email_confirmed_at is not null
   and u.email not like '%@deleted.invalid'
   and not exists (select 1 from public.admins ad where ad.user_id = u.id)
   and not exists (select 1 from public.account_deletion_requests d where d.user_id = u.id and d.status in ('pending', 'erased', 'erasing', 'scheduled'))
   and not exists (select 1 from public.email_suppressions s where s.email = lower(trim(u.email)))
   and not exists (select 1 from public.email_events e where e.user_id = u.id and e.template_key = 'ipfx_phone_ready' and coalesce((e.payload->>'test')::boolean, false) = false);

commit;

select status, count(*) from public.email_events where template_key = 'ipfx_phone_ready' group by 1 order by 1;
