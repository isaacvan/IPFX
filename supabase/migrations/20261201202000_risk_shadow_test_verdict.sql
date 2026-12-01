-- Verdict for the 24-hour Oracle drawdown test. A breach is "covered" when the hub asked the engine to check that account
-- within 60 s before the breach or 5 s after it. Breaches before the request log was writable (before 2026-12-01 20:58 UTC)
-- are excluded. Read-only view, owner/service only.
create or replace view public.risk_shadow_verdict with (security_invoker = true) as
select b.id, b.account_id, b.breached_at, b.breach_reason, b.caller,
       exists(select 1 from public.risk_hub_requests r
               where r.account_id = b.account_id
                 and r.requested_at between b.breached_at - interval '60 seconds' and b.breached_at + interval '5 seconds') as hub_covered
  from public.risk_breach_log b
 where b.breached_at >= timestamptz '2026-12-01 20:58:00+00';
revoke all on public.risk_shadow_verdict from public, anon, authenticated;
