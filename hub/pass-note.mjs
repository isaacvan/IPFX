// One personal note to a trader who passed Stage 1 and is now on the simple $100k Stage 2 (9 Dec 2026).
// Sent from the Oracle server through Amazon SES; nothing here touches Supabase.
//
//   node pass-note.mjs preview
//   node pass-note.mjs test you@example.com      one copy to that address only, marked [TEST]
//   node pass-note.mjs send --really-send        send to the trader once; sent-pass-note.log stops repeats
import { pathToFileURL } from 'node:url';
import { sendEmail, pickProvider } from '../supabase/functions/_shared/mail-provider.mjs';
import { signUnsubToken, normEmail } from '../supabase/functions/_shared/email-suppression.mjs';
import { BASE, Store } from './campaign.mjs';

const TRADER = { email: 'kaizerjohn7@gmail.com', name: 'John' };

export function compose(person, unsubscribeUrl) {
  const subject = `${person.name}, you passed Stage 1. Here's your Stage 2`;
  const url = 'https://ipfxcapital.com/trading.html';
  const preheader = 'You finished Stage 1 at $56,492. Stage 2 is a $100,000 account with a 10% target.';
  const rules = [
    'Up to 1% of profit counts toward the target on any one day.',
    'You need 10 winning days of at least 0.5% each.',
    'Your three best trades can make up at most half of your profit.',
    'Lose no more than 2% in a day.',
    'No stop loss or per-trade risk limit is required.',
    'No weekend holding: open trades close on Friday at 20:45 UTC.',
  ];
  const small = 'Simulated environment. All trading is on virtual capital and no real money is traded. IPFX is not FCA-authorised. No pass or payout is guaranteed. Individual results vary.';
  const logo = (size) => `<img src="https://ipfxcapital.com/assets/images/ipfx-logo-96.png" width="${size}" height="${size}" alt="" style="vertical-align:middle;border:0;border-radius:6px;"><span style="vertical-align:middle;font-size:${Math.round(size * 0.62)}px;font-weight:bold;color:#ffffff;margin-left:8px;">IPFX Capital</span>`;
  const p = (body) => `<p style="margin:0 0 20px;font-size:16px;line-height:1.65;color:#1b1f24;">${body}</p>`;
  const stat = (big, label) => `<td width="33%" align="center" style="padding:6px 4px;"><div style="font-size:24px;font-weight:bold;color:#ffffff;line-height:1.2;">${big}</div><div style="font-size:11px;letter-spacing:1px;color:#8fa3c7;margin-top:6px;">${label}</div></td>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#eef0f4;font-family:Arial,Helvetica,sans-serif;color:#1b1f24;">
<div style="display:none;max-height:0;overflow:hidden;">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef0f4;"><tr><td align="center" style="padding:12px 8px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;">
  <tr><td align="center" bgcolor="#0a1226" style="background:#0a1226;background-image:linear-gradient(180deg,#0a0a0c 0%,#10214a 100%);padding:34px 18px 30px;">
    <a href="${url}" style="display:block;text-decoration:none;color:#ffffff;">
      <div>${logo(26)}</div>
      <div style="font-size:48px;font-weight:bold;line-height:1.1;letter-spacing:-1px;color:#ffffff;margin-top:30px;">Stage 1, <span style="color:#60a5fa;">passed.</span></div>
      <div style="font-size:18px;line-height:1.5;color:#c9d6e3;margin-top:12px;">$50,000 to <b style="color:#ffffff;">$56,492</b><br>That is +12.98%.</div>
      <div style="font-size:10px;line-height:1.5;color:#7d8aa8;margin-top:24px;">Simulated account. Individual results vary.</div>
    </a>
  </td></tr>
  <tr><td style="padding:34px 26px 0;">
    ${p(`Hi ${person.name},`)}
    ${p('Congratulations. That is a proper result, and it puts you on <b>Stage 2</b>, a simple one-step stage.')}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b1020;border-radius:16px;"><tr><td style="padding:26px 18px;">
      <div style="font-size:12px;font-weight:bold;letter-spacing:2px;color:#60a5fa;border-bottom:1px solid #243049;padding-bottom:14px;margin:0 4px;">YOUR STAGE 2</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;"><tr>${stat('$100,000', 'ACCOUNT')}${stat('10%', 'TARGET')}${stat('$94,000', 'YOUR FLOOR')}</tr></table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:22px;">${rules.map((r) => `<tr><td width="22" valign="top" style="font-size:15px;line-height:1.6;color:#60a5fa;padding:5px 0 5px 6px;">&#9679;</td><td style="font-size:15px;line-height:1.6;color:#dbe4f0;padding:5px 6px 5px 0;">${r}</td></tr>`).join('')}</table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;"><tr><td style="background:#15213f;border-left:4px solid #60a5fa;padding:15px 16px;font-size:15px;font-weight:bold;line-height:1.55;color:#ffffff;">Your $94,000 floor never moves. It is measured from the start of the stage, not from your best balance.</td></tr></table>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:28px 26px 0;">
    ${p('If anything is unclear, just reply to this email and a person will answer. The full rules are in our <a href="https://ipfxcapital.com/terms.html" style="color:#2563eb;">Terms</a>.')}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#2563eb" style="background:#2563eb;border-radius:40px;"><a href="${url}" style="display:block;padding:20px 10px;font-size:18px;font-weight:bold;color:#ffffff;text-decoration:none;">Open IPFX Markets</a></td></tr></table>
    <div style="font-size:16px;line-height:1.65;padding:28px 0 32px;">Good luck,<br>The IPFX Capital team</div>
  </td></tr>
  <tr><td bgcolor="#07080b" style="background:#07080b;padding:34px 26px;">
    <div>${logo(30)}</div>
    <div style="font-size:14px;line-height:1.6;color:#ffffff;margin-top:24px;">Sent by IPFX Capital, <a href="mailto:enquiries@ipfxcapital.com" style="color:#60a5fa;">enquiries@ipfxcapital.com</a></div>
    <div style="font-size:13px;line-height:1.6;color:#8b95a7;margin-top:8px;">You're getting this because you passed Stage 1 of the Infinity Challenge with IPFX Capital.</div>
    <div style="font-size:13px;line-height:2;font-weight:bold;margin-top:18px;border-bottom:1px solid #1d2433;padding-bottom:22px;"><a href="https://ipfxcapital.com" style="color:#ffffff;text-decoration:none;">ipfxcapital.com</a> &nbsp;&middot;&nbsp; <a href="${unsubscribeUrl}" style="color:#8b95a7;text-decoration:underline;">Unsubscribe</a></div>
    <div style="font-size:12px;line-height:1.7;color:#8b95a7;margin-top:20px;">${small}</div>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = `Stage 1, passed.
$50,000 to $56,492. That is +12.98%.

Hi ${person.name},

Congratulations. That is a proper result, and it puts you on Stage 2, a simple one-step stage.

YOUR STAGE 2
Account: $100,000. Target: 10%. Your floor: $94,000.

${rules.map((r) => `- ${r}`).join('\n')}

Your $94,000 floor never moves. It is measured from the start of the stage, not from your best balance.

If anything is unclear, just reply to this email and a person will answer.
Full rules: https://ipfxcapital.com/terms.html

Open IPFX Markets: ${url}

Good luck,
The IPFX Capital team

You're getting this because you passed Stage 1 of the Infinity Challenge with IPFX Capital.
${small}
Unsubscribe: ${unsubscribeUrl}`;
  return { subject, html, text };
}

function message(person, url, env, template, prefix = '') {
  const c = compose(person, url);
  return {
    ...c, subject: prefix + c.subject,
    from: env.EMAIL_FROM || 'IPFX Capital <enquiries@ipfxcapital.com>',
    replyTo: env.SUPPORT_EMAIL || 'enquiries@ipfxcapital.com',
    headers: { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    tags: { template },
  };
}

async function main() {
  const env = process.env, [cmd, a] = process.argv.slice(2);
  const store = new Store(env.STAGE2_STATE || '/var/lib/ipfx-mail-stage2'), mainStore = new Store(env.STATE_DIRECTORY || '/var/lib/ipfx-mail');
  if (cmd === 'preview') return console.log(compose(TRADER, '#').html);
  if (pickProvider(env) !== 'ses') { console.error('Amazon SES keys are not set on this server'); process.exit(1); }
  if (cmd === 'test' && a) {
    const url = `${BASE}?t=${await signUnsubToken(a, env.CAMPAIGN_UNSUB_SECRET)}`;
    const r = await sendEmail({ ...message(TRADER, url, env, 'stage2_pass_note_test', '[TEST] '), to: a }, env);
    return console.log(r.ok ? `sent to ${a}` : r.error);
  }
  if (cmd === 'send' && a === '--really-send') {
    const email = normEmail(TRADER.email);
    if (mainStore.lines('unsubscribed.log').map(normEmail).includes(email)) return console.log('on the do-not-email list; not sent');
    if (store.lines('sent-pass-note.log').some((l) => normEmail(l.split('\t')[0]) === email)) return console.log('already sent; not sent again');
    const url = `${BASE}?t=${await signUnsubToken(email, env.CAMPAIGN_UNSUB_SECRET)}`;
    store.append('sent-pass-note.log', `${email}\t${new Date().toISOString()}`);
    const r = await sendEmail({ ...message(TRADER, url, env, 'stage2_pass_note'), to: email }, env);
    return console.log(r.ok ? `sent to ${email}` : r.error);
  }
  console.error('usage: pass-note.mjs preview|test <email>|send --really-send');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exit(1); });
