// IPFX Coach service. Runs on the Oracle server as its own process (ipfx-coach), so it can never slow or stop the price feed
// or the position watcher. Supabase use: one small read of newly closed trades a day (a full re-read weekly), and one sign-in
// check when a trader opens their report (remembered for up to an hour). No Edge Function calls and no writes.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fromRow, report } from './coach-analysis.mjs';
import { rateLimiter } from './candles.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR;

export class TradeStore {
  constructor({ rpc, dir, log = () => {}, now = () => Date.now() }) {
    this.rpc = rpc; this.dir = dir; this.log = log; this.now = now;
    this.rows = new Map(); this.byUser = new Map(); this.spreads = {}; this.syncedAt = 0; this.fullAt = 0; this.busy = null;
  }
  load() {
    try {
      const s = JSON.parse(readFileSync(join(this.dir, 'coach-trades.json'), 'utf8'));
      this.rows = new Map(s.rows.map((r) => [r[0], r])); this.spreads = s.spreads || {}; this.syncedAt = s.syncedAt; this.fullAt = s.fullAt; this.index();
    } catch { /* first start: the next sync reads everything */ }
  }
  save() {
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, 'coach-trades.json');
    writeFileSync(file + '.tmp', JSON.stringify({ rows: [...this.rows.values()], spreads: this.spreads, syncedAt: this.syncedAt, fullAt: this.fullAt }), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  }
  index() {
    this.byUser = new Map();
    for (const r of this.rows.values()) { const u = r[2]; (this.byUser.get(u) ?? this.byUser.set(u, []).get(u)).push(r); }
  }
  // Daily: only trades closed since the last read (with a day and a half of overlap). Weekly: everything, so removals
  // (erased users, corrections) are applied here too.
  sync() {
    return this.busy ??= (async () => {
      const start = this.now(), full = !this.fullAt || start - this.fullAt >= 7 * DAY;
      const out = await this.rpc('hub_coach_trades', { p_since: full ? null : new Date(this.syncedAt - 36 * HOUR).toISOString() });
      if (!out || !Array.isArray(out.rows)) throw new Error('unexpected answer');
      if (full) { this.rows = new Map(); this.fullAt = start; }
      for (const r of out.rows) this.rows.set(r[0], r);
      // Weekend quotes can be stale or very wide, so spreads are only refreshed on weekdays.
      const day = new Date(start).getUTCDay();
      if (out.spreads && (!Object.keys(this.spreads).length || (day >= 1 && day <= 5))) this.spreads = out.spreads;
      this.syncedAt = start; this.index(); this.save();
      this.log(`coach sync: ${full ? 'full' : 'new'} ${out.rows.length} rows, ${this.rows.size} held`);
      return out.rows.length;
    })().finally(() => { this.busy = null; });
  }
  due() { return this.now() - this.syncedAt >= DAY; }
  reportFor(uid) {
    return { ...report((this.byUser.get(uid) ?? []).map(fromRow), { spreads: this.spreads, now: this.now() }), updatedAt: this.syncedAt };
  }
}

export function makeVerify({ url, anon, fetcher = fetch, now = () => Date.now() }) {
  const cache = new Map();
  return async (token) => {
    if (typeof token !== 'string' || token.length < 20 || token.length > 4096) return null;
    const key = createHash('sha256').update(token).digest('hex'), hit = cache.get(key);
    if (hit && hit.exp > now()) return hit.uid;
    let exp = now() + HOUR;
    try { const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); if (p.exp) exp = Math.min(exp, p.exp * 1000); } catch { return null; }
    if (exp <= now()) return null;
    const r = await fetcher(`${url}/auth/v1/user`, { headers: { apikey: anon, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8_000) }).catch(() => null);
    if (!r || !r.ok) return null;
    const u = await r.json().catch(() => null);
    if (!u?.id) return null;
    if (cache.size > 20_000) cache.clear();
    cache.set(key, { uid: u.id, exp });
    return u.id;
  };
}

// allow: "all", or a comma-separated list of user ids for a private trial. Anything else means nobody.
export function createServer({ store, verify, allow = '', origins = ['https://ipfxcapital.com', 'https://www.ipfxcapital.com'], limit = rateLimiter({ perMinute: 30 }) }) {
  const allowed = new Set(String(allow).split(',').map((s) => s.trim()).filter(Boolean));
  return http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const cors = origins.includes(origin) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } : {};
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors }); res.end(JSON.stringify(body)); };
    try {
      const path = String(req.url || '').split('?')[0];
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      if (req.method === 'GET' && path === '/coach/health') return send(200, { ok: true, trades: store.rows.size, syncedAt: store.syncedAt });
      if (req.method !== 'GET' || path !== '/coach/report') return send(404, { ok: false });
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
      if (!limit(ip)) return send(429, { ok: false, error: 'busy' });
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const uid = await verify(token);                    // the report is always for the signed-in user; no id is accepted
      if (!uid) return send(401, { ok: false, error: 'sign_in' });
      if (!allowed.has('all') && !allowed.has(uid)) return send(403, { ok: false, error: 'not_open' });
      if (!store.syncedAt) return send(503, { ok: false, error: 'preparing' });
      return send(200, { ok: true, report: store.reportFor(uid) });
    } catch { return send(500, { ok: false, error: 'error' }); }
  });
}

function main() {
  const env = process.env, url = env.SUPABASE_URL, anon = env.SUPABASE_ANON_KEY, secret = env.HUB_SECRET || '';
  if (!url || !anon || secret.length < 32) { console.error('missing SUPABASE_URL / SUPABASE_ANON_KEY / HUB_SECRET'); process.exit(1); }
  const log = (...a) => console.log(new Date().toISOString(), ...a);
  const rpc = async (name, args) => {
    const r = await fetch(`${url}/rest/v1/rpc/${name}`, { method: 'POST', headers: { apikey: anon, Authorization: `Bearer ${anon}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_secret: secret, ...args }), signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`${name} ${r.status}`);
    return r.json();
  };
  const store = new TradeStore({ rpc, dir: env.STATE_DIRECTORY || '/var/lib/ipfx-coach', log });
  store.load();
  // Checked hourly; reads at most once a day. A failed read is tried again an hour later.
  const tick = () => { if (store.due()) store.sync().catch((e) => log('coach sync failed', String(e.message || e))); };
  tick(); setInterval(tick, HOUR);
  const port = Number(env.COACH_PORT) || 8081;
  createServer({ store, verify: makeVerify({ url, anon }), allow: env.COACH_ALLOW || '' }).listen(port, '127.0.0.1', () => log(`ipfx-coach listening on ${port}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
