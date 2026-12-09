// "Stage 2 just got simpler" email (Terms 2.9, 9 Dec 2026), sent from the Oracle server through Amazon SES.
// The owner approved the send to active Stage 1 traders on 9 Dec 2026. The list is people.json in STAGE2_STATE
// (default /var/lib/ipfx-mail-stage2), exported from the database with the do-not-email list; sent.log stops repeats.
//
//   node stage2-email.mjs preview                 print the HTML
//   node stage2-email.mjs test you@example.com    send one copy to that address only
//   node stage2-email.mjs status                  what is loaded, sent and left
//   node stage2-email.mjs send --really-send      send to everyone left on the list
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { sendEmail, pickProvider } from '../supabase/functions/_shared/mail-provider.mjs';
import { signUnsubToken, normEmail } from '../supabase/functions/_shared/email-suppression.mjs';
import { BASE, firstName, Store } from './campaign.mjs';

export function compose(person, unsubscribeUrl) {
  const name = firstName(person.name);
  const subject = name ? `${name}, Stage 2 just got simpler` : 'Stage 2 just got simpler';
  const preheader = 'From 10 December, Stage 2 is a $100,000 account with the same simple rules as Stage 1.';
  const url = 'https://ipfxcapital.com/trading.html';
  const button = 'Open IPFX Markets';
  const hello = name ? `Hi ${name},` : 'Hi,';
  const intro = "We're making the Infinity Challenge less complicated. From 10 December, Stage 2 works just like Stage 1, on a much bigger account.";
  const card = 'Make $10,000 (10%) over at least 10 winning days of $500 or more. Up to $1,000 a day counts. Your 3 best trades can make up at most half of your profit, so steady trading passes.';
  const gone = 'No stop loss needed, no risk limit per trade, no minimum number of trades and no consistency score. Stage 3 no longer needs a lifetime score.';
  const limits = 'Lose no more than $2,000 a day and stay above $94,000. Trades close for the weekend on Friday at 20:45 UTC.';
  const yours = 'This applies to every Stage 2 opened from 10 December, so when you pass Stage 1 you start the new Stage 2. If you would rather keep the earlier Stage 2, just reply to this email before you pass Stage 1 and we will keep it for your run.';
  const payouts = 'Your 85% profit share is unchanged. Payouts come after Stage 3, up to $700, with a $500 minimum and identity and payout checks.';
  const why = "You're getting this because you have an Infinity Challenge account with IPFX Capital.";
  const small = 'Simulated environment. All trading is on virtual capital and no real money is traded. IPFX is not FCA-authorised. No pass or payout is guaranteed. Individual results vary.';

  const logo = (size) => `<img src="https://ipfxcapital.com/assets/images/ipfx-logo-96.png" width="${size}" height="${size}" alt="" style="vertical-align:middle;border:0;border-radius:6px;"><span style="vertical-align:middle;font-size:${Math.round(size * 0.62)}px;font-weight:bold;color:#ffffff;margin-left:8px;">IPFX Capital</span>`;
  const p = (body) => `<p style="margin:0 0 20px;font-size:16px;line-height:1.65;color:#1b1f24;">${body}</p>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stage 2 just got simpler</title></head>
<body style="margin:0;padding:0;background:#eef0f4;font-family:Arial,Helvetica,sans-serif;color:#1b1f24;">
<div style="display:none;max-height:0;overflow:hidden;">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef0f4;"><tr><td align="center" style="padding:12px 8px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;">
  <tr><td align="center" bgcolor="#0a1226" style="background:#0a1226;background-image:linear-gradient(180deg,#0a0a0c 0%,#10214a 100%);padding:34px 18px 28px;">
    <a href="${url}" style="display:block;text-decoration:none;color:#ffffff;">
      <div>${logo(26)}</div>
      <div style="font-size:48px;font-weight:bold;line-height:1.1;letter-spacing:-1px;color:#ffffff;margin-top:30px;">Stage 2, <span style="color:#60a5fa;">simplified.</span></div>
      <div style="font-size:18px;line-height:1.5;color:#c9d6e3;margin-top:12px;">A $100,000 account<br><b style="color:#ffffff;">with the same simple rules as Stage 1.</b></div>
      <div style="font-size:10px;line-height:1.5;color:#7d8aa8;margin-top:24px;">Simulated account. Individual results vary.</div>
    </a>
  </td></tr>
  <tr><td style="padding:34px 26px 0;">
    ${p(hello)}
    ${p(intro)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b1020;border-radius:16px;"><tr><td style="padding:26px 22px;">
      <div style="font-size:12px;font-weight:bold;letter-spacing:2px;color:#60a5fa;border-bottom:1px solid #243049;padding-bottom:14px;">NEW STAGE 2</div>
      <div style="font-size:23px;font-weight:bold;line-height:1.35;color:#ffffff;margin-top:20px;">$100,000 simulated.<br>No stop loss required.</div>
      <div style="font-size:15px;line-height:1.65;color:#c9d6e3;margin-top:12px;">${card}</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;"><tr><td style="background:#15213f;border-left:4px solid #60a5fa;padding:15px 16px;font-size:15px;font-weight:bold;line-height:1.55;color:#ffffff;">${gone}</td></tr></table>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:28px 26px 0;">
    ${p(`<b>The limits:</b> ${limits}`)}
    ${p(`<b>Your run:</b> ${yours}`)}
    ${p(payouts)}
    ${p('The full rules are on the <a href="https://ipfxcapital.com/infinity.html" style="color:#2563eb;">Infinity page</a> and in our <a href="https://ipfxcapital.com/terms.html" style="color:#2563eb;">Terms</a> (version 2.10). Questions? Just reply to this email.')}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#2563eb" style="background:#2563eb;border-radius:40px;"><a href="${url}" style="display:block;padding:20px 10px;font-size:18px;font-weight:bold;color:#ffffff;text-decoration:none;">${button}</a></td></tr></table>
    <div style="font-size:16px;line-height:1.65;padding:28px 0 32px;">Good trading,<br>The IPFX Capital team</div>
  </td></tr>
  <tr><td bgcolor="#07080b" style="background:#07080b;padding:34px 26px;">
    <div>${logo(30)}</div>
    <div style="font-size:14px;line-height:1.6;color:#ffffff;margin-top:24px;">Sent by IPFX Capital, <a href="mailto:enquiries@ipfxcapital.com" style="color:#60a5fa;">enquiries@ipfxcapital.com</a></div>
    <div style="font-size:13px;line-height:1.6;color:#8b95a7;margin-top:8px;">${why}</div>
    <div style="font-size:13px;line-height:2;font-weight:bold;margin-top:18px;border-bottom:1px solid #1d2433;padding-bottom:22px;"><a href="https://ipfxcapital.com" style="color:#ffffff;text-decoration:none;">ipfxcapital.com</a> &nbsp;&middot;&nbsp; <a href="${unsubscribeUrl}" style="color:#8b95a7;text-decoration:underline;">Unsubscribe</a></div>
    <div style="font-size:12px;line-height:1.7;color:#8b95a7;margin-top:20px;">${small}</div>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = `Stage 2, simplified.
A $100,000 account with the same simple rules as Stage 1.

${hello}

${intro}

NEW STAGE 2
$100,000 simulated. No stop loss required.
${card}

${gone}

The limits: ${limits}
Your run: ${yours}
${payouts}

${button}: ${url}

Full rules: https://ipfxcapital.com/infinity.html
Terms: https://ipfxcapital.com/terms.html
Questions? Just reply to this email.

Good trading,
The IPFX Capital team

${why}
${small}
Unsubscribe from news emails: ${unsubscribeUrl}`;
  return { subject, html, text };
}

function message(person, url, env, template) {
  return {
    ...compose(person, url),
    from: env.EMAIL_FROM || 'IPFX Capital <enquiries@ipfxcapital.com>',
    replyTo: env.SUPPORT_EMAIL || 'enquiries@ipfxcapital.com',
    headers: { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    tags: { template },
  };
}

// people.json: { at, people: [{ email, name }], suppressed: [emails] }. Also honours the main mail service's unsubscribes.
export function load(store, mainStore) {
  const list = store.json('people.json', { at: null, people: [], suppressed: [] });
  const blocked = new Set([...list.suppressed, ...mainStore.lines('unsubscribed.log')].map(normEmail));
  const done = new Set(store.lines('sent.log').map((l) => normEmail(l.split('\t')[0])));
  const seen = new Set();
  const left = list.people.filter((p) => {
    const e = normEmail(p.email);
    if (!e || blocked.has(e) || done.has(e) || seen.has(e)) return false;
    seen.add(e); return true;
  });
  return { ...list, blocked, done, left };
}

// The line is written before the send, so a crash can skip one person but never email anyone twice.
export async function sendAll({ store, mainStore, env, send = sendEmail, pause = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  const { left } = load(store, mainStore);
  let sent = 0, failed = 0, inARow = 0;
  for (const person of left) {
    const email = normEmail(person.email);
    const url = `${BASE}?t=${await signUnsubToken(email, env.CAMPAIGN_UNSUB_SECRET)}`;
    store.append('sent.log', `${email}\t${new Date().toISOString()}`);
    const r = await send({ ...message(person, url, env, 'stage2_simple_2026_12'), to: email }, env);
    if (r.ok) { sent++; inARow = 0; } else {
      failed++; inARow++; store.append('failed.log', `${email}\t${r.error}`); log('failed', r.error);
      if (r.retryable || inARow >= 5) break;
    }
    await pause(200);
  }
  return { sent, failed, left: left.length - sent - failed };
}

async function main() {
  const env = process.env, [cmd, a] = process.argv.slice(2);
  const store = new Store(env.STAGE2_STATE || '/var/lib/ipfx-mail-stage2'), mainStore = new Store(env.STATE_DIRECTORY || '/var/lib/ipfx-mail');
  if (cmd === 'preview') return console.log(compose({ name: 'Paul' }, '#').html);
  if (cmd === 'status') { const s = load(store, mainStore); return console.log({ listFrom: s.at, onList: s.people.length, sent: s.done.size, left: s.left.length, blocked: s.blocked.size }); }
  if (pickProvider(env) !== 'ses') { console.error('Amazon SES keys are not set on this server'); process.exit(1); }
  if (cmd === 'test' && a) {
    const url = `${BASE}?t=${await signUnsubToken(a, env.CAMPAIGN_UNSUB_SECRET)}`;
    const r = await sendEmail({ ...message({ name: 'Paul' }, url, env, 'stage2_simple_2026_12_test'), to: a }, env);
    return console.log(r.ok ? `sent to ${a}` : r.error);
  }
  if (cmd === 'send' && a === '--really-send') return console.log(await sendAll({ store, mainStore, env, log: console.log }));
  console.error('usage: stage2-email.mjs preview|test <email>|status|send --really-send');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exit(1); });
