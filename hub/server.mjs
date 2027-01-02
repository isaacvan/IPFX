// IPFX hub (hub.ipfxcapital.com, free Oracle Cloud server). Streams live prices to IPFX Markets over one
// WebSocket per trader (instead of Supabase Realtime, billed per message per viewer) and runs the tick-by-tick
// position watcher (risk.mjs). Holds no service key: only the anon key and a dedicated hub secret.
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Risk } from './risk.mjs';
import { riskJournal } from './risk-journal.mjs';
import { TickStore, createCandles, rateLimiter } from './candles.mjs';
import { BarStore } from './bars.mjs';
import { fxcmRates, relayStats } from './fxcm-relay.mjs';
import { Copier } from './copier.mjs';
import { createEarnings } from './earnings.mjs';
import { News } from './news.mjs';
import { createFeedLog } from './feed-log.mjs';
import { impact as videoImpact } from './video-impact.mjs';
import { Visits } from './visits.mjs';
import { PriceFeed, INSTRUMENTS } from './price-feed.mjs';
import { FlipBook } from './flip-book.mjs';
import { FlipShadow } from './flip-shadow.mjs';
import { ContentQueue } from './content.mjs';
import { WebPush } from './webpush.mjs';
import { statSync, createReadStream, appendFile } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const env = process.env;
const PORT = Number(env.PORT || 8080);
const SB_URL = env.SUPABASE_URL, SB_ANON = env.SUPABASE_ANON_KEY, SECRET = env.HUB_SECRET || '';
const RISK_MODE = env.RISK_MODE === 'active' ? 'active' : 'shadow';
// The IBKR bridge (bridge/ibkr_copier.py) signs in with its own secret, so the bridge machine never holds the hub secret.
const COPIER_SECRET = env.COPIER_SECRET && env.COPIER_SECRET.length >= 32 ? env.COPIER_SECRET : '';
const LOADTEST_KEY = env.LOADTEST_KEY && env.LOADTEST_KEY.length >= 32 ? env.LOADTEST_KEY : '';
const MAX_CLIENTS = 20_000, MAX_PER_IP = Number(env.MAX_PER_IP || 30), MAX_SUBS = 60;
const SYMBOL_RE = /^[A-Z0-9:._-]{2,20}$/;
if (!SB_URL || !SB_ANON || SECRET.length < 32) { console.error('missing SUPABASE_URL / SUPABASE_ANON_KEY / HUB_SECRET'); process.exit(1); }

const log = (...a) => console.log(new Date().toISOString(), ...a);
const secretOk = (got) => {
  const a = Buffer.from(String(got ?? '')), b = Buffer.from(SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
};

async function rpc(name, args) {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: { apikey: SB_ANON, Authorization: `Bearer ${SB_ANON}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_secret: SECRET, ...args }), signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`${name} ${r.status} ${(await r.text()).slice(0, 120)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const earnings = createEarnings({ rpc, log: (...a) => log(...a) });
async function engine(body) {
  const r = await fetch(`${SB_URL}/functions/v1/trading-engine`, {
    method: 'POST', headers: { apikey: SB_ANON, Authorization: `Bearer ${SB_ANON}`, 'Content-Type': 'application/json', 'x-hub-secret': SECRET },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`engine ${r.status}`);
  return r.json();
}

// ---------- prices ----------
const quotes = new Map();                         // symbol -> {s,b,a,m,sp,d,pt,rt,at}
const subsBySymbol = new Map();                   // symbol -> Set<ws>
const risk = new Risk({ quotes, rpc, engine, mode: RISK_MODE, log,
  journal: RISK_MODE === 'active' ? riskJournal(env.RISK_JOURNAL_PATH || (process.platform === 'win32' ? join(tmpdir(),'ipfx-hub-'+process.pid,'risk-queue.json') : '/var/lib/ipfx-hub/risk-queue.json')) : null });
const counters = { ingests: 0, quotesIn: 0, framesOut: 0, dropsSlow: 0, authOk: 0, authFail: 0, rejectedQuotes: 0, candleRequests: 0, candleLimited: 0, acctPushes: 0 };
// Chart candles (Big Build step 1): the last 6 hours of price changes live here instead of the Supabase quote_ticks table.
const STATE_DIR = env.STATE_DIRECTORY || (process.platform === 'win32' ? join(tmpdir(), 'ipfx-hub-' + process.pid) : '/var/lib/ipfx-hub');
const ticks = new TickStore({ path: join(STATE_DIR, 'ticks.json'), log });
const restoredTicks = ticks.load();
const bars = new BarStore({ dir: join(STATE_DIR, 'bars'), log, allDay: (s) => INSTRUMENTS[s]?.[1] === 'crypto' });
const restoredBars = bars.load(), seededBars = bars.seedFromTicks(ticks);
// Frequent engine feed notes are kept here, not in the database (feed-log.mjs).
const feedLog = createFeedLog({ path: join(STATE_DIR, 'feed-notes.jsonl'), log });
const candles = createCandles({ store: ticks, bars, log });
const candleLimit = rateLimiter({ perMinute: Number(env.CANDLE_RATE_PER_MIN) || 120 });   // per IP; the env override is only for load tests
let lastIngestAt = 0;
// Copier v2: engine trade events -> shadow model / IBKR bridge (copier.mjs). News calendar for the +-2 minute blackout.
// The same calendar feeds the Infinity v3 Stage 2/3 news blackout in the database (news_hub_save).
const news = new News({ path: join(STATE_DIR, 'news.json'), log, save: (events) => rpc('news_hub_save', { p_events: events }) });
const copier = new Copier({ quotes, rpc, log, news, risk });
// Flipped book paper test (12 Dec 2026): the same trade events, flipped on paper (and on a TradeLocker demo account once a login is set).
// Phone notifications in the IPFX Team app (19 Dec 2026). Everything that goes to ntfy also goes here.
const webpush = new WebPush({ stateDir: STATE_DIR, log });
try { webpush.load(); } catch (e) { log('webpush load failed', String(e.message || e)); }
const content = new ContentQueue({ dir: env.CONTENT_DIR || '/var/lib/ipfx-content', stateDir: STATE_DIR, secret: SECRET, log,
  push: (title, body, priority, tags) => {
    webpush.send({ title, body, url: '/workspace/videos.html' }).catch(() => {});
    const topic = env.NTFY_TOPIC || flipBook.env.NTFY_TOPIC; if (!topic) return null;
    return fetch('https://ntfy.sh/' + topic, { method: 'POST', headers: { Title: title, Priority: priority, Tags: tags }, body, signal: AbortSignal.timeout(10_000) }); } });
const visits = new Visits({ stateDir: STATE_DIR });
setInterval(() => visits.save(), 60_000).unref();
const flipBook = new FlipBook({ quotes, rpc, risk, log, stateDir: STATE_DIR, envPath: env.FLIP_ENV_PATH || '/etc/ipfx-flip.env' });
// Shadow books (22 Dec 2026): rule variants tested forward on paper beside the live flip book, which stays the control.
const flipShadow = new FlipShadow({ quotes, control: flipBook, risk, log, stateDir: STATE_DIR });
const shadowOn = env.HUB_FLIP_BOOK !== 'off' && env.HUB_FLIP_SHADOW !== 'off';

function ingest(list) {
  const now = Date.now();
  counters.ingests++;
  const perClient = new Map();
  for (const x of list) {
    const previous = x && quotes.get(x.s);
    if (!x || !SYMBOL_RE.test(x.s) || !Number.isFinite(x.b) || !Number.isFinite(x.a) || x.b <= 0 || x.a < x.b ||
        !Number.isFinite(x.rt) || (previous && x.rt < previous.rt)) { counters.rejectedQuotes++; continue; }
    lastIngestAt = now;
    const q = { s: x.s, b: x.b, a: x.a, m: (x.b + x.a) / 2, sp: x.a - x.b, d: x.d, pt: x.pt, rt: x.rt, at: now, ft: x.ft ?? null, src: x.src ?? null };
    quotes.set(q.s, q); counters.quotesIn++;
    const oldNews = Number.isFinite(q.pt) && q.rt - q.pt > 600_000;            // a shut market's last price, read again after a restart
    if ((!previous || previous.m !== q.m) && !oldNews) { ticks.add(q.s, q.rt, q.m); bars.add(q.s, q.rt, q.m); }   // heartbeats re-confirm a price; only moves are ticks
    const frag = JSON.stringify({ s: q.s, b: q.b, a: q.a, m: q.m, sp: q.sp, d: q.d, pt: q.pt, rt: q.rt });
    for (const ws of subsBySymbol.get(q.s) ?? []) {
      if (!perClient.has(ws)) perClient.set(ws, []);
      perClient.get(ws).push(frag);
    }
    try { risk.onQuote(q); } catch (e) { log('risk error', String(e)); }
  }
  for (const [ws, frags] of perClient) {
    if (ws.readyState !== 1) continue;
    if (ws.bufferedAmount > 512 * 1024) { counters.dropsSlow++; continue; }   // never let one slow phone back up the hub
    ws.send(`{"t":"q","q":[${frags.join(',')}]}`); counters.framesOut++;
  }
}

// ---------- auth ----------
const authCache = new Map();                       // sha256(token) -> {uid, exp}
async function verify(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096) return null;
  if (LOADTEST_KEY && token.length === LOADTEST_KEY.length && timingSafeEqual(Buffer.from(token), Buffer.from(LOADTEST_KEY))) return 'loadtest';
  const key = createHash('sha256').update(token).digest('hex');
  const hit = authCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.uid;
  let exp = Date.now() + 300_000;
  try { const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); if (p.exp) exp = Math.min(exp, p.exp * 1000); } catch { return null; }
  if (exp <= Date.now()) return null;
  const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_ANON, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8_000) }).catch(() => null);
  if (!r || !r.ok) return null;
  const u = await r.json().catch(() => null);
  if (!u?.id) return null;
  authCache.set(key, { uid: u.id, exp });
  if (authCache.size > 50_000) for (const [k, v] of authCache) if (v.exp < Date.now()) authCache.delete(k);
  return u.id;
}

// ---------- HTTP ----------
const TEAM_ORIGINS = ['https://ipfxcapital.com', 'https://www.ipfxcapital.com'];
const flipViews = new Map();                       // token tail -> {n, at}; at most 30 requests a minute per sign-in
function flipViewLimit(key) {
  const now = Date.now(), v = flipViews.get(key);
  if (!v || now - v.at > 60_000) { flipViews.set(key, { n: 1, at: now }); if (flipViews.size > 5_000) flipViews.clear(); return true; }
  return ++v.n <= 30;
}
const stageCache = new Map();
let timelineCache = null;                         // {at, since, data} for /team/videos/impact                     // 'YYYY-MM' -> {at, data}
let sourceCache = null;                           // {at, data} for /team/sources
// Team pages served from here: CORS for the site, two-step sign-in, and only the user ids in FLIP_VIEW_ALLOW / TEAM_VIEW_ALLOW.
// Returns {reply} when allowed; otherwise it has already answered.
async function teamAccess(req, res, methods = ['GET']) {
  const origin = req.headers.origin;
  const cors = TEAM_ORIGINS.includes(origin) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': methods.join(', ') + ', OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } : {};
  const reply = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors }); res.end(JSON.stringify(body)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return null; }
  if (!methods.includes(req.method)) { reply(405, { ok: false }); return null; }
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!flipViewLimit(token.slice(-24) || 'none')) { reply(429, { ok: false, error: 'busy' }); return null; }
  let aal = null; try { aal = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).aal; } catch { /* not a token */ }
  const uid = await verify(token);
  if (!uid || uid === 'loadtest') { reply(401, { ok: false, error: 'sign_in' }); return null; }
  if (aal !== 'aal2') { reply(403, { ok: false, error: 'two_step' }); return null; }
  const allow = `${flipBook.env.FLIP_VIEW_ALLOW || ''} ${env.TEAM_VIEW_ALLOW || ''}`.split(/[\s,]+/).filter(Boolean);
  if (!allow.includes(uid)) { reply(403, { ok: false, error: 'not_open' }); return null; }
  return { reply, uid };
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}
const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return send(res, 200, { ok: true, copier: copier.summary(), clients: wss.clients.size, quotes: quotes.size, ticks: ticks.size(), ownBars: bars.size(), feedLog: feedLog.stats, priceFeed: priceFeed.summary(), flipBook: flipBook.summary(), content: content.summary(), webpush: webpush.summary(), ingestAgeMs: lastIngestAt ? Date.now() - lastIngestAt : null, risk: risk.summary(), admission: { accepted: counters.authOk, rejected: counters.authFail }, fxcmRelay: relayStats });
    }
    // Public chart history for IPFX Markets (same answer format as the chart-candles Edge Function, which stays as the fallback).
    if (req.method === 'GET' && req.url.startsWith('/candles?')) {
      const u = new URL(req.url, 'http://hub');
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      counters.candleRequests++;
      const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
      if (!candleLimit(ip)) { counters.candleLimited++; res.writeHead(429, { ...cors, 'Cache-Control': 'no-store' }); return res.end('{"ok":false,"error":"Too many chart requests, wait a moment."}'); }
      const out = await candles(u.searchParams.get('symbol'), u.searchParams.get('tf'));
      res.writeHead(out.status, { ...cors, 'Cache-Control': out.cache ? `public, max-age=${out.cache}` : 'no-store' });
      return res.end(JSON.stringify(out.body));
    }
    // FXCM relay for the engine while rates.fxcm.com serves an expired certificate (fxcm-relay.mjs). Secret only.
    // Public Payouts page: the latest winning Infinity trades, anonymous, from the copy held in memory (hub/earnings.mjs).
    if (req.method === 'GET' && req.url === '/earnings') {
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30' });
      return res.end(JSON.stringify(earnings.snapshot()));
    }
    if (req.method === 'GET' && req.url === '/fxcm-rates') {
      if (!secretOk(req.headers['x-hub-secret'])) return send(res, 401, { ok: false });
      try { const xml = await fxcmRates(); res.writeHead(200, { 'Content-Type': 'application/xml', 'Cache-Control': 'no-store' }); return res.end(xml); }
      catch (e) { return send(res, 502, { ok: false, error: String(e.message || e).slice(0, 120) }); }
    }
    // The price on screens right now, for the engine at the moment it fills an order (the database copy is up to 0.3 s behind).
    // Secret only: biquote's terms do not allow a public price API.
    if (req.method === 'GET' && req.url.startsWith('/quote?')) {
      if (!secretOk(req.headers['x-hub-secret'])) return send(res, 401, { ok: false });
      const q = quotes.get(String(new URL(req.url, 'http://hub').searchParams.get('s') || ''));
      if (!q || !priceFeed.live() || Date.now() - q.at > 1300 || !q.src) return send(res, 200, { ok: false });
      return send(res, 200, { ok: true, s: q.s, b: q.b, a: q.a, pt: q.pt, rt: q.rt, ft: q.ft, src: q.src });
    }
    // Copier v2: one trade event (or {e:[...]}) from the engine. Answered at once; the work happens in memory.
    if (req.method === 'POST' && req.url === '/copy') {
      if (!secretOk(req.headers['x-hub-secret'])) return send(res, 401, { ok: false });
      const body = JSON.parse(await readBody(req, 64 * 1024) || '{}');
      const list = Array.isArray(body.e) ? body.e.slice(0, 50) : [body];
      const r = list.map((ev) => copier.onIntent(ev));
      for (const ev of list) { flipBook.onIntent(ev); if (shadowOn) flipShadow.onIntent(ev); }
      if (list.some((ev) => ev.k === 'close' || ev.k === 'partial')) earnings.poke();
      return send(res, 200, { ok: true, r });
    }
    // Flipped book paper test: the full report (results, open trades, recent trades). Secret only.
    if (req.method === 'GET' && req.url === '/flip') {
      if (!secretOk(req.headers['x-hub-secret'])) return send(res, 401, { ok: false });
      return send(res, 200, { ok: true, ...flipBook.report(), shadow: shadowOn ? flipShadow.summary() : null });
    }
    // Video queue for TikTok (workspace/videos.html; hub/content.mjs). Listing and decisions need the team sign-in; the video
    // files are served with short-lived signed links (a <video> tag cannot send the sign-in).
    // IPFX Team app notifications: the app turns them on for this phone (team sign-in rules), and can send itself a test.
    if (req.url === '/team/push/key') {
      const a = await teamAccess(req, res); if (!a) return;
      return a.reply(200, { ok: true, publicKey: webpush.publicKey, devices: webpush.devices(a.uid).length });
    }
    if (req.url === '/team/push/subscribe' || req.url === '/team/push/unsubscribe' || req.url === '/team/push/test') {
      const a = await teamAccess(req, res, ['POST']); if (!a) return;
      let b = {}; try { b = JSON.parse(await readBody(req, 8 * 1024) || '{}'); } catch { return a.reply(400, { ok: false, error: 'bad_body' }); }
      if (req.url.endsWith('/subscribe')) { const r = webpush.subscribe(a.uid, b.subscription, b.label); return a.reply(r.ok ? 200 : 400, r); }
      if (req.url.endsWith('/unsubscribe')) return a.reply(200, webpush.unsubscribe(a.uid, String(b.endpoint || '')));
      const r = await webpush.send({ title: 'IPFX Team notifications are on', body: 'Passes, funded accounts, payouts, new videos, problems and the 07:00 summary will arrive here.', url: '/team-app/' }, { uid: a.uid });
      return a.reply(200, { ok: true, ...r });
    }
    // The watchdog's alerts (problems, business news, the 07:00 summary): on this machine only, with the hub secret.
    if (req.method === 'POST' && req.url === '/internal/push') {
      const local = !req.headers['x-forwarded-for'] && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      if (!local || !secretOk(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''))) return send(res, 403, { ok: false });
      let b = {}; try { b = JSON.parse(await readBody(req, 8 * 1024) || '{}'); } catch { return send(res, 400, { ok: false }); }
      const url = /^\/[A-Za-z0-9/_.#-]{0,80}$/.test(b.url || '') ? b.url : '/team-app/';
      const r = await webpush.send({ title: b.title, body: b.body, url, tag: typeof b.tag === 'string' ? b.tag.slice(0, 40) : undefined, urgent: b.priority === 'high' || b.priority === 'urgent' });
      return send(res, 200, { ok: true, ...r });
    }
    if (req.url === '/team/content' && (req.method === 'GET' || req.method === 'OPTIONS')) {
      const a = await teamAccess(req, res); if (!a) return;
      return a.reply(200, { ok: true, ...content.list() });
    }
    if (req.url === '/team/content/action') {
      const a = await teamAccess(req, res, ['POST']); if (!a) return;
      let b = {}; try { b = JSON.parse(await readBody(req, 16 * 1024) || '{}'); } catch { return a.reply(400, { ok: false, error: 'bad_body' }); }
      const r = content.act(String(b.id || ''), String(b.action || ''), typeof b.caption === 'string' ? b.caption : null, a.uid, typeof b.text === 'string' ? b.text : null, Number(b.postedAt) || null);
      return a.reply(r.ok ? 200 : 409, r);
    }
    if (req.url === '/team/tiktok/connect') {
      const a = await teamAccess(req, res); if (!a) return;
      const url = content.connectUrl(a.uid);
      return a.reply(url ? 200 : 409, url ? { ok: true, url } : { ok: false, error: 'no_app_keys' });
    }
    if (req.method === 'GET' && req.url.startsWith('/tiktok/callback')) {
      const q = new URL(req.url, 'http://hub').searchParams;
      const r = await content.callback(q.get('code'), q.get('state'));
      const msg = r.ok ? 'TikTok is connected. Approved videos will now go to your TikTok drafts. You can close this page.' : 'TikTok was not connected: ' + r.error;
      res.writeHead(r.ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>IPFX · TikTok</title><body style="font:16px system-ui;background:#0b0c0f;color:#eee;padding:32px;max-width:560px">
        <h2>${r.ok ? 'Connected' : 'Not connected'}</h2><p>${msg.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c])}</p><p><a style="color:#8ab4ff" href="https://ipfxcapital.com/workspace/videos.html">Back to Videos</a></p></body>`);
    }
    if (req.method === 'GET' && req.url.startsWith('/content/video/')) {
      const u = new URL(req.url, 'http://hub'), id = (u.pathname.match(/^\/content\/video\/([a-z0-9]{12})\.mp4$/) || [])[1];
      if (!id || !content.videoOk(id, u.searchParams.get('e'), u.searchParams.get('s'))) return send(res, 403, { ok: false });
      let st; try { st = statSync(content.videoPath(id)); } catch { return send(res, 404, { ok: false }); }
      const m = String(req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
      let start = 0, end = st.size - 1;
      if (m) { start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2])); end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1; }
      if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      // the Videos page fetches the file to hand it to the phone's share menu, so the team origins may read it
      const vo = TEAM_ORIGINS.includes(req.headers.origin) ? { 'Access-Control-Allow-Origin': req.headers.origin, 'Access-Control-Expose-Headers': 'Content-Length', Vary: 'Origin' } : {};
      // ?dl=1: the Save to phone button, so the phone downloads the file instead of playing it
      if (u.searchParams.get('dl') === '1') vo['Content-Disposition'] = `attachment; filename="${String(content.item(id)?.title || 'ipfx-video').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'ipfx-video'}.mp4"`;
      res.writeHead(m ? 206 : 200, { ...vo, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'private, max-age=3600',
        ...(m ? { 'Content-Range': `bytes ${start}-${end}/${st.size}` } : {}) });
      return createReadStream(content.videoPath(id), { start, end }).pipe(res);
    }
    // Stage report for the team workspace (workspace/stages.html): stages, failed, passed and new traders for a month.
    // Same sign-in rules as the flip page. One database call per month every two minutes at most, whoever is looking.
    if (req.url === '/team/stages' || req.url.startsWith('/team/stages?')) {
      const a = await teamAccess(req, res); if (!a) return;
      const m = new URL(req.url, 'http://hub').searchParams.get('month');
      const month = /^20\d\d-(0[1-9]|1[0-2])$/.test(m || '') ? m : new Date().toISOString().slice(0, 7);
      const hit = stageCache.get(month);
      if (hit && Date.now() - hit.at < 120_000) return a.reply(200, { ok: true, cached: true, ...hit.data });
      try {
        const data = await rpc('team_stage_report', { p_month: month + '-01' });
        stageCache.set(month, { at: Date.now(), data }); if (stageCache.size > 24) stageCache.delete(stageCache.keys().next().value);
        return a.reply(200, { ok: true, ...data });
      } catch (e) { log('stage report failed', String(e.message || e).slice(0, 160)); return a.reply(hit ? 200 : 502, hit ? { ok: true, stale: true, ...hit.data } : { ok: false, error: 'report_failed' }); }
    }
    // Where traders came from (workspace/stages.html): per group link tag, sign-ups and who stayed (database, every 10 minutes
    // at most) plus taps on the link (counted here from the arrival notes). Same sign-in rules as the stage report.
    if (req.url === '/team/sources') {
      const a = await teamAccess(req, res); if (!a) return;
      if (!sourceCache || Date.now() - sourceCache.at > 600_000) {
        try { sourceCache = { at: Date.now(), data: await rpc('team_signup_sources', { p_since: '2026-12-23T00:00:00Z' }) }; }
        catch (e) { log('sources report failed', String(e.message || e).slice(0, 160)); if (!sourceCache) return a.reply(502, { ok: false, error: 'report_failed' }); }
      }
      return a.reply(200, { ok: true, ...sourceCache.data, taps: visits.taps(), dataAt: sourceCache.at });
    }
    // Video results (workspace/videos.html, Results): what the hours after each TikTok post did for sign-ups, challenges and
    // first trades, against the same hours on earlier days. One database call every 10 minutes at most.
    if (req.url === '/team/videos/impact') {
      const a = await teamAccess(req, res); if (!a) return;
      const posts = content.postedList();
      if (!posts.length) return a.reply(200, { ok: true, drops: [], videos: [], best: [], none: true });
      const since = new Date((Math.min(...posts.map((p) => p.postedAt)) - 15 * 86400) * 1000).toISOString();
      let tl = timelineCache;
      if (!tl || Date.now() - tl.at > 600_000 || tl.since > since) {
        try { tl = timelineCache = { at: Date.now(), since, data: await rpc('team_signup_timeline', { p_since: since }) }; }
        catch (e) { log('video impact failed', String(e.message || e).slice(0, 160)); if (!tl) return a.reply(502, { ok: false, error: 'report_failed' }); }
      }
      return a.reply(200, { ok: true, ...videoImpact(posts, tl.data.rows || [], Math.floor(Date.now() / 1000), { hours: visits.hours(), since: visits.since() }), dataAt: tl.at });
    }
    // Flipped book trade history for the team workspace (workspace/flip.html). Signed-in team members with the two-step sign-in,
    // and only the user ids listed in FLIP_VIEW_ALLOW (/etc/ipfx-flip.env). Served from memory and a file here: no database reads.
    if (req.url === '/flip/trades' || req.url.startsWith('/flip/trades?')) {
      const a = await teamAccess(req, res); if (!a) return;
      const reply = a.reply;
      const range = new URL(req.url, 'http://hub').searchParams.get('range') || '7d';
      return reply(200, { ok: true, ...flipBook.trades(range), shadow: shadowOn ? flipShadow.summary() : null });
    }
    // Website arrival counter (assets/js/site-foundation.js): hourly totals only, see hub/visits.mjs.
    if (req.url === '/v' && (req.method === 'POST' || req.method === 'OPTIONS')) {
      const h = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-store' };
      if (req.method === 'OPTIONS') { res.writeHead(204, h); return res.end(); }
      let b = {}; try { b = JSON.parse(await readBody(req, 256) || '{}'); } catch { /* counted as a plain arrival */ }
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      visits.note({ t: b.t === 1, s: b.s === 1, g: typeof b.g === 'string' ? b.g.slice(0, 40) : '' }, ip);
      res.writeHead(204, h); return res.end();
    }
    // Frequent price-feed notes from the engine. Secret only; kept in a file here so they cost the database nothing.
    if (req.method === 'POST' && req.url === '/feed-log') {
      if (!secretOk(req.headers['x-hub-secret'])) return send(res, 401, { ok: false });
      feedLog.note(JSON.parse(await readBody(req, 4 * 1024) || '{}'));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && (req.url === '/ingest' || req.url === '/event')) {
      if (!secretOk(req.headers['x-hub-secret'])) return send(res, 401, { ok: false });
      const body = JSON.parse(await readBody(req, 512 * 1024) || '{}');
      if (req.url === '/ingest') { ingest(Array.isArray(body.q) ? body.q : []); return send(res, 200, { ok: true }); }
      if (typeof body.account_id === 'string' && /^[0-9a-f-]{36}$/i.test(body.account_id)) risk.refreshAccount(body.account_id);
      if (typeof body.user_id === 'string' && /^[0-9a-f-]{36}$/i.test(body.user_id)) pushAccount(body.user_id);
      return send(res, 200, { ok: true });
    }
    send(res, 404, { ok: false });
  } catch { send(res, 400, { ok: false }); }
});

// ---------- account pushes (Big Build step 3) ----------
// The database tells the hub when an account changed (POST /event with account_id and user_id). The hub nudges only that trader's
// open pages with one tiny message; the page then fetches its state once. Several changes within 100ms collapse into one nudge.
const socketsByUid = new Map();                    // user id -> Set<ws>
const acctPending = new Set();
let acctTimer = null;
function pushAccount(uid) {
  if (!socketsByUid.has(uid)) return;
  acctPending.add(uid);
  if (acctTimer) return;
  acctTimer = setTimeout(() => {
    acctTimer = null;
    for (const u of acctPending) for (const ws of socketsByUid.get(u) ?? []) if (ws.readyState === 1 && ws.bufferedAmount < 64 * 1024) { ws.send('{"t":"acct"}'); counters.acctPushes++; }
    acctPending.clear();
  }, 100);
}

// ---------- WebSocket ----------
const perIp = new Map();
// Two WebSocket endpoints on one port, routed by path: /ws for IPFX Markets pages, /copier for the IBKR bridge.
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });
const copierWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const path = String(req.url || '').split('?')[0];
  if (path === '/ws') wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  else if (path === '/copier' && COPIER_SECRET) copierWss.handleUpgrade(req, socket, head, (ws) => copierWss.emit('connection', ws, req));
  else socket.destroy();
});
copierWss.on('connection', (ws) => {
  ws.hello = false; ws.alive = true;
  const t = setTimeout(() => { if (!ws.hello) ws.close(4401, 'hello timeout'); }, 10_000);
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!ws.hello) {
      const a = Buffer.from(String(m?.secret ?? '')), b = Buffer.from(COPIER_SECRET);
      if (m?.t !== 'hello' || a.length !== b.length || !timingSafeEqual(a, b)) return ws.close(4401, 'unauthorised');
      clearTimeout(t);
      if (copier.attachBridge(ws, m)) { ws.hello = true; log('copier bridge connected', String(m.account || '').slice(0, 4) + '…'); }
      return;
    }
    copier.onBridge(m);
  });
  ws.on('close', () => { clearTimeout(t); copier.detachBridge(ws); });
  ws.on('error', () => {});
});
setInterval(() => { for (const ws of copierWss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); } }, 15_000).unref();
function unsubscribeAll(ws) { for (const s of ws.subs) subsBySymbol.get(s)?.delete(ws); ws.subs.clear(); }

wss.on('connection', (ws, req) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (wss.clients.size > MAX_CLIENTS || (perIp.get(ip) ?? 0) >= MAX_PER_IP) { ws.close(1013, 'busy'); return; }
  perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
  ws.ip = ip; ws.uid = null; ws.subs = new Set(); ws.alive = true;
  const authTimer = setTimeout(() => { if (!ws.uid) ws.close(4401, 'auth timeout'); }, 10_000);
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', async (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'auth') {
      const uid = await verify(m.token);
      if (!uid) { counters.authFail++; ws.send('{"t":"auth","ok":false}'); return ws.close(4401, 'unauthorised'); }
      counters.authOk++; ws.uid = uid; clearTimeout(authTimer);
      if (!socketsByUid.has(uid)) socketsByUid.set(uid, new Set());
      socketsByUid.get(uid).add(ws);
      return ws.send(JSON.stringify({ t: 'auth', ok: true, risk: RISK_MODE, rk: risk.healthy(), acct: true }));
    }
    if (!ws.uid) return;
    if (m.t === 'sub' && Array.isArray(m.s)) {
      unsubscribeAll(ws);
      for (const s of m.s.slice(0, MAX_SUBS)) {
        if (typeof s !== 'string' || !SYMBOL_RE.test(s)) continue;
        ws.subs.add(s);
        if (!subsBySymbol.has(s)) subsBySymbol.set(s, new Set());
        subsBySymbol.get(s).add(ws);
      }
      const snap = [...ws.subs].map((s) => quotes.get(s)).filter(Boolean)
        .map((q) => JSON.stringify({ s: q.s, b: q.b, a: q.a, m: q.m, sp: q.sp, d: q.d, pt: q.pt, rt: q.rt }));
      if (snap.length) ws.send(`{"t":"q","q":[${snap.join(',')}]}`);
    }
  });
  ws.on('close', () => {
    clearTimeout(authTimer); unsubscribeAll(ws);
    if (ws.uid) { const set = socketsByUid.get(ws.uid); if (set) { set.delete(ws); if (!set.size) socketsByUid.delete(ws.uid); } }
    const n = (perIp.get(ip) ?? 1) - 1; if (n <= 0) perIp.delete(ip); else perIp.set(ip, n);
  });
  ws.on('error', () => {});
});

// keep-alive, and tell pages whether the hub's position watcher is active (they relax their own checks only then)
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
}, 30_000).unref();
setInterval(() => {
  const hb = JSON.stringify({ t: 'hb', risk: RISK_MODE, rk: risk.healthy(), feed: lastIngestAt ? Date.now() - lastIngestAt : null, at: Date.now() });
  for (const ws of wss.clients) if (ws.uid && ws.readyState === 1) ws.send(hb);
}, 5_000).unref();

// symbols the pump must keep pushing: everything viewers watch plus every open position / resting order
setInterval(() => {
  const syms = [...new Set([...[...subsBySymbol].filter(([, v]) => v.size).map(([k]) => k), ...risk.symbols()])];
  if (syms.length) rpc('hub_watch', { p_symbols: syms }).catch((e) => log('watch failed', String(e)));
}, 20_000).unref();

// keep 6 hours of ticks; save them once a minute so a restart (deploy, reboot) keeps chart history
setInterval(() => { ticks.prune(); ticks.saveSoon(); bars.save(); }, 60_000).unref();
setInterval(() => bars.prune(), 3600_000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { ticks.save(); bars.save(); visits.save(); process.exit(0); });

// Price feed on the hub (11 Dec 2026): the loop in price-feed.mjs supplies prices while price_feed_state.hub_feed_mode is 'live';
// while it does, pg_cron leaves the engine's pump alone. Off, or stalled for 6 seconds, and the engine's pump is back (below).
// Main source biquote.io since 30 Dec 2026. HUB_BIQUOTE=off or HUB_FXCM=on change that; HUB_PRICE_HOLD lists markets to keep paused.
const priceFeed = new PriceFeed({ rpc, engine, ingest, quotes, log, biquote: env.HUB_BIQUOTE !== 'off', fxcm: env.HUB_FXCM === 'on',
  hold: String(env.HUB_PRICE_HOLD || '').split(',').map((s) => s.trim()).filter(Boolean) });
if (env.HUB_PRICE_FEED !== 'off') priceFeed.start();

// How late the main price source is, every 5 minutes, with its slowest market (about 30 KB a day). 31 Dec 2026: 7-10 s at the US open.
setInterval(() => {
  const b = priceFeed.biquote, lag = b?.lag('other'), crypto = b?.lag('crypto');
  if (lag || crypto) appendFile(join(STATE_DIR, 'feed-lag.jsonl'), JSON.stringify({ at: new Date().toISOString(), lag, crypto }) + '\n', () => {});
}, 300_000).unref();

// Price feed keeper (Big Build step 2): pg_cron starts the engine's price pump every 10s. If no price has arrived for 4s (the database
// scheduler stalled), the hub starts the pump itself. While pg_cron works the hub never needs to, so runs are not doubled.
let lastPumpKick = 0;
const counterPump = { kicks: 0, kickErrors: 0 };
setInterval(() => {
  const now = Date.now();
  if (now - lastIngestAt < 4000 || now - lastPumpKick < 9000) return;
  lastPumpKick = now; counterPump.kicks++;
  engine({ action: 'pump', duration_ms: 11000 }).catch((e) => { counterPump.kickErrors++; log('pump kick failed', String(e)); });
}, 2000).unref();

// heartbeat for the owner's Brain page
const started = Date.now();
setInterval(() => {
  const mem = process.memoryUsage();
  const detail = { ok: risk.healthy() && (!lastIngestAt || Date.now() - lastIngestAt < 60_000), clients: wss.clients.size,
    authed: [...wss.clients].filter((w) => w.uid).length, ingestAgeMs: lastIngestAt ? Date.now() - lastIngestAt : null,
    quotes: quotes.size, ticks: ticks.size(), copier: (({ mode, bridge, intents, saveErrors, configError, qualified }) => ({ mode, bridge: !!bridge, intents, saveErrors, configError, qualified }))(copier.summary()), acctPushes: counters.acctPushes, pumpKicks: counterPump.kicks, pumpKickErrors: counterPump.kickErrors, uptimeS: Math.round((Date.now() - started) / 1000), rssMb: Math.round(mem.rss / 1048576), ...counters, risk: risk.summary() };
  rpc('hub_heartbeat', { p_detail: detail }).catch((e) => log('heartbeat failed', String(e)));
}, 30_000).unref();

server.listen(PORT, '127.0.0.1', () => log(`ipfx-hub listening on ${PORT}, risk ${RISK_MODE}, ${restoredTicks} ticks restored, ${restoredBars} own 1m bars (+${seededBars} from ticks)`));
news.start();
copier.start();
earnings.start();
if (env.HUB_FLIP_BOOK !== 'off') flipBook.start();
if (shadowOn) flipShadow.start();
if (env.HUB_CONTENT !== 'off') content.start();
risk.start().then(() => log('risk watcher ready', JSON.stringify(risk.summary()))).catch((e) => log('risk start failed', String(e)));
