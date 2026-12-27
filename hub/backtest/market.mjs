// Turns stored minutes into what the engine trades on: bid and ask a minute at a time, and completed bars for signals.

const DAY = 86400;
// UTC time of the nth (or last, n = -1) Sunday of a month at the given UTC hour.
function sunday(year, month, n, hour) {
  if (n > 0) { const first = new Date(Date.UTC(year, month, 1)).getUTCDay(); return Date.UTC(year, month, 1 + ((7 - first) % 7) + (n - 1) * 7, hour) / 1000; }
  const last = new Date(Date.UTC(year, month + 1, 0));
  return Date.UTC(year, month, last.getUTCDate() - last.getUTCDay(), hour) / 1000;
}
const dst = new Map();
function changes(year) {
  let c = dst.get(year);
  if (!c) { c = { us: [sunday(year, 2, 2, 7), sunday(year, 10, 1, 6)], uk: [sunday(year, 2, -1, 1), sunday(year, 9, -1, 1)] }; dst.set(year, c); }
  return c;
}
// Seconds to add to a UTC time to get local time (US rules since 2007, UK/EU rules).
export function offset(zone, t) {
  if (zone === 'UTC' || zone === 'any') return 0;
  // the clocks change in spring and autumn, so a rough year is exact enough (and this runs once a minute of history)
  const c = changes(1970 + Math.floor(t / 31556952));
  if (zone === 'NewYork') return t >= c.us[0] && t < c.us[1] ? -4 * 3600 : -5 * 3600;
  if (zone === 'London') return t >= c.uk[0] && t < c.uk[1] ? 3600 : 0;
  throw new Error('unknown zone ' + zone);
}
// The trading day: it rolls at 17:00 New York, so Sunday evening belongs to Monday.
export const tradingDay = (t) => Math.floor((t + offset('NewYork', t) + 7 * 3600) / DAY);
const dayEnd = (day) => { const noon = day * DAY - 7 * 3600; return noon - offset('NewYork', noon + 17 * 3600); };

export const TF_SECONDS = { M1: 60, M5: 300, M15: 900, M30: 1800, H1: 3600, H4: 14400, D1: DAY };

// Bid and ask per minute, never tighter than IPFX's own spread. A source without ask prices gets exactly that spread.
export function quotes(cols, floor) {
  const n = cols.n, q = { n, time: cols.time };
  const fields = [['o', 'bo', 'ao'], ['h', 'bh', 'ah'], ['l', 'bl', 'al'], ['c', 'bc', 'ac']];
  for (const [f, b, a] of fields) {
    const bid = new Float64Array(n), ask = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let lo = cols[b][i], hi = cols.hasAsk ? cols[a][i] : lo + floor;
      if (hi - lo < floor) { const mid = cols.hasAsk ? (hi + lo) / 2 : lo + floor / 2; lo = mid - floor / 2; hi = mid + floor / 2; }
      bid[i] = lo; ask[i] = hi;
    }
    q['b' + f] = bid; q['a' + f] = ask;
  }
  return q;
}

// Completed bars of mid prices. first[i] = the first minute of bar i, so first[i + 1] is where a decision on bar i can act.
// A bar's `end` is the moment it is complete. The last bar of the data is left out: it may still be forming.
export function bars(q, tf, upTo = q.n) {
  const secs = TF_SECONDS[tf], out = [], first = [];
  let key = null, b = null;
  for (let i = 0; i < upTo; i++) {
    const t = q.time[i], k = tf === 'D1' ? tradingDay(t) : Math.floor(t / secs);
    const o = (q.bo[i] + q.ao[i]) / 2, h = (q.bh[i] + q.ah[i]) / 2, l = (q.bl[i] + q.al[i]) / 2, c = (q.bc[i] + q.ac[i]) / 2;
    if (k !== key) {
      key = k;
      b = { time: tf === 'D1' ? t : k * secs, end: tf === 'D1' ? dayEnd(k) : (k + 1) * secs, open: o, high: h, low: l, close: c, volume: 0 };
      out.push(b); first.push(i);
    } else {
      if (h > b.high) b.high = h;
      if (l < b.low) b.low = l;
      b.close = c;
    }
  }
  first.push(upTo);
  out.pop(); // the bar still forming
  return { bars: out, first };
}
