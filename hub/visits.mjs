// Website arrivals by hour, for Results on the Videos page. No cookies, nothing stored on the visitor's device, no IP
// addresses or user agents kept: the page sends one tiny note per arrival from outside the site, and only hourly totals
// are saved here (arrivals, arrivals from TikTok, arrivals on the sign-up page). Kept 180 days. Arrivals through a group link
// (?src=tg-propfirms) are also counted per tag and day, so the Stages page can show taps per Telegram group.
import fs from 'node:fs';
import { join } from 'node:path';

const KEEP_H = 180 * 24;
const SRC_RE = /^[a-z0-9][a-z0-9-]{1,39}$/, MAX_SRC = 300;
export class Visits {
  constructor({ stateDir, now = () => Date.now() }) {
    this.path = stateDir ? join(stateDir, 'visits.json') : null; this.now = now; this.h = {}; this.g = {}; this.dirty = false; this.seen = new Map();
    try { const j = JSON.parse(fs.readFileSync(this.path, 'utf8')); this.h = j.h || {}; this.g = j.g || {}; } catch { /* first start */ }
  }
  // b: {t: 1 if from TikTok, s: 1 if the sign-up page, g: group link tag or ''}; ip only for a short in-memory flood guard, never saved
  note(b, ip) {
    const minute = Math.floor(this.now() / 60000), k = ip + ':' + minute, n = (this.seen.get(k) || 0) + 1;
    this.seen.set(k, n); if (this.seen.size > 20000) this.seen.clear();
    if (n > 20) return false;
    const hour = String(Math.floor(this.now() / 3_600_000));
    const r = this.h[hour] || (this.h[hour] = [0, 0, 0]);
    r[0]++; if (b && b.t) r[1]++; if (b && b.s) r[2]++;
    const g = b && typeof b.g === 'string' ? b.g : '';
    if (SRC_RE.test(g) && (this.g[g] || Object.keys(this.g).length < MAX_SRC)) {
      const day = String(Math.floor(this.now() / 86_400_000)), d = this.g[g] || (this.g[g] = {});
      d[day] = (d[day] || 0) + 1;
    }
    this.dirty = true; return true;
  }
  save() {
    if (!this.dirty || !this.path) return;
    const cut = Math.floor(this.now() / 3_600_000) - KEEP_H;
    for (const k of Object.keys(this.h)) if (Number(k) < cut) delete this.h[k];
    try { fs.writeFileSync(this.path + '.tmp', JSON.stringify({ h: this.h, g: this.g })); fs.renameSync(this.path + '.tmp', this.path); this.dirty = false; } catch { /* next time */ }
  }
  // rows for video-impact: [[hourStartEpochSeconds, arrivals, fromTikTok, signupPage], ...]
  hours() { return Object.entries(this.h).map(([k, v]) => [Number(k) * 3600, ...v]); }
  // taps per group link tag: {tag: {total, last7, first (epoch s)}}
  taps() {
    const today = Math.floor(this.now() / 86_400_000), out = {};
    for (const [g, d] of Object.entries(this.g)) {
      let total = 0, last7 = 0, first = Infinity;
      for (const [k, n] of Object.entries(d)) { total += n; if (today - Number(k) < 7) last7 += n; first = Math.min(first, Number(k)); }
      out[g] = { total, last7, first: first * 86400 };
    }
    return out;
  }
  since() { const ks = Object.keys(this.h).map(Number); return ks.length ? Math.min(...ks) * 3600 : null; }
}
