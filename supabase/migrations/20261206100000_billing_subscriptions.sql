-- Monthly membership billing, built ahead of choosing a payment processor (December 2026).
--
-- What this does NOT do: take money, store card details, or change anyone's trading access. The only provider today is
-- 'test', and only accounts listed in billing_testers can see or use anything here.
--
-- To connect a processor later (see docs/BILLING.md): an edge function creates the processor's hosted checkout for a
-- 'pending' subscription, and its webhook, after checking the signature, calls billing_apply_provider_event().
--
-- Safe to run repeatedly. Additive only.

begin;

create table if not exists public.billing_plans (
  code text primary key,
  name text not null,
  tagline text not null default '',
  features jsonb not null default '[]'::jsonb,
  price_minor integer not null check (price_minor between 100 and 100000),
  currency text not null default 'usd' check (currency in ('usd','gbp','eur')),
  price_confirmed boolean not null default false,
  reminder_days integer not null default 3 check (reminder_days between 1 and 14),
  cooling_off_days integer not null default 14 check (cooling_off_days between 14 and 30),
  cooling_off_refund text not null default 'full' check (cooling_off_refund in ('full','proportionate')),
  terms_version text not null,
  provider text not null default 'test',
  is_public boolean not null default false,
  outcomes_public boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.billing_testers (
  user_id uuid primary key,
  is_owner boolean not null default false,
  added_at timestamptz not null default now()
);

-- No foreign key to auth.users on purpose: payment records must outlive a deleted account.
create table if not exists public.billing_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  plan_code text not null references public.billing_plans(code),
  status text not null check (status in ('pending','active','past_due','cancelled')),
  price_minor integer not null,
  currency text not null,
  provider text not null,
  test_mode boolean not null,
  consent jsonb not null,
  cooling_off_refund text not null default 'full',
  created_at timestamptz not null default now(),
  started_at timestamptz,
  period_number integer not null default 0,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cooling_off_ends_at timestamptz,
  cancel_at_period_end boolean not null default false,
  cancel_requested_at timestamptz,
  cancel_reason text,
  ended_at timestamptz,
  end_reason text,
  reminder_sent_for timestamptz,
  provider_customer_ref text,
  provider_subscription_ref text,
  -- Set when the processor must be told something. It stays set until the adapter confirms it, so a cancelled customer
  -- can never silently carry on being charged.
  provider_action_due text check (provider_action_due in ('cancel_at_period_end','resume','cancel_now','cancel_and_refund')),
  provider_action_since timestamptz
);
create unique index if not exists billing_one_live_subscription on public.billing_subscriptions(user_id) where status <> 'cancelled';
create index if not exists billing_subscriptions_user on public.billing_subscriptions(user_id, created_at desc);

create table if not exists public.billing_payments (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.billing_subscriptions(id),
  user_id uuid not null,
  kind text not null check (kind in ('charge','refund')),
  amount_minor integer not null check (amount_minor >= 0),
  currency text not null,
  status text not null check (status in ('succeeded','failed','refund_due','refunded','disputed')),
  period_start timestamptz,
  period_end timestamptz,
  provider_ref text,
  test_mode boolean not null,
  created_at timestamptz not null default now()
);
create index if not exists billing_payments_subscription on public.billing_payments(subscription_id, created_at desc);

-- The evidence trail: what happened, when, and what the customer was shown. Used for disputes.
create table if not exists public.billing_events (
  id bigint generated always as identity primary key,
  subscription_id uuid references public.billing_subscriptions(id),
  user_id uuid,
  type text not null,
  data jsonb not null default '{}'::jsonb,
  provider_event_id text unique,
  created_at timestamptz not null default now()
);
create index if not exists billing_events_subscription on public.billing_events(subscription_id, created_at desc);

do $$ declare t text; begin
  foreach t in array array['billing_plans','billing_testers','billing_subscriptions','billing_payments','billing_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

insert into public.billing_plans(code, name, tagline, features, price_minor, currency, terms_version)
values ('infinity_monthly', 'IPFX Infinity Membership', 'Monthly membership for the Infinity evaluation. Cancel any time.',
  '["Simulated $50,000 Infinity Stage 1 evaluation","IPFX Markets on computer and phone","One new Stage 1 attempt each calendar month if a run ends","Bot API access","Every rule published before you start"]'::jsonb,
  2900, 'usd', 'billing-draft-2026-12-06')
on conflict (code) do nothing;

-- The owner is the only person who can see this until a plan is made public.
insert into public.billing_testers(user_id, is_owner)
select id, true from auth.users where id = 'f77286ef-8b51-47f3-b6b7-a62f541a4239'
on conflict (user_id) do update set is_owner = true;

-- ---------- small helpers ----------
create or replace function public.billing_money(p_minor integer, p_currency text)
returns text language sql immutable set search_path = '' as $$
  select case p_currency when 'gbp' then '£' when 'eur' then '€' else '$' end || to_char(p_minor / 100.0, 'FM999990.00')
$$;

create or replace function public.billing_day(p_at timestamptz)
returns text language sql immutable set search_path = '' as $$
  select to_char(p_at at time zone 'UTC', 'FMDD FMMonth YYYY')
$$;

create or replace function public.billing_is_owner()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.billing_testers where user_id = auth.uid() and is_owner)
$$;

create or replace function public.billing_can_use(p_plan text)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and (
    exists (select 1 from public.billing_testers where user_id = auth.uid())
    or exists (select 1 from public.billing_plans where code = p_plan and is_public))
$$;

-- A full refund is a one-time offer: someone who has already had a cooling-off refund gets the unused part next time, so
-- joining and leaving every fortnight does not make the service free.
create or replace function public.billing_refund_mode(p_plan text)
returns text language sql stable security definer set search_path = '' as $$
  select case when p.cooling_off_refund = 'full' and exists (
      select 1 from public.billing_subscriptions s where s.user_id = auth.uid() and s.end_reason = 'cooling_off' and not s.test_mode)
    then 'proportionate' else p.cooling_off_refund end
  from public.billing_plans p where p.code = p_plan
$$;

-- The key facts shown immediately before agreeing. Built here so the stored consent is exactly what was on screen.
create or replace function public.billing_key_info(p_plan text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_array(
    jsonb_build_object('label','Price','value', public.billing_money(p.price_minor, p.currency) || ' every month'),
    jsonb_build_object('label','First payment','value', public.billing_money(p.price_minor, p.currency) || ' today'),
    jsonb_build_object('label','Then','value', 'The same amount each month until you cancel. There is no minimum term, so the least you can pay is one month.'),
    jsonb_build_object('label','Reminders','value', 'We email you ' || p.reminder_days || ' days before every renewal.'),
    jsonb_build_object('label','How to cancel','value', 'Billing page, "Cancel subscription", then confirm. No calls or emails needed. You keep access until the end of the month you paid for.'),
    jsonb_build_object('label','14-day cooling-off','value', 'For ' || p.cooling_off_days || ' days after you join you can cancel and get '
      || case public.billing_refund_mode(p.code) when 'full' then 'a full refund.' else 'a refund for the time you have not used.' end),
    jsonb_build_object('label','What it is','value', 'A simulated trading evaluation. It is not an investment, your money is not traded, and no pass or payout is guaranteed.'),
    jsonb_build_object('label','Who you pay','value', 'IPFX Capital, operated by Paul Adeniji. enquiries@ipfxcapital.com'))
  from public.billing_plans p where p.code = p_plan
$$;

create or replace function public.billing_log(p_sub uuid, p_user uuid, p_type text, p_data jsonb default '{}'::jsonb)
returns void language sql security definer set search_path = '' as $$
  insert into public.billing_events(subscription_id, user_id, type, data) values (p_sub, p_user, p_type, coalesce(p_data, '{}'::jsonb))
$$;

-- Written notices (a copy the customer keeps). Delivered by the existing email outbox.
create or replace function public.billing_queue_email(p_sub uuid, p_template text, p_extra jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions; p public.billing_plans; t public.email_templates; v_email text; v_vars jsonb;
begin
  select * into s from public.billing_subscriptions where id = p_sub;
  select * into p from public.billing_plans where code = s.plan_code;
  select email into v_email from auth.users where id = s.user_id;
  select * into t from public.email_templates where key = p_template and is_active;
  if v_email is null or t.key is null then return; end if;
  -- Cancel / resume / cancel in quick succession must not fill someone's inbox.
  if exists (select 1 from public.email_events where user_id = s.user_id and template_key = p_template
             and payload->>'subscription_id' = s.id::text and created_at > now() - interval '10 minutes') then return; end if;
  v_vars := jsonb_build_object(
    'plan_name', p.name,
    'amount', public.billing_money(s.price_minor, s.currency),
    'next_date', coalesce(public.billing_day(s.current_period_end), ''),
    'end_date', coalesce(public.billing_day(coalesce(s.ended_at, s.current_period_end)), ''),
    'cooling_off_date', coalesce(public.billing_day(s.cooling_off_ends_at - interval '1 second'), ''),
    'reference', upper(left(replace(s.id::text, '-', ''), 10)),
    'manage_url', 'https://ipfxcapital.com/billing.html',
    'test_note', case when s.test_mode then 'TEST ONLY: no money was taken or will be taken.' else '' end
  ) || coalesce(p_extra, '{}'::jsonb);
  insert into public.email_events(user_id, template_key, to_email, subject, status, payload)
  values (s.user_id, p_template, v_email, replace(t.subject, '{{plan_name}}', p.name), 'queued',
          jsonb_build_object('subscription_id', s.id, 'vars', v_vars));
  perform public.billing_log(s.id, s.user_id, 'notice_queued', jsonb_build_object('template', p_template, 'vars', v_vars));
end $$;

-- Starts the first period, or moves on to the next one. Dates are counted from the day of joining, so 31 January
-- renews on 28 February and then on 31 March.
create or replace function public.billing_record_charge(p_sub uuid, p_amount integer, p_ref text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions; p public.billing_plans; first_time boolean; v_start timestamptz; v_end timestamptz;
begin
  select * into s from public.billing_subscriptions where id = p_sub for update;
  select * into p from public.billing_plans where code = s.plan_code;
  first_time := s.started_at is null;
  if first_time then
    s.started_at := now(); s.period_number := 1; v_start := s.started_at;
    s.cooling_off_ends_at := (date_trunc('day', s.started_at at time zone 'UTC') + make_interval(days => p.cooling_off_days + 1)) at time zone 'UTC';
  else
    s.period_number := s.period_number + 1; v_start := s.current_period_end;
  end if;
  v_end := ((s.started_at at time zone 'UTC') + make_interval(months => s.period_number)) at time zone 'UTC';
  update public.billing_subscriptions set status = 'active', started_at = s.started_at, period_number = s.period_number,
    current_period_start = v_start, current_period_end = v_end, cooling_off_ends_at = s.cooling_off_ends_at where id = s.id;
  insert into public.billing_payments(subscription_id, user_id, kind, amount_minor, currency, status, period_start, period_end, provider_ref, test_mode)
  values (s.id, s.user_id, 'charge', p_amount, s.currency, 'succeeded', v_start, v_end, p_ref, s.test_mode);
  perform public.billing_log(s.id, s.user_id, case when first_time then 'started' else 'renewed' end,
    jsonb_build_object('amount_minor', p_amount, 'period_end', v_end));
  if first_time then perform public.billing_queue_email(s.id, 'billing_welcome'); end if;
end $$;

create or replace function public.billing_end(p_sub uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions;
begin
  update public.billing_subscriptions set status = 'cancelled', ended_at = now(), end_reason = p_reason
   where id = p_sub and status <> 'cancelled' returning * into s;
  if s.id is not null then perform public.billing_log(s.id, s.user_id, 'ended', jsonb_build_object('reason', p_reason)); end if;
end $$;

-- ---------- what the customer can do ----------
create or replace function public.get_my_billing(p_plan text default 'infinity_monthly')
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare p public.billing_plans; s public.billing_subscriptions; v_uid uuid := auth.uid();
begin
  if not public.billing_can_use(p_plan) then return jsonb_build_object('allowed', false); end if;
  select * into p from public.billing_plans where code = p_plan;
  if p.code is null then return jsonb_build_object('allowed', false); end if;
  select * into s from public.billing_subscriptions where user_id = v_uid and plan_code = p_plan order by (status <> 'cancelled') desc, created_at desc limit 1;
  return jsonb_build_object(
    'allowed', true,
    'owner', public.billing_is_owner(),
    'plan', jsonb_build_object('code', p.code, 'name', p.name, 'tagline', p.tagline, 'features', p.features, 'price_minor', p.price_minor,
      'currency', p.currency, 'price_text', public.billing_money(p.price_minor, p.currency), 'price_confirmed', p.price_confirmed,
      'reminder_days', p.reminder_days, 'cooling_off_days', p.cooling_off_days, 'cooling_off_refund', p.cooling_off_refund,
      'terms_version', p.terms_version, 'test_mode', p.provider = 'test'),
    'key_info', public.billing_key_info(p_plan),
    'subscription', case when s.id is null then null else jsonb_build_object(
      'id', s.id, 'reference', upper(left(replace(s.id::text, '-', ''), 10)), 'status', s.status, 'price_minor', s.price_minor,
      'currency', s.currency, 'price_text', public.billing_money(s.price_minor, s.currency), 'test_mode', s.test_mode,
      'started_at', s.started_at, 'current_period_end', s.current_period_end, 'cooling_off_ends_at', s.cooling_off_ends_at,
      'in_cooling_off', s.status in ('active','past_due') and s.cooling_off_ends_at > now(),
      'cooling_off_refund', s.cooling_off_refund,
      'cancel_at_period_end', s.cancel_at_period_end, 'cancel_requested_at', s.cancel_requested_at, 'cancel_reason', s.cancel_reason,
      'ended_at', s.ended_at, 'end_reason', s.end_reason) end,
    'payments', coalesce((select jsonb_agg(x order by x.created_at desc) from (
      select kind, amount_minor, currency, public.billing_money(amount_minor, currency) as amount_text, status, period_start, period_end, test_mode, created_at
      from public.billing_payments where user_id = v_uid order by created_at desc limit 24) x), '[]'::jsonb),
    'notices', coalesce((select jsonb_agg(x order by x.created_at desc) from (
      select e.subject, e.status, e.created_at, e.sent_at from public.email_events e
      where e.user_id = v_uid and e.template_key like 'billing\_%' order by e.created_at desc limit 12) x), '[]'::jsonb));
end $$;

create or replace function public.billing_subscribe(p_plan text, p_ack jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare p public.billing_plans; v_uid uuid := auth.uid(); v_id uuid;
begin
  if not public.billing_can_use(p_plan) then raise exception 'NOT_AVAILABLE'; end if;
  select * into p from public.billing_plans where code = p_plan for share;
  if p.code is null then raise exception 'NOT_AVAILABLE'; end if;
  if coalesce(p_ack->>'payment_obligation', '') <> 'true' or coalesce(p_ack->>'terms', '') <> 'true' or coalesce(p_ack->>'start_now', '') <> 'true' then
    raise exception 'ACKNOWLEDGEMENT_REQUIRED';
  end if;
  -- The customer must have agreed to the price and terms that apply right now.
  if p_ack->>'price_minor' is distinct from p.price_minor::text or p_ack->>'currency' is distinct from p.currency
     or p_ack->>'terms_version' is distinct from p.terms_version then raise exception 'PLAN_CHANGED'; end if;
  -- An unfinished checkout is replaced; a running subscription is not.
  perform public.billing_end(id, 'replaced') from public.billing_subscriptions where user_id = v_uid and status = 'pending';
  if exists (select 1 from public.billing_subscriptions where user_id = v_uid and status <> 'cancelled') then raise exception 'ALREADY_SUBSCRIBED'; end if;
  insert into public.billing_subscriptions(user_id, plan_code, status, price_minor, currency, provider, test_mode, cooling_off_refund, consent)
  values (v_uid, p.code, 'pending', p.price_minor, p.currency, p.provider, p.provider = 'test', public.billing_refund_mode(p.code),
    jsonb_build_object('agreed_at', now(), 'key_info', public.billing_key_info(p.code), 'terms_version', p.terms_version,
      'ticked', jsonb_build_object('payment_obligation', true, 'terms', true, 'start_now', true),
      'button', p_ack->>'button', 'user_agent', left(coalesce(p_ack->>'user_agent', ''), 300)))
  returning id into v_id;
  perform public.billing_log(v_id, v_uid, 'agreed', jsonb_build_object('price_minor', p.price_minor, 'currency', p.currency, 'terms_version', p.terms_version));
  if p.provider = 'test' then perform public.billing_record_charge(v_id, p.price_minor, 'test'); end if;
  return jsonb_build_object('ok', true, 'subscription_id', v_id, 'status', (select status from public.billing_subscriptions where id = v_id));
end $$;

create or replace function public.billing_cancel()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions; v_uid uuid := auth.uid();
begin
  -- No access check here: anyone who has a subscription can always cancel it.
  select * into s from public.billing_subscriptions where user_id = v_uid and status <> 'cancelled' for update;
  if s.id is null then return jsonb_build_object('ok', true, 'already', true); end if;
  if s.status = 'active' and s.current_period_end > now() then
    if s.cancel_at_period_end then return jsonb_build_object('ok', true, 'already', true, 'access_until', s.current_period_end); end if;
    update public.billing_subscriptions set cancel_at_period_end = true, cancel_requested_at = now(),
      provider_action_due = case when provider = 'test' then null else 'cancel_at_period_end' end,
      provider_action_since = case when provider = 'test' then null else now() end where id = s.id;
    perform public.billing_log(s.id, v_uid, 'cancel_requested', jsonb_build_object('access_until', s.current_period_end));
    perform public.billing_queue_email(s.id, 'billing_cancelled');
    return jsonb_build_object('ok', true, 'access_until', s.current_period_end);
  end if;
  -- Nothing paid for is left to run (unfinished or unpaid): it ends now.
  update public.billing_subscriptions set cancel_requested_at = now(),
    provider_action_due = case when provider = 'test' then null else 'cancel_now' end,
    provider_action_since = case when provider = 'test' then null else now() end where id = s.id;
  perform public.billing_end(s.id, 'customer');
  if s.status <> 'pending' then perform public.billing_queue_email(s.id, 'billing_cancelled'); end if;
  return jsonb_build_object('ok', true, 'access_until', now());
end $$;

create or replace function public.billing_resume()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions; v_uid uuid := auth.uid();
begin
  select * into s from public.billing_subscriptions where user_id = v_uid and status = 'active' and cancel_at_period_end and current_period_end > now() for update;
  if s.id is null then raise exception 'NOTHING_TO_RESUME'; end if;
  update public.billing_subscriptions set cancel_at_period_end = false, cancel_requested_at = null, cancel_reason = null,
    provider_action_due = case when provider = 'test' then null else 'resume' end,
    provider_action_since = case when provider = 'test' then null else now() end where id = s.id;
  perform public.billing_log(s.id, v_uid, 'resumed');
  return jsonb_build_object('ok', true, 'next_payment', s.current_period_end);
end $$;

-- Cooling-off: ends now and refunds.
create or replace function public.billing_cooling_off_cancel()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions; v_uid uuid := auth.uid(); v_paid integer; v_refund integer;
begin
  select * into s from public.billing_subscriptions where user_id = v_uid and status in ('active','past_due') for update;
  if s.id is null or s.cooling_off_ends_at is null or s.cooling_off_ends_at <= now() then raise exception 'COOLING_OFF_OVER'; end if;
  select coalesce(sum(amount_minor), 0) into v_paid from public.billing_payments where subscription_id = s.id and kind = 'charge' and status = 'succeeded';
  v_refund := case when s.cooling_off_refund = 'full' then v_paid
    else floor(v_paid * greatest(0, least(1, extract(epoch from (s.current_period_end - now())) / nullif(extract(epoch from (s.current_period_end - s.current_period_start)), 0))))::integer end;
  update public.billing_subscriptions set cancel_requested_at = now(),
    provider_action_due = case when provider = 'test' then null else 'cancel_and_refund' end,
    provider_action_since = case when provider = 'test' then null else now() end where id = s.id;
  if v_refund > 0 then
    insert into public.billing_payments(subscription_id, user_id, kind, amount_minor, currency, status, test_mode)
    values (s.id, v_uid, 'refund', v_refund, s.currency, case when s.test_mode then 'refunded' else 'refund_due' end, s.test_mode);
  end if;
  perform public.billing_end(s.id, 'cooling_off');
  perform public.billing_queue_email(s.id, 'billing_refund', jsonb_build_object('refund_amount', public.billing_money(v_refund, s.currency)));
  return jsonb_build_object('ok', true, 'refund_minor', v_refund, 'refund_text', public.billing_money(v_refund, s.currency));
end $$;

-- Asked after cancelling, never before: a question must not stand between the customer and the exit.
create or replace function public.billing_set_cancel_reason(p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.billing_subscriptions set cancel_reason = left(p_reason, 200)
   where id = (select id from public.billing_subscriptions where user_id = auth.uid() and cancel_requested_at is not null order by cancel_requested_at desc limit 1);
end $$;

-- ---------- scheduled work (database only, no function calls) ----------
create or replace function public.billing_run_due()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r record; reminded int := 0; ended int := 0; renewed int := 0;
begin
  for r in select s.id from public.billing_subscriptions s join public.billing_plans p on p.code = s.plan_code
           where s.status = 'active' and not s.cancel_at_period_end and s.reminder_sent_for is distinct from s.current_period_end
             and s.current_period_end > now() and s.current_period_end <= now() + make_interval(days => p.reminder_days) loop
    perform public.billing_queue_email(r.id, 'billing_renewal_reminder');
    update public.billing_subscriptions set reminder_sent_for = current_period_end where id = r.id;
    reminded := reminded + 1;
  end loop;
  for r in select id from public.billing_subscriptions where status = 'active' and cancel_at_period_end and current_period_end <= now() loop
    perform public.billing_end(r.id, 'customer'); ended := ended + 1;
  end loop;
  -- Only the test provider renews here. A real processor reports each renewal through billing_apply_provider_event.
  for r in select id, price_minor from public.billing_subscriptions where status = 'active' and provider = 'test' and not cancel_at_period_end and current_period_end <= now() loop
    perform public.billing_record_charge(r.id, r.price_minor, 'test'); renewed := renewed + 1;
  end loop;
  for r in select id from public.billing_subscriptions where status = 'pending' and created_at < now() - interval '24 hours' loop
    perform public.billing_end(r.id, 'not_completed');
  end loop;
  return jsonb_build_object('reminded', reminded, 'ended', ended, 'renewed', renewed);
end $$;

-- ---------- the one door for a payment processor ----------
-- p_type: payment_succeeded | payment_failed | cancelled | refunded | disputed
create or replace function public.billing_apply_provider_event(p_provider text, p_event_id text, p_type text, p_subscription uuid, p_data jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions; v_amount integer := nullif(p_data->>'amount_minor', '')::integer; v_key text;
begin
  if coalesce(p_provider, '') = '' or coalesce(p_event_id, '') = '' then raise exception 'EVENT_ID_REQUIRED'; end if;
  v_key := p_provider || ':' || p_event_id;
  select * into s from public.billing_subscriptions where id = p_subscription for update;
  if s.id is null or s.provider <> p_provider then raise exception 'UNKNOWN_SUBSCRIPTION'; end if;
  -- A repeat delivery does nothing. The row is locked above, so two deliveries cannot both pass.
  if exists (select 1 from public.billing_events where provider_event_id = v_key) then return jsonb_build_object('ok', true, 'duplicate', true); end if;
  insert into public.billing_events(subscription_id, user_id, type, data, provider_event_id)
  values (s.id, s.user_id, 'provider_' || p_type, coalesce(p_data, '{}'::jsonb), v_key);
  update public.billing_subscriptions set
    provider_customer_ref = coalesce(p_data->>'customer_ref', provider_customer_ref),
    provider_subscription_ref = coalesce(p_data->>'subscription_ref', provider_subscription_ref) where id = s.id;

  if p_type = 'payment_succeeded' then
    if v_amount is distinct from s.price_minor or lower(coalesce(p_data->>'currency', '')) <> s.currency then raise exception 'AMOUNT_MISMATCH'; end if;
    if s.status = 'cancelled' or s.cancel_at_period_end then
      -- Money taken after a cancellation goes back.
      insert into public.billing_payments(subscription_id, user_id, kind, amount_minor, currency, status, provider_ref, test_mode)
      values (s.id, s.user_id, 'charge', v_amount, s.currency, 'succeeded', p_data->>'payment_ref', s.test_mode),
             (s.id, s.user_id, 'refund', v_amount, s.currency, 'refund_due', p_data->>'payment_ref', s.test_mode);
      update public.billing_subscriptions set provider_action_due = 'cancel_and_refund', provider_action_since = now() where id = s.id;
    else
      perform public.billing_record_charge(s.id, v_amount, p_data->>'payment_ref');
    end if;
  elsif p_type = 'payment_failed' then
    insert into public.billing_payments(subscription_id, user_id, kind, amount_minor, currency, status, provider_ref, test_mode)
    values (s.id, s.user_id, 'charge', coalesce(v_amount, s.price_minor), s.currency, 'failed', p_data->>'payment_ref', s.test_mode);
    update public.billing_subscriptions set status = 'past_due' where id = s.id and status = 'active';
    if s.status <> 'cancelled' then perform public.billing_queue_email(s.id, 'billing_payment_failed'); end if;
  elsif p_type = 'cancelled' then
    perform public.billing_end(s.id, coalesce(p_data->>'reason', 'provider'));
    update public.billing_subscriptions set provider_action_due = null, provider_action_since = null where id = s.id and provider_action_due in ('cancel_now','cancel_at_period_end');
  elsif p_type = 'refunded' then
    update public.billing_payments set status = 'refunded', provider_ref = coalesce(p_data->>'payment_ref', provider_ref)
     where id = (select id from public.billing_payments where subscription_id = s.id and kind = 'refund' and status = 'refund_due' order by created_at limit 1);
    if not found then
      insert into public.billing_payments(subscription_id, user_id, kind, amount_minor, currency, status, provider_ref, test_mode)
      values (s.id, s.user_id, 'refund', coalesce(v_amount, s.price_minor), s.currency, 'refunded', p_data->>'payment_ref', s.test_mode);
    end if;
  elsif p_type = 'disputed' then
    insert into public.billing_payments(subscription_id, user_id, kind, amount_minor, currency, status, provider_ref, test_mode)
    values (s.id, s.user_id, 'charge', coalesce(v_amount, s.price_minor), s.currency, 'disputed', p_data->>'payment_ref', s.test_mode);
    update public.billing_subscriptions set provider_action_due = 'cancel_now', provider_action_since = now() where id = s.id;
    perform public.billing_end(s.id, 'disputed');
  else
    raise exception 'UNKNOWN_EVENT_TYPE';
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---------- owner tools ----------
create or replace function public.billing_owner_update_plan(p_plan text, p_changes jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_features jsonb := p_changes->'features';
begin
  if not public.billing_is_owner() then raise exception 'OWNER_ONLY'; end if;
  if v_features is not null and (jsonb_typeof(v_features) <> 'array' or jsonb_array_length(v_features) > 10) then raise exception 'FEATURES_INVALID'; end if;
  -- Provider and public visibility are deliberately not changeable from the page.
  update public.billing_plans set
    name = coalesce(nullif(left(p_changes->>'name', 80), ''), name),
    tagline = coalesce(left(p_changes->>'tagline', 200), tagline),
    features = coalesce(v_features, features),
    price_minor = coalesce((p_changes->>'price_minor')::integer, price_minor),
    currency = coalesce(p_changes->>'currency', currency),
    price_confirmed = coalesce((p_changes->>'price_confirmed')::boolean, price_confirmed),
    reminder_days = coalesce((p_changes->>'reminder_days')::integer, reminder_days),
    cooling_off_refund = coalesce(p_changes->>'cooling_off_refund', cooling_off_refund),
    updated_at = now()
  where code = p_plan;
  insert into public.billing_events(user_id, type, data) values (auth.uid(), 'plan_changed', p_changes);
end $$;

-- Lets the owner walk through renewal, failure and the end of cooling-off without waiting. Own test subscription only.
create or replace function public.billing_owner_test(p_action text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions;
begin
  if not public.billing_is_owner() then raise exception 'OWNER_ONLY'; end if;
  select * into s from public.billing_subscriptions where user_id = auth.uid() and status <> 'cancelled' and test_mode for update;
  if s.id is null then raise exception 'NO_TEST_SUBSCRIPTION'; end if;
  if p_action = 'remind' then perform public.billing_queue_email(s.id, 'billing_renewal_reminder');
  elsif p_action = 'renew' then
    if s.cancel_at_period_end then perform public.billing_end(s.id, 'customer');
    else perform public.billing_record_charge(s.id, s.price_minor, 'test'); end if;
  elsif p_action = 'fail' then
    insert into public.billing_payments(subscription_id, user_id, kind, amount_minor, currency, status, provider_ref, test_mode)
    values (s.id, s.user_id, 'charge', s.price_minor, s.currency, 'failed', 'test', true);
    update public.billing_subscriptions set status = 'past_due' where id = s.id;
    perform public.billing_queue_email(s.id, 'billing_payment_failed');
  elsif p_action = 'recover' then update public.billing_subscriptions set status = 'active' where id = s.id and status = 'past_due';
  elsif p_action = 'end_cooling_off' then update public.billing_subscriptions set cooling_off_ends_at = now() where id = s.id;
  else raise exception 'UNKNOWN_ACTION'; end if;
  perform public.billing_log(s.id, s.user_id, 'owner_test', jsonb_build_object('action', p_action));
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.billing_owner_numbers()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare m timestamptz := date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'; c text;
begin
  if not public.billing_is_owner() then raise exception 'OWNER_ONLY'; end if;
  -- Money is only ever added up in one currency: the plan's current one.
  select currency into c from public.billing_plans where code = 'infinity_monthly';
  return jsonb_build_object(
    'currency', c,
    'active', (select count(*) from public.billing_subscriptions where status = 'active' and not cancel_at_period_end),
    'cancelling', (select count(*) from public.billing_subscriptions where status = 'active' and cancel_at_period_end),
    'past_due', (select count(*) from public.billing_subscriptions where status = 'past_due'),
    'joined_this_month', (select count(*) from public.billing_subscriptions where started_at >= m),
    'ended_this_month', (select count(*) from public.billing_subscriptions where ended_at >= m and started_at is not null),
    'active_at_month_start', (select count(*) from public.billing_subscriptions where started_at < m and (ended_at is null or ended_at >= m)),
    'cooling_off_this_month', (select count(*) from public.billing_subscriptions where end_reason = 'cooling_off' and ended_at >= m),
    'failed_this_month', (select count(*) from public.billing_payments where status = 'failed' and created_at >= m),
    'disputes_this_month', (select count(*) from public.billing_payments where status = 'disputed' and created_at >= m),
    'charged_this_month', (select coalesce(sum(amount_minor), 0) from public.billing_payments where kind = 'charge' and status = 'succeeded' and currency = c and created_at >= m),
    'refunded_this_month', (select coalesce(sum(amount_minor), 0) from public.billing_payments where kind = 'refund' and status in ('refunded','refund_due') and currency = c and created_at >= m),
    'provider_actions_waiting', (select count(*) from public.billing_subscriptions where provider_action_due is not null),
    'reasons', coalesce((select jsonb_object_agg(cancel_reason, n) from (select cancel_reason, count(*) n from public.billing_subscriptions where cancel_reason is not null group by 1) r), '{}'::jsonb),
    'any_test_data', exists (select 1 from public.billing_subscriptions where test_mode));
end $$;

-- Monthly outcomes: how many people started, reached Stage 2, reached Stage 3 and were paid. Counts people, once each,
-- in the month they first got there. The team's own test accounts are left out.
create or replace function public.get_programme_outcomes()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not (public.billing_is_owner() or exists (select 1 from public.billing_plans where outcomes_public)) then
    return jsonb_build_object('allowed', false);
  end if;
  return (with first_stage as (
      select a.user_id, a.stage, min(a.created_at) as at from public.trading_accounts a
      where a.challenge_type = 'infinity' and a.stage in (1,2,3) and a.user_id not in (select user_id from public.billing_testers)
      group by a.user_id, a.stage),
    first_paid as (
      select y.user_id, min(y.paid_at) as at from public.payouts y
      where y.status = 'paid' and y.paid_at is not null and y.user_id not in (select user_id from public.billing_testers) group by y.user_id),
    steps as (
      select date_trunc('month', at at time zone 'UTC') as month, case stage when 1 then 'started' when 2 then 'stage2' else 'stage3' end as step from first_stage
      union all select date_trunc('month', at at time zone 'UTC'), 'paid' from first_paid),
    months as (
      select month, count(*) filter (where step = 'started') started, count(*) filter (where step = 'stage2') stage2,
             count(*) filter (where step = 'stage3') stage3, count(*) filter (where step = 'paid') paid
      from steps group by month)
    select jsonb_build_object('allowed', true, 'public', exists (select 1 from public.billing_plans where outcomes_public),
      'as_of', now(),
      'months', coalesce((select jsonb_agg(jsonb_build_object('month', to_char(month, 'YYYY-MM'), 'started', started, 'stage2', stage2, 'stage3', stage3, 'paid', paid) order by month desc) from months), '[]'::jsonb),
      'total', (select jsonb_build_object('started', coalesce(sum(started), 0), 'stage2', coalesce(sum(stage2), 0), 'stage3', coalesce(sum(stage3), 0), 'paid', coalesce(sum(paid), 0)) from months)));
end $$;

-- ---------- who may call what ----------
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and (p.proname like 'billing\_%' or p.proname in ('get_my_billing','get_programme_outcomes')) loop
    execute 'revoke all on function ' || f || ' from public, anon, authenticated';
    execute 'grant execute on function ' || f || ' to service_role';
  end loop;
end $$;
grant execute on function public.get_my_billing(text), public.billing_subscribe(text, jsonb), public.billing_cancel(), public.billing_resume(),
  public.billing_cooling_off_cancel(), public.billing_set_cancel_reason(text), public.billing_owner_update_plan(text, jsonb),
  public.billing_owner_test(text), public.billing_owner_numbers(), public.get_programme_outcomes() to authenticated;
-- Publishing the outcomes page later also needs: grant execute on function public.get_programme_outcomes() to anon;

-- ---------- the written notices ----------
insert into public.email_templates(key, category, subject, preheader, body_html, body_text) values
('billing_welcome', 'account', 'Your {{plan_name}} subscription', 'What you agreed to, and how to cancel.',
 '<p>Hi {{customer_name}},</p><p>Your <strong>{{plan_name}}</strong> subscription has started.</p><p>{{test_note}}</p><p>Price: <strong>{{amount}} every month</strong><br>Next payment: <strong>{{next_date}}</strong><br>Reference: {{reference}}</p><p><strong>14-day cooling-off:</strong> until {{cooling_off_date}} you can cancel and be refunded.</p><p><strong>To cancel at any time:</strong> open your billing page, press Cancel subscription and confirm. You can also tell us in any clear way at enquiries@ipfxcapital.com.</p><p><a href="{{manage_url}}">Open your billing page</a></p><p>This is a simulated trading evaluation. It is not an investment and no pass or payout is guaranteed.</p>',
 'Hi {{customer_name}},

Your {{plan_name}} subscription has started. {{test_note}}

Price: {{amount}} every month
Next payment: {{next_date}}
Reference: {{reference}}

14-day cooling-off: until {{cooling_off_date}} you can cancel and be refunded.

To cancel at any time: open {{manage_url}}, press Cancel subscription and confirm. You can also tell us in any clear way at enquiries@ipfxcapital.com.

This is a simulated trading evaluation. It is not an investment and no pass or payout is guaranteed.'),
('billing_renewal_reminder', 'account', 'Your {{plan_name}} renews soon', 'The date, the amount and how to cancel.',
 '<p>Hi {{customer_name}},</p><p>Your <strong>{{plan_name}}</strong> subscription renews on <strong>{{next_date}}</strong> for <strong>{{amount}}</strong>.</p><p>{{test_note}}</p><p>You do not need to do anything to keep it. If you do not want to pay again, cancel before {{next_date}}: open your billing page, press Cancel subscription and confirm.</p><p><a href="{{manage_url}}">Keep or cancel</a></p><p>Reference: {{reference}}</p>',
 'Hi {{customer_name}},

Your {{plan_name}} subscription renews on {{next_date}} for {{amount}}. {{test_note}}

You do not need to do anything to keep it. If you do not want to pay again, cancel before {{next_date}} at {{manage_url}}: press Cancel subscription and confirm.

Reference: {{reference}}'),
('billing_cancelled', 'account', 'Your {{plan_name}} is cancelled', 'No further payments will be taken.',
 '<p>Hi {{customer_name}},</p><p>Your <strong>{{plan_name}}</strong> subscription is cancelled. <strong>No further payments will be taken.</strong></p><p>{{test_note}}</p><p>Your access ends on <strong>{{end_date}}</strong>.</p><p>Reference: {{reference}}</p><p><a href="{{manage_url}}">View your billing page</a></p>',
 'Hi {{customer_name}},

Your {{plan_name}} subscription is cancelled. No further payments will be taken. {{test_note}}

Your access ends on {{end_date}}.

Reference: {{reference}}
{{manage_url}}'),
('billing_refund', 'account', 'Your {{plan_name}} refund', 'Cancelled within the cooling-off period.',
 '<p>Hi {{customer_name}},</p><p>You cancelled <strong>{{plan_name}}</strong> within the cooling-off period. Your subscription ended on {{end_date}} and no further payments will be taken.</p><p>{{test_note}}</p><p>Refund: <strong>{{refund_amount}}</strong>, returned to the way you paid within 14 days.</p><p>Reference: {{reference}}</p>',
 'Hi {{customer_name}},

You cancelled {{plan_name}} within the cooling-off period. Your subscription ended on {{end_date}} and no further payments will be taken. {{test_note}}

Refund: {{refund_amount}}, returned to the way you paid within 14 days.

Reference: {{reference}}'),
('billing_payment_failed', 'account', 'Your {{plan_name}} payment did not go through', 'Nothing else is owed unless you want to continue.',
 '<p>Hi {{customer_name}},</p><p>The payment of <strong>{{amount}}</strong> for <strong>{{plan_name}}</strong> did not go through.</p><p>{{test_note}}</p><p>To keep your subscription, update your payment method from your billing page. If you would rather stop, you can cancel there too.</p><p><a href="{{manage_url}}">Open your billing page</a></p><p>Reference: {{reference}}</p>',
 'Hi {{customer_name}},

The payment of {{amount}} for {{plan_name}} did not go through. {{test_note}}

To keep your subscription, update your payment method at {{manage_url}}. If you would rather stop, you can cancel there too.

Reference: {{reference}}')
on conflict (key) do nothing;

-- Hourly, in the database itself: no edge function calls.
select cron.schedule('ipfx-billing-due', '23 * * * *', 'select public.billing_run_due()');

commit;
