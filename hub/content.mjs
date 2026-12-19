// Video queue for TikTok (owner, 18 Dec 2026): "the tiktok vids codex is producing ... put into tiktok with caption, just
// waiting for the go ahead". Runs on the Oracle hub.
//
//   1. The owner's PC copies each new vertical video Codex renders, with its caption, into /var/lib/ipfx-content/incoming
//      (hub/deploy/content/content-sync.ps1, a scheduled task).
//   2. The hub picks it up, keeps it in /var/lib/ipfx-content/videos and sends a phone push. Nothing is posted.
//   3. On the team Videos page the owner reads the caption, edits it if needed, and taps Approve or Reject.
//   4. Approved videos are uploaded to the owner's TikTok drafts (Content Posting API, "upload to inbox", scope video.upload).
//      TikTok shows an inbox notification; the owner pastes the caption and posts it in the TikTok app. The API cannot post
//      anything by itself in this mode, and it never sends a video that was not approved on the page.
//   TikTok allows at most 5 drafts waiting to be posted in 24 hours, so approved videos wait their turn.
//
// The TikTok app keys (client key and secret) are put on the server by the owner (set-tiktok-app.ps1 -> /etc/ipfx-content.env);
// the owner connects their TikTok account once from the Videos page. Tokens live in the hub's own state folder (0600).
import fs from 'node:fs';
import { join, basename } from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TT_AUTH = 'https://www.tiktok.com/v2/auth/authorize/';
export const TT_TOKEN = 'https://open.tiktokapis.com/v2/oauth/token/';
export const TT_INIT = 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/';
export const TT_STATUS = 'https://open.tiktokapis.com/v2/post/publish/status/fetch/';
export const MAX_PENDING = 5;                       // TikTok: at most 5 unposted drafts per 24 hours
const SINGLE_CHUNK_MAX = 64 * 1024 * 1024, CHUNK = 10_000_000;
const KEEP_DAYS = 14;
const ID = /^[a-z0-9]{12}$/;

// "01. Title\nCaption line(s)\n\n02. ..." (Codex's POSTING-CAPTIONS.txt) -> Map(1 -> {title, caption})
export function parseCaptions(text) {
  const out = new Map();
  for (const block of String(text || '').replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const m = lines[0]?.match(/^(\d{1,3})[.)]\s*(.+)$/);
    if (m && lines.length > 1) out.set(Number(m[1]), { title: m[2], caption: lines.slice(1).join('\n') });
  }
  return out;
}
// Chunks for the upload: one chunk up to 64 MB; above that 10 MB chunks, the last one taking the remainder.
export function chunkPlan(size) {
  if (size <= SINGLE_CHUNK_MAX) return { chunk: size, count: 1 };
  return { chunk: CHUNK, count: Math.floor(size / CHUNK) };
}
// Which film a file is: its name without the number and the format, e.g. 03-Know-The-Rules-vertical.mp4 -> know-the-rules.
// Codex re-renders the same film in later batches; only the newest finished version stays on the page.
export const slugOf = (file) => String(file || '').replace(/\.mp4$/i, '').replace(/^\d{1,3}-/, '')
  .replace(/-(vertical|portrait-upload|portrait-4k)$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
const OPEN_STATES = ['waiting', 'older', 'failed', 'approved'];
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, n);

export class ContentQueue {
  constructor({ dir = '/var/lib/ipfx-content', stateDir, envPath = '/etc/ipfx-content.env', secret, push = null, log = () => {}, now = () => Date.now(),
    fetchImpl = fetch, hubBase = 'https://hub.ipfxcapital.com', pageUrl = 'https://ipfxcapital.com/workspace/videos.html' }) {
    Object.assign(this, { dir, envPath, secret, pushImpl: push, log, now, fetch: fetchImpl, hubBase, pageUrl });
    this.statePath = stateDir ? join(stateDir, 'content.json') : null;
    this.tokenPath = stateDir ? join(stateDir, 'tiktok.json') : null;
    this.s = { items: [] }; this.tok = null; this.env = {}; this.states = new Map(); this.busy = false; this.lastError = null;
  }
  // ---------- files and state ----------
  load() {
    try { const s = JSON.parse(fs.readFileSync(this.statePath, 'utf8')); if (Array.isArray(s.items)) this.s = s; } catch { /* first start */ }
    for (const it of this.s.items) if (!it.slug) it.slug = slugOf(it.file);
    try { this.tok = JSON.parse(fs.readFileSync(this.tokenPath, 'utf8')); } catch { this.tok = null; }
  }
  save() {
    if (!this.statePath) return;
    try { fs.writeFileSync(this.statePath + '.tmp', JSON.stringify(this.s)); fs.renameSync(this.statePath + '.tmp', this.statePath); } catch (e) { this.log('content save failed', String(e)); }
  }
  saveToken() {
    if (!this.tokenPath) return;
    try { fs.writeFileSync(this.tokenPath + '.tmp', JSON.stringify(this.tok), { mode: 0o600 }); fs.renameSync(this.tokenPath + '.tmp', this.tokenPath); } catch (e) { this.log('tiktok token save failed', String(e)); }
  }
  readEnv() {
    const out = {};
    try {
      for (const line of fs.readFileSync(this.envPath, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
      }
    } catch { /* not set up yet */ }
    this.env = out;
  }
  get appReady() { return !!(this.env.TIKTOK_CLIENT_KEY && this.env.TIKTOK_CLIENT_SECRET); }
  get redirectUri() { return this.hubBase + '/tiktok/callback'; }
  videoPath(id) { return join(this.dir, 'videos', id + '.mp4'); }
  item(id) { return this.s.items.find((x) => x.id === id); }
  push(title, body, priority = 'default', tags = 'clapper') { if (this.pushImpl) Promise.resolve(this.pushImpl(title, body, priority, tags)).catch(() => {}); }

  // New videos from the PC: a .json (title, caption, source file) next to its .mp4. The .json is written last.
  // Status notes the PC writes while Codex works: dir/adapt-status/<req>.json {req, state: working|done|failed, note}
  scanAdapt() {
    const d = join(this.dir, 'adapt-status'); let names = [];
    try { names = fs.readdirSync(d).filter((x) => /^[a-f0-9]{12}\.json$/.test(x)); } catch { return 0; }
    let n = 0;
    for (const f of names) {
      let m = null; try { m = JSON.parse(fs.readFileSync(join(d, f), 'utf8')); } catch { /* half written: next time */ continue; }
      try { fs.unlinkSync(join(d, f)); } catch { /* ignore */ }
      const req = f.slice(0, 12), it = this.s.items.find((x) => x.adapt?.req === req); if (!it) continue;
      const state = ['working', 'done', 'failed'].includes(m?.state) ? m.state : null; if (!state || it.adapt.state === 'arrived') continue;
      Object.assign(it.adapt, { state, note: clean(m.note, 300), stateAt: this.now() }); n++;
      if (state === 'failed') { this.push('Codex could not adapt a video', `${it.title}\n${clean(m.note, 200) || 'No reason given'}\nThe original is still on the page: ${this.pageUrl}`); try { fs.unlinkSync(join(this.dir, 'adapt', req + '.json')); } catch { /* ignore */ } }
    }
    if (n) this.save();
    return n;
  }
  scanIncoming() {
    const inc = join(this.dir, 'incoming'); let names = [];
    try { names = fs.readdirSync(inc); } catch { return 0; }
    const added = [];
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      const base = n.slice(0, -5), mp4 = join(inc, base + '.mp4'), meta = join(inc, n);
      let st; try { st = fs.statSync(mp4); } catch { continue; }
      if (this.now() - st.mtimeMs < 15_000) continue;                         // still being copied
      let m = {}; try { m = JSON.parse(fs.readFileSync(meta, 'utf8')); } catch { m = {}; }
      const key = clean(m.key || base, 200);
      if (this.s.items.some((x) => x.key === key)) { try { fs.unlinkSync(mp4); fs.unlinkSync(meta); } catch { /* ignore */ } continue; }
      const id = randomBytes(6).toString('hex');
      try { fs.mkdirSync(join(this.dir, 'videos'), { recursive: true }); fs.renameSync(mp4, this.videoPath(id)); fs.unlinkSync(meta); } catch (e) { this.log('content move failed', String(e)); continue; }
      const file = clean(m.file || basename(mp4), 200), done = Date.parse(m.completedAt || ''), adaptOf = /^[a-f0-9]{12}$/.test(m.adaptOf || '') ? m.adaptOf : null;
      const it = { id, key, title: clean(m.title || base, 160), caption: clean(m.caption, 2200), batch: clean(m.batch, 120), file,
        slug: clean(m.slug, 80).toLowerCase().replace(/[^a-z0-9-]/g, '') || slugOf(file), completedAt: Number.isFinite(done) ? done : this.now(),
        size: st.size, addedAt: this.now(), status: 'waiting', ...(adaptOf ? { adaptOf } : {}) };
      this.s.items.push(it); added.push(it);
      // an adaptation takes the place of the video it was made from, whatever Codex named the file
      const orig = adaptOf && this.s.items.find((x) => x.adapt?.req === adaptOf);
      if (orig) {
        Object.assign(orig.adapt, { state: 'arrived', newId: id, stateAt: this.now() });
        if (OPEN_STATES.includes(orig.status)) Object.assign(orig, { status: 'replaced', replacedBy: id, decidedAt: this.now() });
        it.slug = orig.slug || it.slug; it.adaptText = orig.adapt.text;
        try { fs.unlinkSync(join(this.dir, 'adapt', adaptOf + '.json')); } catch { /* ignore */ }
      }
      this.log('content new', id, it.title);
    }
    if (!added.length) return 0;
    const replaced = this.reconcile();
    this.save();
    const fresh = added.filter((x) => x.status !== 'replaced');
    if (!fresh.length) return added.length;
    const adapted = fresh.filter((x) => x.adaptOf);
    if (adapted.length === fresh.length) {
      this.push(adapted.length === 1 ? 'Adapted video ready' : `${adapted.length} adapted videos ready`, adapted.map((x) => '- ' + x.title).join('\n') + `\nIt has taken the original's place: ${this.pageUrl}`);
      return added.length;
    }
    // one push per pick-up, however many arrived together
    const upd = fresh.filter((x) => replaced.some((r) => r.replacedBy === x.id)).length;
    const note = upd ? (upd === fresh.length ? ' (new versions of videos already on the page)' : (upd === 1 ? ' (1 replaces an earlier version)' : ` (${upd} replace earlier versions)`)) : '';
    if (fresh.length === 1) this.push(upd ? 'Updated video to post' : 'New video to post', `${fresh[0].title}${note}\nOpen to post or reject: ${this.pageUrl}`);
    else this.push(`${fresh.length} ${upd === fresh.length ? 'updated' : 'new'} videos to post`, fresh.slice(0, 5).map((x) => '- ' + x.title).join('\n') + (fresh.length > 5 ? `\n…and ${fresh.length - 5} more` : '') + note + `\nOpen to post or reject: ${this.pageUrl}`);
    return added.length;
  }
  // ---------- the page ----------
  sign(id, exp) { return createHmac('sha256', this.secret).update(`video:${id}:${exp}`).digest('base64url'); }
  videoOk(id, exp, sig) {
    if (!ID.test(String(id)) || !(Number(exp) > this.now())) return false;
    const a = Buffer.from(String(sig || '')), b = Buffer.from(this.sign(id, Number(exp)));
    return a.length === b.length && timingSafeEqual(a, b);
  }
  pendingDrafts() { const since = this.now() - 86_400_000; return this.s.items.filter((x) => x.sentAt > since && (x.status === 'in_drafts' || x.status === 'sending')).length; }
  list() {
    const exp = this.now() + 6 * 3600_000;
    return {
      tiktok: { appReady: this.appReady, connected: !!this.tok?.refresh_token, openId: this.tok?.open_id ? String(this.tok.open_id).slice(0, 6) + '…' : null,
        refreshUntil: this.tok?.refresh_until ? new Date(this.tok.refresh_until).toISOString() : null, pendingDrafts: this.pendingDrafts(), maxPending: MAX_PENDING, lastError: this.lastError },
      items: [...this.s.items].sort((a, b) => b.addedAt - a.addedAt).map((x) => ({ ...x, addedAt: new Date(x.addedAt).toISOString(),
        sentAt: x.sentAt ? new Date(x.sentAt).toISOString() : null, postedAt: x.postedAt ? new Date(x.postedAt).toISOString() : null, decidedAt: x.decidedAt ? new Date(x.decidedAt).toISOString() : null,
        video: x.gone ? null : `${this.hubBase}/content/video/${x.id}.mp4?e=${exp}&s=${this.sign(x.id, exp)}` })),
    };
  }
  // Keep only the newest finished version of each film open. Older versions still waiting become 'replaced' (their edited
  // caption carries over if the new one is untouched); anything posted, sent to drafts or rejected is left as it is.
  reconcile() {
    const rank = (x) => [x.completedAt || 0, x.addedAt || 0], newer = (a, b) => { const [p, q] = [rank(a), rank(b)]; return p[0] - q[0] || p[1] - q[1]; };
    const groups = new Map(), out = [];
    for (const it of this.s.items) if (it.slug && it.status !== 'replaced') { if (!groups.has(it.slug)) groups.set(it.slug, []); groups.get(it.slug).push(it); }
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const top = list.reduce((a, b) => (newer(b, a) > 0 ? b : a));
      for (const it of list) if (it !== top && OPEN_STATES.includes(it.status) && newer(it, top) < 0) {
        Object.assign(it, { status: 'replaced', replacedBy: top.id, decidedAt: this.now() }); out.push(it);
        this.log('content replaced', it.id, it.batch, '->', top.batch);
      }
    }
    return out;
  }
  // approve | reject | caption | retry. Approve only queues; the sender uploads in turn.
  act(id, action, caption, who, text = null, postedAt = null) {
    const it = this.item(id); if (!it) return { ok: false, error: 'not_found' };
    if (caption != null) { if (!['waiting', 'approved', 'failed', 'older'].includes(it.status)) return { ok: false, error: 'already_sent' }; it.caption = clean(caption, 2200); }
    if (action === 'approve') { if (!['waiting', 'failed', 'rejected', 'older'].includes(it.status)) return { ok: false, error: 'not_waiting' }; Object.assign(it, { status: 'approved', decidedAt: this.now(), decidedBy: who, error: null }); }
    else if (action === 'reject') { if (!['waiting', 'approved', 'failed', 'older'].includes(it.status)) return { ok: false, error: 'already_sent' }; Object.assign(it, { status: 'rejected', decidedAt: this.now(), decidedBy: who }); }
    // adapt: the owner's change request goes to Codex on the PC (content-sync.ps1 reads dir/adapt over SSH); the adapted
    // render comes back through incoming with adaptOf = the request id and takes this video's place
    else if (action === 'adapt') {
      const want = clean(text, 2000).trim();
      if (want.length < 3) return { ok: false, error: 'say_what_to_change' };
      if (!OPEN_STATES.includes(it.status)) return { ok: false, error: 'not_open' };
      if (it.adapt && ['requested', 'working'].includes(it.adapt.state)) return { ok: false, error: 'already_adapting' };
      const req = randomBytes(6).toString('hex');
      const job = { req, itemId: it.id, key: it.key, batch: it.batch, file: it.file, title: it.title, caption: it.caption, slug: it.slug, text: want, at: new Date(this.now()).toISOString() };
      try { fs.mkdirSync(join(this.dir, 'adapt'), { recursive: true }); fs.writeFileSync(join(this.dir, 'adapt', req + '.json'), JSON.stringify(job), { mode: 0o640 }); }
      catch (e) { this.log('content adapt write failed', String(e)); return { ok: false, error: 'server_write_failed' }; }
      it.adapt = { req, text: want, at: this.now(), state: 'requested', by: who };
      this.save(); this.log('content adapt', id, req);
      return { ok: true, item: it };
    }
    // posted: the owner shared it from their phone and posted it in the TikTok app themselves
    else if (action === 'posted') { if (!['waiting', 'approved', 'failed', 'older', 'in_drafts'].includes(it.status)) return { ok: false, error: 'not_open' }; // postedAt (epoch ms): when it really went up on TikTok, if the owner says so; within the last 7 days, never in the future
      const at = Number.isFinite(postedAt) && postedAt <= this.now() && postedAt > this.now() - 7 * 86_400_000 ? Math.round(postedAt) : this.now();
      Object.assign(it, { status: 'posted', decidedAt: this.now(), postedAt: at, decidedBy: who, postedBy: 'phone', error: null }); }
    else if (action !== 'caption') return { ok: false, error: 'bad_action' };
    this.save(); this.log('content', action, id);
    if (action === 'approve') setTimeout(() => this.sendNext().catch(() => {}), 10);
    return { ok: true, item: it };
  }
  // ---------- TikTok sign-in ----------
  connectUrl(uid) {
    if (!this.appReady) return null;
    const state = randomBytes(18).toString('base64url');
    this.states.set(state, { uid, exp: this.now() + 10 * 60_000 });
    for (const [k, v] of this.states) if (v.exp < this.now()) this.states.delete(k);
    const q = new URLSearchParams({ client_key: this.env.TIKTOK_CLIENT_KEY, scope: 'user.info.basic,video.upload', response_type: 'code', redirect_uri: this.redirectUri, state });
    return TT_AUTH + '?' + q.toString();
  }
  async token(form) {
    const r = await this.fetch(TT_TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
      body: new URLSearchParams({ client_key: this.env.TIKTOK_CLIENT_KEY, client_secret: this.env.TIKTOK_CLIENT_SECRET, ...form }).toString(), signal: AbortSignal.timeout(15_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error('TikTok sign-in refused: ' + clean(j.error_description || j.error || r.status, 120));
    const t = this.now();
    this.tok = { access_token: j.access_token, refresh_token: j.refresh_token || this.tok?.refresh_token, open_id: j.open_id || this.tok?.open_id, scope: j.scope,
      access_until: t + (Number(j.expires_in) || 7200) * 1000, refresh_until: t + (Number(j.refresh_expires_in) || 180 * 86400) * 1000 };
    this.saveToken();
  }
  async callback(code, state) {
    const st = this.states.get(String(state || '')); this.states.delete(String(state || ''));
    if (!st || st.exp < this.now()) return { ok: false, error: 'This sign-in link has expired. Start again from the Videos page.' };
    if (!code) return { ok: false, error: 'TikTok did not give permission.' };
    try {
      await this.token({ code: String(code), grant_type: 'authorization_code', redirect_uri: this.redirectUri });
      if (!String(this.tok.scope || '').includes('video.upload')) return { ok: false, error: 'TikTok did not grant video uploads (video.upload). Check the app has the Content Posting API.' };
      this.lastError = null; this.push('TikTok connected', 'Approved videos will now go to your TikTok drafts.', 'low', 'white_check_mark');
      setTimeout(() => this.sendNext().catch(() => {}), 10);
      return { ok: true };
    } catch (e) { this.lastError = String(e.message || e); return { ok: false, error: this.lastError }; }
  }
  async access() {
    if (!this.tok?.refresh_token) throw new Error('TikTok is not connected');
    if (this.tok.access_until - this.now() > 5 * 60_000) return this.tok.access_token;
    if (this.tok.refresh_until && this.tok.refresh_until < this.now()) { this.tok = null; this.saveToken(); throw new Error('TikTok sign-in expired: connect again'); }
    await this.token({ grant_type: 'refresh_token', refresh_token: this.tok.refresh_token });
    return this.tok.access_token;
  }
  async api(url, body) {
    const r = await this.fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + await this.access(), 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || (j.error && j.error.code && j.error.code !== 'ok')) throw new Error(clean(j.error?.code || r.status, 60) + (j.error?.message ? ': ' + clean(j.error.message, 120) : ''));
    return j.data || {};
  }
  // ---------- sending ----------
  async sendNext() {
    if (this.busy || !this.appReady || !this.tok?.refresh_token) return null;
    const it = this.s.items.filter((x) => x.status === 'approved').sort((a, b) => a.decidedAt - b.decidedAt)[0];
    if (!it || this.pendingDrafts() >= MAX_PENDING) return null;
    this.busy = true;
    try {
      const size = fs.statSync(this.videoPath(it.id)).size, plan = chunkPlan(size);
      it.status = 'sending'; this.save();
      const d = await this.api(TT_INIT, { source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: plan.chunk, total_chunk_count: plan.count } });
      if (!d.upload_url || !d.publish_id) throw new Error('TikTok gave no upload address');
      const fd = fs.openSync(this.videoPath(it.id), 'r');
      try {
        for (let i = 0; i < plan.count; i++) {
          const start = i * plan.chunk, end = i === plan.count - 1 ? size - 1 : start + plan.chunk - 1, buf = Buffer.alloc(end - start + 1);
          fs.readSync(fd, buf, 0, buf.length, start);
          const r = await this.fetch(d.upload_url, { method: 'PUT', headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(buf.length), 'Content-Range': `bytes ${start}-${end}/${size}` },
            body: buf, signal: AbortSignal.timeout(120_000) });
          if (!(r.status === 201 || r.status === 206 || r.ok)) throw new Error('upload refused (' + r.status + ')');
        }
      } finally { fs.closeSync(fd); }
      Object.assign(it, { status: 'in_drafts', publishId: d.publish_id, sentAt: this.now(), error: null });
      this.lastError = null; this.save();
      this.push('Video in your TikTok drafts', `${it.title}\nOpen TikTok, tap the inbox notification, paste this caption and post:\n\n${it.caption}`, 'high', 'clapper');
      return it;
    } catch (e) {
      Object.assign(it, { status: 'failed', error: String(e.message || e).slice(0, 200) }); this.lastError = it.error; this.save();
      this.push('TikTok upload failed', `${it.title}: ${it.error}. Retry from the Videos page.`, 'default', 'warning');
      return it;
    } finally { this.busy = false; }
  }
  // Posted videos with their post time in epoch seconds (Results on the Videos page, hub/video-impact.mjs).
  postedList() {
    return this.s.items.filter((x) => x.status === 'posted').map((x) => ({ id: x.id, title: x.title, slug: x.slug, batch: x.batch,
      postedAt: Math.floor((x.postedAt || x.postedSeenAt || x.decidedAt || x.sentAt) / 1000) })).filter((x) => Number.isFinite(x.postedAt));
  }
  // Drafts the owner has since posted (or that failed at TikTok's end).
  async checkSent() {
    if (!this.tok?.refresh_token) return;
    for (const it of this.s.items.filter((x) => x.status === 'in_drafts' && x.publishId && this.now() - x.sentAt < 8 * 86_400_000)) {
      try {
        const d = await this.api(TT_STATUS, { publish_id: it.publishId });
        if (d.status === 'PUBLISH_COMPLETE') { Object.assign(it, { status: 'posted', postedSeenAt: this.now(), postIds: (d.publicaly_available_post_id || []).map(String) }); this.save(); }
        else if (d.status === 'FAILED') { Object.assign(it, { status: 'failed', error: 'TikTok: ' + clean(d.fail_reason, 80) }); this.save(); }
      } catch (e) { this.lastError = String(e.message || e).slice(0, 200); }
    }
  }
  // Rejected and posted videos are removed from the disk after two weeks (the list keeps the record).
  tidy() {
    const old = this.now() - KEEP_DAYS * 86_400_000; let n = 0;
    for (const it of this.s.items) if (!it.gone && ['rejected', 'posted', 'replaced'].includes(it.status) && (it.decidedAt || it.addedAt) < old) {
      try { fs.unlinkSync(this.videoPath(it.id)); } catch { /* already gone */ }
      it.gone = true; n++;
    }
    if (n) this.save();
  }
  start() {
    this.load(); this.readEnv();
    if (this.reconcile().length) this.save();
    for (const d of ['incoming', 'videos', 'adapt', 'adapt-status']) try { fs.mkdirSync(join(this.dir, d), { recursive: true }); } catch { /* checked at scan */ }
    setInterval(() => this.readEnv(), 60_000).unref();
    setInterval(() => { this.scanIncoming(); this.scanAdapt(); }, 30_000).unref();
    setInterval(() => this.sendNext().catch(() => {}), 5 * 60_000).unref();
    setInterval(() => this.checkSent().catch(() => {}), 15 * 60_000).unref();
    setInterval(() => this.tidy(), 6 * 3600_000).unref();
    setTimeout(() => this.scanIncoming(), 2_000).unref();
  }
  summary() {
    const c = (s) => this.s.items.filter((x) => x.status === s).length;
    return { replaced: c('replaced'), waiting: c('waiting'), approved: c('approved'), inDrafts: c('in_drafts'), posted: c('posted'), failed: c('failed'), tiktok: this.tok?.refresh_token ? 'connected' : this.appReady ? 'not connected' : 'no app keys' };
  }
}
