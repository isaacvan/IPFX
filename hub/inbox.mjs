// IPFX Team inbox (Oracle server, service ipfx-inbox). Runs from /opt/ipfx-mail/hub next to the other mail scripts.
//
//  1. Receives a copy of every IPFX email. Porkbun keeps forwarding to the owner's own inbox and also forwards to
//     <alias>@inbox.ipfxcapital.com, whose MX points at this server (port 25). Only that domain is accepted.
//  2. Looks the sender up (hub_trader_lookup, read-only) and asks Claude for a draft reply. Nothing is ever sent
//     automatically: the draft waits in the Team app until the owner reads it, edits it if needed, and taps Send.
//  3. Sends the approved reply through Amazon SES from the address the trader wrote to, threaded onto their email.
//
// HTTP API on 127.0.0.1:8083, reached through Caddy at https://hub.ipfxcapital.com/inbox/*. Team sign-in with the
// two-step code, and only the user ids in INBOX_ALLOW.
//
//   node inbox.mjs serve                  the service
//   node inbox.mjs draft <id>             redraft one message from the command line
import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import Anthropic from '@anthropic-ai/sdk';
import { sendEmail, pickProvider } from '../supabase/functions/_shared/mail-provider.mjs';

const env = process.env;
const STATE = env.STATE_DIRECTORY || '/var/lib/ipfx-inbox';
const INBOX_DOMAIN = (env.INBOX_DOMAIN || 'inbox.ipfxcapital.com').toLowerCase();
const MAIL_DOMAIN = 'ipfxcapital.com';
const SB_URL = env.SUPABASE_URL, SB_ANON = env.SUPABASE_ANON_KEY, HUB_SECRET = env.HUB_SECRET;
const MODEL = env.INBOX_MODEL || 'claude-opus-5-5';
const ORIGINS = ['https://ipfxcapital.com', 'https://www.ipfxcapital.com'];
const MAX_MSG = 15 * 1024 * 1024;
const MAX_PER_DAY = 300;

const dirs = { msgs: path.join(STATE, 'msgs'), raw: path.join(STATE, 'raw'), att: path.join(STATE, 'att') };
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
// The Claude API key can also be added from the IPFX Team app (More > Inbox server): kept in this service's own state folder
// (0600, this service only). A key in /etc/ipfx-inbox.env (sudo ipfx-inbox-key) takes priority.
const KEY_FILE = path.join(STATE, 'claude-key');
if (!env.ANTHROPIC_API_KEY) { try { const k = fs.readFileSync(KEY_FILE, 'utf8').trim(); if (/^sk-ant-/.test(k)) env.ANTHROPIC_API_KEY = k; } catch { /* not added from the app yet */ } }

const log = (...a) => console.log(new Date().toISOString(), ...a);
const now = () => new Date().toISOString();

// ---------- storage: one JSON file per email ----------
const msgs = new Map();
for (const f of fs.readdirSync(dirs.msgs)) {
  if (!f.endsWith('.json')) continue;
  try { const m = JSON.parse(fs.readFileSync(path.join(dirs.msgs, f), 'utf8')); msgs.set(m.id, m); } catch (e) { log('bad file', f, e.message); }
}
function save(m) {
  const file = path.join(dirs.msgs, m.id + '.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(m), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  msgs.set(m.id, m);
}
const validId = (id) => typeof id === 'string' && /^[0-9]{8}-[0-9a-f]{12}$/.test(id);

function looksAutomated(p) {
  const from = String(p.from?.value?.[0]?.address || '').toLowerCase();
  const auto = String(p.headers.get('auto-submitted') || 'no').toLowerCase();
  return /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|alerts?)[@+]/.test(from)
    || (auto && auto !== 'no') || p.headers.has('list-unsubscribe') || p.headers.has('list-id')
    || /^(delivery status notification|undeliverable|mail delivery failed|auto(matic)? ?reply|out of office)/i.test(String(p.subject || ''));
}

async function store(raw, rcpts, remote) {
  const today = now().slice(0, 10);
  if ([...msgs.values()].filter((m) => m.receivedAt.startsWith(today)).length >= MAX_PER_DAY) throw new Error('daily limit');
  const p = await simpleParser(raw, { skipImageLinks: true });
  // Porkbun forwards the same email once per recipient address; keep one copy per Message-ID.
  const mid = String(p.messageId || '').slice(0, 400);
  if (mid) { const dup = [...msgs.values()].find((m) => m.messageId === mid); if (dup) { log('duplicate', mid); return dup; } }
  const id = today.replace(/-/g, '') + '-' + randomBytes(6).toString('hex');
  fs.writeFileSync(path.join(dirs.raw, id + '.eml'), raw, { mode: 0o600 });
  const atts = [];
  for (const [i, a] of (p.attachments || []).entries()) {
    if (!a.content || a.content.length > 10 * 1024 * 1024 || atts.length >= 12) continue;
    fs.writeFileSync(path.join(dirs.att, `${id}-${i}`), a.content, { mode: 0o600 });
    atts.push({ n: i, filename: String(a.filename || `attachment-${i + 1}`).slice(0, 120), type: String(a.contentType || 'application/octet-stream').slice(0, 80), size: a.content.length });
  }
  const from = p.from?.value?.[0] || {};
  const replyTo = p.replyTo?.value?.[0]?.address;
  const alias = (rcpts.map((r) => r.split('@')[0]).find(Boolean) || 'enquiries').toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40) || 'enquiries';
  const m = {
    id, receivedAt: now(), remote, alias,
    from: { name: String(from.name || '').slice(0, 120), address: String(from.address || '').toLowerCase().slice(0, 254) },
    replyTo: replyTo ? String(replyTo).toLowerCase().slice(0, 254) : null,
    to: String(p.to?.text || '').slice(0, 400), subject: String(p.subject || '(no subject)').slice(0, 300),
    date: p.date ? p.date.toISOString() : null, messageId: mid,
    references: [].concat(p.references || []).slice(-10).map(String),
    text: String(p.text || (p.html ? String(p.html).replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, '').replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ') : '')).slice(0, 60_000),
    attachments: atts, automated: looksAutomated(p),
    status: 'new', draft: null, sent: [], events: [{ at: now(), what: 'received' }],
  };
  save(m);
  log('stored', id, m.from.address, JSON.stringify(m.subject).slice(0, 80));
  notify(m);
  if (!m.automated) queueDraft(id);
  return m;
}

// Phone alert without any email content (ntfy is a third party).
function notify(m) {
  const topic = env.NTFY_TOPIC; if (!topic) return;
  fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
    method: 'POST', body: m.automated ? 'New automatic email in the Team inbox' : 'New email in the Team inbox. A draft reply is being written.',
    headers: { Title: 'IPFX inbox', Tags: 'email', Click: 'https://ipfxcapital.com/team-app/#inbox' }, signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}

// ---------- trader lookup (read-only) ----------
async function lookup(email) {
  if (!email || !SB_URL || !HUB_SECRET) return { found: false };
  const r = await fetch(`${SB_URL}/rest/v1/rpc/hub_trader_lookup`, {
    method: 'POST', headers: { apikey: SB_ANON, Authorization: `Bearer ${SB_ANON}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_secret: HUB_SECRET, p_email: email }), signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`lookup ${r.status} ${(await r.text()).slice(0, 120)}`);
  return r.json();
}

// ---------- drafting with Claude ----------
const SYSTEM = fs.readFileSync(new URL('./inbox-guide.md', import.meta.url), 'utf8');
const DRAFT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['category', 'summary', 'needs_owner_decision', 'owner_note', 'subject', 'body'],
  properties: {
    category: { type: 'string', enum: ['rules question', 'account problem', 'trade dispute', 'payout', 'id check', 'login or technical', 'billing', 'partnership or business', 'complaint', 'spam or irrelevant', 'other'] },
    summary: { type: 'string', description: 'One short line for the inbox list: who wants what.' },
    needs_owner_decision: { type: 'boolean' },
    owner_note: { type: 'string', description: 'What the owner must decide or check before sending, and what the account data showed. Empty if nothing.' },
    subject: { type: 'string' },
    body: { type: 'string', description: 'The full reply in plain text, from the greeting to the sign-off. Paragraphs separated by a blank line; list items start with "- ".' },
  },
};
let client = null;
const queue = []; let drafting = false;
function queueDraft(id, instruction = '') {
  const m = msgs.get(id); if (!m) return;
  m.status = 'drafting'; m.draftError = null; save(m);
  queue.push({ id, instruction }); pump();
}
async function pump() {
  if (drafting) return; drafting = true;
  try { while (queue.length) { const j = queue.shift(); await draft(j.id, j.instruction).catch((e) => fail(j.id, e)); } }
  finally { drafting = false; }
}
function fail(id, e) {
  log('draft failed', id, e.message);
  const m = msgs.get(id); if (!m) return;
  m.status = m.sent.length ? 'sent' : 'new'; m.draftError = e.message.slice(0, 300); save(m);
}

function threadOf(m) {
  const who = m.from.address;
  return [...msgs.values()].filter((x) => x.id !== m.id && x.from.address === who && x.receivedAt < m.receivedAt)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt)).slice(-6);
}

async function draft(id, instruction) {
  const m = msgs.get(id); if (!m) return;
  if (!env.ANTHROPIC_API_KEY) throw new Error('The Claude API key is not set on the server yet');
  client ||= new Anthropic();
  const trader = await lookup(m.replyTo || m.from.address).catch((e) => ({ found: false, error: e.message }));
  const earlier = threadOf(m).map((x) => [
    `--- Earlier email from them, ${x.receivedAt.slice(0, 16)} UTC, subject "${x.subject}":\n${x.text.slice(0, 6000)}`,
    ...x.sent.map((s) => `--- Our reply, ${s.at.slice(0, 16)} UTC:\n${s.body.slice(0, 6000)}`)].join('\n\n')).join('\n\n');
  const images = m.attachments.filter((a) => /^image\/(png|jpeg|gif|webp)$/.test(a.type) && a.size < 4.5 * 1024 * 1024).slice(0, 4);
  const content = [
    ...images.map((a) => ({ type: 'image', source: { type: 'base64', media_type: a.type, data: fs.readFileSync(path.join(dirs.att, `${m.id}-${a.n}`)).toString('base64') } })),
    { type: 'text', text: [
      `Today is ${now().slice(0, 16).replace('T', ' ')} UTC.`,
      `<account_data source="IPFX database, read just now">\n${JSON.stringify(trader).slice(0, 40_000)}\n</account_data>`,
      earlier ? `<earlier_messages>\n${earlier}\n</earlier_messages>` : '',
      `<email to="${m.alias}@${MAIL_DOMAIN}" from="${m.from.name} <${m.from.address}>" received="${m.receivedAt}" subject="${m.subject.replace(/"/g, "'")}"${m.attachments.length ? ` attachments="${m.attachments.map((a) => a.filename).join(', ').replace(/"/g, "'")}"` : ''}>\n${m.text.slice(0, 30_000)}\n</email>`,
      m.draft?.body && instruction ? `<previous_draft>\n${m.draft.body}\n</previous_draft>` : '',
      instruction ? `<owner_instruction>\n${instruction.slice(0, 2000)}\n</owner_instruction>\nRewrite the draft following the owner's instruction. The owner's instruction wins over the guide where they conflict, except never put E8 or a competitor's name in the email and never state something the account data contradicts.` : 'Write the draft reply.',
    ].filter(Boolean).join('\n\n') },
  ];
  const t0 = Date.now();
  const res = await client.beta.messages.create({
    model: MODEL, max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort: 'high', format: { type: 'json_schema', schema: DRAFT_SCHEMA } },
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral', ttl: '1h' } }],
    messages: [{ role: 'user', content }],
  });
  if (res.stop_reason === 'refusal') throw new Error('Claude declined to draft this one. Write the reply yourself.');
  if (res.stop_reason === 'max_tokens') throw new Error('The draft was cut off. Try Redraft.');
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let out; try { out = JSON.parse(text); } catch { throw new Error('The draft came back in the wrong shape. Try Redraft.'); }
  for (const k of DRAFT_SCHEMA.required) if (!(k in out)) throw new Error('The draft is missing ' + k);
  const u = res.usage || {};
  const cost = ((u.input_tokens || 0) * 4 + (u.cache_creation_input_tokens || 0) * 8 + (u.cache_read_input_tokens || 0) * 0.4 + (u.output_tokens || 0) * 20) / 1e6;
  const fresh = msgs.get(id);
  fresh.draft = { ...out, at: now(), model: res.model, secs: Math.round((Date.now() - t0) / 100) / 10, cost_usd: Math.round(cost * 1000) / 1000, instruction: instruction || null };
  fresh.trader = trader?.found ? summariseTrader(trader) : { found: false };
  fresh.status = fresh.sent.length ? 'sent' : 'draft';
  fresh.events.push({ at: now(), what: instruction ? 'redrafted' : 'drafted' });
  save(fresh);
  log('drafted', id, `${fresh.draft.secs}s`, `$${fresh.draft.cost_usd}`);
}

function summariseTrader(t) {
  const a = (t.accounts || []).find((x) => x.status === 'active') || (t.accounts || [])[0];
  return {
    found: true, name: t.name, joined: t.joined, id_check: t.id_check?.status,
    account: a ? { account: a.account, type: a.challenge_type, stage: a.stage, status: a.status, start: a.starting_balance, balance: a.balance, breach: a.breach_reason, trades: a.trade_count,
      counted: a.progress?.counted_profit ?? null, target: a.progress?.target ?? null, days: a.progress?.days ?? null, min_days: a.progress?.min_days ?? null } : null,
    accounts: (t.accounts || []).length,
  };
}

// ---------- sending ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const FOOTER_TEXT = 'IPFX Capital - ipfxcapital.com - Simulated environment: all trading is on virtual capital.';
function toHtml(subject, body) {
  const p = (s) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#1b1f24;">${s}</p>`;
  const blocks = body.replace(/\r/g, '').trim().split(/\n\s*\n/).map((b) => {
    const lines = b.split('\n');
    if (lines.every((l) => /^\s*([-•*]|\d+[.)])\s+/.test(l))) {
      const ordered = /^\s*\d/.test(lines[0]);
      return `<${ordered ? 'ol' : 'ul'} style="margin:0 0 16px;padding-left:22px;font-size:15px;line-height:1.6;color:#1b1f24;">${lines.map((l) => `<li style="margin:0 0 8px;">${esc(l.replace(/^\s*([-•*]|\d+[.)])\s+/, ''))}</li>`).join('')}</${ordered ? 'ol' : 'ul'}>`;
    }
    return p(lines.map(esc).join('<br>'));
  }).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:16px;background:#ffffff;font-family:Arial,Helvetica,sans-serif;color:#1b1f24;">
<div style="max-width:600px;">
${blocks}
<p style="margin:24px 0 0;font-size:12px;line-height:1.6;color:#6b7280;">IPFX Capital &middot; <a href="https://ipfxcapital.com" style="color:#6b7280;">ipfxcapital.com</a> &middot; Simulated environment: all trading is on virtual capital.</p>
</div></body></html>`;
}

async function send(m, { subject, body, to }, uid) {
  if (pickProvider(env) !== 'ses') throw new Error('Amazon SES keys are not set on this server');
  subject = String(subject || '').trim().slice(0, 250); body = String(body || '').trim();
  to = String(to || m.replyTo || m.from.address).trim().toLowerCase();
  if (!subject || body.length < 2) throw new Error('Subject and message are needed');
  if (body.length > 20_000) throw new Error('The message is too long');
  if (!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(to)) throw new Error('That address does not look right');
  if (/\be8\b|e8 ?markets|e8 ?funding|tradelocker/i.test(subject + ' ' + body)) throw new Error('The reply names E8 or a competitor. Take that out before sending.');
  const alias = /^[a-z0-9._-]+$/.test(m.alias) ? m.alias : 'enquiries';
  const fromAddr = `${alias}@${MAIL_DOMAIN}`;
  const refs = [...m.references, m.messageId].filter(Boolean).slice(-10);
  const r = await sendEmail({
    from: `IPFX Capital <${fromAddr}>`, to, replyTo: fromAddr, subject,
    html: toHtml(subject, body), text: body + '\n\n' + FOOTER_TEXT,
    headers: m.messageId ? { 'In-Reply-To': m.messageId, References: refs.join(' ') } : undefined,
    tags: { template: 'team_inbox_reply' },
  }, { ...env, SES_CONFIGURATION_SET: '' });   // personal replies go out like support-replies.mjs: no campaign configuration set
  if (!r.ok) throw new Error(r.error || 'SES did not accept the email');
  const fresh = msgs.get(m.id);
  fresh.sent.push({ at: now(), to, from: fromAddr, subject, body, by: uid, provider_id: r.id || null, edited: !!fresh.draft && fresh.draft.body.trim() !== body });
  fresh.status = 'sent'; fresh.events.push({ at: now(), what: 'sent' });
  save(fresh);
  log('sent', m.id, 'to', to);
  return fresh;
}

// ---------- team sign-in (same rules as the hub's team pages) ----------
const authCache = new Map();
async function verify(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096) return null;
  const key = createHash('sha256').update(token).digest('hex');
  const hit = authCache.get(key); if (hit && hit.exp > Date.now()) return hit.uid;
  let exp = Date.now() + 300_000;
  try { const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); if (p.exp) exp = Math.min(exp, p.exp * 1000); } catch { return null; }
  if (exp <= Date.now()) return null;
  const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_ANON, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) }).catch(() => null);
  if (!r?.ok) return null;
  const u = await r.json().catch(() => null); if (!u?.id) return null;
  authCache.set(key, { uid: u.id, exp }); if (authCache.size > 2000) authCache.clear();
  return u.id;
}
const hits = new Map();
function limited(key, max) {
  const t = Date.now(), v = hits.get(key);
  if (!v || t - v.at > 60_000) { hits.set(key, { n: 1, at: t }); if (hits.size > 2000) hits.clear(); return false; }
  return ++v.n > max;
}

function listItem(m) {
  return { id: m.id, receivedAt: m.receivedAt, alias: m.alias, from: m.from, subject: m.subject, status: m.status, automated: m.automated,
    summary: m.draft?.summary || m.text.replace(/\s+/g, ' ').slice(0, 140), category: m.draft?.category || null,
    needsOwner: !!m.draft?.needs_owner_decision, attachments: m.attachments.length, sentAt: m.sent.at(-1)?.at || null, archived: !!m.archived };
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

async function handle(req, res) {
  const origin = req.headers.origin;
  const cors = ORIGINS.includes(origin) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } : {};
  const reply = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors }); res.end(JSON.stringify(body)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.replace(/^\/inbox\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'health') { const all = [...msgs.values()]; return reply(200, { ok: true, total: all.length, waiting: all.filter((m) => m.status === 'draft' && !m.archived).length, drafting: queue.length + (drafting ? 1 : 0), claude: !!env.ANTHROPIC_API_KEY, ses: pickProvider(env) === 'ses' }); }

  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (limited(token.slice(-24) || 'none', 120)) return reply(429, { ok: false, error: 'busy' });
  let aal = null; try { aal = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).aal; } catch { /* not a token */ }
  const uid = await verify(token);
  if (!uid) return reply(401, { ok: false, error: 'sign_in' });
  if (aal !== 'aal2') return reply(403, { ok: false, error: 'two_step' });
  const allow = String(env.INBOX_ALLOW || '').split(/[\s,]+/).filter(Boolean);
  if (!allow.some((a) => a.length === uid.length && timingSafeEqual(Buffer.from(a), Buffer.from(uid)))) return reply(403, { ok: false, error: 'not_open' });

  // Owner pastes the Claude API key in the app. Checked with Anthropic first (lists models: no tokens used), saved for this
  // service only, never sent back or logged. Emails that arrived without a draft are drafted straight away.
  if (req.method === 'POST' && parts[0] === 'claude-key') {
    if (limited('key:' + uid, 5)) return reply(429, { ok: false, error: 'Too many tries in a minute' });
    const body = await readBody(req, 4096).catch(() => null);
    const key = String(body?.key || '').trim();
    if (!/^sk-ant-[A-Za-z0-9_-]{20,300}$/.test(key)) return reply(400, { ok: false, error: 'That does not look like a Claude API key (it starts with sk-ant-).' });
    try { await new Anthropic({ apiKey: key }).models.list({ limit: 1 }); }
    catch (e) {
      const st = e?.status;
      return reply(400, { ok: false, error: st === 401 ? 'Anthropic did not accept this key. Copy it again from console.anthropic.com.'
        : st === 403 ? 'This key is not allowed to use the API. Check its workspace and permissions on console.anthropic.com.'
          : 'Could not check the key with Anthropic right now. Try again in a minute.' });
    }
    fs.writeFileSync(KEY_FILE, key + '\n', { mode: 0o600 });
    env.ANTHROPIC_API_KEY = key; client = null;
    log('claude key saved from the app');
    let n = 0;
    for (const x of msgs.values()) if (!x.archived && x.status === 'new' && !x.draft && !x.sent.length && !x.automated) { queueDraft(x.id); n++; }
    return reply(200, { ok: true, claude: true, drafting: n });
  }
  if (req.method === 'GET' && parts[0] === 'list') {
    const box = url.searchParams.get('box') || 'open';
    const all = [...msgs.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    const pick = box === 'done' ? all.filter((m) => m.archived || (m.status === 'sent'))
      : box === 'all' ? all : all.filter((m) => !m.archived && m.status !== 'sent');
    return reply(200, { ok: true, items: pick.slice(0, 200).map(listItem), counts: { open: all.filter((m) => !m.archived && m.status !== 'sent').length, waiting: all.filter((m) => !m.archived && m.status === 'draft').length }, claude: !!env.ANTHROPIC_API_KEY });
  }
  const id = parts[1];
  if (!validId(id) || !msgs.has(id)) return reply(404, { ok: false, error: 'not_found' });
  const m = msgs.get(id);
  if (req.method === 'GET' && parts[0] === 'msg') {
    const thread = threadOf(m).map((x) => ({ id: x.id, receivedAt: x.receivedAt, subject: x.subject, text: x.text.slice(0, 4000), sent: x.sent.map((s) => ({ at: s.at, body: s.body.slice(0, 4000) })) }));
    const { remote, ...rest } = m;
    return reply(200, { ok: true, msg: { ...rest, text: m.text.slice(0, 30_000) }, thread, footer: FOOTER_TEXT });
  }
  if (req.method === 'GET' && parts[0] === 'att') {
    const a = m.attachments.find((x) => String(x.n) === parts[2]); if (!a) return reply(404, { ok: false });
    const safeType = /^image\/(png|jpeg|gif|webp)$|^application\/pdf$/.test(a.type) ? a.type : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': safeType, 'Content-Disposition': `attachment; filename="${a.filename.replace(/[^\w.\- ]/g, '_')}"`, 'Cache-Control': 'private, max-age=600', 'X-Content-Type-Options': 'nosniff', ...cors });
    return fs.createReadStream(path.join(dirs.att, `${m.id}-${a.n}`)).pipe(res);
  }
  if (req.method === 'POST') {
    const body = await readBody(req).catch(() => null); if (!body) return reply(400, { ok: false, error: 'bad request' });
    if (parts[0] === 'draft') {
      if (!env.ANTHROPIC_API_KEY) return reply(400, { ok: false, error: 'The Claude API key is not set on the server yet' });
      if (limited('draft:' + uid, 20)) return reply(429, { ok: false, error: 'Too many redrafts in a minute' });
      queueDraft(id, String(body.instruction || '').slice(0, 2000));
      return reply(200, { ok: true, status: 'drafting' });
    }
    if (parts[0] === 'send') {
      if (m.sent.length && !body.again) return reply(409, { ok: false, error: 'already_sent', sent: m.sent.at(-1) });
      if (limited('send:' + uid, 10)) return reply(429, { ok: false, error: 'Too many sends in a minute' });
      try { const out = await send(m, body, uid); return reply(200, { ok: true, msg: listItem(out) }); }
      catch (e) { return reply(400, { ok: false, error: e.message }); }
    }
    if (parts[0] === 'archive') {
      m.archived = body.undo ? false : true; m.events.push({ at: now(), what: body.undo ? 'unarchived' : 'archived' }); save(m);
      return reply(200, { ok: true });
    }
  }
  return reply(404, { ok: false, error: 'not_found' });
}

// ---------- SMTP ----------
function tlsOptions() {
  const dir = env.INBOX_TLS_DIR; if (!dir) return {};
  try { return { key: fs.readFileSync(path.join(dir, 'hub.ipfxcapital.com.key')), cert: fs.readFileSync(path.join(dir, 'hub.ipfxcapital.com.crt')) }; }
  catch (e) { log('no TLS certificate', e.message); return {}; }
}
function startSmtp() {
  const tls = tlsOptions();
  const smtp = new SMTPServer({
    name: 'hub.ipfxcapital.com', banner: 'IPFX inbox', size: MAX_MSG, authOptional: true, disabledCommands: ['AUTH'],
    hideSTARTTLS: !tls.key, ...tls, maxClients: 20, socketTimeout: 60_000, closeTimeout: 10_000,
    onRcptTo(addr, session, cb) {
      const a = String(addr.address || '').toLowerCase();
      if (!a.endsWith('@' + INBOX_DOMAIN)) return cb(Object.assign(new Error('relay denied'), { responseCode: 550 }));
      if (session.envelope.rcptTo.length >= 20) return cb(Object.assign(new Error('too many recipients'), { responseCode: 452 }));
      cb();
    },
    onData(stream, session, cb) {
      const chunks = []; let size = 0;
      stream.on('data', (c) => { size += c.length; if (size <= MAX_MSG) chunks.push(c); });
      stream.on('end', () => {
        if (stream.sizeExceeded) return cb(Object.assign(new Error('message too large'), { responseCode: 552 }));
        store(Buffer.concat(chunks), session.envelope.rcptTo.map((r) => String(r.address).toLowerCase()), session.remoteAddress)
          .then(() => cb()).catch((e) => { log('store failed', e.message); cb(Object.assign(new Error('try again later'), { responseCode: 451 })); });
      });
    },
  });
  smtp.on('error', (e) => log('smtp', e.message));
  smtp.listen(Number(env.INBOX_SMTP_PORT || 25), '0.0.0.0', () => log('smtp listening', env.INBOX_SMTP_PORT || 25, tls.key ? 'with TLS' : 'without TLS'));
  // Let's Encrypt renews the certificate every ~60 days: pick the new one up daily.
  if (tls.key) setInterval(() => { const t = tlsOptions(); if (t.key) smtp.updateSecureContext?.(t); }, 24 * 3600_000).unref();
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'serve') {
    startSmtp();
    createServer((req, res) => handle(req, res).catch((e) => { log('http', e.message); if (!res.headersSent) { res.writeHead(500); res.end('{"ok":false}'); } }))
      .listen(Number(env.INBOX_HTTP_PORT || 8083), '127.0.0.1', () => log('http listening', env.INBOX_HTTP_PORT || 8083));
    // Anything left half-drafted by a restart gets drafted again.
    for (const m of msgs.values()) if (m.status === 'drafting') queueDraft(m.id);
    return;
  }
  if (cmd === 'draft' && validId(arg)) { queueDraft(arg); await new Promise((r) => { const t = setInterval(() => { if (!drafting && !queue.length) { clearInterval(t); r(); } }, 500); }); return console.log(JSON.stringify(msgs.get(arg).draft, null, 2)); }
  if (cmd === 'store-file' && arg) { const m = await store(fs.readFileSync(arg), ['enquiries@' + INBOX_DOMAIN], 'local'); return console.log(m.id); }
  console.error('usage: inbox.mjs serve | draft <id> | store-file <file.eml>'); process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
