// One personal note to a trader whose Stage 2 was breached on daily loss and then restarted from the start by the owner
// (10 Dec 2026). Sent from the Oracle server through Amazon SES; nothing here touches Supabase.
//
//   node restart-note.mjs preview
//   node restart-note.mjs test you@example.com      one copy to that address only, marked [TEST]
//   node restart-note.mjs send --really-send        send to the trader once; sent-restart-note.log stops repeats
import { pathToFileURL } from 'node:url';
import { sendEmail, pickProvider } from '../supabase/functions/_shared/mail-provider.mjs';
import { signUnsubToken, normEmail } from '../supabase/functions/_shared/email-suppression.mjs';
import { BASE, Store } from './campaign.mjs';

const TRADER = { email: 'kaizerjohn7@gmail.com', name: 'John' };

export function compose(person, unsubscribeUrl) {
  const subject = `${person.name}, your Stage 2 has been restarted from the start`;
  const url = 'https://ipfxcapital.com/trading.html';
  const preheader = 'Your Stage 2 is back to $100,000 with nothing counted from before.';
  const rules = [
    'Your progress starts again from zero. Nothing from before counts.',
    'Daily limit: 2% of the day’s starting balance, which is $2,000 on $100,000. It counts floating losses on open trades, not only closed ones.',
    'Total limit: a fixed floor of $94,000 that never moves.',
    'Target: 10% profit, with up to 1% of profit counting toward it on any one day.',
    'You need 10 winning days of at least 0.5% each, and your three best trades can make up at most half of your profit.',
    'No stop loss is required, and no weekend holding: open trades close on Friday at 20:45 UTC.',
  ];
  const small = 'Simulated environment. All trading is on virtual capital and no real money is traded. IPFX is not FCA-authorised. No pass or payout is guaranteed. Individual results vary.';
  const logo = (size) => `<img src="https://ipfxcapital.com/assets/images/ipfx-logo-96.png" width="${size}" height="${size}" alt="" style="vertical-align:middle;border:0;border-radius:6px;"><span style="vertical-align:middle;font-size:${Math.round(size * 0.62)}px;font-weight:bold;color:#ffffff;margin-left:8px;">IPFX Capital</span>`;
  const p = (body) => `<p style="margin:0 0 20px;font-size:16px;line-height:1.65;color:#1b1f24;">${body}</p>`;
  const stat = (big, label) => `<td width="33%" align="center" style="padding:6px 4px;"><div style="font-size:24px;font-weight:bold;color:#ffffff;line-height:1.2;">${big}</div><div style="font-size:11px;letter-spacing:1px;color:#8fa3c7;margin-top:6px;">${label}</div></td>`;
  const intro1 = 'Your Stage 2 account reached the daily loss limit on 9 December at 15:08 UTC, and the system closed it.';
  const intro2 = 'We have restarted it for you from the start, so you have a fresh Stage 2 to trade.';
  const sorry = 'The email we sent you earlier said you were on Stage 2 without telling you that account had already closed. That was our mistake, and we are sorry for the confusion.';
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#eef0f4;font-family:Arial,Helvetica,sans-serif;color:#1b1f24;">
<div style="display:none;max-height:0;overflow:hidden;">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef0f4;"><tr><td align="center" style="padding:12px 8px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;">
  <tr><td align="center" bgcolor="#0a1226" style="background:#0a1226;background-image:linear-gradient(180deg,#0a0a0c 0%,#10214a 100%);padding:34px 18px 30px;">
    <a href="${url}" style="display:block;text-decoration:none;color:#ffffff;">
      <div>${logo(26)}</div>
      <div style="font-size:44px;font-weight:bold;line-height:1.1;letter-spacing:-1px;color:#ffffff;margin-top:30px;">Stage 2, <span style="color:#60a5fa;">restarted.</span></div>
      <div style="font-size:18px;line-height:1.5;color:#c9d6e3;margin-top:12px;">A fresh <b style="color:#ffffff;">$100,000</b><br>from the start.</div>
      <div style="font-size:10px;line-height:1.5;color:#7d8aa8;margin-top:24px;">Simulated account. Individual results vary.</div>
    </a>
  </td></tr>
  <tr><td style="padding:34px 26px 0;">
    ${p(`Hi ${person.name},`)}
    ${p(intro1)}
    ${p(intro2)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b1020;border-radius:16px;"><tr><td style="padding:26px 18px;">
      <div style="font-size:12px;font-weight:bold;letter-spacing:2px;color:#60a5fa;border-bottom:1px solid #243049;padding-bottom:14px;margin:0 4px;">YOUR STAGE 2</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;"><tr>${stat('$100,000', 'ACCOUNT')}${stat('10%', 'TARGET')}${stat('$94,000', 'YOUR FLOOR')}</tr></table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:22px;">${rules.map((r) => `<tr><td width="22" valign="top" style="font-size:15px;line-height:1.6;color:#60a5fa;padding:5px 0 5px 6px;">&#9679;</td><td style="font-size:15px;line-height:1.6;color:#dbe4f0;padding:5px 6px 5px 0;">${r}</td></tr>`).join('')}</table>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:28px 26px 0;">
    ${p(sorry)}
    ${p('If anything is unclear, just reply to this email and a person will answer. The full rules are in our <a href="https://ipfxcapital.com/terms.html" style="color:#2563eb;">Terms</a>.')}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#2563eb" style="background:#2563eb;border-radius:40px;"><a href="${url}" style="display:block;padding:20px 10px;font-size:18px;font-weight:bold;color:#ffffff;text-decoration:none;">Open IPFX Markets</a></td></tr></table>
    <div style="font-size:16px;line-height:1.65;padding:28px 0 32px;">Good luck,<br>The IPFX Capital team</div>
  </td></tr>
  <tr><td bgcolor="#07080b" style="background:#07080b;padding:34px 26px;">
    <div>${logo(30)}</div>
    <div style="font-size:14px;line-height:1.6;color:#ffffff;margin-top:24px;">Sent by IPFX Capital, <a href="mailto:enquiries@ipfxcapital.com" style="color:#60a5fa;">enquiries@ipfxcapital.com</a></div>
    <div style="font-size:13px;line-height:1.6;color:#8b95a7;margin-top:8px;">You're getting this because you have an Infinity Challenge account with IPFX Capital.</div>
    <div style="font-size:13px;line-height:2;font-weight:bold;margin-top:18px;border-bottom:1px solid #1d2433;padding-bottom:22px;"><a href="https://ipfxcapital.com" style="color:#ffffff;text-decoration:none;">ipfxcapital.com</a> &nbsp;&middot;&nbsp; <a href="${unsubscribeUrl}" style="color:#8b95a7;text-decoration:underline;">Unsubscribe</a></div>
    <div style="font-size:12px;line-height:1.7;color:#8b95a7;margin-top:20px;">${small}</div>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = `Stage 2, restarted.
A fresh $100,000 from the start.

Hi ${person.name},

${intro1}

${intro2}

YOUR STAGE 2
Account: $100,000. Target: 10%. Your floor: $94,000.

${rules.map((r) => `- ${r}`).join('\n')}

${sorry}

If anything is unclear, just reply to this email and a person will answer.
Full rules: https://ipfxcapital.com/terms.html

Open IPFX Markets: ${url}

Good luck,
The IPFX Capital team

You're getting this because you have an Infinity Challenge account with IPFX Capital.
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
    const r = await sendEmail({ ...message(TRADER, url, env, 'stage2_restart_note_test', '[TEST] '), to: a }, env);
    return console.log(r.ok ? `sent to ${a}` : r.error);
  }
  if (cmd === 'send' && a === '--really-send') {
    const email = normEmail(TRADER.email);
    if (mainStore.lines('unsubscribed.log').map(normEmail).includes(email)) return console.log('on the do-not-email list; not sent');
    if (store.lines('sent-restart-note.log').some((l) => normEmail(l.split('\t')[0]) === email)) return console.log('already sent; not sent again');
    const url = `${BASE}?t=${await signUnsubToken(email, env.CAMPAIGN_UNSUB_SECRET)}`;
    store.append('sent-restart-note.log', `${email}\t${new Date().toISOString()}`);
    const r = await sendEmail({ ...message(TRADER, url, env, 'stage2_restart_note'), to: email }, env);
    return console.log(r.ok ? `sent to ${email}` : r.error);
  }
  console.error('usage: restart-note.mjs preview|test <email>|send --really-send');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exit(1); });
