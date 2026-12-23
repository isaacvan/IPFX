// Flip test shadow books (owner's choice 22 Dec 2026). PAPER ONLY: these books never place an order anywhere.
//
// Why: a walk-forward check (trader-research, 22 Dec) found that the live flip book's way of choosing whom to flip (a loss of more
// than $100 in a trader's first 72 hours) lost money in both test periods, while three ideas kept the same sign in both:
// flip every v3 trade, flip gold only, flip trades that add to a losing position. None was significant on its own, and the check
// looked at about 20 splits of the same data, so they are tested FORWARD here, in real time, where a decision cannot see the future.
//
// The live flip book (hub/flip-book.mjs) carries on unchanged as the control. Each shadow book sees the same /copy events and the
// same hub prices, at the moment they arrive, and keeps its own paper record. Every decision uses only what is known at that moment:
// the event itself, the trader's positions still open, and the book's own results so far.
//
//   A  'all_gold_nas'   every v3 trade on XAUUSD or NSXUSD (no 72-hour filter)
//   B  'adding_loser'   only v3 trades that add to a position of the trader's that is losing at the new entry price
//   C  'control_ghost'  the control's own selection with no limits, so the trades its limits skip still have a result
// A and B: mirror style as the control (our stop = the trader's take-profit, our target = the trader's stop, both follow changes),
// half the control's risk ($50 per flip, $150 safety stop) and twice its slots (6 open, 2 per trader), so the same total risk.
// A flip a book's limits skip is still followed as a 'ghost' and its result recorded, so the limits can be judged without bias.
//
// Decision rule, written down before any result (22 Dec 2026): after 28 days AND 300 closed flips for a variant, adopt it only if
// (1) it is positive after fees overall, (2) positive in each half of its flips (by close time), and (3) beats the control over
// the same dates. No rule is tuned before then.
//
// Also kept for honest replays later: every trade event with the trader's stop and take-profit at that moment, the delay from the
// trader's fill to the hub, and the hub's own bid/ask when it arrived (flip-events.jsonl).
import fs from 'node:fs';
import { join } from 'node:path';
import { INSTRUMENTS } from './price-feed.mjs';
import { mirrorPlan, mirrorMove, pnlUsd, feeFor, ladderFactor, round } from './flip-book.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const short = (u) => String(u).slice(0, 8);
const HALF = { lots: 0.15, maxLots: 1, risk: 50, safety: 150, maxOpen: 6, perTrader: 2, dropAfter: 100, dailyStop: 200, ladder: [750, 1000, 1250] };
export const BOOKS = [
  { key: 'A', name: 'all_gold_nas', label: 'Every v3 gold and NAS100 trade', ...HALF,
    pick: (ev, x) => x.v3 && (ev.s === 'XAUUSD' || ev.s === 'NSXUSD') },
  { key: 'B', name: 'adding_loser', label: 'Only trades that add to a losing position', ...HALF,
    pick: (ev, x) => x.v3 && x.addingLoser },
  { key: 'C', name: 'control_ghost', label: "The control's selection, no limits", lots: 0.3, maxLots: 1, risk: 100, safety: 300,
    maxOpen: Infinity, perTrader: Infinity, dropAfter: Infinity, dailyStop: Infinity, ladder: [Infinity, Infinity, Infinity], noLimits: true,
    pick: (ev, x) => x.controlPick },
];
export const RULE = { days: 28, flips: 300,
  text: 'After 28 days and 300 closed flips: adopt a variant only if it is positive after fees overall, positive in each half, and beats the control over the same dates.' };

// Is the new entry adding to one of the trader's positions that is losing at this price? Same account, instrument and direction.
export function addsToLoser(open, ev) {
  const d = ev.sd === 'buy' ? 1 : -1, px = Number(ev.p);
  return Object.values(open).some((o) => o.a === ev.a && o.s === ev.s && o.sd === ev.sd && Number.isFinite(o.p) && d * (px - o.p) < 0);
}
// The decision rule, from closed (non-ghost) flips of one book and the control's closed flips since the same start.
export function judge(rows, controlNet, startedAt, now) {
  const net = rows.reduce((a, r) => a + r.net, 0), h = Math.floor(rows.length / 2);
  const first = rows.slice(0, h).reduce((a, r) => a + r.net, 0), second = rows.slice(h).reduce((a, r) => a + r.net, 0);
  const days = (now - startedAt) / 86_400_000;
  const ready = days >= RULE.days && rows.length >= RULE.flips;
  const checks = { positive: net > 0, bothHalves: rows.length >= 2 && first > 0 && second > 0, beatsControl: net > controlNet };
  return { flips: rows.length, net: round(net), firstHalf: round(first), secondHalf: round(second), days: round(days, 1), controlNet: round(controlNet), ...checks,
    verdict: !ready ? 'collecting' : checks.positive && checks.bothHalves && checks.beatsControl ? 'meets the rule' : 'fails the rule' };
}

export class FlipShadow {
  constructor({ quotes, control, risk = null, log = () => {}, stateDir, now = () => Date.now(), push = null }) {
    Object.assign(this, { quotes, control, risk, log, now, push });
    this.statePath = stateDir ? join(stateDir, 'flip-shadow.json') : null;
    this.logPath = stateDir ? join(stateDir, 'flip-shadow-trades.jsonl') : null;
    this.eventsPath = stateDir ? join(stateDir, 'flip-events.jsonl') : null;
    this.s = { startedAt: now(), open: {}, books: {} };
    for (const b of BOOKS) this.s.books[b.key] = this.blank();
    this.dirty = false; this.stats = { events: 0, journalled: 0, lastError: null };
  }
  blank() { return { positions: {}, ghosts: {}, perTrader: {}, dropped: [], days: {}, cum: 0, peak: 0, trades: 0, ghostTrades: 0, ghostNet: 0, skipped: {} }; }
  load() {
    if (!this.statePath) return;
    try {
      const s = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (s && s.books) { this.s = { ...this.s, ...s }; for (const b of BOOKS) this.s.books[b.key] ??= this.blank(); }
    } catch { /* first start */ }
  }
  save() {
    if (!this.statePath || !this.dirty) return;
    this.dirty = false;
    try { fs.writeFileSync(this.statePath + '.tmp', JSON.stringify(this.s)); fs.renameSync(this.statePath + '.tmp', this.statePath); }
    catch (e) { this.log('flip shadow save failed', String(e)); }
  }
  start() {
    this.load();
    setInterval(() => this.tick(), 250).unref();
    setInterval(() => { this.sync(); this.save(); }, 5_000).unref();
    setInterval(() => this.dailyNote(), 60_000).unref();
  }

  // ---------- events ----------
  onIntent(ev) {
    if (!ev || !UUID.test(String(ev.id))) return;
    this.stats.events++;
    try {
      this.journal(ev);
      if (ev.k === 'open') this.open(ev);
      else if (ev.k === 'close' || ev.k === 'partial') this.close(ev);
      else if (ev.k === 'modify') this.modify(ev);
    } catch (e) { this.stats.lastError = String(e).slice(0, 160); this.log('flip shadow error', String(e)); }
  }
  journal(ev) {
    if (!this.eventsPath) return;
    const q = typeof ev.s === 'string' ? this.quotes.get(ev.s) : null, at = this.now();
    const row = { at, te: Number(ev.te) || null, delayMs: Number(ev.te) ? at - Number(ev.te) : null, k: ev.k, id: ev.id, u: ev.u, a: ev.a, s: ev.s ?? null, sd: ev.sd ?? null,
      v: ev.v ?? null, p: ev.p ?? null, sl: ev.sl ?? null, tp: ev.tp ?? null, f: ev.f ?? null, r: ev.r ?? null,
      bid: q?.b ?? null, ask: q?.a ?? null, quoteAgeMs: q ? at - (q.at || 0) : null };
    try { fs.appendFileSync(this.eventsPath, JSON.stringify(row) + '\n'); this.stats.journalled++; } catch (e) { this.stats.lastError = String(e).slice(0, 160); }
  }
  context(ev) {
    const c = this.control, t = c?.traders?.get(ev.u);
    const v3 = !!(c?.v3?.has(String(ev.a)) || t?.a?.has(ev.a));
    const controlPick = !!(t && t.a.has(ev.a) && t.e < -(c.cfg?.lossOver ?? 100) && (Number(ev.te) || this.now()) >= t.f + (c.cfg?.hours ?? 72) * 3600_000);
    return { v3, controlPick, addingLoser: addsToLoser(this.s.open, ev) };
  }
  why(book, ev) {
    const B = this.s.books[book.key], cur = Object.values(B.positions);
    if (B.dropped.includes(ev.u)) return 'trader_dropped';
    if ((B.days[dayOf(this.now())] || 0) <= -book.dailyStop) return 'daily_stop';
    if (ladderFactor(book, B.cum, B.peak) === 0) return 'drawdown_stop';
    if (cur.length >= book.maxOpen) return 'max_open';
    if (cur.filter((p) => p.u === ev.u).length >= book.perTrader) return 'per_trader';
    return null;
  }
  open(ev) {
    if (!UUID.test(String(ev.u)) || !UUID.test(String(ev.a)) || !(ev.sd === 'buy' || ev.sd === 'sell') || !(Number(ev.sc) > 0) || typeof ev.s !== 'string') return;
    const x = this.context(ev);
    this.s.open[ev.id] = { a: ev.a, s: ev.s, sd: ev.sd, p: Number(ev.p), at: this.now() };   // after the check: it must not count itself
    this.dirty = true;
    const q = this.quotes.get(ev.s);
    if (!q || this.now() - (q.at || 0) > 15_000) return;
    for (const book of BOOKS) {
      const B = this.s.books[book.key];
      if (B.positions[ev.id] || B.ghosts[ev.id] || !book.pick(ev, x)) continue;
      const skip = this.why(book, ev);
      if (skip) B.skipped[skip] = (B.skipped[skip] || 0) + 1;
      const p = this.plan(book, B, ev, q, skip ? 1 : ladderFactor(book, B.cum, B.peak));
      if (skip) { p.ghost = skip; B.ghosts[ev.id] = p; } else { B.positions[ev.id] = p; B.trades++; }
    }
  }
  plan(book, B, ev, q, f) {
    const side = ev.sd === 'buy' ? 'sell' : 'buy', scale = Number(ev.sc), digits = INSTRUMENTS[ev.s]?.[0] ?? 5, open = side === 'buy' ? q.a : q.b;
    const { lots, stop, target } = mirrorPlan({ side, open, scale, traderTp: ev.tp, traderSl: ev.sl, risk: book.risk * f,
      lots: Math.max(0.01, round(book.lots * f, 2)), maxLots: book.maxLots, safety: book.safety * f, digits });
    const at = this.now();
    return { id: ev.id, u: ev.u, a: ev.a, s: ev.s, side, lots, scale, digits, open, openedAt: at, stop, target, safety: book.safety * f,
      traderOpen: Number(ev.p) || null, traderTp: Number(ev.tp) || null, traderSl: Number(ev.sl) || null,
      delayMs: Number(ev.te) ? at - Number(ev.te) : null, remaining: 1, realised: 0, exitSum: 0, exitQty: 0 };
  }
  each(id, fn) {
    for (const book of BOOKS) {
      const B = this.s.books[book.key];
      if (B.positions[id]) fn(book, B, B.positions[id]);
      if (B.ghosts[id]) fn(book, B, B.ghosts[id]);
    }
  }
  modify(ev) {
    if (this.s.open[ev.id]) this.dirty = true;
    this.each(ev.id, (_b, _B, p) => {
      p.traderTp = Number(ev.tp) || null; p.traderSl = Number(ev.sl) || null;
      Object.assign(p, mirrorMove(p, { traderTp: ev.tp, traderSl: ev.sl, safety: p.safety }));
      this.dirty = true;
    });
  }
  close(ev) {
    const partial = ev.k === 'partial', fraction = partial ? Math.min(1, Math.max(0, Number(ev.f) || 0)) : 1;
    if (!partial) delete this.s.open[ev.id];
    this.dirty = true;
    this.each(ev.id, (book, B, p) => {
      const q = this.quotes.get(p.s), px = q ? (p.side === 'buy' ? q.b : q.a) : Number(ev.p);
      this.settle(book, B, p, px, fraction, partial ? 'partial' : String(ev.r || 'close'));
    });
  }
  settle(book, B, p, px, fraction, reason) {
    const part = fraction >= 1 ? p.remaining : p.remaining * fraction;
    p.realised += pnlUsd(p.side, p.open, px, p.lots * part, p.scale);
    p.exitSum += px * part; p.exitQty += part; p.remaining -= part;
    if (p.remaining > 1e-9) { this.dirty = true; return; }
    const fee = feeFor({ feePerLot: this.control?.cfg?.feePerLot ?? null }, p.s, p.lots), net = round(p.realised + fee), day = dayOf(this.now());
    if (p.ghost) { delete B.ghosts[p.id]; B.ghostTrades++; B.ghostNet = round(B.ghostNet + net); }
    else {
      delete B.positions[p.id];
      B.cum = round(B.cum + net); B.peak = Math.max(B.peak, B.cum); B.days[day] = round((B.days[day] || 0) + net);
      B.perTrader[p.u] = round((B.perTrader[p.u] || 0) + net);
      if (B.perTrader[p.u] <= -book.dropAfter && !B.dropped.includes(p.u)) B.dropped.push(p.u);
    }
    this.record(book, p, px, reason, fee, net);
    this.dirty = true;
  }
  record(book, p, px, reason, fee, net) {
    if (!this.logPath) return;
    const row = { book: book.key, ghost: p.ghost || null, id: p.id, trader: short(p.u), symbol: p.s, side: p.side, lots: p.lots, open: p.open,
      close: p.exitQty > 0 ? round(p.exitSum / p.exitQty, p.digits) : px, opened_at: new Date(p.openedAt).toISOString(), closed_at: new Date(this.now()).toISOString(),
      reason, stop: p.stop, tp: p.target ?? null, trader_open: p.traderOpen, delay_ms: p.delayMs, paper_usd: round(p.realised), fee, net, digits: p.digits };
    try { fs.appendFileSync(this.logPath, JSON.stringify(row) + '\n'); } catch (e) { this.stats.lastError = String(e).slice(0, 160); }
  }
  tick() {
    for (const book of BOOKS) {
      const B = this.s.books[book.key];
      for (const p of [...Object.values(B.positions), ...Object.values(B.ghosts)]) {
        const q = this.quotes.get(p.s); if (!q || this.now() - (q.at || 0) > 15_000) continue;
        const px = p.side === 'buy' ? q.b : q.a;
        if (p.side === 'buy' ? px <= p.stop : px >= p.stop) this.settle(book, B, p, px, 1, 'flip_stop');
        else if (p.target && (p.side === 'buy' ? px >= p.target : px <= p.target)) this.settle(book, B, p, px, 1, 'flip_target');
      }
    }
  }
  // A close that never reached the hub (a restart): the trader's trade has left the position watcher while its account is watched.
  sync() {
    const r = this.risk; if (!r || !r.lastFull || this.now() - r.lastFull > 120_000) return;
    const gone = (id, a, at) => !r.trades.has(id) && r.accounts.has(a) && this.now() - at > 15_000;
    for (const [id, o] of Object.entries(this.s.open)) {
      if (!gone(id, o.a, o.at)) { o.goneSince = null; continue; }
      o.goneSince ??= this.now();
      if (this.now() - o.goneSince > 15_000) { delete this.s.open[id]; this.dirty = true; }
    }
    for (const book of BOOKS) {
      const B = this.s.books[book.key];
      for (const p of [...Object.values(B.positions), ...Object.values(B.ghosts)]) {
        if (!gone(p.id, p.a, p.openedAt)) { p.goneSince = null; continue; }
        p.goneSince ??= this.now();
        const q = this.quotes.get(p.s);
        if (this.now() - p.goneSince > 15_000 && q) this.settle(book, B, p, p.side === 'buy' ? q.b : q.a, 1, 'trader_trade_gone');
      }
    }
    const cut = this.now() - 14 * 86_400_000;                     // a trade open two weeks with no close: forget it
    for (const [id, o] of Object.entries(this.s.open)) if (o.at < cut) { delete this.s.open[id]; this.dirty = true; }
  }

  // ---------- reporting ----------
  rows() {
    try { return fs.readFileSync(this.logPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); }
    catch { return []; }
  }
  controlNetSince(ms) {
    let net = 0;
    try {
      for (const l of fs.readFileSync(this.control.logPath, 'utf8').split('\n')) {
        if (!l) continue; const r = JSON.parse(l);
        if (Date.parse(r.closed_at) >= ms) net += (Number(r.paper_usd) || 0) + (Number(r.fee) || 0);
      }
    } catch { /* no control trades yet */ }
    return round(net);
  }
  summary() {
    const rows = this.rows(), controlNet = this.controlNetSince(this.s.startedAt), now = this.now();
    const books = BOOKS.map((b) => {
      const B = this.s.books[b.key], mine = rows.filter((r) => r.book === b.key && !r.ghost), ghosts = rows.filter((r) => r.book === b.key && r.ghost);
      const delays = mine.map((r) => r.delay_ms).filter((d) => Number.isFinite(d)).sort((x, y) => x - y);
      return { key: b.key, name: b.name, label: b.label, result: B.cum, bestPoint: B.peak, trades: mine.length, won: mine.filter((r) => r.net > 0).length,
        open: Object.keys(B.positions).length, ghostsOpen: Object.keys(B.ghosts).length, ghostTrades: ghosts.length, ghostNet: round(ghosts.reduce((a, r) => a + r.net, 0)),
        skipped: B.skipped, dropped: B.dropped.length, medianDelayMs: delays.length ? delays[delays.length >> 1] : null,
        rule: b.key === 'C' ? null : judge(mine, controlNet, this.s.startedAt, now),
        limits: b.noLimits ? 'none' : { risk: b.risk, safety: b.safety, maxOpen: b.maxOpen, perTrader: b.perTrader, dropAfter: b.dropAfter, dailyStop: b.dailyStop } };
    });
    return { startedAt: new Date(this.s.startedAt).toISOString(), paperOnly: true, controlNet, rule: RULE.text, books, tracking: Object.keys(this.s.open).length, v3Accounts: this.control?.v3?.size ?? 0, ...this.stats };
  }
  dailyNote() {
    const d = new Date(this.now()), today = dayOf(this.now());
    if (d.getUTCHours() !== 7 || this.s.notedDay === today) return;
    this.s.notedDay = today; this.dirty = true;
    const topic = this.control?.env?.NTFY_TOPIC; if (!topic && !this.push) return;
    const s = this.summary(), f = (v) => (v >= 0 ? '+$' : '-$') + Math.abs(Math.round(v)).toLocaleString('en-GB');
    const msg = `Since ${s.startedAt.slice(0, 10)} — control ${f(s.controlNet)}; ` + s.books.map((b) => `${b.key} ${f(b.result)} (${b.trades})`).join(', ') + '. Paper only.';
    const send = this.push || ((title, body) => fetch('https://ntfy.sh/' + topic, { method: 'POST', headers: { Title: title, Priority: 'low', Tags: 'test_tube' }, body, signal: AbortSignal.timeout(10_000) }));
    Promise.resolve(send('Flip variants (paper)', msg)).catch(() => {});
  }
}
