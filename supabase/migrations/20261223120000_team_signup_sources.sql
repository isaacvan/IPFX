-- Where traders came from, for the team Stages page (hub /team/sources).
-- Each Telegram group (or other place) gets its own link, e.g. ipfxcapital.com/?src=tg-propfirms. The site carries the tag
-- to the sign-up form, which saves it as signup_source in the new account's sign-up details. This counts, per tag, how many
-- signed up, started a real challenge, traded, traded on 5+ days, and traded in the last 14 days (who stayed).
-- No emails or names: totals per tag only. Hub secret only.
create or replace function public.team_signup_sources(p_secret text, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare v jsonb; v_since timestamptz := greatest(coalesce(p_since, now() - interval '90 days'), now() - interval '365 days');
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  with people as (
    select u.id,
           case when coalesce(u.raw_user_meta_data->>'signup_source', '') ~ '^[a-z0-9][a-z0-9-]{1,39}$'
                then u.raw_user_meta_data->>'signup_source' else '' end as src
      from auth.users u
     where u.created_at >= v_since
  ), ch as (
    select distinct ta.user_id from public.trading_accounts ta join people p on p.id = ta.user_id
     where coalesce(ta.phase, '') <> 'demo' and coalesce(ta.status, '') <> 'demo'
  ), tr as (
    select t.user_id, count(distinct (t.opened_at at time zone 'UTC')::date) as days, max(t.opened_at) as last_trade
      from public.trades t join public.trading_accounts ta on ta.id = t.account_id join people p on p.id = t.user_id
     where coalesce(ta.phase, '') <> 'demo' and coalesce(ta.status, '') <> 'demo'
     group by t.user_id
  ), g as (
    select p.src, count(*) as signed_up, count(ch.user_id) as started, count(tr.user_id) as traded,
           count(*) filter (where tr.days >= 5) as days5,
           count(*) filter (where tr.last_trade >= now() - interval '14 days') as active14
      from people p left join ch on ch.user_id = p.id left join tr on tr.user_id = p.id
     group by p.src
  )
  select coalesce(jsonb_agg(jsonb_build_object('src', g.src, 'signedUp', g.signed_up, 'started', g.started, 'traded', g.traded,
           'days5', g.days5, 'active14', g.active14) order by (g.src = ''), g.signed_up desc), '[]'::jsonb)
    into v from g;
  return jsonb_build_object('since', v_since, 'now', now(), 'rows', v);
end $$;
revoke all on function public.team_signup_sources(text, timestamptz) from public, anon, authenticated;
grant execute on function public.team_signup_sources(text, timestamptz) to anon, service_role;
