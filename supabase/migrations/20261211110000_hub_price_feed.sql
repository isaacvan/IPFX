-- Price feed on the Oracle hub (11 Dec 2026, owner: "do this"). Until now pg_cron started the trading engine's price pump every
-- 10 seconds: 8,640 edge-function calls a day, the biggest single use of the monthly function allowance. The hub (always on, free)
-- now runs the same loop: it reads FXCM and the TradeLocker feed itself and saves prices through hub_put_quotes below, which writes
-- live_quotes exactly as the pump did, so the per-price loss-limit check (statement triggers on live_quotes) is unchanged.
-- Automatic fallback: every save extends hub_feed_until by a few seconds. The pg_cron job only starts the engine's pump while that
-- has lapsed, so if the hub stops for any reason the old pump is back within about 15 seconds. hub_feed_mode = 'off' restores the
-- old arrangement at once.
begin;
alter table public.price_feed_state add column if not exists hub_feed_mode text not null default 'off';
alter table public.price_feed_state add column if not exists hub_feed_until timestamptz;
alter table public.price_feed_state add column if not exists hub_feed_stats jsonb;
do $$ begin
  alter table public.price_feed_state add constraint price_feed_state_hub_feed_mode_check check (hub_feed_mode in ('off', 'live'));
exception when duplicate_object then null; end $$;

-- True while the hub is supplying prices (the cron job and the engine's pump stand aside).
create or replace function public.hub_feed_active()
returns boolean language sql stable security definer set search_path to '' as $$
  select coalesce((select hub_feed_mode = 'live' and hub_feed_until > now() from public.price_feed_state where id), false);
$$;
revoke all on function public.hub_feed_active() from public, anon, authenticated;
grant execute on function public.hub_feed_active() to service_role;

-- Every 5 seconds: what the hub needs to run the feed. Also holds the TradeLocker lease for the hub (the broker account allows one
-- poller; the engine's pump takes the same lease) and gives it back when the feed is switched off.
create or replace function public.hub_feed_state(p_secret text, p_want_tl boolean default false)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare st public.price_feed_state; feed text; granted boolean := false; since timestamptz := now() - interval '60 seconds';
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  select * into st from public.price_feed_state where id;
  select price_feed into feed from public.platform_config where id;
  if st.hub_feed_mode = 'live' and p_want_tl and feed = 'tradelocker' then
    update public.price_feed_state set lease_until = now() + interval '20 seconds', lease_owner = 'hub', updated_at = now()
     where id and (lease_until is null or lease_until < now() or lease_owner = 'hub');
    granted := found;
  elsif st.lease_owner = 'hub' and st.lease_until > now() then
    update public.price_feed_state set lease_until = now(), updated_at = now() where id and lease_owner = 'hub';
  end if;
  return jsonb_build_object(
    'mode', st.hub_feed_mode, 'price_feed', feed, 'tl_granted', granted,
    'tl', jsonb_build_object('rate', st.rate, 'max_rate', st.max_rate, 'served', coalesce(to_jsonb(st.tl_symbols), '[]'::jsonb), 'last_429_at', st.last_429_at),
    'hot', coalesce((select jsonb_agg(distinct s) from (
        select symbol s from public.trades where status = 'open'
        union select symbol from public.pending_orders where status = 'pending'
        union select symbol from public.quote_demand where last_at >= since) x), '[]'::jsonb),
    'rt', coalesce((select jsonb_agg(symbol) from public.quote_watch where rt_seen >= since), '[]'::jsonb));
end $$;
revoke all on function public.hub_feed_state(text, boolean) from public, anon, authenticated;
grant execute on function public.hub_feed_state(text, boolean) to anon, service_role;

-- Save one batch of prices (the engine pump's upsert, row for row). p_broadcast = prices for pages still on the Realtime route.
create or replace function public.hub_put_quotes(p_secret text, p_rows jsonb, p_broadcast jsonb default null)
returns text language plpgsql security definer set search_path to '' as $$
declare b jsonb;
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  if not exists (select 1 from public.price_feed_state where id and hub_feed_mode = 'live') then return 'off'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 80 then raise exception 'bad rows' using errcode = '22023'; end if;
  insert into public.live_quotes (symbol, mid, bid, ask, spread, provider_ts, feed_ts, received_at, source)
  select r.symbol, r.mid, r.bid, r.ask, r.spread, r.provider_ts, r.feed_ts, r.received_at, r.source
    from jsonb_to_recordset(p_rows) as r(symbol text, mid numeric, bid numeric, ask numeric, spread numeric, provider_ts timestamptz,
         feed_ts timestamptz, received_at timestamptz, source text)
   where r.symbol ~ '^[A-Z0-9]{2,12}$' and r.bid > 0 and r.ask >= r.bid and r.source in ('fxcm-basic', 'tradelocker')
     and r.received_at between now() - interval '30 seconds' and now() + interval '30 seconds'
  on conflict (symbol) do update set mid = excluded.mid, bid = excluded.bid, ask = excluded.ask, spread = excluded.spread,
    provider_ts = excluded.provider_ts, feed_ts = excluded.feed_ts, received_at = excluded.received_at, source = excluded.source;
  update public.price_feed_state set hub_feed_until = now() + interval '6 seconds'
   where id and (hub_feed_until is null or hub_feed_until < now() + interval '4 seconds');
  if jsonb_typeof(p_broadcast) = 'array' then
    for b in select value from jsonb_array_elements(p_broadcast) limit 40 loop
      if b->>'s' ~ '^[A-Z0-9]{2,12}$' then perform realtime.send(b, 'q', 'quotes:' || (b->>'s'), true); end if;
    end loop;
  end if;
  return 'ok';
end $$;
revoke all on function public.hub_put_quotes(text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.hub_put_quotes(text, jsonb, jsonb) to anon, service_role;

-- Every 30 seconds: the hub's feed figures. While the hub holds the TradeLocker lease it also keeps the shared TradeLocker
-- settings (request rate, served instruments) up to date, exactly as the engine's pump did at the end of each run.
create or replace function public.hub_feed_report(p_secret text, p_report jsonb)
returns void language plpgsql security definer set search_path to '' as $$
declare tl jsonb := p_report->'tl';
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  update public.price_feed_state set hub_feed_stats = p_report, updated_at = now() where id;
  if jsonb_typeof(tl) = 'object' then
    update public.price_feed_state set
      rate = coalesce((tl->>'rate')::numeric, rate),
      tl_symbols = coalesce((select array_agg(x) from jsonb_array_elements_text(tl->'served') x), tl_symbols),
      last_429_at = coalesce((tl->>'last_429_at')::timestamptz, last_429_at),
      stats = tl
     where id and lease_owner = 'hub';
  end if;
end $$;
revoke all on function public.hub_feed_report(text, jsonb) from public, anon, authenticated;
grant execute on function public.hub_feed_report(text, jsonb) to anon, service_role;

-- The 10-second pump job now stands aside while the hub supplies prices (the call itself is unchanged).
select cron.alter_job(jobid, command := regexp_replace(command, ';\s*$', '') || E'\n  where not public.hub_feed_active();')
  from cron.job where jobname = 'ipfx-quote-pump' and command not like '%hub_feed_active%';
commit;
