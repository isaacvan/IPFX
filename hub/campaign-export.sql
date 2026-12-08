-- Who gets the inactivity email: nobody who traded in the last 30 days. Left out: staff, deletion requests, the
-- do-not-email list, unconfirmed addresses, turned-down or rejected identity, under 18, restricted, suspended or on hold.
with u as (
  select u.id, lower(u.email) email,
    coalesce(u.raw_user_meta_data->>'first_name', u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', '') name
  from auth.users u
  where u.email is not null and u.email_confirmed_at is not null
    and u.id not in ('f77286ef-8b51-47f3-b6b7-a62f541a4239', 'cf1dcef2-b5d8-4aed-a619-b8e56af55f57')
    and not exists (select 1 from public.account_deletion_requests d where d.user_id = u.id and d.status in ('pending','scheduled','erasing','erased'))
    and not exists (select 1 from public.email_suppressions s where s.email = lower(u.email))
    and not exists (select 1 from public.trader_kyc k where k.user_id = u.id and k.status = 'rejected')
    and coalesce((select r.status from public.challenge_enrolment_requests r where r.user_id = u.id and r.challenge_type = 'infinity' order by r.created_at desc limit 1), '') <> 'denied'
    and not exists (select 1 from public.trader_identity_private i where i.user_id = u.id and i.date_of_birth > current_date - interval '18 years')
    and not exists (select 1 from public.user_profiles p where p.user_id = u.id and p.restricted_jurisdiction)
    and not exists (select 1 from public.ab_trader_profiles t where t.person_id = public.ab_person_of(u.id) and t.book_state = 'SUSPENDED')
    and not exists (select 1 from public.trading_accounts a where a.user_id = u.id and a.investigation_hold)
    and not exists (select 1 from public.trades t where t.user_id = u.id and t.opened_at >= now() - interval '30 days')
), p as (
  select u.email, u.name,
    exists (select 1 from public.trades t where t.user_id = u.id) traded,
    case
      when exists (select 1 from public.trading_accounts a where a.user_id = u.id and a.status = 'active' and a.access_revoked_at is null and a.rules_version = 'infinity_v3' and coalesce(a.phase,'') <> 'demo') then 'v3'
      when exists (select 1 from public.trading_accounts a where a.user_id = u.id and a.challenge_type = 'infinity' and coalesce(a.phase,'') <> 'demo') then 'old'
      else 'none' end account
  from u
)
select jsonb_build_object('at', now(),
  'people', coalesce((select jsonb_agg(jsonb_build_object('email', email, 'name', name, 'traded', traded, 'account', account) order by traded desc, email) from p), '[]'::jsonb),
  'suppressed', coalesce((select jsonb_agg(email) from public.email_suppressions), '[]'::jsonb)) j;
