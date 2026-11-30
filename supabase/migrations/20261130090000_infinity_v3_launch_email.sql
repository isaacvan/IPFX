-- Infinity v3 launch email (30 Nov 2026): new rules from 1 December, a free restart, IPFX Markets on phones from 2 December,
-- and how each stage pays. Template only; the owner's test is queued separately and nothing goes to traders from here.
-- Full-page marketing email (no shell). The outbox adds the one-click unsubscribe link/header and skips do-not-email addresses.
-- Vars: first_name (outbox), primary_url/primary_label (start or restart, per audience), trading_url, rules_page_url, terms_url, unsubscribe_link.
begin;
insert into public.email_templates(key,category,subject,preheader,body_html,body_text,is_active) values(
'infinity_v3_launch','account','{{first_name}}, your free $50,000 challenge starts 1 December',
'New Stage 1: no stop loss needed, no minimum days. Restart free, and trade from your phone from 2 December.',
$c$<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your free $50,000 challenge starts 1 December</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1b1f24;">
<div style="display:none;max-height:0;overflow:hidden;">New Stage 1: no stop loss needed, no minimum days. Restart free, and trade from your phone from 2 December.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:10px;overflow:hidden;">
  <tr><td style="background:#0a0a0c;padding:30px 28px 26px;color:#ffffff;">
    <div style="font-size:12px;letter-spacing:1.5px;color:#60a5fa;text-transform:uppercase;font-weight:bold;">New from 1 December</div>
    <div style="font-size:30px;font-weight:bold;margin-top:8px;line-height:1.2;">Your free <span style="color:#60a5fa;">$50,000</span> challenge is ready.</div>
    <div style="font-size:15px;color:#c9d6e3;margin-top:12px;line-height:1.55;">A simpler Stage 1, a fresh start for everyone, and IPFX Markets on your phone from 2 December.</div>
  </td></tr>
  <tr><td style="padding:24px 28px 6px;font-size:15px;line-height:1.6;">
    <p style="margin:0 0 12px;">Hi {{first_name}},</p>
    <p style="margin:0 0 12px;">On <b>1 December</b> we're relaunching the Infinity Challenge. Stage 1 is now a <b>$50,000 account</b> with one clear goal, and it's still <b>completely free</b>.</p>
  </td></tr>
  <tr><td style="padding:8px 28px 0;"><div style="font-size:18px;font-weight:bold;margin-bottom:6px;">The new Stage 1</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:15px;line-height:1.5;">
      <tr><td style="padding:6px 0;vertical-align:top;width:26px;color:#0b6b3a;font-weight:bold;">&#10003;</td><td style="padding:6px 0;"><b>$50,000 to trade</b>, up from $1,000. Free to start.</td></tr>
      <tr><td style="padding:6px 0;vertical-align:top;color:#0b6b3a;font-weight:bold;">&#10003;</td><td style="padding:6px 0;"><b>One step:</b> make 8%. No minimum trades, no minimum days, no score.</td></tr>
      <tr><td style="padding:6px 0;vertical-align:top;color:#0b6b3a;font-weight:bold;">&#10003;</td><td style="padding:6px 0;"><b>No stop loss required</b> and no per-trade risk limit. Trade your way, inside a 2.5% daily loss limit and a 6% maximum loss.</td></tr>
      <tr><td style="padding:6px 0;vertical-align:top;color:#0b6b3a;font-weight:bold;">&#10003;</td><td style="padding:6px 0;"><b>Up to $1,000 profit a day counts</b> toward the target, so four good days can pass it.</td></tr>
    </table>
  </td></tr>
  <tr><td style="padding:18px 28px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef4ff;border:1px solid #cfdcf7;border-radius:8px;"><tr><td style="padding:14px 16px;font-size:15px;line-height:1.55;">
      <b>Everyone gets a fresh start on 1 December.</b> Whether your last run ended, stalled or never began, December's free Stage 1 is waiting for you. If you already have an account, press <b>Restart Challenge</b> in IPFX Markets.
    </td></tr></table>
  </td></tr>
  <tr><td align="center" style="padding:24px 28px 6px;">
    <a href="{{primary_url}}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:bold;padding:15px 30px;border-radius:8px;font-size:16px;">{{primary_label}}</a>
    <div style="font-size:13px;color:#667085;margin-top:10px;">Free. No card needed. Opens from 1 December, 00:00 UTC.</div>
  </td></tr>
  <tr><td style="padding:22px 28px 0;"><div style="font-size:18px;font-weight:bold;margin-bottom:8px;">How each stage pays</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;line-height:1.5;border-collapse:collapse;">
      <tr><td style="padding:9px 10px;border-bottom:1px solid #eaecf0;width:92px;font-weight:bold;vertical-align:top;">Stage 1<br><span style="font-weight:normal;color:#667085;">$50,000</span></td><td style="padding:9px 10px;border-bottom:1px solid #eaecf0;">Free evaluation. Pass it and you move straight to a funded account.</td></tr>
      <tr><td style="padding:9px 10px;border-bottom:1px solid #eaecf0;font-weight:bold;vertical-align:top;">Stage 2<br><span style="font-weight:normal;color:#667085;">$5,000</span></td><td style="padding:9px 10px;border-bottom:1px solid #eaecf0;">You start earning: <b>85% of your profit</b> is yours, held until you finish Stage 3.</td></tr>
      <tr><td style="padding:9px 10px;border-bottom:1px solid #eaecf0;font-weight:bold;vertical-align:top;">Stage 3<br><span style="font-weight:normal;color:#667085;">$10,000</span></td><td style="padding:9px 10px;border-bottom:1px solid #eaecf0;">Finish it and <b>get paid</b>: 85% of your Stage 2 and Stage 3 profit, up to $700.</td></tr>
      <tr><td style="padding:9px 10px;font-weight:bold;vertical-align:top;">Stage 4<br><span style="font-weight:normal;color:#667085;">$25K+</span></td><td style="padding:9px 10px;">An allocation agreed with you, up to $300K or more for strong records. <b>85% split, paid every two weeks.</b></td></tr>
    </table>
  </td></tr>
  <tr><td style="padding:22px 28px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0f1720;border-radius:8px;"><tr><td style="padding:16px 18px;color:#ffffff;font-size:15px;line-height:1.55;">
      <div style="font-size:12px;letter-spacing:1px;color:#60a5fa;text-transform:uppercase;font-weight:bold;">Coming 2 December</div>
      <div style="font-size:18px;font-weight:bold;margin:4px 0 6px;">IPFX Markets on your phone</div>
      <div style="color:#c9d6e3;">Trade from your phone's browser on iPhone and Android. Nothing to download: add it to your home screen and it opens like an app.</div>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:20px 28px 8px;font-size:15px;line-height:1.6;">
    <p style="margin:0 0 12px;">Good luck,<br>The IPFX Capital team</p>
    <p style="margin:0 0 12px;font-size:13px;color:#667085;"><b>Already trading?</b> Runs started before 1 December keep their current rules until you restart. Stages 2 and 3 have their own requirements, including a stop loss on every trade and minimum trading days: see the <a href="{{rules_page_url}}" style="color:#2563eb;">full rules</a> and <a href="{{terms_url}}" style="color:#2563eb;">Terms</a>. All accounts are simulated, and passing a stage doesn't guarantee a payout.</p>
  </td></tr>
  <tr><td style="padding:12px 28px 24px;font-size:12px;color:#98a2b3;line-height:1.5;border-top:1px solid #eaecf0;">
    You're getting this because you have an IPFX Capital account. <a href="{{unsubscribe_link}}" style="color:#98a2b3;">Unsubscribe from news emails</a>.
  </td></tr>
</table>
</td></tr></table>
</body></html>$c$,
$t$Hi {{first_name}},

Your free $50,000 challenge is ready.

On 1 December we're relaunching the Infinity Challenge. Stage 1 is now a $50,000 account with one clear goal, and it's still completely free.

THE NEW STAGE 1
- $50,000 to trade, up from $1,000. Free to start.
- One step: make 8%. No minimum trades, no minimum days, no score.
- No stop loss required and no per-trade risk limit. Trade your way, inside a 2.5% daily loss limit and a 6% maximum loss.
- Up to $1,000 profit a day counts toward the target, so four good days can pass it.

EVERYONE GETS A FRESH START ON 1 DECEMBER
Whether your last run ended, stalled or never began, December's free Stage 1 is waiting for you. If you already have an account, press Restart Challenge in IPFX Markets.

{{primary_label}}: {{primary_url}}
Free. No card needed. Opens from 1 December, 00:00 UTC.

HOW EACH STAGE PAYS
- Stage 1 ($50,000): free evaluation. Pass it and you move straight to a funded account.
- Stage 2 ($5,000): you start earning. 85% of your profit is yours, held until you finish Stage 3.
- Stage 3 ($10,000): finish it and get paid: 85% of your Stage 2 and Stage 3 profit, up to $700.
- Stage 4 ($25K+): an allocation agreed with you, up to $300K or more for strong records. 85% split, paid every two weeks.

COMING 2 DECEMBER: IPFX MARKETS ON YOUR PHONE
Trade from your phone's browser on iPhone and Android. Nothing to download: add it to your home screen and it opens like an app.

Good luck,
The IPFX Capital team

Already trading? Runs started before 1 December keep their current rules until you restart. Stages 2 and 3 have their own requirements, including a stop loss on every trade and minimum trading days. Full rules: {{rules_page_url}} Terms: {{terms_url}}
All accounts are simulated, and passing a stage doesn't guarantee a payout.

You're getting this because you have an IPFX Capital account. Unsubscribe from news emails: {{unsubscribe_link}}$t$,
true)
on conflict (key) do update set subject=excluded.subject, preheader=excluded.preheader, body_html=excluded.body_html, body_text=excluded.body_text, is_active=true;
commit;
