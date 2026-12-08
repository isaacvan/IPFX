-- 7 Dec 2026: the 1 December automatic restart failed for every eligible trader. It queued 'infinity_monthly_restart_v3',
-- which did not exist, and the foreign key rolled the whole restart back. Adds that email.
-- Owner, same day: a pending identity check no longer blocks the automatic restart (as with new applications); a rejected or
-- missing one still does. The traders skipped on 1 December only for a pending check are put back in line.
begin;
insert into public.email_templates (key, category, subject, preheader, body_html, body_text, is_active) values (
'infinity_monthly_restart_v3', 'account',
'Your new Infinity Stage 1 is ready',
'Your new simulated Stage 1 account is ready on IPFX Markets.',
$h$<p>Hi {{customer_name}},</p><p>Your new <strong>Infinity Stage 1</strong> account is ready. It is a simulated $50,000 account.</p><p><strong>To pass:</strong> make $4,000 (8%). Up to $1,000 of profit a day counts, and you need at least 5 winning days of $250 or more.</p><p><strong>Limits:</strong> lose no more than $1,250 in a day, and stay above $47,000. No stop loss is required.</p><p><a href="https://ipfxcapital.com/trading.html">Open IPFX Markets</a></p><p><a href="https://ipfxcapital.com/infinity.html">Read the full rules</a></p>$h$,
$t$Hi {{customer_name}},

Your new Infinity Stage 1 account is ready. It is a simulated $50,000 account.

To pass: make $4,000 (8%). Up to $1,000 of profit a day counts, and you need at least 5 winning days of $250 or more.
Limits: lose no more than $1,250 in a day, and stay above $47,000. No stop loss is required.

Open IPFX Markets: https://ipfxcapital.com/trading.html
Full rules: https://ipfxcapital.com/infinity.html$t$,
true
) on conflict (key) do update set subject = excluded.subject, preheader = excluded.preheader, body_html = excluded.body_html, body_text = excluded.body_text, is_active = excluded.is_active, updated_at = now();

do $m$
declare src text := pg_get_functiondef('public.fn_infinity_monthly_auto_restart()'::regprocedure);
  old_check constant text := 'k.user_id = c.user_id and k.status = ''verified'')';
begin
  if position(old_check in src) = 0 then raise exception 'identity check not found in fn_infinity_monthly_auto_restart'; end if;
  src := replace(src, old_check, 'k.user_id = c.user_id and k.status in (''verified'', ''pending''))');
  src := replace(src, '''identity not verified, restricted or suspended''', '''identity check rejected or missing, restricted or suspended''');
  src := replace(src, '(identity already verified)', '(identity check pending or verified)');
  execute src;
end $m$;

update public.infinity_monthly_restarts r set outcome = 'failed', detail = 'retry: a pending identity check no longer blocks the restart'
 where r.month = '2026-12-01' and r.outcome = 'skipped'
   and exists (select 1 from public.trader_kyc k where k.user_id = r.user_id and k.status = 'pending');
commit;
