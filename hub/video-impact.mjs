// What each TikTok post did for IPFX (team Videos page, Results). Pure functions; the hub feeds them.
//
// A "drop" is one or more videos posted within 2 hours of each other. For each drop we count, in the hours after it:
//   sign-ups, challenges started, first trades (people placing their first challenge trade, new or older sign-ups),
// and compare with the same hours of the day on up to 14 earlier days that had no post (the baseline).
// Lift = after - baseline. A drop is a "clear spike" when sign-ups beat the baseline by well over normal day-to-day noise.
// Quality of the people a drop brought: of its sign-ups, how many started a challenge, traded, and came back to trade on
// 2+ days in their first week, against the same for baseline sign-ups.
// Videos posted together share their drop's numbers: TikTok views are not available here, so posting about 2 hours apart
// is the only way to tell the videos of one batch apart.

const H = 3600, DAY = 86400;
export const DROP_GAP = 2 * H, WINDOW = 24 * H, SHORT = 6 * H, BASE_DAYS = 14, MIN_BASE = 3;

// rows: [signedUp, firstChallenge, firstTrade, tradeDaysFirst7] (epoch seconds or null)
function count(rows, col, a, b) { let n = 0; for (const r of rows) { const t = r[col]; if (t != null && t >= a && t < b) n++; } return n; }
function cohort(rows, a, b) {
  const s = rows.filter((r) => r[0] >= a && r[0] < b);
  return { n: s.length, challenge: s.filter((r) => r[1] != null && r[1] < r[0] + 7 * DAY).length,
    traded: s.filter((r) => r[2] != null && r[2] < r[0] + 7 * DAY).length, returned: s.filter((r) => r[3] >= 2).length };
}

export function groupDrops(posts) {
  const sorted = posts.filter((p) => Number.isFinite(p.postedAt)).sort((a, b) => a.postedAt - b.postedAt);
  const drops = [];
  for (const p of sorted) {
    const last = drops.at(-1);
    if (last && p.postedAt - last.start < DROP_GAP) last.videos.push(p); else drops.push({ start: p.postedAt, videos: [p] });
  }
  return drops;
}

// posts: [{id, title, slug, postedAt (epoch s)}], rows from team_signup_timeline, now (epoch s)
// web: {hours: [[hourStart, arrivals, fromTikTok, signupPage]], since} from hub/visits.mjs (counting started 19 Dec 2026)
export function impact(posts, rows, now, web = null) {
  const wh = web?.hours || [], wsince = web?.since ?? null;
  const webSum = (col, a, b) => { const a0 = a - (a % H); let n = 0; for (const r of wh) if (r[0] >= a0 && r[0] < b) n += r[col]; return n; };
  const drops = groupDrops(posts);
  const busy = drops.map((d) => [d.start, d.start + WINDOW]);
  const overlaps = (a, b) => busy.some(([x, y]) => a < y && b > x);
  const metric = (col, a, b) => count(rows, col, a, b);

  const out = drops.map((d, i) => {
    const next = drops[i + 1]?.start ?? Infinity;
    const end = Math.min(d.start + WINDOW, next, now), len = Math.max(0, end - d.start);
    const short = Math.min(d.start + SHORT, next, now) - d.start;
    // baseline: same clock hours on earlier days with no post in them
    const base = [];
    for (let k = 1; k <= BASE_DAYS && base.length < 7; k++) { const a = d.start - k * DAY; if (!overlaps(a, a + len)) base.push(a); }
    const avg = (col, l) => base.length ? base.reduce((s, a) => s + metric(col, a, a + l), 0) / base.length : null;
    const m = (col) => {
      const after = metric(col, d.start, d.start + len), b = avg(col, len);
      return { after, base: b == null ? null : Math.round(b * 10) / 10, lift: b == null ? null : Math.round((after - b) * 10) / 10,
        x: b == null ? null : b > 0 ? Math.round((after / b) * 10) / 10 : after > 0 ? null : 1 };
    };
    const signups = m(0), challenges = m(1), firstTrades = m(2);
    // website arrivals (all, and from TikTok): only when the counter was running for the drop and its baseline days
    const wbase = wsince == null ? [] : base.filter((a) => a - (a % H) >= wsince);
    const wm = (col) => {
      if (wsince == null || d.start - (d.start % H) < wsince) return null;
      const after = webSum(col, d.start, d.start + len);
      if (wbase.length < MIN_BASE) return { after, base: null, lift: null, x: null };
      const b = wbase.reduce((t, a) => t + webSum(col, a, a + len), 0) / wbase.length;
      return { after, base: Math.round(b * 10) / 10, lift: Math.round((after - b) * 10) / 10, x: b > 0 ? Math.round((after / b) * 10) / 10 : null };
    };
    const visits = wm(1), fromTikTok = wm(2);
    const first6 = { signups: metric(0, d.start, d.start + short), base: base.length ? Math.round(avg(0, short) * 10) / 10 : null };
    const coh = cohort(rows, d.start, d.start + len);
    const bc = base.map((a) => cohort(rows, a, a + len)).reduce((s, c) => ({ n: s.n + c.n, challenge: s.challenge + c.challenge, traded: s.traded + c.traded, returned: s.returned + c.returned }), { n: 0, challenge: 0, traded: 0, returned: 0 });
    const pct = (v, n) => n ? Math.round((100 * v) / n) : null;
    // "clear spike": beats the baseline by more than ~2 standard deviations of a Poisson count, and by at least 3 people
    const sd = signups.base == null ? null : Math.sqrt(Math.max(signups.base, 1));
    const spike = signups.base != null && len >= 3 * H && signups.after - signups.base >= Math.max(3, 2 * sd);
    const score = signups.lift == null ? null : Math.round((signups.lift + 2 * (firstTrades.lift || 0)) * 10) / 10;
    return {
      start: d.start, hours: Math.round(len / H * 10) / 10, counting: end < d.start + WINDOW && end === now,
      cutByNext: next < d.start + WINDOW, baseDays: base.length, enoughBase: base.length >= MIN_BASE,
      videos: d.videos.map((v) => ({ id: v.id, title: v.title, slug: v.slug, postedAt: v.postedAt })),
      signups, challenges, firstTrades, visits, fromTikTok, first6, spike, score,
      quality: {
        after: { n: coh.n, challengePct: pct(coh.challenge, coh.n), tradedPct: pct(coh.traded, coh.n), returnedPct: pct(coh.returned, coh.n) },
        base: { n: bc.n, challengePct: pct(bc.challenge, bc.n), tradedPct: pct(bc.traded, bc.n), returnedPct: pct(bc.returned, bc.n) },
      },
    };
  });
  const ranked = out.filter((d) => d.enoughBase && d.score != null && d.hours >= 3).sort((a, b) => b.score - a.score);
  const best = ranked.filter((d) => d.score > 0 && d.signups.lift > 0).slice(0, 3).map((d) => d.start);
  // one line per video, newest first, with its drop's numbers
  const videos = out.flatMap((d) => d.videos.map((v) => ({ ...v, drop: d.start, shared: d.videos.length, best: best.includes(d.start), spike: d.spike })))
    .sort((a, b) => b.postedAt - a.postedAt);
  return { drops: out.reverse(), best, videos, generatedAt: now };
}
