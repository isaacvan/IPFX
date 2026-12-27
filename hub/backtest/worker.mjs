// The backtest service on the hub. Every few minutes it collects new requests from the website's form, turns each into
// rules, tests them, and holds the report for the owner. The owner approves it in the team app or team workspace; if they
// do nothing for 24 hours it is sent. Requests made before this service started, and anything unusual, wait for a person.
//   node worker.mjs serve              run the service
//   node worker.mjs add request.json   queue one request by hand (testing)
import { createServer } from 'node:http';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { sendEmail, pickProvider } from '../../supabase/functions/_shared/mail-provider.mjs';
import { reportEmail, cannotTestEmail } from './report.mjs';
import { specHash } from './evaluate.mjs';

export const AUTO_SEND_MS = 24 * 3600_000;
const DAILY = { translations: 30, sends: 100 };
const POLL_MS = 5 * 60_000;
const ORIGINS = ['https://ipfxcapital.com', 'https://www.ipfxcapital.com'];
const FROM = 'IPFX Capital <enquiries@ipfxcapital.com>', REPLY_TO = 'enquiries@ipfxcapital.com';

const LINK = /(?:https?:\/\/|www\.)\S+|\b[\w.+-]+@[\w-]+\.\w+|\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|io|co|uk|info|xyz|ru|app|link|me|top|site|online|biz|ly)\b(?:\/\S*)?/gi;
// Words from the form (and from reading it) go into an email from our address, so links and addresses are taken out.
export function clean(value, max, flags) {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
  const out = s.replace(LINK, '[link removed]');
  if (out !== s && flags) flags.push('The request contains a link or email address');
  return out;
}
export function cleanRow(row) {
  const flags = [];
  return {
    flags,
    job: { first_name: clean(row.first_name, 40, flags) || 'there', strategy_name: clean(row.strategy_name, 60, flags) || 'your strategy' },
  };
}
export function cleanSpec(spec, flags) {
  for (const k of ['summary', 'reason']) spec[k] = clean(spec[k], 600, flags);
  for (const k of ['assumptions', 'omitted', 'unavailable_instruments']) spec[k] = (spec[k] ?? []).slice(0, 15).map((v) => clean(v, 300, flags));
  return spec;
}

// ---------------------------------------------------------------- the queue: one JSON file per request
export class Queue {
  constructor({ dir, now = () => Date.now(), send, translate, run, rpc = null, notify = async () => {}, canTranslate = () => true, log = () => {} }) {
    Object.assign(this, { dir, now, send, translate, run, rpc, notify, canTranslate, log });
    fs.mkdirSync(join(dir, 'jobs'), { recursive: true, mode: 0o700 });
    const file = join(dir, 'state.json');
    this.state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { launched: this.now(), day: '', translations: 0, sends: 0, trials: [] };
    this.jobs = new Map();
    for (const f of fs.readdirSync(join(dir, 'jobs'))) if (f.endsWith('.json')) { const j = JSON.parse(fs.readFileSync(join(dir, 'jobs', f), 'utf8')); this.jobs.set(j.id, j); }
    for (const j of this.jobs.values()) if (j.status === 'running' || j.status === 'sending') { j.status = j.status === 'sending' ? 'failed' : 'queued'; if (j.status === 'failed') j.error = 'The server restarted while sending. Check before sending again.'; this.save(j); }
    this.saveState();
  }
  write(path, value) { fs.writeFileSync(path + '.tmp', JSON.stringify(value), { mode: 0o600 }); fs.renameSync(path + '.tmp', path); }
  save(job) { this.jobs.set(job.id, job); this.write(join(this.dir, 'jobs', job.id + '.json'), job); }
  saveState() { this.write(join(this.dir, 'state.json'), this.state); }
  today(kind) {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.state.day !== day) Object.assign(this.state, { day, translations: 0, sends: 0 });
    return this.state[kind] < DAILY[kind];
  }
  count(kind) { this.state[kind]++; this.saveState(); }

  add(row) {
    const id = /^[0-9a-f-]{36}$/i.test(row.id ?? '') ? row.id : randomUUID();
    if (this.jobs.has(id)) return this.jobs.get(id);
    const submitted = Date.parse(row.submitted_at) || this.now();
    const job = { id, row, status: 'queued', createdAt: this.now(), submittedAt: submitted, old: submitted < this.state.launched, events: [] };
    this.save(job);
    return job;
  }

  async collect() {
    if (!this.rpc) return 0;
    const rows = await this.rpc('backtest_hub_pending', {});
    for (const row of rows ?? []) { this.add(row); await this.rpc('backtest_hub_mark', { p_id: row.id, p_status: 'in_progress' }); }
    return rows?.length ?? 0;
  }

  // Translate, test and write the email for the next queued request. Never sends.
  async work() {
    // with no Claude key a new request cannot be read yet: it stays queued, the owner is told once, and it runs when the key is added
    const queued = [...this.jobs.values()].filter((j) => j.status === 'queued').sort((a, b) => a.submittedAt - b.submittedAt);
    const readable = this.canTranslate(), job = queued.find((j) => j.spec || readable);
    if (!job) {
      const unseen = queued.filter((j) => !j.toldNoKey);
      if (unseen.length) {
        for (const j of unseen) { j.toldNoKey = true; this.save(j); }
        await this.notify({ title: 'Backtests are waiting', body: 'Add the Claude API key in the team app (More, then Inbox server) and they will be tested.' }).catch((e) => this.log('notify failed', e.message));
      }
      return false;
    }
    job.status = 'running'; delete job.error; this.save(job);
    try {
      const { job: words, flags } = cleanRow(job.row);
      if (!job.spec) {
        if (!this.today('translations')) { job.status = 'queued'; this.save(job); return false; }
        const t = await this.translate(job.row);
        this.count('translations');
        job.spec = t.spec; job.costUsd = t.costUsd;
      }
      cleanSpec(job.spec, flags);
      let mail;
      if (job.spec.status === 'cannot_test') {
        job.kind = 'cannot_test';
        mail = cannotTestEmail(words, job.spec.reason);
      } else {
        const who = createHash('sha256').update(String(job.row.email).trim().toLowerCase()).digest('hex').slice(0, 16), hash = specHash(job.spec);
        const trials = this.state.trials.filter((t) => t.who === who && t.hash !== hash).map((t) => t.sharpe);
        const { result, note } = await this.run(job.spec, trials);
        if (!this.state.trials.some((t) => t.who === who && t.hash === hash)) { this.state.trials.push({ who, hash, sharpe: result.sharpeDaily }); this.saveState(); }
        job.kind = 'report'; job.result = result; job.note = note;
        mail = reportEmail(words, job.spec, result, note);
      }
      job.email = mail; job.words = words;
      job.status = 'ready'; job.readyAt = this.now();
      job.holdReason = flags[0] ?? (job.old ? 'Asked before this service started: check it is still wanted' : null);
      job.autoSendAt = job.holdReason ? null : job.readyAt + AUTO_SEND_MS;
      job.events.push({ at: this.now(), what: 'ready' });
      this.save(job);
      await this.notify({
        title: 'Backtest ready to approve', body: `${words.strategy_name} (${words.first_name}): ${job.kind === 'report' ? job.result.verdict.title : 'needs more detail'}. ` +
          (job.autoSendAt ? 'Sends itself in 24 hours.' : 'Waiting for you.'),
      }).catch((e) => this.log('notify failed', e.message));
    } catch (e) {
      job.status = 'failed'; job.error = String(e.message || e).slice(0, 300); this.save(job);
      this.log('job failed', job.id, job.error);
      await this.notify({ title: 'A backtest needs attention', body: job.error.slice(0, 140) }).catch(() => {});
    }
    return true;
  }

  async deliver(job, by) {
    if (job.status !== 'ready') throw new Error(job.status === 'sent' ? 'Already sent' : 'Not ready to send');
    if (!this.today('sends')) throw new Error("Today's send limit is used up");
    job.status = 'sending'; this.save(job);
    const to = String(job.row.email).trim().toLowerCase();
    try {
      const r = await this.send({ to, ...job.email, id: job.id });
      if (!r.ok) throw new Error(r.error || 'The email was not accepted');
    } catch (e) {
      job.status = 'ready'; job.autoSendAt = null; job.holdReason = 'Sending failed: ' + String(e.message).slice(0, 160); this.save(job);
      throw e;
    }
    this.count('sends');
    job.status = 'sent'; job.sentAt = this.now(); job.sentBy = by; job.autoSendAt = null; job.events.push({ at: this.now(), what: 'sent by ' + by }); this.save(job);
    await this.mark(job, 'done');
  }
  async mark(job, status) { if (this.rpc) await this.rpc('backtest_hub_mark', { p_id: job.id, p_status: status }).catch((e) => this.log('mark failed', e.message)); }

  async sendDue() {
    for (const job of this.jobs.values()) {
      if (job.status !== 'ready' || !job.autoSendAt || job.autoSendAt > this.now()) continue;
      try { await this.deliver(job, 'auto'); } catch (e) { this.log('auto send failed', job.id, e.message); }
    }
  }

  // What the owner can do with a request.
  async act(id, action, body = {}, by = 'owner') {
    const job = this.jobs.get(id);
    if (!job) throw new Error('No such request');
    if (action === 'send') {
      if (typeof body.note === 'string' && job.kind === 'report' && job.status === 'ready' && body.note.trim() && body.note.trim() !== job.note.note) {
        job.note.note = body.note.trim().slice(0, 1200);
        job.email = reportEmail(job.words, job.spec, job.result, job.note);
      }
      await this.deliver(job, by);
    } else if (action === 'hold') {
      if (job.status !== 'ready') throw new Error('Nothing to hold');
      job.autoSendAt = null; job.holdReason = 'Held by you'; this.save(job);
    } else if (action === 'discard') {
      if (job.status === 'sent' || job.status === 'sending' || job.status === 'running') throw new Error('Too late to discard');
      job.status = 'discarded'; job.autoSendAt = null; this.save(job); await this.mark(job, 'rejected');
    } else if (action === 'retry') {
      if (job.status !== 'failed' && job.status !== 'ready') throw new Error('Cannot run this again');
      Object.assign(job, { status: 'queued', autoSendAt: null }); delete job.spec; delete job.email; this.save(job);
    } else throw new Error('Unknown action');
    return job;
  }

  item(j) {
    return {
      id: j.id, status: j.status, kind: j.kind ?? null, name: `${j.row.first_name ?? ''} ${j.row.last_name ?? ''}`.trim(), email: j.row.email, strategy: j.row.strategy_name,
      submittedAt: j.submittedAt, readyAt: j.readyAt ?? null, sentAt: j.sentAt ?? null, sentBy: j.sentBy ?? null, autoSendAt: j.autoSendAt ?? null,
      holdReason: j.holdReason ?? null, error: j.error ?? null, verdict: j.result?.verdict?.title ?? (j.kind === 'cannot_test' ? 'Needs more detail' : null),
      trades: j.result?.headline?.trades ?? null, costUsd: j.costUsd ?? null,
    };
  }
  list(box) {
    const done = (j) => j.status === 'sent' || j.status === 'discarded';
    return [...this.jobs.values()].filter((j) => (box === 'done') === done(j)).sort((a, b) => b.submittedAt - a.submittedAt).slice(0, 200).map((j) => this.item(j));
  }
  detail(id) {
    const j = this.jobs.get(id);
    return j && { ...this.item(j), request: { instruments: j.row.instruments, timeframe: j.row.timeframe, format: j.row.language, description: j.row.description },
      summary: j.spec?.summary ?? null, assumptions: j.spec?.assumptions ?? [], omitted: j.spec?.omitted ?? [], note: j.note?.note ?? null,
      subject: j.email?.subject ?? null, html: j.email?.html ?? null };
  }
}

// ---------------------------------------------------------------- the service
async function main() {
  const env = process.env, cmd = process.argv[2];
  const STATE = env.BACKTEST_STATE || '/var/lib/ipfx-backtest/state', DATA = env.BACKTEST_DATA || '/var/lib/ipfx-backtest';
  const SB_URL = env.SUPABASE_URL, SB_ANON = env.SUPABASE_ANON_KEY, HUB_SECRET = env.HUB_SECRET;
  const log = (...a) => console.log(new Date().toISOString(), ...a);

  const apiKey = () => {
    if (env.ANTHROPIC_API_KEY) return env.ANTHROPIC_API_KEY;
    // the key the owner adds in the team app for the inbox serves here too
    try { const k = fs.readFileSync(env.CLAUDE_KEY_FILE || '/var/lib/ipfx-inbox/claude-key', 'utf8').trim(); return /^sk-ant-/.test(k) ? k : null; } catch { return null; }
  };
  const queue = new Queue({
    dir: STATE, log, canTranslate: () => !!apiKey(),
    translate: async (row) => {
      const key = apiKey();
      if (!key) throw new Error('Add the Claude API key in the team app (More, then Inbox server), then tap Run again.');
      const [{ default: Anthropic }, { translate }] = await Promise.all([import('@anthropic-ai/sdk'), import('./translate.mjs')]);
      return translate(row, { client: new Anthropic({ apiKey: key }) });
    },
    run: (spec, trials) => new Promise((resolve, reject) => {
      const w = new Worker(new URL('./run-job.mjs', import.meta.url), { workerData: { spec, trials, dataDir: DATA }, resourceLimits: { maxOldGenerationSizeMb: 3000 } });
      w.once('message', (m) => (m.ok ? resolve(m) : reject(new Error(m.error))));
      w.once('error', reject);
      w.once('exit', (code) => { if (code) reject(new Error('The test ran out of memory or stopped (' + code + ')')); });
    }),
    send: (m) => {
      if (pickProvider(env) !== 'ses') throw new Error('Amazon SES keys are not set on this server');
      return sendEmail({ from: FROM, replyTo: REPLY_TO, to: m.to, subject: m.subject, html: m.html, text: m.text, idempotencyKey: 'backtest-' + m.id, tags: { template: 'backtest_report' } },
        { ...env, SES_CONFIGURATION_SET: '' });
    },
    rpc: SB_URL && HUB_SECRET ? async (name, args) => {
      const r = await fetch(`${SB_URL}/rest/v1/rpc/${name}`, {
        method: 'POST', headers: { apikey: SB_ANON, Authorization: `Bearer ${SB_ANON}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_secret: HUB_SECRET, ...args }), signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(`${name} ${r.status}`);
      const t = await r.text();
      return t ? JSON.parse(t) : null;
    } : null,
    notify: async ({ title, body }) => {
      if (!HUB_SECRET) return;
      await fetch('http://127.0.0.1:8080/internal/push', { method: 'POST', headers: { Authorization: 'Bearer ' + HUB_SECRET, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, body, url: '/team-app/#backtests', tag: 'backtest' }), signal: AbortSignal.timeout(8000) });
    },
  });

  if (cmd === 'add') { const job = queue.add(JSON.parse(fs.readFileSync(process.argv[3], 'utf8'))); console.log('queued', job.id); return; }
  if (cmd !== 'serve') { console.error('usage: node worker.mjs serve | add request.json'); process.exit(1); }

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await queue.collect().catch((e) => log('collect failed', e.message));
      await queue.sendDue();
      while (await queue.work()) await queue.sendDue();
    } catch (e) { log('tick failed', e.message); } finally { busy = false; }
  };

  // team sign-in, the same rules as the inbox: signed in with the two-step code, and on the list
  const authCache = new Map(), hits = new Map();
  async function verify(token) {
    if (token.length < 20 || token.length > 4096) return null;
    const key = createHash('sha256').update(token).digest('hex'), hit = authCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.uid;
    let exp = Date.now() + 300_000;
    try { const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); if (p.exp) exp = Math.min(exp, p.exp * 1000); } catch { return null; }
    if (exp <= Date.now()) return null;
    const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_ANON, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) }).catch(() => null);
    const u = r?.ok ? await r.json().catch(() => null) : null;
    if (!u?.id) return null;
    authCache.set(key, { uid: u.id, exp });
    if (authCache.size > 1000) authCache.clear();
    return u.id;
  }
  createServer(async (req, res) => {
    const origin = req.headers.origin;
    const cors = ORIGINS.includes(origin) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } : {};
    const reply = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors }); res.end(JSON.stringify(body)); };
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      const url = new URL(req.url, 'http://x'), [what, id] = url.pathname.replace(/^\/backtests\/?/, '').split('/');
      if (what === 'health') return reply(200, { ok: true, jobs: queue.jobs.size, waiting: queue.list('open').filter((j) => j.status === 'ready').length, claude: !!apiKey(), ses: pickProvider(env) === 'ses' });
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), who = token.slice(-24) || 'none', now = Date.now();
      const h = hits.get(who);
      if (!h || now - h.at > 60_000) { hits.set(who, { at: now, n: 1 }); if (hits.size > 2000) hits.clear(); } else if (++h.n > 120) return reply(429, { ok: false, error: 'busy' });
      let aal = null; try { aal = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).aal; } catch { /* not a token */ }
      const uid = await verify(token);
      if (!uid) return reply(401, { ok: false, error: 'sign_in' });
      if (aal !== 'aal2') return reply(403, { ok: false, error: 'two_step' });
      const allow = String(env.BACKTEST_ALLOW || env.INBOX_ALLOW || '').split(/[\s,]+/).filter(Boolean);
      if (!allow.some((a) => a.length === uid.length && timingSafeEqual(Buffer.from(a), Buffer.from(uid)))) return reply(403, { ok: false, error: 'not_open' });

      if (req.method === 'GET' && what === 'list') return reply(200, { ok: true, items: queue.list(url.searchParams.get('box')), claude: !!apiKey() });
      if (req.method === 'GET' && what === 'job') { const d = queue.detail(id); return d ? reply(200, { ok: true, job: d }) : reply(404, { ok: false, error: 'not_found' }); }
      if (req.method === 'POST' && ['send', 'hold', 'discard', 'retry'].includes(what)) {
        let size = 0; const chunks = [];
        for await (const c of req) { size += c.length; if (size > 16 * 1024) return reply(413, { ok: false }); chunks.push(c); }
        let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { return reply(400, { ok: false, error: 'bad_body' }); }
        try { const job = await queue.act(id, what, body, uid); if (what === 'retry') setImmediate(tick); return reply(200, { ok: true, job: queue.item(job) }); }
        catch (e) { return reply(409, { ok: false, error: e.message }); }
      }
      return reply(404, { ok: false, error: 'not_found' });
    } catch (e) { log('request failed', e.message); if (!res.headersSent) reply(500, { ok: false }); }
  }).listen(Number(env.BACKTEST_PORT || 8084), '127.0.0.1', () => log('backtest service on', env.BACKTEST_PORT || 8084));

  await tick();
  setInterval(tick, POLL_MS);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
