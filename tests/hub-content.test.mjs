import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContentQueue, parseCaptions, chunkPlan, MAX_PENDING, slugOf } from '../hub/content.mjs';

const CAPS = '01. Obsess over the process\nObsess over your process. Trading involves risk.\n\n02. A loss is feedback\nA losing trade is information.\n';
function setup({ app = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'content-')), state = path.join(root, 'state'), dir = path.join(root, 'c');
  fs.mkdirSync(state); fs.mkdirSync(path.join(dir, 'incoming'), { recursive: true });
  const envPath = path.join(root, 'content.env');
  if (app) fs.writeFileSync(envPath, 'TIKTOK_CLIENT_KEY=ck123\nTIKTOK_CLIENT_SECRET="s3cret"\n');
  const clock = { t: Date.UTC(2026, 11, 18, 12) }, pushes = [], calls = [];
  const replies = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const r = replies.shift() || { status: 200, body: {} };
    return { ok: r.status < 300, status: r.status, json: async () => r.body };
  };
  const q = new ContentQueue({ dir, stateDir: state, envPath, secret: 'hubsecret', now: () => clock.t, fetchImpl, push: (t, b, p) => pushes.push({ t, b, p }) });
  q.readEnv();
  const add = (name, meta, bytes = 1000) => {
    fs.writeFileSync(path.join(dir, 'incoming', name + '.mp4'), Buffer.alloc(bytes, 1));
    fs.writeFileSync(path.join(dir, 'incoming', name + '.json'), JSON.stringify(meta));
    const old = (clock.t - 60_000) / 1000; fs.utimesSync(path.join(dir, 'incoming', name + '.mp4'), old, old);
  };
  return { q, clock, pushes, calls, replies, add, dir, state };
}

test('captions file and chunk plan', () => {
  const m = parseCaptions(CAPS.replace(/\n/g, '\r\n'));
  assert.equal(m.get(1).title, 'Obsess over the process'); assert.equal(m.get(2).caption, 'A losing trade is information.');
  assert.deepEqual(chunkPlan(15_000_000), { chunk: 15_000_000, count: 1 });
  assert.deepEqual(chunkPlan(100_000_000), { chunk: 10_000_000, count: 10 });
});

test('a new video is picked up once, pushed to the phone, and served only with a valid signed link', () => {
  const { q, pushes, add, clock } = setup();
  add('batch__01-a', { key: 'batch/01-a.mp4', title: 'Obsess over the process', caption: 'Cap 1', batch: 'batch' });
  assert.equal(q.scanIncoming(), 1);
  assert.equal(pushes.length, 1); assert.match(pushes[0].b, /videos\.html/);
  add('batch__01-a', { key: 'batch/01-a.mp4', title: 'again' });        // the same file again: ignored
  assert.equal(q.scanIncoming(), 0); assert.equal(q.s.items.length, 1);
  const l = q.list(), it = l.items[0];
  assert.equal(it.status, 'waiting'); assert.equal(l.tiktok.connected, false); assert.equal(l.tiktok.appReady, true);
  const u = new URL(it.video);
  assert.equal(q.videoOk(it.id, u.searchParams.get('e'), u.searchParams.get('s')), true);
  assert.equal(q.videoOk(it.id, u.searchParams.get('e'), 'x' + u.searchParams.get('s').slice(1)), false);
  clock.t += 7 * 3600_000;
  assert.equal(q.videoOk(it.id, u.searchParams.get('e'), u.searchParams.get('s')), false);   // expired
  assert.ok(fs.existsSync(q.videoPath(it.id)));
});

test('nothing is uploaded before approval; approval uploads to TikTok drafts with the caption pushed to the phone', async () => {
  const { q, pushes, add, calls, replies, clock } = setup();
  add('b__01', { key: 'b/01', title: 'One', caption: 'Cap one' }, 2048); q.scanIncoming();
  q.tok = { access_token: 'at', refresh_token: 'rt', access_until: clock.t + 3600_000, refresh_until: clock.t + 100 * 86400_000, scope: 'video.upload' };
  assert.equal(await q.sendNext(), null); assert.equal(calls.length, 0);            // waiting: not sent
  const id = q.s.items[0].id;
  assert.equal(q.act(id, 'caption', 'Edited caption #ipfx').ok, true);
  replies.push({ status: 200, body: { data: { publish_id: 'p1', upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=1' }, error: { code: 'ok' } } }, { status: 201, body: {} });
  q.act(id, 'approve', null, 'owner');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls[0].url, 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/');
  const init = JSON.parse(calls[0].init.body);
  assert.deepEqual(init.source_info, { source: 'FILE_UPLOAD', video_size: 2048, chunk_size: 2048, total_chunk_count: 1 });
  assert.equal(calls[1].init.method, 'PUT'); assert.equal(calls[1].init.headers['Content-Range'], 'bytes 0-2047/2048');
  const it = q.item(id);
  assert.equal(it.status, 'in_drafts'); assert.equal(it.publishId, 'p1');
  assert.match(pushes.at(-1).b, /Edited caption #ipfx/);
  assert.equal(q.act(id, 'caption', 'late').ok, false);                              // already sent: caption locked
  replies.push({ status: 200, body: { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [7698803132280655126n.toString()] }, error: { code: 'ok' } } });
  await q.checkSent();
  assert.equal(it.status, 'posted');
});

test('at most 5 unposted drafts a day; rejected videos are never sent; expired tokens are refreshed', async () => {
  const { q, add, calls, replies, clock } = setup();
  for (let i = 0; i < 7; i++) add('b__0' + i, { key: 'b/0' + i, title: 'V' + i, caption: 'c' }); q.scanIncoming();
  assert.equal(q.pushes ?? null, null);
  q.tok = { access_token: 'old', refresh_token: 'rt', access_until: clock.t + 60_000, refresh_until: clock.t + 100 * 86400_000 };
  const ids = q.s.items.map((x) => x.id);
  q.act(ids[6], 'reject');
  ids.slice(0, 6).forEach((id, i) => { q.act(id, 'approve'); q.item(id).decidedAt = clock.t + i; });
  replies.push({ status: 200, body: { access_token: 'new', refresh_token: 'rt2', expires_in: 7200, refresh_expires_in: 15552000, open_id: 'o', scope: 'user.info.basic,video.upload' } });
  for (let i = 0; i < MAX_PENDING; i++) replies.push({ status: 200, body: { data: { publish_id: 'p' + i, upload_url: 'https://u/' + i }, error: { code: 'ok' } } }, { status: 201, body: {} });
  await new Promise((r) => setTimeout(r, 30));
  for (let i = 0; i < 8; i++) await q.sendNext();
  assert.equal(calls[0].url, 'https://open.tiktokapis.com/v2/oauth/token/');
  assert.match(calls[0].init.body, /grant_type=refresh_token/); assert.match(calls[0].init.body, /refresh_token=rt/);
  assert.equal(q.tok.refresh_token, 'rt2');
  assert.equal(q.s.items.filter((x) => x.status === 'in_drafts').length, 5);
  assert.equal(q.s.items.filter((x) => x.status === 'approved').length, 1);          // waits for tomorrow
  assert.equal(q.item(ids[6]).status, 'rejected');
  assert.ok(calls.every((c) => !c.url.includes('/u/6')));
});

test('many videos arriving together make one push, not one each', () => {
  const { q, pushes, add } = setup();
  for (let i = 0; i < 8; i++) add('b__1' + i, { key: 'b/1' + i, title: 'Clip ' + i, caption: 'c' });
  assert.equal(q.scanIncoming(), 8);
  assert.equal(pushes.length, 1); assert.equal(pushes[0].t, '8 new videos to post'); assert.match(pushes[0].b, /and 3 more/);
  const id = q.s.items[0].id; q.item(id).status = 'older';
  assert.equal(q.act(id, 'approve').ok, true);
  const id2 = q.s.items[1].id;
  assert.equal(q.act(id2, 'posted', null, 'owner').ok, true); assert.equal(q.item(id2).status, 'posted');
  assert.equal(q.act(id2, 'posted').ok, false);
});

test('a newer finished version of a film replaces the one waiting; posted ones are kept', () => {
  const { q, pushes, add, clock } = setup();
  assert.equal(slugOf('03-Know-The-Rules-vertical.mp4'), 'know-the-rules');
  assert.equal(slugOf('01-Obsess-Over-The-Process-Portrait-Upload.mp4'), slugOf('01-Obsess-Over-The-Process-vertical.mp4'));
  add('a__1', { key: 'a/1', title: 'Obsess', file: '01-Obsess-Over-The-Process-vertical.mp4', completedAt: '2026-12-17T17:43:00Z' });
  add('a__2', { key: 'a/2', title: 'Loss', file: '02-Loss-Is-Feedback-vertical.mp4', completedAt: '2026-12-17T17:43:00Z' });
  q.scanIncoming();
  const [o1, o2] = q.s.items; q.act(o2.id, 'posted');
  add('b__1', { key: 'b/1', title: 'Obsess v2', file: '01-Obsess-Over-The-Process-Portrait-Upload.mp4', completedAt: '2026-12-18T06:00:00Z' });
  add('b__2', { key: 'b/2', title: 'Loss v2', file: '02-Loss-Is-Feedback-Portrait-Upload.mp4', completedAt: '2026-12-18T06:00:00Z' });
  q.scanIncoming();
  const n1 = q.s.items.find((x) => x.key === 'b/1'), n2 = q.s.items.find((x) => x.key === 'b/2');
  assert.equal(o1.status, 'replaced'); assert.equal(o1.replacedBy, n1.id); assert.equal(n1.status, 'waiting');
  assert.equal(o2.status, 'posted'); assert.equal(n2.status, 'waiting');
  assert.equal(pushes.at(-1).t, '2 new videos to post'); assert.match(pushes.at(-1).b, /1 replaces an earlier version/);
  // an older render arriving late does not push out the newer one
  add('c__1', { key: 'c/1', title: 'Obsess old', file: '01-Obsess-Over-The-Process-vertical.mp4', completedAt: '2026-11-29T00:00:00Z' });
  const before = pushes.length; q.scanIncoming();
  assert.equal(q.s.items.find((x) => x.key === 'c/1').status, 'replaced'); assert.equal(n1.status, 'waiting'); assert.equal(pushes.length, before);
});

test('adapt: the request is written for the PC, status notes are read, and the adapted render takes the original\'s place', () => {
  const { q, pushes, add, dir } = setup();
  add('a__1', { key: 'a/1', title: 'Obsess', file: '01-Obsess-Over-The-Process-Portrait-Upload.mp4', completedAt: '2026-12-18T06:00:00Z' }); q.scanIncoming();
  const orig = q.s.items[0];
  assert.equal(q.act(orig.id, 'adapt', null, 'owner', 'x').ok, false);                       // too short
  const r = q.act(orig.id, 'adapt', null, 'owner', 'Make the hook faster and the music quieter');
  assert.equal(r.ok, true); const req = orig.adapt.req;
  const job = JSON.parse(fs.readFileSync(path.join(dir, 'adapt', req + '.json'), 'utf8'));
  assert.equal(job.text, 'Make the hook faster and the music quieter'); assert.equal(job.file, orig.file);
  assert.equal(q.act(orig.id, 'adapt', null, 'owner', 'again please').error, 'already_adapting');
  fs.mkdirSync(path.join(dir, 'adapt-status'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'adapt-status', req + '.json'), JSON.stringify({ req, state: 'working' }));
  assert.equal(q.scanAdapt(), 1); assert.equal(orig.adapt.state, 'working'); assert.equal(orig.status, 'waiting');
  const before = pushes.length;
  add('b__1', { key: 'b/1', title: 'Obsess (adapted)', file: '01-Obsess-Faster-Portrait-Upload.mp4', completedAt: '2026-12-19T06:00:00Z', adaptOf: req }); q.scanIncoming();
  const neu = q.s.items.find((x) => x.key === 'b/1');
  assert.equal(orig.status, 'replaced'); assert.equal(orig.replacedBy, neu.id); assert.equal(neu.status, 'waiting'); assert.equal(neu.slug, orig.slug);
  assert.equal(pushes.length, before + 1); assert.equal(pushes.at(-1).t, 'Adapted video ready');
  assert.ok(!fs.existsSync(path.join(dir, 'adapt', req + '.json')));
  // a failed adaptation tells the phone and leaves the original open
  add('c__1', { key: 'c/1', title: 'Loss', file: '02-Loss-Is-Feedback-Portrait-Upload.mp4' }); q.scanIncoming();
  const l = q.s.items.find((x) => x.key === 'c/1'); q.act(l.id, 'adapt', null, 'owner', 'Shorter please');
  fs.writeFileSync(path.join(dir, 'adapt-status', l.adapt.req + '.json'), JSON.stringify({ state: 'failed', note: 'render error' }));
  q.scanAdapt(); assert.equal(l.adapt.state, 'failed'); assert.equal(l.status, 'waiting'); assert.match(pushes.at(-1).b, /render error/);
  assert.equal(q.act(l.id, 'adapt', null, 'owner', 'Try again shorter').ok, true);
});

test('TikTok sign-in: only a fresh state from the page is accepted; no app keys means no link', async () => {
  const { q, replies, calls } = setup();
  const url = new URL(q.connectUrl('owner'));
  assert.equal(url.origin + url.pathname, 'https://www.tiktok.com/v2/auth/authorize/');
  assert.equal(url.searchParams.get('scope'), 'user.info.basic,video.upload');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://hub.ipfxcapital.com/tiktok/callback');
  assert.equal((await q.callback('c', 'forged')).ok, false); assert.equal(calls.length, 0);
  replies.push({ status: 200, body: { access_token: 'a', refresh_token: 'r', expires_in: 7200, refresh_expires_in: 100, open_id: 'o', scope: 'user.info.basic,video.upload' } });
  assert.equal((await q.callback('code1', url.searchParams.get('state'))).ok, true);
  assert.match(calls[0].init.body, /grant_type=authorization_code/); assert.match(calls[0].init.body, /client_secret=s3cret/);
  assert.equal((await q.callback('code1', url.searchParams.get('state'))).ok, false);   // used once
  assert.equal(setup({ app: false }).q.connectUrl('owner'), null);
});
