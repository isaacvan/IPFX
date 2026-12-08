-- 8 Dec 2026: the inactivity email promises that one challenge trade by 31 December waives the 2027 monthly fee.
-- This keeps that promise inside billing: who was offered it, who earned it, and no membership can be created for them
-- until 2028. Nothing is charged today (billing is test mode, owner only).
--
-- Safe to run repeatedly. Additive only.

begin;

-- No foreign key to auth.users: the record must not vanish if an account is rebuilt.
create table if not exists public.fee_waiver_offers (
  email text primary key,
  user_id uuid not null,
  offered_at timestamptz not null,
  qualified_at timestamptz,
  source text not null default 'oracle_mail'
);
create index if not exists fee_waiver_offers_user on public.fee_waiver_offers(user_id);
alter table public.fee_waiver_offers enable row level security;
revoke all on public.fee_waiver_offers from public, anon, authenticated;
grant select, insert, update, delete on public.fee_waiver_offers to service_role;

-- The Oracle server reports who it emailed. It can only add offers, never read, change or remove them.
create or replace function public.hub_add_fee_offers(p_secret text, p_offers jsonb)
returns integer language plpgsql volatile security definer set search_path to '' as $$
declare n integer;
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  if coalesce(jsonb_array_length(p_offers), 0) > 500 then raise exception 'too many at once'; end if;
  insert into public.fee_waiver_offers (email, user_id, offered_at)
  select distinct on (lower(u.email)) lower(u.email), u.id, o.at
    from jsonb_to_recordset(p_offers) o(email text, at timestamptz)
    join auth.users u on lower(u.email) = lower(trim(o.email))
   where o.at < timestamptz '2027-01-01 00:00:00+00'
   order by lower(u.email), o.at
  on conflict (email) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- Earned by a trade on an Infinity challenge (not practice) opened after the offer and before 2027. Stamped once, so it
-- stays true even if old trades are later cleared out.
create or replace function public.fee_offer_mark_qualified(p_user uuid default null)
returns integer language plpgsql volatile security definer set search_path to '' as $$
declare n integer;
begin
  update public.fee_waiver_offers o set qualified_at = q.at
    from (select f.email, min(t.opened_at) as at
            from public.fee_waiver_offers f
            join public.trades t on t.user_id = f.user_id and t.opened_at >= f.offered_at
                                and t.opened_at < timestamptz '2027-01-01 00:00:00+00'
            join public.trading_accounts a on a.id = t.account_id and a.challenge_type = 'infinity' and coalesce(a.phase, '') <> 'demo'
           where f.qualified_at is null and (p_user is null or f.user_id = p_user)
           group by f.email) q
   where o.email = q.email;
  get diagnostics n = row_count;
  return n;
end $$;

-- Anything that ever charges or limits traders for not paying must ask this first.
create or replace function public.fee_waived(p_user uuid, p_at timestamptz default now())
returns boolean language sql stable security definer set search_path to '' as $$
  select p_at < timestamptz '2028-01-01 00:00:00+00'
     and exists (select 1 from public.fee_waiver_offers where user_id = p_user and qualified_at is not null)
$$;

-- Every route to a payment starts with a membership row, so the block sits there.
create or replace function public.billing_block_waived()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  perform public.fee_offer_mark_qualified(new.user_id);
  if public.fee_waived(new.user_id) then raise exception 'FEE_WAIVED'; end if;
  return new;
end $$;
drop trigger if exists billing_block_waived on public.billing_subscriptions;
create trigger billing_block_waived before insert on public.billing_subscriptions
  for each row execute function public.billing_block_waived();

revoke all on function public.hub_add_fee_offers(text, jsonb), public.fee_offer_mark_qualified(uuid),
  public.fee_waived(uuid, timestamptz), public.billing_block_waived() from public, anon, authenticated;
grant execute on function public.fee_offer_mark_qualified(uuid), public.fee_waived(uuid, timestamptz) to service_role;
grant execute on function public.hub_add_fee_offers(text, jsonb) to anon;

-- Once a day, in the database itself. It does nothing until offers exist.
select cron.schedule('ipfx-fee-offer', '41 3 * * *', 'select public.fee_offer_mark_qualified()');

commit;
