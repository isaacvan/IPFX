-- The backtest service on the hub reads new requests and marks them. Same secret as every other hub call; nothing else
-- can read the table (the public form can still only insert).
begin;

create or replace function public.backtest_hub_pending(p_secret text)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(s) order by s.submitted_at), '[]')
    from (select id, first_name, last_name, email, strategy_name, instruments, timeframe, language, description, submitted_at
          from public.backtest_submissions where status = 'pending' order by submitted_at limit 20) s);
end $$;

create or replace function public.backtest_hub_mark(p_secret text, p_id uuid, p_status text)
returns void language plpgsql security definer set search_path to '' as $$
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  if p_status not in ('in_progress', 'done', 'rejected') then raise exception 'bad status'; end if;
  update public.backtest_submissions set status = p_status where id = p_id;
end $$;

revoke all on function public.backtest_hub_pending(text) from public, anon, authenticated;
revoke all on function public.backtest_hub_mark(text, uuid, text) from public, anon, authenticated;
grant execute on function public.backtest_hub_pending(text) to anon, service_role;
grant execute on function public.backtest_hub_mark(text, uuid, text) to anon, service_role;

commit;
