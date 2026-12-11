-- While the Oracle hub is covering, practice accounts get their backup check every 2 minutes instead of every 30 seconds
-- (real challenge accounts keep 30 seconds). This remembers when the last one ran, across function instances.
begin;
alter table public.engine_sweep_lease add column if not exists last_demo_at timestamptz;
create or replace function public.engine_sweep_demo_due(p_seconds integer)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.engine_sweep_lease set last_demo_at = now()
   where id and (coalesce(p_seconds, 0) <= 0 or last_demo_at is null
                 or last_demo_at <= now() - make_interval(secs => least(greatest(p_seconds, 0), 300)));
  return found;
end $$;
revoke all on function public.engine_sweep_demo_due(integer) from public, anon, authenticated;
grant execute on function public.engine_sweep_demo_due(integer) to service_role;
commit;
