// Website arrivals by hour, for Results on the Videos page. No cookies, nothing stored on the visitor's device, no IP
// addresses or user agents kept: the page sends one tiny note per arrival from outside the site, and only hourly totals
// are saved here (arrivals, arrivals from TikTok, arrivals on the sign-up page). Kept 180 days.
import fs from 'node:fs';
import { join } from 'node:path';

const KEEP_H = 180 * 24;
export class Visits {
  constructor({ stateDir, now = () => Date.now() }) {
    this.path = stateDir ? join(stateDir, 'visits.json') : null; this.now = now; this.h = {}; this.dirty = false; this.seen = new Map();
    try { this.h = JSON.parse(fs.readFileSync(this.path, 'utf8')).h || {}; } catch { /* first start */ }
  }
  // b: {t: 1 if from TikTok, s: 1 if the sign-up page}; ip only for a short in-memory flood guard, never saved
  note(b, ip) {
    const minute = Math.floor(this.now() / 60000), k = ip + ':' + minute, n = (this.seen.get(k) || 0) + 1;
    this.seen.set(k, n); if (this.seen.size > 20000) this.seen.clear();
    if (n > 20) return false;
    const hour = String(Math.floor(this.now() / 3_600_000));
    const r = this.h[hour] || (this.h[hour] = [0, 0, 0]);
    r[0]++; if (b && b.t) r[1]++; if (b && b.s) r[2]++;
    this.dirty = true; return true;
  }
  save() {
    if (!this.dirty || !this.path) return;
    const cut = Math.floor(this.now() / 3_600_000) - KEEP_H;
    for (const k of Object.keys(this.h)) if (Number(k) < cut) delete this.h[k];
    try { fs.writeFileSync(this.path + '.tmp', JSON.stringify({ h: this.h })); fs.renameSync(this.path + '.tmp', this.path); this.dirty = false; } catch { /* next time */ }
  }
  // rows for video-impact: [[hourStartEpochSeconds, arrivals, fromTikTok, signupPage], ...]
  hours() { return Object.entries(this.h).map(([k, v]) => [Number(k) * 3600, ...v]); }
  since() { const ks = Object.keys(this.h).map(Number); return ks.length ? Math.min(...ks) * 3600 : null; }
}
