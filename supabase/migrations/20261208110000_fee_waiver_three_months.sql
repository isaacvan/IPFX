-- 8 Dec 2026, owner change before any trader was emailed: not the whole of 2027. Free for the first 3 months of the new
-- monthly fee, ending early if the trader fails a challenge after earning it.
--
-- Safe to run repeatedly. Needs 20261208100000_fee_waiver_2027.

begin;

alter table public.fee_waiver_offers add column if not exists ended_at timestamptz;
-- When the fee actually starts. Empty until it does; set it when billing is switched on.
alter table public.billing_plans add column if not exists fee_starts_at timestamptz;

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
  -- A failed challenge ends it. A restart the trader chose is not a failure and leaves no failure time.
  update public.fee_waiver_offers o set ended_at = q.at
    from (select f.email, min(a.breached_at) as at
            from public.fee_waiver_offers f
            join public.trading_accounts a on a.user_id = f.user_id and a.challenge_type = 'infinity'
                                          and coalesce(a.phase, '') <> 'demo' and a.breached_at >= f.qualified_at
           where f.ended_at is null and f.qualified_at is not null and (p_user is null or f.user_id = p_user)
           group by f.email) q
   where o.email = q.email;
  return n;
end $$;

-- Anything that ever charges or limits traders for not paying must ask this first.
create or replace function public.fee_waived(p_user uuid, p_at timestamptz default now())
returns boolean language sql stable security definer set search_path to '' as $$
  select exists (select 1 from public.fee_waiver_offers o
                  where o.user_id = p_user and o.qualified_at is not null and o.ended_at is null)
     and coalesce(p_at < (select fee_starts_at from public.billing_plans where code = 'infinity_monthly') + interval '3 months', true)
$$;

-- The older comeback email still promises the whole year. It was only ever sent as a test; switch it off.
update public.email_templates set is_active = false where key = 'ipfx_comeback_50k';

commit;
