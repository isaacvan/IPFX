-- 3 Dec 2026: news email "IPFX Markets now works on your phone" (template only; nothing is queued here).
-- The phone version has been open to everyone since 2 Dec. This tells traders it is ready and how to open it from IPFX Markets on the website.
-- Queued separately with scripts/campaigns/phone-ready-queue.sql once the owner approves the preview.
-- Marketing: the outbox adds the one-click unsubscribe link and header and skips anyone on the do-not-email list.
insert into public.email_templates (key, category, subject, preheader, body_html, body_text, is_active) values (
  'ipfx_phone_ready', 'account',
  'IPFX Markets now works on your phone',
  'Open IPFX Markets in your phone''s browser. Same account, nothing to download.',
  '<p>Hi {{customer_name}},</p>
<p style="font-size:18px;font-weight:700;margin:0 0 8px">The phone version of IPFX Markets is ready.</p>
<p>You can now trade your IPFX account from your phone, on iPhone and Android. It opens in your phone''s browser through IPFX Markets on our website, so there is nothing to download.</p>
<p style="margin:22px 0"><a href="https://ipfxcapital.com/trading.html" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:700;padding:14px 26px;border-radius:8px;font-size:16px">Open IPFX Markets</a></p>
<p style="margin:22px 0 8px;font-weight:700">How to open it</p>
<ol style="margin:0 0 16px;padding-left:20px;line-height:1.6">
<li>On your phone, tap the button above, or go to ipfxcapital.com and open IPFX Markets.</li>
<li>Sign in as usual. The phone layout opens by itself.</li>
<li>Optional: add it to your home screen so it opens like an app. On iPhone, tap Share in Safari, then Add to Home Screen. On Android, open the browser menu and choose Install app or Add to Home screen.</li>
</ol>
<p style="margin:22px 0 8px;font-weight:700">From your phone you can</p>
<ul style="margin:0 0 16px;padding-left:20px;line-height:1.6">
<li>open and close trades, with your stop loss and take profit</li>
<li>follow your positions, balance and progress through each stage</li>
<li>use the same account, live prices and rules as on your computer</li>
</ul>
<p>The phone version is new, so if anything looks wrong on your phone, reply to this email and tell us what you see.</p>
<p>Good luck,<br>The IPFX Capital team</p>
<p style="font-size:12px;color:#98a2b3">You are getting this because you have an IPFX Capital account. <a href="{{unsubscribe_link}}" style="color:#98a2b3">Unsubscribe from news emails</a>.</p>',
  'Hi {{customer_name}},

The phone version of IPFX Markets is ready.

You can now trade your IPFX account from your phone, on iPhone and Android. It opens in your phone''s browser through IPFX Markets on our website, so there is nothing to download.

Open IPFX Markets: https://ipfxcapital.com/trading.html

How to open it:
1. On your phone, open the link above, or go to ipfxcapital.com and open IPFX Markets.
2. Sign in as usual. The phone layout opens by itself.
3. Optional: add it to your home screen so it opens like an app. On iPhone, tap Share in Safari, then Add to Home Screen. On Android, open the browser menu and choose Install app or Add to Home screen.

From your phone you can:
- open and close trades, with your stop loss and take profit
- follow your positions, balance and progress through each stage
- use the same account, live prices and rules as on your computer

The phone version is new, so if anything looks wrong on your phone, reply to this email and tell us what you see.

Good luck,
The IPFX Capital team

You are getting this because you have an IPFX Capital account. Unsubscribe from news emails: {{unsubscribe_link}}',
  true
) on conflict (key) do update set subject = excluded.subject, preheader = excluded.preheader, body_html = excluded.body_html,
  body_text = excluded.body_text, is_active = true;
