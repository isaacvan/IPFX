-- High-impact news calendar fed by the hub (29 Nov 2026).
-- macro_calendar_events was always empty (no Trading Economics key), so the Infinity v3 Stage 2/3 news blackout could never
-- trigger. The hub already reads the public weekly calendar for the copier; it now saves the high-impact events here.
-- Replaces the provider's rows inside the batch's time span, so a moved or cancelled event disappears.
begin;

create or replace function public.news_hub_save(p_secret text, p_events jsonb)
returns integer language plpgsql security definer set search_path to '' as $$
declare n integer := 0; lo timestamptz; hi timestamptz;
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  if jsonb_typeof(coalesce(p_events, '[]')) <> 'array' or jsonb_array_length(coalesce(p_events, '[]')) > 1000 then
    raise exception 'batch too large' using errcode = '22023';
  end if;
  if jsonb_array_length(coalesce(p_events, '[]')) = 0 then return 0; end if;
  select min(to_timestamp(x.at / 1000.0)), max(to_timestamp(x.at / 1000.0)) into lo, hi
    from jsonb_to_recordset(p_events) as x(at bigint, cur text, title text);
  if lo is null or hi - lo > interval '15 days' then raise exception 'bad span' using errcode = '22023'; end if;
  delete from public.macro_calendar_events where provider = 'faireconomy' and event_at between lo and hi;
  insert into public.macro_calendar_events (provider, provider_event_id, event_at, currency, event_name, importance, synced_at)
  select distinct on (x.cur, x.at, left(x.title, 80)) 'faireconomy', x.cur || ':' || x.at || ':' || md5(left(x.title, 80)),
         to_timestamp(x.at / 1000.0), x.cur, left(coalesce(nullif(x.title, ''), 'News'), 80), 3, now()
  from jsonb_to_recordset(p_events) as x(at bigint, cur text, title text)
  where x.at is not null and x.cur ~ '^[A-Z]{3}$'
  on conflict (provider, provider_event_id) do update set event_at = excluded.event_at, synced_at = now();
  get diagnostics n = row_count;
  delete from public.macro_calendar_events where provider = 'faireconomy' and event_at < now() - interval '30 days';
  return n;
end $$;

revoke all on function public.news_hub_save(text, jsonb) from public, authenticated;
grant execute on function public.news_hub_save(text, jsonb) to anon;

create index if not exists macro_calendar_events_at_idx on public.macro_calendar_events (event_at) where importance >= 3;

commit;
