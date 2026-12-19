import test from 'node:test';
import assert from 'node:assert/strict';
import { impact, groupDrops } from '../hub/video-impact.mjs';

const H = 3600, D = 86400, now = 1_800_000_000;
function rows() {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const r = [];
  for (let t = now - 30 * D; t < now; t += 1800) if (rnd() < 0.5) r.push([t, rnd() < .6 ? t + 600 : null, rnd() < .3 ? t + 3000 : null, 1]);
  return r;
}

test('videos posted within 2 hours share one drop', () => {
  const d = groupDrops([{ id: 'a', postedAt: 100 }, { id: 'b', postedAt: 100 + 1.5 * H }, { id: 'c', postedAt: 100 + 3 * H }]);
  assert.deepEqual(d.map((x) => x.videos.map((v) => v.id)), [['a', 'b'], ['c']]);
});

test('a real spike after a post is found and ranked best; a normal day is not', () => {
  const r = rows(), p1 = now - 5 * D, p2 = now - 3 * D;
  for (let i = 0; i < 25; i++) r.push([p1 + i * 1000, p1 + i * 1000 + 300, p1 + i * 1000 + 900, 3]);
  const out = impact([{ id: 'a', title: 'Spike', postedAt: p1 }, { id: 'c', title: 'Quiet', postedAt: p2 }], r, now);
  const spike = out.drops.find((d) => d.videos[0].id === 'a'), quiet = out.drops.find((d) => d.videos[0].id === 'c');
  assert.equal(spike.spike, true);
  assert.ok(spike.signups.lift >= 15, String(spike.signups.lift));
  assert.equal(quiet.spike, false);
  assert.deepEqual(out.best, [p1]);
  assert.ok(spike.quality.after.tradedPct > spike.quality.base.tradedPct);
});

test('a post still inside its first 24 hours is marked as counting and is not ranked yet', () => {
  const out = impact([{ id: 'x', postedAt: now - 2 * H }], rows(), now);
  assert.equal(out.drops[0].counting, true);
  assert.equal(out.drops[0].hours, 2);
  assert.deepEqual(out.best, []);
});

test('website arrivals from TikTok are compared only once the counter covers the drop and enough earlier days', () => {
  const p = now - 1 * D, hours = [];
  for (let h = now - 10 * D; h < now; h += H) hours.push([h - (h % H), 10, 2, 1]);
  hours.find((r) => r[0] === p - (p % H))[2] = 40;
  const out = impact([{ id: 'v', postedAt: p }], rows(), now, { hours, since: hours[0][0] });
  assert.ok(out.drops[0].fromTikTok.lift >= 37, JSON.stringify(out.drops[0].fromTikTok));
  const none = impact([{ id: 'v', postedAt: p }], rows(), now, { hours: [], since: null });
  assert.equal(none.drops[0].visits, null);
});
