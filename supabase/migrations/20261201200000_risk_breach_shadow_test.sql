-- Owner 1 Dec 2026: 24-hour side-by-side test before retiring the per-price database drawdown check
-- (fn_infinity_on_persisted_quotes, run on every live_quotes write). Nothing about enforcement changes here.
-- It only records:
--   * risk_breach_log: every account that becomes 'breached', and which path breached it
--     ('quote_trigger' = the per-price database check; otherwise the engine: Oracle hub request, sweep or trader action).
--   * risk_hub_requests: every account the Oracle hub asked the engine to check (written by trading-engine hub_enforce).
-- Pass criterion: every breach has a hub request for the same account at or before the breach time (+5 s).
-- Remove after the test: drop both tables, the trigger trg_risk_breach_log and the caller marker in the quote trigger.
begin;

create table if not exists public.risk_breach_log (
  id bigint generated always as identity primary key,
  account_id uuid not null,
  breached_at timestamptz not null default clock_timestamp(),
  breach_reason text,
  caller text not null
);
create table if not exists public.risk_hub_requests (
  id bigint generated always as identity primary key,
  account_id uuid not null,
  requested_at timestamptz not null default clock_timestamp()
);
create index if not exists risk_hub_requests_acct_at on public.risk_hub_requests(account_id, requested_at);
alter table public.risk_breach_log enable row level security;
alter table public.risk_hub_requests enable row level security;
revoke all on public.risk_breach_log, public.risk_hub_requests from public, anon, authenticated;

create or replace function public.fn_risk_breach_log() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'breached' and old.status is distinct from 'breached' then
    insert into public.risk_breach_log(account_id, breach_reason, caller)
    values (new.id, new.breach_reason, coalesce(nullif(current_setting('ipfx.risk_caller', true), ''), 'engine'));
  end if;
  return null;
end $$;
revoke all on function public.fn_risk_breach_log() from public, anon, authenticated;
drop trigger if exists trg_risk_breach_log on public.trading_accounts;
create trigger trg_risk_breach_log after update of status on public.trading_accounts
  for each row execute function public.fn_risk_breach_log();

-- Same per-price check as before; it now only marks itself as the caller while it runs.
create or replace function public.fn_infinity_on_persisted_quotes()
 returns trigger language plpgsql security definer set search_path to '' as $function$
declare who uuid; result jsonb; checked int:=0; unavailable int:=0; errors int:=0;
begin
 if not exists(select 1 from changed_quotes) then return null;end if;
 perform set_config('ipfx.risk_caller','quote_trigger',true);
 for who in select distinct a.id from public.trading_accounts a join public.trades t on t.account_id=a.id and t.status='open'
  where a.challenge_type='infinity' and a.status='active' and a.access_revoked_at is null and coalesce(a.venue,'ipfx')='ipfx'
   and exists(select 1 from changed_quotes c where c.symbol=t.symbol
    or c.symbol=case (select quote_currency from public.symbol_specs where symbol=t.symbol)
     when 'JPY' then 'USDJPY' when 'GBP' then 'GBPUSD' when 'CAD' then 'USDCAD' when 'CHF' then 'USDCHF' end)
  order by a.id
 loop
  begin
   result:=public.fn_enforce_infinity_from_quotes(who);
   if coalesce((result->>'checked')::boolean,false) then checked:=checked+1;
   elsif result->>'reason' in('MARK_UNAVAILABLE','RULES_UNAVAILABLE') then unavailable:=unavailable+1;end if;
  exception when others then errors:=errors+1;
  end;
 end loop;
 perform set_config('ipfx.risk_caller','',true);
 insert into public.ab_heartbeats(worker,ok,at,detail) values('infinity-quote-risk',errors=0 and unavailable=0,clock_timestamp(),
  jsonb_build_object('checked',checked,'unavailable',unavailable,'errors',errors))
 on conflict(worker) do update set ok=excluded.ok,at=excluded.at,detail=excluded.detail;
 return null;
end $function$;

commit;
