// Inactivity email, sent from the Oracle server through Amazon SES. Supabase does none of the sending: it is read once for
// the list (and the do-not-email list), and is told about new unsubscribes so every other email we send honours them.
//
//   node campaign.mjs preview <v3|old|none> <traded|never>   print the HTML
//   node campaign.mjs test you@example.com                   send one of each version to that address only
//   node campaign.mjs status                                 what is loaded, sent and left
//   node campaign.mjs send <how-many> --really-send          send the next batch to traders
//   node campaign.mjs serve                                  the unsubscribe page (the ipfx-mail service)
import http from 'node:http';
import { readFileSync, writeFileSync, appendFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sendEmail, pickProvider, signV4 } from '../supabase/functions/_shared/mail-provider.mjs';
import { signUnsubToken, verifyUnsubToken, normEmail } from '../supabase/functions/_shared/email-suppression.mjs';

export const BASE = 'https://hub.ipfxcapital.com/mail/u';
export const OFFER_ENDS = Date.parse('2027-01-01T00:00:00Z');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// A first name is only used if it looks like one; anything else (an address, a link, junk) is left out.
export function firstName(raw) {
  const w = String(raw ?? '').trim().split(/\s+/)[0] ?? '';
  if (!/^\p{L}[\p{L}'-]{1,19}$/u.test(w)) return '';
  return w === w.toUpperCase() || w === w.toLowerCase() ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w;
}

// person: { email, name, traded: bool, account: 'v3' | 'old' | 'none' }
// Layout (8 Dec): dark headline panel, a short letter, one dark rules card, a round button, dark footer.
export function compose(person, unsubscribeUrl) {
  const name = firstName(person.name);
  const subject = name ? `${name}, you're inactive: 3 months free` : "You're inactive: 3 months free";
  const preheader = 'Trade once by 31 December and your first 3 months of the new fee are free.';
  const url = person.account === 'none' ? 'https://ipfxcapital.com/start-challenge.html?type=infinity' : 'https://ipfxcapital.com/trading.html';
  const button = person.account === 'none' ? 'Start my free challenge' : person.traded ? 'Place my comeback trade' : 'Place my first trade';
  const step = person.account === 'none' ? 'No challenge account yet? Apply free, then place your trade.'
    : person.account === 'old' ? 'Press Restart Challenge in IPFX Markets to get these rules.' : '';
  const [first, second] = person.traded ? ['Come', 'back.'] : ['Start', 'today.'];
  const badge = person.traded ? 'COMEBACK REWARD' : 'FIRST TRADE REWARD';
  const hello = name ? `Hi ${name},` : 'Hi,';
  const intro = person.traded
    ? "It's been a while since your last trade with IPFX Capital. Here is the $50,000 Stage 1, and a reward for coming back."
    : "You have an IPFX Capital account but haven't placed a trade yet. Here is the $50,000 Stage 1, and a reward for starting.";
  const card = 'Make $4,000 over at least 5 winning days of $250 or more. Up to $1,000 a day counts. Full size is about 13 lots on EUR/USD.';
  const offer = 'A monthly fee is coming in 2027. Place one challenge trade by 31 December and your first 3 months are free. If you fail your challenge, the free months end.';
  const example = '$800 of simulated profit on each of 5 days reaches the $4,000 target and passes Stage 1.';
  const limits = 'Lose no more than $1,250 a day and stay above $47,000. At full size, a 10-pip move against you can break the daily limit.';
  const payouts = 'Payouts come only after Stage 3, up to $700, with a $500 minimum and identity and payout checks.';
  const why = "You're getting this because you have an IPFX Capital account.";
  const small = 'Simulated environment. All trading is on virtual capital and no real money is traded. IPFX is not FCA-authorised. No pass or payout is guaranteed. Individual results vary.';

  const logo = (size) => `<img src="https://ipfxcapital.com/assets/images/ipfx-logo-96.png" width="${size}" height="${size}" alt="" style="vertical-align:middle;border:0;border-radius:6px;"><span style="vertical-align:middle;font-size:${Math.round(size * 0.62)}px;font-weight:bold;color:#ffffff;padding-left:9px;">IPFX Capital</span>`;
  const p = (body) => `<p style="margin:0 0 20px;font-size:16px;line-height:1.65;color:#1b1f24;">${body}</p>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your $50,000 Stage 1</title></head>
<body style="margin:0;padding:0;background:#eef0f4;font-family:Arial,Helvetica,sans-serif;color:#1b1f24;">
<div style="display:none;max-height:0;overflow:hidden;">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef0f4;"><tr><td align="center" style="padding:12px 8px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;">
  <tr><td align="center" bgcolor="#0a1226" style="background:#0a1226;background-image:linear-gradient(180deg,#0a0a0c 0%,#10214a 100%);padding:34px 18px 20px;">
    <a href="${url}" style="display:block;text-decoration:none;color:#ffffff;">
      <div>${logo(26)}</div>
      <div style="font-size:52px;font-weight:bold;line-height:1.1;letter-spacing:-1px;color:#ffffff;margin-top:30px;">${first} <span style="color:#60a5fa;">${second}</span></div>
      <div style="font-size:18px;line-height:1.5;color:#c9d6e3;margin-top:12px;">A $50,000 Stage 1<br><b style="color:#ffffff;">can be passed in as few as 5 days.</b></div>
      <table role="presentation" width="84%" cellpadding="0" cellspacing="0" style="margin-top:26px;border:1px solid #2d4a8a;border-radius:14px;background:#0d1730;"><tr><td align="center" style="padding:22px 12px;">
        <span style="display:inline-block;background:#60a5fa;color:#061029;font-size:11px;font-weight:bold;letter-spacing:1px;border-radius:20px;padding:5px 13px;">${badge}</span>
        <div style="font-size:30px;font-weight:bold;line-height:1.2;color:#ffffff;margin-top:14px;">3 months free</div>
        <div style="font-size:14px;color:#c9d6e3;margin-top:8px;">No new monthly fee. One challenge trade by 31 December.<br>Ends early if your challenge fails.</div>
      </td></tr></table>
      <div style="font-size:10px;line-height:1.5;color:#7d8aa8;margin-top:24px;">Simulated account. Free to enter. Individual results vary.</div>
    </a>
  </td></tr>
  <tr><td style="padding:34px 26px 0;">
    ${p(hello)}
    ${p(intro)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b1020;border-radius:16px;"><tr><td style="padding:26px 22px;">
      <div style="font-size:12px;font-weight:bold;letter-spacing:2px;color:#60a5fa;border-bottom:1px solid #243049;padding-bottom:14px;">STAGE 1</div>
      <div style="font-size:23px;font-weight:bold;line-height:1.35;color:#ffffff;margin-top:20px;">$50,000 simulated.<br>No stop loss required.</div>
      <div style="font-size:15px;line-height:1.65;color:#c9d6e3;margin-top:12px;">${card}</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;"><tr><td style="background:#15213f;border-left:4px solid #60a5fa;padding:15px 16px;font-size:15px;font-weight:bold;line-height:1.55;color:#ffffff;">${offer}</td></tr></table>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:28px 26px 0;">
    ${p(`<b>For example:</b> ${example}`)}
    ${p(`<b>The limits:</b> ${limits}`)}
    ${p(payouts)}
    ${step ? p(`<b>${step}</b>`) : ''}
    ${p('Questions? Just reply to this email.')}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#2563eb" style="background:#2563eb;border-radius:40px;"><a href="${url}" style="display:block;padding:20px 10px;font-size:18px;font-weight:bold;color:#ffffff;text-decoration:none;">${button} &rarr;</a></td></tr></table>
    <div style="font-size:16px;line-height:1.65;padding:28px 0 32px;">Sincerely,<br>The IPFX Capital team</div>
  </td></tr>
  <tr><td bgcolor="#07080b" style="background:#07080b;padding:34px 26px;">
    <div>${logo(30)}</div>
    <div style="font-size:14px;line-height:1.6;color:#ffffff;margin-top:24px;">Sent by IPFX Capital, <a href="mailto:enquiries@ipfxcapital.com" style="color:#60a5fa;">enquiries@ipfxcapital.com</a></div>
    <div style="font-size:13px;line-height:1.6;color:#8b95a7;margin-top:8px;">${why}</div>
    <div style="font-size:13px;line-height:2;font-weight:bold;margin-top:18px;border-bottom:1px solid #1d2433;padding-bottom:22px;"><a href="https://ipfxcapital.com" style="color:#ffffff;text-decoration:none;">ipfxcapital.com</a> &nbsp;&middot;&nbsp; <a href="https://ipfxcapital.com/infinity.html" style="color:#ffffff;text-decoration:none;">Full rules</a> &nbsp;&middot;&nbsp; <a href="https://ipfxcapital.com/terms.html" style="color:#ffffff;text-decoration:none;">Terms</a> &nbsp;&middot;&nbsp; <a href="${esc(unsubscribeUrl)}" style="color:#ffffff;">Unsubscribe from news emails</a></div>
    <div style="font-size:12px;line-height:1.7;color:#8b95a7;margin-top:20px;">${small}</div>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
  const text = `${first} ${second}
A $50,000 Stage 1 can be passed in as few as 5 days.

${hello}

${intro}

STAGE 1
$50,000 simulated. No stop loss required.
${card}

${offer}

For example: ${example}
The limits: ${limits}
${payouts}
${step ? '\n' + step + '\n' : ''}
${button}: ${url}

Questions? Just reply to this email.

Sincerely,
The IPFX Capital team

${why}
${small}
Full rules: https://ipfxcapital.com/infinity.html
Terms: https://ipfxcapital.com/terms.html
Unsubscribe from news emails: ${unsubscribeUrl}`;
  return { subject, html, text };
}

export class Store {
  constructor(dir) { this.dir = dir; }
  path(f) { return join(this.dir, f); }
  json(f, otherwise) { try { return JSON.parse(readFileSync(this.path(f), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return otherwise; throw e; } }
  lines(f) { try { return readFileSync(this.path(f), 'utf8').split('\n').filter(Boolean); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } }
  append(f, line) { mkdirSync(this.dir, { recursive: true }); appendFileSync(this.path(f), line + '\n', { mode: 0o600 }); }
  write(f, text) { mkdirSync(this.dir, { recursive: true }); writeFileSync(this.path(f) + '.tmp', text, { mode: 0o600 }); renameSync(this.path(f) + '.tmp', this.path(f)); }
  // people.json: { at, people: [...], suppressed: [...] } written by the export; unsubscribed.log: added here.
  load() {
    const list = this.json('people.json', { at: null, people: [], suppressed: [] });
    const blocked = new Set([...list.suppressed, ...this.lines('unsubscribed.log')].map(normEmail));
    const done = new Set(this.lines('sent.log').map((l) => l.split('\t')[0]));
    const left = list.people.filter((p) => !blocked.has(normEmail(p.email)) && !done.has(normEmail(p.email)));
    return { ...list, blocked, done, left };
  }
}

// The line is written before the send, so a crash can skip one person but never email anyone twice.
export async function sendBatch({ store, env, count, send = sendEmail, now = () => Date.now(), pause = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  if (now() >= OFFER_ENDS) throw new Error('the 31 December offer has ended');
  const secret = env.CAMPAIGN_UNSUB_SECRET || '';
  if (secret.length < 32) throw new Error('CAMPAIGN_UNSUB_SECRET is missing');
  const { left, at } = store.load();
  if (!at || now() - Date.parse(at) > 26 * 3_600_000) throw new Error('the list is more than a day old: export it again');
  let sent = 0, failed = 0, inARow = 0;
  for (const person of left.slice(0, count)) {
    const email = normEmail(person.email);
    const url = `${BASE}?t=${await signUnsubToken(email, secret)}`;
    store.append('sent.log', `${email}\t${new Date(now()).toISOString()}`);
    const result = await send({ ...message(person, url, env), to: email }, env);
    if (result.ok) { sent++; inARow = 0; } else {
      failed++; inARow++; store.append('failed.log', `${email}\t${result.error}`); log('failed', result.error);
      if (result.retryable || inARow >= 5) break;      // the provider is refusing: stop and look
    }
    await pause(200);                                   // 5 a second, well under the SES limit
  }
  return { sent, failed, left: left.length - sent - failed };
}

function message(person, url, env) {
  return {
    ...compose(person, url),
    from: env.EMAIL_FROM || 'IPFX Capital <enquiries@ipfxcapital.com>',
    replyTo: env.SUPPORT_EMAIL || 'enquiries@ipfxcapital.com',
    headers: { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    tags: { template: 'inactivity_2026_12' },
  };
}

// Asks Amazon whether it recognises the keys. Sends nothing. A key that may only send is refused this question, which
// still shows the key itself is good.
export async function checkKeys(env, fetcher = fetch) {
  const region = String(env.AWS_REGION || '').trim(), url = `https://email.${region}.amazonaws.com/v2/email/account`;
  const headers = await signV4({ method: 'GET', url, service: 'ses', region, accessKeyId: String(env.AWS_ACCESS_KEY_ID || '').trim(), secretAccessKey: String(env.AWS_SECRET_ACCESS_KEY || '').trim() });
  const res = await fetcher(url, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) });
  const data = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true, message: `Keys accepted. Production access: ${data.ProductionAccessEnabled ? 'yes' : 'no'}, daily limit ${data.SendQuota?.Max24HourSend ?? 'unknown'}.` };
  const type = String(res.headers?.get?.('x-amzn-errortype') ?? data.__type ?? '').split(':')[0];
  if (/AccessDenied/i.test(type) || /not authorized to perform/i.test(String(data.message ?? data.Message ?? ''))) return { ok: true, message: 'Keys accepted (this key may only send, which is fine).' };
  return { ok: false, message: `Amazon refused the keys (${type || res.status}). Run the command again and paste both values carefully.` };
}

// The unsubscribe page. Opening the link only shows a button (mail scanners open links); pressing it, or a mail app's
// one-click POST, records it.
export function createServer({ store, secret, sync = async () => {} }) {
  const page = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>IPFX Capital emails</title><body style="font-family:Arial,sans-serif;background:#0a0a0c;color:#fff;text-align:center;padding:60px 20px">${body}</body>`);
  };
  return http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/mail/health') return page(res, 200, 'ok');
      if (u.pathname !== '/mail/u' || !['GET', 'POST'].includes(req.method)) return page(res, 404, 'Not found');
      req.resume();                                     // the body is never needed
      const email = await verifyUnsubToken(u.searchParams.get('t'), secret);
      if (!email) return page(res, 400, 'This link is not valid. Email enquiries@ipfxcapital.com and we will remove you.');
      if (req.method === 'GET') return page(res, 200, `<p>Stop news emails to <b>${esc(email)}</b>?</p><p>Account and security notices will still arrive.</p><form method="post"><button style="background:#2563eb;color:#fff;border:0;border-radius:8px;padding:14px 28px;font-size:16px">Unsubscribe</button></form>`);
      if (!store.lines('unsubscribed.log').includes(email)) store.append('unsubscribed.log', email);
      page(res, 200, "You're unsubscribed from news emails.");
      sync().catch(() => {});
    } catch { page(res, 500, 'Something went wrong. Email enquiries@ipfxcapital.com and we will remove you.'); }
  });
}

// Passes new unsubscribes to the database so emails sent from there honour them too, and who was emailed the fee
// waiver so billing can honour it. Retried hourly until it works.
export function makeSync({ store, rpc }) {
  let busy = null;
  const pass = async (log, mark, name, args) => {
    const all = store.lines(log), told = Number(store.json(mark, { count: 0 }).count) || 0;
    if (all.length <= told) return 0;
    const count = Math.min(all.length, told + 500);
    await rpc(name, args(all.slice(told, count)));
    store.write(mark, JSON.stringify({ count }));
    return count - told;
  };
  return () => busy ??= (async () => {
    const stopped = await pass('unsubscribed.log', 'synced.json', 'hub_add_unsubscribes', (p_emails) => ({ p_emails }));
    return stopped + await pass('sent.log', 'offers_synced.json', 'hub_add_fee_offers',
      (lines) => ({ p_offers: lines.map((l) => { const [email, at] = l.split('\t'); return { email, at }; }) }));
  })().finally(() => { busy = null; });
}

async function main() {
  const env = process.env, [cmd, a, b] = process.argv.slice(2);
  const store = new Store(env.STATE_DIRECTORY || '/var/lib/ipfx-mail');
  if (cmd === 'preview') return console.log(compose({ name: 'Paul', account: a || 'v3', traded: b !== 'never' }, '#').html);
  if (cmd === 'status') {
    const s = store.load();
    return console.log({ listFrom: s.at, onList: s.people.length, sent: s.done.size, left: s.left.length, blocked: s.blocked.size, sendingReady: pickProvider(env) === 'ses' });
  }
  if (cmd === 'serve') {
    const secret = env.CAMPAIGN_UNSUB_SECRET || '';
    if (secret.length < 32) { console.error('CAMPAIGN_UNSUB_SECRET is missing'); process.exit(1); }
    const rpc = async (name, args) => {
      const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${name}`, { method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_secret: env.HUB_SECRET, ...args }), signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`${name} ${r.status}`);
      return r.json();
    };
    const sync = makeSync({ store, rpc });
    const tick = () => sync().catch((e) => console.log('database sync failed', e.message));
    tick(); setInterval(tick, 3_600_000);
    const port = Number(env.MAIL_PORT) || 8082;
    return createServer({ store, secret, sync }).listen(port, '127.0.0.1', () => console.log(`ipfx-mail listening on ${port}`));
  }
  if (pickProvider(env) !== 'ses') { console.error('Amazon SES keys are not set on this server'); process.exit(1); }
  if (cmd === 'check') { const r = await checkKeys(env); console.log(r.message); process.exit(r.ok ? 0 : 1); }
  if (cmd === 'test' && a) {
    for (const [account, traded] of [['old', true], ['v3', false], ['none', false]]) {
      const url = `${BASE}?t=${await signUnsubToken(a, env.CAMPAIGN_UNSUB_SECRET)}`;
      const r = await sendEmail({ ...message({ name: 'Paul', account, traded }, url, env), to: a }, env);
      console.log(account, traded ? 'traded' : 'never', r.ok ? 'sent' : r.error);
    }
    return;
  }
  if (cmd === 'send' && Number(a) > 0 && b === '--really-send') return console.log(await sendBatch({ store, env, count: Number(a), log: console.log }));
  console.error('usage: campaign.mjs preview|test <email>|status|send <n> --really-send|serve');
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exit(1); });
