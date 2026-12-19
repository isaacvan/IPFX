// Phone notifications for the IPFX Team app (team-app/), sent straight from the Oracle hub with the Web Push standard:
// VAPID sign-in (RFC 8292) and aes128gcm message encryption (RFC 8291). Apple / Google / Mozilla only relay the sealed
// message; they cannot read it. No extra packages: node:crypto only.
// Keys: stateDir/webpush-vapid.json (made on first start, 0600). Phones that turned notifications on: stateDir/webpush.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';

const b64u = (b) => Buffer.from(b).toString('base64url');
const unb64u = (s) => Buffer.from(String(s || ''), 'base64url');
// Only the browsers' own push services: a subscription cannot point the hub at any other address.
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const MAX_SUBS = 20;

export function validSubscription(sub) {
  try {
    const u = new URL(sub?.endpoint);
    if (u.protocol !== 'https:' || !PUSH_HOSTS.test(u.hostname) || sub.endpoint.length > 1000) return false;
    return unb64u(sub.keys?.p256dh).length === 65 && unb64u(sub.keys?.auth).length === 16;
  } catch { return false; }
}

// RFC 8291: one aes128gcm record holding the whole message.
export function encrypt(payload, p256dh, auth, { salt = crypto.randomBytes(16), ecdh = null } = {}) {
  const uaPublic = unb64u(p256dh), authSecret = unb64u(auth);
  const as = ecdh || crypto.createECDH('prime256v1'); if (!ecdh) as.generateKeys();
  const asPublic = as.getPublicKey();
  const shared = as.computeSecret(uaPublic);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head, 0); head.writeUInt32BE(4096, 16); head.writeUInt8(asPublic.length, 20);
  return Buffer.concat([head, asPublic, body]);
}

export class WebPush {
  constructor({ stateDir, log = () => {}, now = () => Date.now(), fetchImpl = fetch, subject = 'https://ipfxcapital.com/' }) {
    Object.assign(this, { log, now, fetch: fetchImpl, subject });
    this.keyPath = stateDir ? join(stateDir, 'webpush-vapid.json') : null;
    this.subPath = stateDir ? join(stateDir, 'webpush.json') : null;
    this.subs = []; this.vapid = null; this.stats = { sent: 0, failed: 0, removed: 0, lastError: null };
  }
  load() {
    try { this.vapid = JSON.parse(fs.readFileSync(this.keyPath, 'utf8')); } catch { this.vapid = null; }
    if (!this.vapid?.privateJwk) {
      const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const jwk = privateKey.export({ format: 'jwk' });
      this.vapid = { privateJwk: jwk, publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)])), madeAt: new Date(this.now()).toISOString() };
      if (this.keyPath) fs.writeFileSync(this.keyPath, JSON.stringify(this.vapid), { mode: 0o600 });
      this.log('webpush keys made');
    }
    this.priv = crypto.createPrivateKey({ key: this.vapid.privateJwk, format: 'jwk' });
    try { const s = JSON.parse(fs.readFileSync(this.subPath, 'utf8')); if (Array.isArray(s.subs)) this.subs = s.subs; } catch { this.subs = []; }
    return this;
  }
  save() { if (this.subPath) fs.writeFileSync(this.subPath, JSON.stringify({ subs: this.subs }), { mode: 0o600 }); }
  get publicKey() { return this.vapid?.publicKey; }
  subscribe(uid, sub, label = '') {
    if (!validSubscription(sub)) return { ok: false, error: 'bad_subscription' };
    this.subs = this.subs.filter((x) => x.endpoint !== sub.endpoint);
    this.subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, uid, label: String(label || '').slice(0, 60), addedAt: this.now(), fails: 0 });
    while (this.subs.length > MAX_SUBS) this.subs.shift();
    this.save(); this.log('webpush subscribed', uid.slice(0, 8), new URL(sub.endpoint).hostname);
    return { ok: true, devices: this.subs.filter((x) => x.uid === uid).length };
  }
  unsubscribe(uid, endpoint) {
    const n = this.subs.length; this.subs = this.subs.filter((x) => !(x.endpoint === endpoint && x.uid === uid));
    if (this.subs.length !== n) this.save();
    return { ok: true, devices: this.subs.filter((x) => x.uid === uid).length };
  }
  devices(uid) { return this.subs.filter((x) => x.uid === uid).map((x) => ({ endpoint: x.endpoint, label: x.label, addedAt: new Date(x.addedAt).toISOString(), lastOkAt: x.lastOkAt ? new Date(x.lastOkAt).toISOString() : null })); }
  jwt(endpoint) {
    const enc = (o) => b64u(JSON.stringify(o));
    const unsigned = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud: new URL(endpoint).origin, exp: Math.floor(this.now() / 1000) + 12 * 3600, sub: this.subject });
    return unsigned + '.' + b64u(crypto.sign('sha256', Buffer.from(unsigned), { key: this.priv, dsaEncoding: 'ieee-p1363' }));
  }
  // msg: {title, body, url, tag, urgent}. Sends to every phone (or only one user's), drops phones the push service says are gone.
  async send(msg, { uid = null } = {}) {
    const targets = this.subs.filter((x) => !uid || x.uid === uid);
    if (!targets.length || !this.priv) return { sent: 0, failed: 0 };
    const payload = JSON.stringify({ title: String(msg.title || 'IPFX').slice(0, 120), body: String(msg.body || '').slice(0, 1500), url: msg.url || '/team-app/', tag: msg.tag || undefined });
    let sent = 0, failed = 0, gone = false;
    await Promise.all(targets.map(async (s) => {
      try {
        const r = await this.fetch(s.endpoint, { method: 'POST', body: encrypt(payload, s.keys.p256dh, s.keys.auth), signal: AbortSignal.timeout(15_000),
          headers: { Authorization: `vapid t=${this.jwt(s.endpoint)}, k=${this.vapid.publicKey}`, TTL: '86400', Urgency: msg.urgent ? 'high' : 'normal',
            'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' } });
        if (r.status === 404 || r.status === 410) { s.gone = true; gone = true; this.stats.removed++; return; }
        if (r.status >= 300) { s.fails = (s.fails || 0) + 1; failed++; this.stats.lastError = `${new URL(s.endpoint).hostname} ${r.status}`; return; }
        s.fails = 0; s.lastOkAt = this.now(); sent++;
      } catch (e) { s.fails = (s.fails || 0) + 1; failed++; this.stats.lastError = String(e.message || e).slice(0, 120); }
    }));
    if (gone) this.subs = this.subs.filter((x) => !x.gone);
    this.stats.sent += sent; this.stats.failed += failed; this.save();
    if (failed) this.log('webpush failed', failed, this.stats.lastError);
    return { sent, failed };
  }
  summary() { return { devices: this.subs.length, ...this.stats }; }
}
