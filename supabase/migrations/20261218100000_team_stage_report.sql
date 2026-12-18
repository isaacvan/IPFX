-- Stage report and phone events for the owner (18 Dec 2026, owner: "see how they are performing at each stage, all traders
-- that have failed and traders that have joined this month ... get updates when things are going wrong ... through Oracle").
-- Both functions are read-only and only answer the Oracle hub (hub secret). The hub caches the report for two minutes, so an
-- open page costs at most one call every two minutes; the watchdog calls team_events once every five minutes.
begin;

create or replace function public.team_stage_report(p_secret text, p_month date default null)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare
  m0 timestamptz := date_trunc('month', coalesce(p_month, (now() at time zone 'utc')::date)::timestamp) at time zone 'utc';
  m1 timestamptz := m0 + interval '1 month';
  r jsonb;
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  with acc as (
    select a.id, a.user_id, a.challenge_type prog, a.stage, a.status, a.phase, a.rules_version, coalesce(a.rules_version, '') ver,
      a.starting_balance sb, a.balance bal, a.profit_target_pct tgt, a.max_drawdown_pct mdd, a.drawdown_mode, a.trailing_peak,
      a.created_at, a.updated_at, a.breached_at, a.breach_reason,
      case when a.phase = 'funded' then 'funded' else a.stage::text end stage_label,
      round(100 * (a.balance - a.starting_balance) / nullif(a.starting_balance, 0), 2) ret
    from public.trading_accounts a
    where a.challenge_type in ('infinity', 'traditional')
  ), tr as (
    select t.account_id, count(*) n from public.trades t
    where t.account_id in (select id from acc where status = 'active' or breached_at >= m0 or (status = 'passed' and updated_at >= m0))
    group by 1
  ), a2 as (
    select acc.*, coalesce(tr.n, 0) trades,
      round(100 * (case when acc.drawdown_mode like 'trailing%' then greatest(acc.sb, coalesce(acc.trailing_peak, acc.sb)) else acc.sb end - acc.bal)
        / nullif(acc.sb, 0) / nullif(acc.mdd, 0), 3) loss_used      -- share of the maximum loss already used, by balance
    from acc left join tr on tr.account_id = acc.id
  ), u as (
    select id, email, coalesce(raw_user_meta_data->>'full_name', raw_user_meta_data->>'name', '') nm, created_at from auth.users
  )
  select jsonb_build_object(
    'at', clock_timestamp(), 'month', to_char(m0, 'YYYY-MM'),
    'stages', (select coalesce(jsonb_agg(s order by s->>'prog', s->>'version' desc, s->>'stage'), '[]') from (
      select jsonb_build_object('prog', prog, 'version', ver, 'stage', stage_label,
        'active', count(*) filter (where status = 'active'),
        'started', count(*) filter (where created_at >= m0 and created_at < m1),
        'passed', count(*) filter (where status = 'passed' and updated_at >= m0 and updated_at < m1),
        'failed', count(*) filter (where breached_at >= m0 and breached_at < m1),
        'passedAll', count(*) filter (where status = 'passed'),
        'failedAll', count(*) filter (where status = 'breached'),
        'avgRet', round(avg(ret) filter (where status = 'active'), 2),
        'medianRet', round((percentile_cont(0.5) within group (order by ret) filter (where status = 'active'))::numeric, 2),
        'inProfit', count(*) filter (where status = 'active' and ret > 0),
        'nearTarget', count(*) filter (where status = 'active' and tgt > 0 and ret >= 0.75 * tgt),
        'nearLimit', count(*) filter (where status = 'active' and loss_used >= 0.75),
        'noTrades', count(*) filter (where status = 'active' and trades = 0),
        'avgTrades', round(avg(trades) filter (where status = 'active'), 1),
        'avgDays', round(avg(extract(epoch from now() - created_at) / 86400) filter (where status = 'active'), 1),
        'sizes', (select jsonb_object_agg(sz, c) from (select sb::int::text sz, count(*) c from a2 x where x.prog = a2.prog and x.stage_label = a2.stage_label
          and x.ver = a2.ver and x.status = 'active' group by 1) z)
      ) s from a2 group by prog, ver, stage_label) q),
    'joined', (select coalesce(jsonb_agg(j order by j->>'at' desc), '[]') from (
      select jsonb_build_object('email', u.email, 'name', u.nm, 'at', u.created_at,
        'accounts', (select count(*) from a2 where a2.user_id = u.id),
        'prog', (select prog from a2 where a2.user_id = u.id order by created_at desc limit 1),
        'stage', (select stage_label from a2 where a2.user_id = u.id order by created_at desc limit 1),
        'size', (select sb from a2 where a2.user_id = u.id order by created_at desc limit 1),
        'status', (select status from a2 where a2.user_id = u.id order by created_at desc limit 1),
        'ret', (select ret from a2 where a2.user_id = u.id order by created_at desc limit 1),
        'trades', (select trades from a2 where a2.user_id = u.id order by created_at desc limit 1)) j
      from u where u.created_at >= m0 and u.created_at < m1 limit 3000) q),
    'failed', (select coalesce(jsonb_agg(f order by f->>'at' desc), '[]') from (
      select jsonb_build_object('email', u.email, 'name', u.nm, 'prog', prog, 'stage', stage_label, 'version', rules_version, 'size', sb,
        'reason', breach_reason, 'at', breached_at, 'started', a2.created_at, 'days', round(extract(epoch from breached_at - a2.created_at) / 86400, 1),
        'trades', trades, 'ret', ret) f
      from a2 join u on u.id = a2.user_id where breached_at >= m0 and breached_at < m1 limit 3000) q),
    'passed', (select coalesce(jsonb_agg(p order by p->>'at' desc), '[]') from (
      select jsonb_build_object('email', u.email, 'name', u.nm, 'prog', prog, 'stage', stage_label, 'version', rules_version, 'size', sb,
        'at', updated_at, 'started', a2.created_at, 'days', round(extract(epoch from updated_at - a2.created_at) / 86400, 1), 'trades', trades, 'ret', ret) p
      from a2 join u on u.id = a2.user_id where status = 'passed' and updated_at >= m0 and updated_at < m1) q),
    'daily', (select coalesce(jsonb_agg(d order by d->>'day'), '[]') from (
      select jsonb_build_object('day', to_char(g, 'YYYY-MM-DD'),
        'joined', (select count(*) from u where u.created_at >= g and u.created_at < g + interval '1 day'),
        'started', (select count(*) from a2 where a2.created_at >= g and a2.created_at < g + interval '1 day'),
        'failed', (select count(*) from a2 where a2.breached_at >= g and a2.breached_at < g + interval '1 day'),
        'passed', (select count(*) from a2 where a2.status = 'passed' and a2.updated_at >= g and a2.updated_at < g + interval '1 day')) d
      from generate_series(m0, least(m1, now()) - interval '1 second', interval '1 day') g) q),
    'waiting', jsonb_build_object(
      'idPending', (select count(*) from public.trader_kyc k where k.status = 'pending'),
      'idPendingPassed', (select count(*) from public.trader_kyc k where k.status = 'pending'
         and exists (select 1 from a2 where a2.user_id = k.user_id and (a2.status = 'passed' or (a2.stage >= 2 and a2.status = 'active')))),
      'payoutsPending', (select count(*) from public.payouts p where p.status not in ('paid', 'void', 'voided', 'rejected', 'cancelled')))
  ) into r;
  return r;
end $$;
revoke all on function public.team_stage_report(text, date) from public, anon, authenticated;
grant execute on function public.team_stage_report(text, date) to anon, service_role;

-- What happened since the last look (the watchdog keeps the time). Small on purpose: counts plus the few rows worth a push.
create or replace function public.team_events(p_secret text, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path to '' as $$
declare since timestamptz := greatest(coalesce(p_since, now() - interval '10 minutes'), now() - interval '1 day');
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  return jsonb_build_object('at', clock_timestamp(),
    'passed', (select coalesce(jsonb_agg(jsonb_build_object('email', u.email, 'prog', a.challenge_type, 'stage', a.stage, 'size', a.starting_balance,
        'ret', round(100 * (a.balance - a.starting_balance) / nullif(a.starting_balance, 0), 2)) order by a.updated_at), '[]')
      from public.trading_accounts a join auth.users u on u.id = a.user_id
      where a.status = 'passed' and a.updated_at > since and a.challenge_type in ('infinity', 'traditional')),
    'funded', (select coalesce(jsonb_agg(jsonb_build_object('email', u.email, 'size', a.starting_balance)), '[]')
      from public.trading_accounts a join auth.users u on u.id = a.user_id where a.phase = 'funded' and a.created_at > since),
    'payouts', (select coalesce(jsonb_agg(jsonb_build_object('email', u.email, 'amount', p.trader_share, 'currency', p.currency)), '[]')
      from public.payouts p join auth.users u on u.id = p.user_id where p.created_at > since),
    'failed', (select count(*) from public.trading_accounts a where a.breached_at > since and a.challenge_type in ('infinity', 'traditional')),
    'joined', (select count(*) from auth.users where created_at > since),
    'yesterday', jsonb_build_object(
      'joined', (select count(*) from auth.users where created_at >= current_date - 1 and created_at < current_date),
      'started', (select count(*) from public.trading_accounts where challenge_type in ('infinity', 'traditional') and created_at >= current_date - 1 and created_at < current_date),
      'failed', (select count(*) from public.trading_accounts where challenge_type in ('infinity', 'traditional') and breached_at >= current_date - 1 and breached_at < current_date),
      'passed', (select count(*) from public.trading_accounts where challenge_type in ('infinity', 'traditional') and status = 'passed' and updated_at >= current_date - 1 and updated_at < current_date),
      'active', (select count(*) from public.trading_accounts where challenge_type in ('infinity', 'traditional') and status = 'active'),
      'idPending', (select count(*) from public.trader_kyc where status = 'pending')));
end $$;
revoke all on function public.team_events(text, timestamptz) from public, anon, authenticated;
grant execute on function public.team_events(text, timestamptz) to anon, service_role;

commit;
