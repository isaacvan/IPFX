-- Read-only trader snapshot for the Team app inbox (hub/inbox.mjs on the Oracle server).
-- When an email arrives, the inbox looks up the sender so the drafted reply is based on what the account really shows.
-- Hub secret only (same check as the other hub_* functions); never callable by signed-in users.
create or replace function public.hub_trader_lookup(p_secret text, p_email text)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  u record;
  v_accounts jsonb; v_trades jsonb; v_payouts jsonb; v_kyc jsonb;
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  if p_email is null or length(p_email) > 320 then return jsonb_build_object('found', false); end if;

  select au.id, au.email, au.created_at, au.last_sign_in_at,
         coalesce(nullif(au.raw_user_meta_data->>'full_name', ''), nullif(au.raw_user_meta_data->>'name', ''),
                  nullif(trim(concat_ws(' ', au.raw_user_meta_data->>'first_name', au.raw_user_meta_data->>'last_name')), '')) as name
    into u from auth.users au where lower(au.email) = lower(trim(p_email)) limit 1;
  if u.id is null then return jsonb_build_object('found', false); end if;

  select jsonb_build_object('status', k.status, 'note', k.note, 'verified_at', k.verified_at, 'updated_at', k.updated_at)
    into v_kyc from public.trader_kyc k where k.user_id = u.id;

  select coalesce(jsonb_agg(a order by a.created_at desc), '[]'::jsonb) into v_accounts from (
    select left(ta.id::text, 8) as account, ta.created_at, ta.challenge_type, ta.stage, ta.phase, ta.status,
           ta.starting_balance, round(ta.balance, 2) as balance, ta.breach_reason, ta.breached_at,
           round(ta.breach_equity, 2) as breach_equity, round(ta.breach_floor, 2) as breach_floor,
           ta.rules_version, ta.investigation_hold, ta.access_revoked_reason,
           (select pc.result - 'trades' from public.infinity_v2_progress_cache pc where pc.account_id = ta.id) as progress,
           (select count(*) from public.trades t where t.account_id = ta.id) as trade_count
      from public.trading_accounts ta where ta.user_id = u.id
      order by ta.created_at desc limit 8) a;

  select coalesce(jsonb_agg(t order by t.opened_at desc), '[]'::jsonb) into v_trades from (
    select left(tr.account_id::text, 8) as account, tr.symbol, tr.side, tr.volume, tr.open_price, tr.close_price,
           tr.sl, tr.tp, round(tr.pnl, 2) as pnl, tr.status, tr.close_reason, tr.opened_at, tr.closed_at
      from public.trades tr where tr.user_id = u.id
      order by tr.opened_at desc nulls last limit 20) t;

  select coalesce(jsonb_agg(p order by p.created_at desc), '[]'::jsonb) into v_payouts from (
    select py.status, py.trader_share, py.currency, py.created_at, py.paid_at, py.void_reason
      from public.payouts py where py.user_id = u.id order by py.created_at desc limit 5) p;

  return jsonb_build_object('found', true, 'name', u.name, 'email', u.email, 'joined', u.created_at,
    'last_sign_in', u.last_sign_in_at, 'id_check', coalesce(v_kyc, jsonb_build_object('status', 'not submitted')),
    'accounts', v_accounts, 'recent_trades', v_trades, 'payouts', v_payouts);
end $$;
revoke all on function public.hub_trader_lookup(text, text) from public, anon, authenticated;
grant execute on function public.hub_trader_lookup(text, text) to anon, service_role;
