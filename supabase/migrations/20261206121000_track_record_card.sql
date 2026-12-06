-- 6 Dec 2026: a track record card a trader can choose to share, checked against our records by anyone with the link.
-- It shows stage, counted trades, consistency score and days traded. It never shows money, balance or return.
-- Cost: plain database functions (no Edge Function, no scheduled job); a view reads one cached score row and writes nothing.
-- One link per trader, following their current Infinity run (moving up a stage creates a new account).
begin;
create table if not exists public.track_record_shares (
  user_id uuid primary key,
  token text not null unique,
  show_name boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.track_record_shares enable row level security;
revoke all on public.track_record_shares from public, anon, authenticated;
grant select, insert, update, delete on public.track_record_shares to service_role;

-- The card for one trader, or null when there is nothing that should be shown.
create or replace function public.track_record_card(p_user uuid, p_show_name boolean)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare a public.trading_accounts; c jsonb; at timestamptz; counted int; score numeric; full_name text; shown text;
begin
  if exists (select 1 from public.account_deletion_requests d where d.user_id = p_user and d.status in ('pending', 'scheduled', 'erasing', 'erased')) then return null; end if;
  select * into a from public.trading_accounts t
   where t.user_id = p_user and t.rules_version in ('infinity_v2', 'infinity_v3') and t.status <> 'demo' and coalesce(t.phase, '') <> 'demo'
   order by t.created_at desc, t.id desc limit 1;
  if a.id is null or coalesce(a.investigation_hold, false) then return null; end if;
  select p.result, p.updated_at into c, at from public.infinity_v2_progress_cache p where p.account_id = a.id;
  if a.rules_version = 'infinity_v2' then
    counted := (c->>'run_n')::int; score := (c->>'run_score')::numeric;
  elsif a.stage = 1 then
    counted := (c->>'n')::int; score := null;                      -- the consistency score starts at Stage 2
  else
    counted := (c->>'lifetime_n')::int; score := (c->>'lifetime_score')::numeric;
  end if;
  counted := coalesce(counted, 0);
  if p_show_name then
    select trim(coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name',
             concat_ws(' ', u.raw_user_meta_data->>'first_name', u.raw_user_meta_data->>'last_name'))) into full_name
      from auth.users u where u.id = p_user;
    -- First name and the initial of the last name only. Anything that looks like an address or a link is not shown.
    if coalesce(full_name, '') <> '' and full_name !~ '(@|://|www\.|\.com)' then
      shown := left(split_part(full_name, ' ', 1), 24);
      if position(' ' in full_name) > 0 then shown := shown || ' ' || upper(left(regexp_replace(full_name, '^.*\s', ''), 1)) || '.'; end if;
    end if;
  end if;
  return jsonb_build_object(
    'name', shown,
    'stage', a.stage,
    'rules', a.rules_version,
    'status', case when a.status in ('active', 'passed') then a.status else 'ended' end,
    'counted_trades', counted,
    -- A score from a handful of trades means nothing, so it appears from 10.
    'score', case when counted >= 10 and score is not null then round(score, 2) end,
    'score_state', case when a.rules_version = 'infinity_v3' and a.stage = 1 then 'from_stage_2' when counted < 10 or score is null then 'building' else 'shown' end,
    'days_traded', (select count(distinct (t.closed_at at time zone 'UTC')::date) from public.trades t where t.account_id = a.id and t.status = 'closed'),
    'run_started', (a.created_at at time zone 'UTC')::date,
    'as_of', coalesce(at, now()));
end $$;
revoke all on function public.track_record_card(uuid, boolean) from public, anon, authenticated;

-- Anyone with the link.
create or replace function public.public_track_record(p_token text)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare s public.track_record_shares;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{24}$' then return null; end if;
  select * into s from public.track_record_shares x where x.token = p_token;
  if s.user_id is null then return null; end if;
  return public.track_record_card(s.user_id, s.show_name);
end $$;
revoke all on function public.public_track_record(text) from public;
grant execute on function public.public_track_record(text) to anon, authenticated;

-- The signed-in trader: p_action is 'view' (preview, shares nothing), 'share' or 'stop'.
create or replace function public.my_track_record(p_action text default 'view', p_show_name boolean default false)
returns jsonb language plpgsql volatile security definer set search_path to '' as $$
declare uid uuid := auth.uid(); s public.track_record_shares; card jsonb;
begin
  if uid is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if p_action = 'stop' then
    delete from public.track_record_shares x where x.user_id = uid;      -- the old link stops working; sharing again makes a new one
  elsif p_action = 'share' then
    if public.track_record_card(uid, false) is null then raise exception 'NOTHING_TO_SHARE'; end if;
    insert into public.track_record_shares as x (user_id, token, show_name)
      values (uid, left(replace(gen_random_uuid()::text, '-', ''), 24), coalesce(p_show_name, false))
      on conflict (user_id) do update set show_name = excluded.show_name;
  elsif p_action <> 'view' then
    raise exception 'unknown action';
  end if;
  select * into s from public.track_record_shares x where x.user_id = uid;
  card := public.track_record_card(uid, case when s.user_id is not null then s.show_name else coalesce(p_show_name, false) end);
  return jsonb_build_object('token', s.token, 'show_name', coalesce(s.show_name, p_show_name, false), 'card', card);
end $$;
revoke all on function public.my_track_record(text, boolean) from public, anon;
grant execute on function public.my_track_record(text, boolean) to authenticated;
commit;
