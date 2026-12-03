-- 3 Dec 2026: "IPFX Markets now works on your phone" redesigned as a full-page marketing email in the same look as the Infinity launch email
-- (dark header, phone panel, three steps, one button). Replaces the plain version from 20261203020000. Template only; nothing is queued here.
-- Full-page (no shell): the outbox sends ipfx_phone_ready without emailShell and fills first_name. The outbox adds the one-click
-- unsubscribe link and header and skips anyone on the do-not-email list. The only link in the body is IPFX Markets.
begin;
insert into public.email_templates (key, category, subject, preheader, body_html, body_text, is_active) values (
'ipfx_phone_ready', 'account',
'{{first_name}}, IPFX Markets is now on your phone',
'Open IPFX Markets in your phone''s browser. Same account, same prices, nothing to download.',
$c$<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>IPFX Markets is now on your phone</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1b1f24;">
<div style="display:none;max-height:0;overflow:hidden;">Open IPFX Markets in your phone's browser. Same account, same prices, nothing to download.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:10px;overflow:hidden;">
  <tr><td style="background:#0a0a0c;padding:32px 28px 28px;color:#ffffff;">
    <div style="font-size:12px;letter-spacing:1.5px;color:#60a5fa;text-transform:uppercase;font-weight:bold;">Now open to every trader</div>
    <div style="font-size:32px;font-weight:bold;margin-top:8px;line-height:1.2;">IPFX Markets,<br><span style="color:#60a5fa;">in your pocket.</span></div>
    <div style="font-size:15px;color:#c9d6e3;margin-top:12px;line-height:1.55;">Trade your IPFX account from your <b style="color:#ffffff;">iPhone or Android</b>. Same account, same live prices, nothing to download.</div>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:20px;"><tr><td style="background:#2563eb;border-radius:8px;"><a href="https://ipfxcapital.com/trading.html" style="display:inline-block;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 28px;font-size:16px;">Open IPFX Markets</a></td></tr></table>
  </td></tr>
  <tr><td style="padding:24px 28px 6px;font-size:15px;line-height:1.6;">
    <p style="margin:0 0 12px;">Hi {{first_name}},</p>
    <p style="margin:0 0 12px;">The phone version of IPFX Markets is ready for everyone. It opens in your phone's browser and switches to a layout built for a small screen, so you can manage your challenge from wherever you are.</p>
  </td></tr>
  <tr><td style="padding:6px 28px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0f1720;border-radius:8px;"><tr><td style="padding:18px 20px;color:#ffffff;font-size:15px;line-height:1.55;">
      <div style="font-size:12px;letter-spacing:1px;color:#60a5fa;text-transform:uppercase;font-weight:bold;">On your phone</div>
      <div style="font-size:21px;font-weight:bold;margin:4px 0 10px;">Everything you need to trade</div>
      <table role="presentation" cellpadding="0" cellspacing="0" style="font-size:14px;line-height:1.5;color:#e5e7eb;">
        <tr><td style="padding:4px 0;vertical-align:top;width:22px;color:#60a5fa;font-weight:bold;">&#10003;</td><td style="padding:4px 0;"><b style="color:#ffffff;">Open and close trades</b> in a couple of taps, with your stop loss and take profit</td></tr>
        <tr><td style="padding:4px 0;vertical-align:top;color:#60a5fa;font-weight:bold;">&#10003;</td><td style="padding:4px 0;"><b style="color:#ffffff;">Live charts</b> with drawing tools, in portrait or landscape</td></tr>
        <tr><td style="padding:4px 0;vertical-align:top;color:#60a5fa;font-weight:bold;">&#10003;</td><td style="padding:4px 0;"><b style="color:#ffffff;">Your positions, balance and progress</b> through each stage</td></tr>
        <tr><td style="padding:4px 0;vertical-align:top;color:#60a5fa;font-weight:bold;">&#10003;</td><td style="padding:4px 0;"><b style="color:#ffffff;">One account:</b> the same rules and prices as on your computer</td></tr>
      </table>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:22px 28px 0;"><div style="font-size:18px;font-weight:bold;margin-bottom:8px;">Get started in 30 seconds</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:15px;line-height:1.5;">
      <tr><td style="padding:7px 0;vertical-align:top;width:34px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td align="center" style="width:24px;height:24px;background:#2563eb;color:#ffffff;border-radius:12px;font-size:13px;font-weight:bold;">1</td></tr></table></td><td style="padding:7px 0;"><b>Tap the button</b> on your phone, or open ipfxcapital.com and choose IPFX Markets.</td></tr>
      <tr><td style="padding:7px 0;vertical-align:top;"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td align="center" style="width:24px;height:24px;background:#2563eb;color:#ffffff;border-radius:12px;font-size:13px;font-weight:bold;">2</td></tr></table></td><td style="padding:7px 0;"><b>Sign in as usual.</b> The phone layout opens by itself.</td></tr>
      <tr><td style="padding:7px 0;vertical-align:top;"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td align="center" style="width:24px;height:24px;background:#2563eb;color:#ffffff;border-radius:12px;font-size:13px;font-weight:bold;">3</td></tr></table></td><td style="padding:7px 0;"><b>Add it to your home screen</b> so it opens like an app.</td></tr>
    </table>
  </td></tr>
  <tr><td style="padding:14px 28px 0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef4ff;border:1px solid #cfdcf7;border-radius:8px;"><tr><td style="padding:14px 16px;font-size:14px;line-height:1.6;">
      <b>Add to home screen.</b> On iPhone, open it in Safari, tap Share, then Add to Home Screen. On Android, open the browser menu and choose Install app or Add to Home screen.
    </td></tr></table>
  </td></tr>
  <tr><td align="center" style="padding:24px 28px 6px;">
    <a href="https://ipfxcapital.com/trading.html" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:bold;padding:15px 30px;border-radius:8px;font-size:16px;">Open IPFX Markets</a>
    <div style="font-size:13px;color:#667085;margin-top:10px;">Same sign-in. Works on any modern phone.</div>
  </td></tr>
  <tr><td style="padding:18px 28px 8px;font-size:15px;line-height:1.6;">
    <p style="margin:0 0 12px;">The phone version is new, so if anything looks wrong on your phone, just reply to this email and tell us what you see.</p>
    <p style="margin:0 0 12px;">Good luck,<br>The IPFX Capital team</p>
  </td></tr>
  <tr><td style="padding:12px 28px 24px;font-size:12px;color:#98a2b3;line-height:1.5;border-top:1px solid #eaecf0;">
    You're getting this because you have an IPFX Capital account. <a href="{{unsubscribe_link}}" style="color:#98a2b3;">Unsubscribe from news emails</a>.
  </td></tr>
</table>
</td></tr></table>
</body></html>$c$,
$t$Hi {{first_name}},

IPFX Markets, in your pocket.

The phone version of IPFX Markets is ready for everyone. Trade your IPFX account from your iPhone or Android. Same account, same live prices, nothing to download. It opens in your phone's browser and switches to a layout built for a small screen.

Open IPFX Markets: https://ipfxcapital.com/trading.html

ON YOUR PHONE
- Open and close trades in a couple of taps, with your stop loss and take profit
- Live charts with drawing tools, in portrait or landscape
- Your positions, balance and progress through each stage
- One account: the same rules and prices as on your computer

GET STARTED IN 30 SECONDS
1. Tap the link above on your phone, or open ipfxcapital.com and choose IPFX Markets.
2. Sign in as usual. The phone layout opens by itself.
3. Add it to your home screen so it opens like an app. On iPhone, open it in Safari, tap Share, then Add to Home Screen. On Android, open the browser menu and choose Install app or Add to Home screen.

The phone version is new, so if anything looks wrong on your phone, just reply to this email and tell us what you see.

Good luck,
The IPFX Capital team

You're getting this because you have an IPFX Capital account. Unsubscribe from news emails: {{unsubscribe_link}}$t$,
true
) on conflict (key) do update set subject = excluded.subject, preheader = excluded.preheader, body_html = excluded.body_html,
  body_text = excluded.body_text, is_active = true;
commit;
