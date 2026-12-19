import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebPush, encrypt, validSubscription } from '../hub/webpush.mjs';

// The phone's side, written from RFC 8291 independently of the sender: decrypt what the hub sends.
function phone() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  const keys = { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') };
  const decrypt = (buf) => {
    const salt = buf.subarray(0, 16), rs = buf.readUInt32BE(16), idlen = buf[20], asPublic = buf.subarray(21, 21 + idlen), ct = buf.subarray(21 + idlen);
    assert.equal(rs, 4096); assert.equal(idlen, 65);
    const shared = ecdh.computeSecret(asPublic);
    const prkKey = crypto.createHmac('sha256', auth).update(shared).digest();
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic, Buffer.from([1])]);
    const ikm = crypto.createHmac('sha256', prkKey).update(info).digest();
    const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
    const cek = crypto.createHmac('sha256', prk).update(Buffer.from('Content-Encoding: aes128gcm\0\x01')).digest().subarray(0, 16);
    const nonce = crypto.createHmac('sha256', prk).update(Buffer.from('Content-Encoding: nonce\0\x01')).digest().subarray(0, 12);
    const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    assert.equal(plain[plain.length - 1], 2);                       // last-record delimiter
    return plain.subarray(0, plain.length - 1).toString();
  };
  return { keys, decrypt };
}

test('a message the hub encrypts can be read only with the phone\'s keys', () => {
  const p = phone();
  const box = encrypt('{"title":"Stage 1 passed"}', p.keys.p256dh, p.keys.auth);
  assert.equal(p.decrypt(box), '{"title":"Stage 1 passed"}');
  assert.throws(() => phone().decrypt(box));                        // another phone cannot open it
});

test('only real push services are accepted as addresses', () => {
  const p = phone();
  assert.equal(validSubscription({ endpoint: 'https://web.push.apple.com/QGuQyavXut', keys: p.keys }), true);
  assert.equal(validSubscription({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: p.keys }), true);
  assert.equal(validSubscription({ endpoint: 'https://evil.example.com/push.apple.com', keys: p.keys }), false);
  assert.equal(validSubscription({ endpoint: 'http://web.push.apple.com/x', keys: p.keys }), false);
  assert.equal(validSubscription({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'abc', auth: p.keys.auth } }), false);
});

test('sends signed, sealed messages; keeps keys across restarts; forgets phones the service says are gone', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-')), calls = [], replies = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { status: replies.shift() ?? 201 }; };
  const wp = new WebPush({ stateDir: dir, fetchImpl, now: () => Date.UTC(2026, 11, 19, 12) }).load();
  assert.equal(Buffer.from(wp.publicKey, 'base64url').length, 65);
  const a = phone(), b = phone();
  assert.equal(wp.subscribe('owner', { endpoint: 'https://web.push.apple.com/AAA', keys: a.keys }, 'iPhone').ok, true);
  assert.equal(wp.subscribe('owner', { endpoint: 'https://fcm.googleapis.com/fcm/send/BBB', keys: b.keys }).ok, true);
  assert.equal(wp.subscribe('owner', { endpoint: 'https://example.com/x', keys: b.keys }).ok, false);
  replies.push(201, 410);
  const r = await wp.send({ title: 'Funded account opened', body: 'A trader reached funded', url: '/team-app/#stages', urgent: true });
  assert.deepEqual(r, { sent: 1, failed: 0 });
  const toApple = calls.find((c) => c.url.includes('apple'));
  assert.equal(JSON.parse(a.decrypt(toApple.init.body)).title, 'Funded account opened');
  assert.equal(toApple.init.headers.Urgency, 'high'); assert.equal(toApple.init.headers['Content-Encoding'], 'aes128gcm');
  // VAPID: signed by the hub's key, for this push service, valid for 12 hours
  const [, t, k] = toApple.init.headers.Authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, wp.publicKey);
  const [h, p, sig] = t.split('.'); const claims = JSON.parse(Buffer.from(p, 'base64url'));
  assert.equal(claims.aud, 'https://web.push.apple.com'); assert.equal(claims.exp, Date.UTC(2026, 11, 19, 12) / 1000 + 12 * 3600);
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: Buffer.from(k, 'base64url').subarray(1, 33).toString('base64url'), y: Buffer.from(k, 'base64url').subarray(33).toString('base64url') }, format: 'jwk' });
  assert.equal(crypto.verify('sha256', Buffer.from(h + '.' + p), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), true);
  assert.equal(wp.subs.length, 1);                                   // the 410 phone is forgotten
  const again = new WebPush({ stateDir: dir, fetchImpl }).load();
  assert.equal(again.publicKey, wp.publicKey); assert.equal(again.subs.length, 1);
  assert.equal(again.unsubscribe('someone-else', again.subs[0].endpoint).devices, 0); assert.equal(again.subs.length, 1);
  assert.equal(again.unsubscribe('owner', again.subs[0].endpoint).devices, 0); assert.equal(again.subs.length, 0);
});
