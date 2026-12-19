-- Video results on the team Videos page (hub /team/videos/impact): when people signed up, started a challenge and first traded,
-- so the hub can compare the hours after each TikTok post with the same hours on earlier days.
-- No emails or names: one row per person, times only. Hub secret only.
--   rows: [signed_up, first_challenge, first_trade, trade_days_in_first_7_days]  (epoch seconds; null when it has not happened)
-- First challenge and first trade count real challenge accounts only (not the practice demo account).
create or replace function public.team_signup_timeline(p_secret text, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare v jsonb; v_since timestamptz := greatest(coalesce(p_since, now() - interval '60 days'), now() - interval '120 days');
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  with ch as (
    select ta.user_id, min(ta.created_at) as first_challenge
      from public.trading_accounts ta
     where coalesce(ta.phase, '') <> 'demo' and coalesce(ta.status, '') <> 'demo'
     group by ta.user_id
  ), tr as (
    select t.user_id, min(t.opened_at) as first_trade
      from public.trades t join public.trading_accounts ta on ta.id = t.account_id
     where coalesce(ta.phase, '') <> 'demo' and coalesce(ta.status, '') <> 'demo'
     group by t.user_id
  ), people as (
    select u.id, u.created_at, ch.first_challenge, tr.first_trade
      from auth.users u left join ch on ch.user_id = u.id left join tr on tr.user_id = u.id
     where u.created_at >= v_since or tr.first_trade >= v_since or ch.first_challenge >= v_since
  )
  select coalesce(jsonb_agg(jsonb_build_array(
           floor(extract(epoch from p.created_at))::bigint,
           floor(extract(epoch from p.first_challenge))::bigint,
           floor(extract(epoch from p.first_trade))::bigint,
           (select count(distinct (t.opened_at at time zone 'UTC')::date) from public.trades t
             where t.user_id = p.id and t.opened_at >= p.created_at and t.opened_at < p.created_at + interval '7 days')
         ) order by p.created_at), '[]'::jsonb)
    into v from people p;
  return jsonb_build_object('since', v_since, 'now', now(), 'rows', v);
end $$;
revoke all on function public.team_signup_timeline(text, timestamptz) from public, anon, authenticated;
grant execute on function public.team_signup_timeline(text, timestamptz) to anon, service_role;
