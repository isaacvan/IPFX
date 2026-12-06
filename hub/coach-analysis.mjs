// IPFX Coach: what a trader's own closed trades show. Pure functions (no network), used by coach.mjs on the Oracle server.
// A "trade" here is one decision: partial closes are joined back together, and entries on the same market and side opened
// within 60 seconds count once, so a basket of ten identical orders is not mistaken for ten pieces of evidence.
// Results are in % of the account, so accounts of different sizes compare. A pattern is only reported when both sides have
// at least MIN_GROUP trades and the gap is large compared with the normal spread of the trader's own results.

export const MIN_TRADES = 20;      // before any pattern is shown
export const MIN_GROUP = 10;       // on each side of a comparison
const AFTER_LOSS_MS = 15 * 60_000;
const SAME_DECISION_MS = 60_000;
const DAY = 86_400_000;

// Row order matches public.hub_coach_trades.
export function fromRow(r) {
  return { id: r[0], parent: r[1], user: r[2], account: r[3], symbol: r[4], side: r[5], volume: Number(r[6]), open: Number(r[7]),
    sl: r[8] == null ? null : Number(r[8]), risk: r[9] == null ? null : Number(r[9]), pnl: Number(r[10] ?? 0),
    openedAt: Number(r[11]), closedAt: Number(r[12]), size: Number(r[13]), demo: r[14] === true };
}

export function decisions(rows) {
  const positions = new Map();
  for (const t of rows) {
    const key = t.parent || t.id, p = positions.get(key);
    if (!p) { positions.set(key, { ...t, id: key }); continue; }
    p.pnl += t.pnl; p.volume += t.volume;
    p.openedAt = Math.min(p.openedAt, t.openedAt); p.closedAt = Math.max(p.closedAt, t.closedAt);
    if (p.sl == null) p.sl = t.sl;
    if (!(p.risk > 0)) p.risk = t.risk;
  }
  const sorted = [...positions.values()].sort((a, b) => a.openedAt - b.openedAt || String(a.id).localeCompare(String(b.id)));
  const open = new Map(), out = [];
  for (const p of sorted) {
    const key = p.account + '|' + p.symbol + '|' + p.side, d = open.get(key);
    if (d && p.openedAt - d.openedAt <= SAME_DECISION_MS) {
      const volume = d.volume + p.volume;
      d.open = (d.open * d.volume + p.open * p.volume) / volume;
      d.volume = volume; d.pnl += p.pnl; d.closedAt = Math.max(d.closedAt, p.closedAt); d.orders++;
      if (p.sl == null) d.sl = null;                       // one entry without a stop means the decision was not protected
      continue;
    }
    const next = { account: p.account, symbol: p.symbol, side: p.side, volume: p.volume, open: p.open, sl: p.sl, pnl: p.pnl, size: p.size,
      openedAt: p.openedAt, closedAt: p.closedAt, orders: 1 };
    open.set(key, next); out.push(next);
  }
  for (const d of out) d.ret = d.size > 0 ? d.pnl / d.size * 100 : 0;
  return out;
}

// Marks each decision with what had just happened on the same account.
function context(list) {
  const byAccount = new Map();
  for (const d of list) (byAccount.get(d.account) ?? byAccount.set(d.account, []).get(d.account)).push(d);
  for (const group of byAccount.values()) {
    const closes = [...group].sort((a, b) => a.closedAt - b.closedAt);
    let i = 0, last = null;
    for (const d of group) {                                // group is already in opening order
      while (i < closes.length && closes[i].closedAt <= d.openedAt) last = closes[i++];
      d.prevLoss = !!last && last.pnl < 0;
      d.prevWin = !!last && last.pnl > 0;
      d.afterLoss = d.prevLoss && d.openedAt - last.closedAt <= AFTER_LOSS_MS;
      d.addsToLoser = group.some((o) => o !== d && o.symbol === d.symbol && o.side === d.side && o.openedAt < d.openedAt && o.closedAt > d.openedAt &&
        (d.side === 'buy' ? d.open < o.open : d.open > o.open));
    }
  }
}

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const variance = (a, m) => a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1);

// One lucky or unlucky trade must not create a "pattern": results are capped at the trader's own 5th and 95th percentile.
function clipper(list) {
  const s = list.map((d) => d.ret).sort((a, b) => a - b);
  const lo = s[Math.floor((s.length - 1) * 0.05)], hi = s[Math.ceil((s.length - 1) * 0.95)];
  return (x) => Math.min(hi, Math.max(lo, x));
}

export function compare(a, b, clip) {
  if (a.length < MIN_GROUP || b.length < MIN_GROUP) return null;
  const x = a.map((d) => clip(d.ret)), y = b.map((d) => clip(d.ret)), mx = mean(x), my = mean(y);
  const se = Math.sqrt(variance(x, mx) / x.length + variance(y, my) / y.length);
  const t = se > 0 ? (mx - my) / se : 0;
  return { t, diff: mx - my, a: stats(a), b: stats(b) };
}

export function stats(list) {
  if (!list.length) return { trades: 0, winRate: null, average: null, total: 0 };
  const total = list.reduce((s, d) => s + d.ret, 0);
  return { trades: list.length, winRate: Math.round(list.filter((d) => d.pnl > 0).length / list.length * 100), average: total / list.length, total };
}

export const pct = (x) => (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x).toFixed(Math.abs(x) >= 1 ? 1 : 2) + '%';
const line = (s) => `${s.trades} trades, ${s.winRate}% won, average ${pct(s.average)} of the account`;
const mins = (ms) => { const m = ms / 60_000; return m < 1 ? 'under a minute' : m < 90 ? Math.round(m) + ' minutes' : (m / 60).toFixed(1) + ' hours'; };
const SESSIONS = [['Asian hours (00:00–07:00 UTC)', 0, 7], ['London morning (07:00–13:00 UTC)', 7, 13], ['New York hours (13:00–21:00 UTC)', 13, 21], ['late evening (21:00–00:00 UTC)', 21, 24]];

export function patterns(list, spreads = {}) {
  if (list.length < MIN_TRADES) return [];
  context(list);
  const clip = clipper(list), found = [];
  const strength = (t) => Math.abs(t) >= 2.5 ? 'strong' : 'early';
  // Two named groups; `need` is how large the gap must be compared with normal noise before it is shown.
  const split = (key, a, b, aLabel, bLabel, title, need = 1.8) => {
    const c = compare(a, b, clip);
    if (!c || Math.abs(c.t) < need || Math.sign(c.diff) !== Math.sign(c.a.average - c.b.average)) return null;
    const p = { key, good: c.diff > 0, strength: strength(c.t), score: Math.abs(c.t), title: title(c.diff > 0),
      lines: [`${aLabel}: ${line(c.a)}.`, `${bLabel}: ${line(c.b)}.`] };
    found.push(p); return p;
  };

  split('after_loss', list.filter((d) => d.afterLoss), list.filter((d) => !d.afterLoss), 'Opened within 15 minutes of a loss', 'All your other trades',
    (good) => good ? 'You do well straight after a loss' : 'Trades straight after a loss are costing you');
  split('adds_to_loser', list.filter((d) => d.addsToLoser), list.filter((d) => !d.addsToLoser), 'Added while an earlier trade was losing', 'All your other trades',
    (good) => good ? 'Adding to a losing position has paid off so far' : 'Adding to a losing position is costing you');
  split('stop', list.filter((d) => d.sl != null), list.filter((d) => d.sl == null), 'With a stop loss', 'Without one',
    (good) => good ? 'Your trades with a stop do better' : 'Your trades with a stop have done worse so far');

  // Best-against-the-rest checks look at several groups, so they need a bigger gap.
  const best = (key, groups, titleGood, titleBad) => {
    const results = [];
    for (const [label, members] of groups) {
      const set = new Set(members), c = compare(members, list.filter((d) => !set.has(d)), clip);
      if (c && Math.abs(c.t) >= 2 && Math.sign(c.diff) === Math.sign(c.a.average - c.b.average)) results.push({ label, c });
    }
    for (const sign of [1, -1]) {
      const top = results.filter((r) => Math.sign(r.c.diff) === sign).sort((x, y) => Math.abs(y.c.t) - Math.abs(x.c.t))[0];
      if (!top) continue;
      found.push({ key: key + (sign > 0 ? '_best' : '_worst'), good: sign > 0, strength: strength(top.c.t), score: Math.abs(top.c.t),
        title: (sign > 0 ? titleGood : titleBad)(top.label), lines: [`${top.label}: ${line(top.c.a)}.`, `Everything else: ${line(top.c.b)}.`] });
    }
  };
  const bySymbol = new Map();
  for (const d of list) (bySymbol.get(d.symbol) ?? bySymbol.set(d.symbol, []).get(d.symbol)).push(d);
  best('market', [...bySymbol], (s) => `${s} is your strongest market`, (s) => `${s} is your weakest market`);
  best('time', SESSIONS.map(([label, from, to]) => [label, list.filter((d) => { const h = new Date(d.openedAt).getUTCHours(); return h >= from && h < to; })]),
    (s) => `You trade best in ${s}`, (s) => `You struggle in ${s}`);
  const held = (d) => d.closedAt - d.openedAt;
  best('hold', [['Trades closed within 5 minutes', list.filter((d) => held(d) < 5 * 60_000)], ['Trades held 5 to 30 minutes', list.filter((d) => held(d) >= 5 * 60_000 && held(d) < 30 * 60_000)],
    ['Trades held over 30 minutes', list.filter((d) => held(d) >= 30 * 60_000)]], (s) => `${s} are your best`, (s) => `${s} are your weakest`);
  for (const p of found) if (p.key.startsWith('hold_')) p.note = 'This describes what happened. Holding a losing trade longer would not by itself make it a winner.';

  // Habits (what the trader does, whatever the result).
  const wins = list.filter((d) => d.pnl > 0), losses = list.filter((d) => d.pnl < 0);
  if (wins.length >= MIN_GROUP && losses.length >= MIN_GROUP) {
    const w = median(wins.map(held)), l = median(losses.map(held));
    if (l >= w * 1.5 && l - w >= 5 * 60_000) found.push({ key: 'hold_losers', good: false, strength: 'strong', score: 2, title: 'You keep losing trades open longer than winning ones',
      lines: [`Typical winning trade: closed after ${mins(w)}.`, `Typical losing trade: closed after ${mins(l)}.`] });
  }
  const typical = new Map([...bySymbol].map(([s, a]) => [s, median(a.map((d) => d.volume))]));
  const sized = (a) => a.map((d) => d.volume / typical.get(d.symbol)).filter(Number.isFinite);
  const afterL = sized(list.filter((d) => d.prevLoss)), afterW = sized(list.filter((d) => d.prevWin));
  if (afterL.length >= MIN_GROUP && afterW.length >= MIN_GROUP) {
    const cap = (a) => mean(a.map((x) => Math.min(x, 5))), ratio = cap(afterL) / cap(afterW);
    if (ratio >= 1.25) found.push({ key: 'size_after_loss', good: false, strength: ratio >= 1.5 ? 'strong' : 'early', score: 2.2, title: 'You trade bigger after a loss',
      lines: [`Your size after a losing trade averages ${Math.round((ratio - 1) * 100)}% larger than after a winning trade (compared market by market).`] });
  }
  const costs = list.filter((d) => d.sl != null && spreads[d.symbol] > 0 && Math.abs(d.open - d.sl) > 0)
    .map((d) => ({ d, share: spreads[d.symbol] / Math.abs(d.open - d.sl) }));
  if (costs.length >= MIN_GROUP) {
    const share = median(costs.map((c) => Math.min(c.share, 1)));
    if (share >= 0.1) found.push({ key: 'spread_cost', good: false, strength: share >= 0.2 ? 'strong' : 'early', score: 1.9, title: 'Your stops are tight compared with the spread',
      lines: [`On a typical trade the spread is about ${Math.round(share * 100)}% of the distance to your stop, so that much of your risk is spent on cost before the market moves.`,
        `Based on ${costs.length} trades with a stop, at recent spreads.`] });
  }
  return found.sort((a, b) => b.score - a.score).map(({ score, ...p }) => p);
}

export function week(list, now) {
  const slice = (from, to) => list.filter((d) => d.closedAt > from && d.closedAt <= to);
  const cur = slice(now - 7 * DAY, now), prev = slice(now - 14 * DAY, now - 7 * DAY);
  const days = new Map();
  for (const d of cur) { const k = new Date(d.closedAt).toISOString().slice(0, 10); days.set(k, (days.get(k) ?? 0) + d.ret); }
  const sorted = [...days].sort((a, b) => b[1] - a[1]);
  return { ...stats(cur), previous: stats(prev), days: days.size, greenDays: sorted.filter(([, v]) => v > 0).length,
    bestDay: sorted.length ? { date: sorted[0][0], result: sorted[0][1] } : null,
    worstDay: sorted.length > 1 ? { date: sorted.at(-1)[0], result: sorted.at(-1)[1] } : null,
    afterLoss: cur.filter((d) => d.afterLoss).length };
}

// Challenge and funded trading is analysed on its own; practice trades are only used when there is not enough of it.
export function report(rows, { spreads = {}, now = Date.now() } = {}) {
  const real = rows.filter((t) => !t.demo);
  let list = decisions(real), includesPractice = false;
  if (list.length < MIN_TRADES && rows.length > real.length) { const all = decisions(rows); if (all.length > list.length) { list = all; includesPractice = true; } }
  context(list);
  return { trades: list.length, orders: rows.length, needed: Math.max(0, MIN_TRADES - list.length), minTrades: MIN_TRADES, includesPractice,
    overall: stats(list), week: week(list, now), patterns: patterns(list, spreads) };
}
