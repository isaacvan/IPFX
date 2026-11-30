-- Infinity v3 launch email (owner: "send them all now", 30 Nov 2026).
-- Audience: everyone who never traded a challenge account, plus everyone whose last challenge trade is older than 21 days.
-- Excludes admins, deleted/erasing accounts, unconfirmed emails, the owner's own test accounts and anyone already queued.
-- Button: no challenge account -> sign up; has an account -> Restart in IPFX Markets. The outbox skips do-not-email addresses.
with u as (
  select au.id, au.email
  from auth.users au
  where au.deleted_at is null and coalesce(au.is_anonymous, false) = false and au.email_confirmed_at is not null
    and (au.banned_until is null or au.banned_until < now()) and au.email is not null and au.email not like '%@deleted.invalid'
    and lower(au.email) not in ('paulade477@gmail.com', 'paulade4797@gmail.com', 'engine.test.ipfx2026@gmail.com')
    and not exists (select 1 from public.admins ad where ad.user_id = au.id)
    and not exists (select 1 from public.account_deletion_requests d where d.user_id = au.id and d.status in ('pending', 'erased', 'erasing', 'scheduled'))
),
acc as (select a.user_id from public.trading_accounts a where coalesce(a.phase, '') <> 'demo' and coalesce(a.status, '') <> 'demo' group by 1),
tr as (
  select a.user_id, max(greatest(t.opened_at, coalesce(t.closed_at, t.opened_at))) last_trade_at
  from public.trades t join public.trading_accounts a on a.id = t.account_id
  where coalesce(a.phase, '') <> 'demo' and coalesce(a.status, '') <> 'demo' group by 1
),
aud as (
  select u.id, u.email, acc.user_id is not null has_account,
         case when tr.user_id is null then 'never_traded' else 'inactive_3_weeks' end segment
  from u left join acc on acc.user_id = u.id left join tr on tr.user_id = u.id
  where tr.user_id is null or tr.last_trade_at < now() - interval '21 days'
)
insert into public.email_events (user_id, template_key, to_email, subject, status, provider, payload)
select aud.id, 'infinity_v3_launch', aud.email, 'A free $50,000 challenge, now on your phone', 'queued', 'ses',
       jsonb_build_object('campaign', 'infinity-v3-launch-2026-12', 'segment', aud.segment, 'vars', jsonb_build_object(
         'primary_url', case when aud.has_account then 'https://ipfxcapital.com/trading.html' else 'https://ipfxcapital.com/start-challenge.html?type=infinity' end,
         'primary_label', case when aud.has_account then 'Restart my challenge' else 'Claim my free $50,000 account' end,
         'trading_url', 'https://ipfxcapital.com/trading.html',
         'rules_page_url', 'https://ipfxcapital.com/infinity.html',
         'terms_url', 'https://ipfxcapital.com/terms.html'))
from aud
where not exists (select 1 from public.email_events e where e.user_id = aud.id and e.template_key = 'infinity_v3_launch' and e.payload->>'campaign' = 'infinity-v3-launch-2026-12');

-- Owner preview of the final version (sent first: test rows rank first in the outbox).
insert into public.email_events (user_id, template_key, to_email, subject, status, provider, payload)
values ('f77286ef-8b51-47f3-b6b7-a62f541a4239', 'infinity_v3_launch', 'paulade491@gmail.com', 'A free $50,000 challenge, now on your phone (TEST 2)', 'queued', 'ses',
  jsonb_build_object('test', true, 'campaign', 'infinity-v3-launch-test', 'vars', jsonb_build_object(
    'primary_url', 'https://ipfxcapital.com/start-challenge.html?type=infinity', 'primary_label', 'Claim my free $50,000 account',
    'trading_url', 'https://ipfxcapital.com/trading.html', 'rules_page_url', 'https://ipfxcapital.com/infinity.html', 'terms_url', 'https://ipfxcapital.com/terms.html')));

select payload->>'segment' segment, payload->'vars'->>'primary_label' button, count(*)
from public.email_events where template_key = 'infinity_v3_launch' and status = 'queued' group by 1, 2 order by 1, 2;
