-- 7 Dec 2026: come-back email for traders with no trade in 30+ days ($50,000 Stage 1, 5 winning days, 2027 monthly fee waived for returners).
-- TEST ONLY: nothing is queued here, and the outbox holds this key back unless the row is an owner test. Before it goes to
-- traders the no-fee promise needs a line in the Terms and billing must skip those traders.
-- Full-page (no shell): the outbox fills first_name and the unsubscribe link, and skips anyone on the do-not-email list.
begin;
insert into public.email_templates (key, category, subject, preheader, body_html, body_text, is_active) values (
'ipfx_comeback_50k', 'account',
'{{first_name}}, pass a $50,000 Stage 1 in as few as 5 days',
'A monthly fee is coming in 2027. Trade by 31 December and you can skip it.',
$c$<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your $50,000 Stage 1</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1b1f24;">
<div style="display:none;max-height:0;overflow:hidden;">A monthly fee is coming in 2027. Trade by 31 December and you can skip it.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:14px 10px;"><tr><td align="center">
<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#0a0a0c;border-radius:14px;overflow:hidden;">
  <tr><td align="center" style="padding:28px 22px 0;color:#ffffff;">
    <div style="font-size:13px;letter-spacing:1.5px;color:#9fb3c8;text-transform:uppercase;font-weight:bold;">{{first_name}}, new Stage 1 rules</div>
    <div style="font-size:58px;font-weight:bold;line-height:1.05;margin-top:12px;">$50,000</div>
    <div style="font-size:25px;font-weight:bold;line-height:1.3;color:#60a5fa;margin-top:8px;">Pass it in as few as 5&nbsp;days.</div>
    <div style="font-size:14px;color:#c9d6e3;margin-top:8px;">Simulated account. Free to enter.</div>
  </td></tr>
  <tr><td align="center" style="padding:20px 22px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="background:#2563eb;border-radius:10px;"><a href="https://ipfxcapital.com/trading.html" style="display:block;color:#ffffff;text-decoration:none;font-weight:bold;padding:17px 10px;font-size:19px;">Place my comeback trade &rarr;</a></td></tr></table>
  </td></tr>
  <tr><td style="padding:14px 22px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#111c36;border:1px solid #2563eb;border-radius:10px;"><tr><td align="center" style="padding:15px 14px;color:#ffffff;">
      <div style="font-size:12px;letter-spacing:1.2px;color:#60a5fa;text-transform:uppercase;font-weight:bold;">Comeback reward</div>
      <div style="font-size:19px;font-weight:bold;line-height:1.3;margin-top:6px;">Skip the new monthly fee</div>
      <div style="font-size:14px;line-height:1.55;margin-top:6px;color:#c9d6e3;">A monthly fee is coming in 2027. Place <b style="color:#ffffff;">one trade by 31 December</b> and yours is waived for the whole year.</div>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:14px 22px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
      <td width="32%" align="center" valign="top" style="background:#151a23;border-radius:8px;padding:11px 4px;"><div style="font-size:18px;font-weight:bold;color:#ffffff;">13 lots</div><div style="font-size:11px;color:#9fb3c8;margin-top:2px;">EUR/USD, about</div></td><td width="2%"></td><td width="32%" align="center" valign="top" style="background:#151a23;border-radius:8px;padding:11px 4px;"><div style="font-size:18px;font-weight:bold;color:#ffffff;">No stop</div><div style="font-size:11px;color:#9fb3c8;margin-top:2px;">loss required</div></td><td width="2%"></td><td width="32%" align="center" valign="top" style="background:#151a23;border-radius:8px;padding:11px 4px;"><div style="font-size:18px;font-weight:bold;color:#ffffff;">$4,000</div><div style="font-size:11px;color:#9fb3c8;margin-top:2px;">to pass</div></td>
    </tr></table>
  </td></tr>
  <tr><td align="center" style="padding:18px 24px 0;color:#c9d6e3;font-size:13px;line-height:1.65;">
    At least 5 winning days of $250+. Up to $1,000 a day counts.<br>
    Limits: lose no more than $1,250 a day, stay above $47,000.<br>
    <b style="color:#ffffff;">On an old run? Press Restart Challenge to get these rules.</b>
  </td></tr>
  <tr><td align="center" style="padding:20px 24px 22px;color:#7d8a9c;font-size:11px;line-height:1.6;">
    At full size, a 10-pip move against you can break the daily limit.<br>
    Payouts come only after Stage 3, up to $700, with a $500 minimum and identity and payout checks.<br>
    <a href="https://ipfxcapital.com/infinity.html" style="color:#9fb3c8;">Full rules</a> &middot; <a href="https://ipfxcapital.com/terms.html" style="color:#9fb3c8;">Terms</a> &middot; <a href="{{unsubscribe_link}}" style="color:#9fb3c8;">Unsubscribe from news emails</a>
  </td></tr>
</table>
</td></tr></table>
</body></html>$c$,
$t${{first_name}}, new Stage 1 rules.

$50,000. Pass it in as few as 5 days.
Simulated account. Free to enter.

Place your comeback trade: https://ipfxcapital.com/trading.html

COMEBACK REWARD: SKIP THE NEW MONTHLY FEE
A monthly fee is coming in 2027. Place one trade by 31 December and yours is waived for the whole year.

- About 13 lots on EUR/USD
- No stop loss required
- $4,000 to pass, over at least 5 winning days of $250+. Up to $1,000 a day counts
- Limits: lose no more than $1,250 a day, stay above $47,000

On an old run? Press Restart Challenge to get these rules.

At full size, a 10-pip move against you can break the daily limit.
Payouts come only after Stage 3, up to $700, with a $500 minimum and identity and payout checks.
Full rules: https://ipfxcapital.com/infinity.html
Terms: https://ipfxcapital.com/terms.html
Unsubscribe from news emails: {{unsubscribe_link}}$t$,
true
) on conflict (key) do update set subject = excluded.subject, preheader = excluded.preheader, body_html = excluded.body_html, body_text = excluded.body_text, is_active = excluded.is_active, updated_at = now();
commit;
