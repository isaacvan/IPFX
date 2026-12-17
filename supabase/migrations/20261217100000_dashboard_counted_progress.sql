-- Dashboard counted-profit progress (owner request 17 Dec 2026).
-- The Accounts card on dashboard.html showed balance profit against the target, so traders saw "100%"
-- before they had passed (Stage 1 counts at most the daily cap per day and needs winning days).
-- This returns the caller's own active Infinity progress straight from the existing cache: one cheap
-- read per dashboard visit, no recalculation, nothing written.
create or replace function public.my_infinity_progress()
returns table(account_id uuid, counted_profit numeric, target numeric, days integer, min_days integer, applies boolean, updated_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select c.account_id,
         nullif(c.result->>'counted_profit','')::numeric,
         nullif(c.result->>'target','')::numeric,
         nullif(c.result->>'days','')::numeric::integer,
         nullif(c.result->>'min_days','')::numeric::integer,
         coalesce((c.result->>'applies')::boolean, false),
         c.updated_at
  from public.infinity_v2_progress_cache c
  join public.trading_accounts a on a.id = c.account_id
  where a.user_id = auth.uid()
    and a.challenge_type = 'infinity'
    and a.status = 'active';
$$;

revoke all on function public.my_infinity_progress() from public, anon;
grant execute on function public.my_infinity_progress() to authenticated;
