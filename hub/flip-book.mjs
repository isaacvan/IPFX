// Flipped book, paper test (owner request 12 Dec 2026). Runs entirely on the Oracle hub so it adds nothing to Supabase usage:
// the trade events already arrive here (/copy, sent by the engine for every Infinity trade), prices are the hub's own, and the
// results are kept in files on this server. The database is read once every 10 minutes (flip_book_traders, about 18 ms).
//
// Rules (the best setup from the 4-11 Dec replay, with the safety limits):
//   * v3 traders only, and only once their first 72 hours of trading are over;
//   * only traders whose closed result in those first 72 hours was a loss of more than $100;
//   * every new trade of theirs is taken the opposite way, as a mirror (owner's choice 16 Dec 2026, style 'mirror'):
//       - our stop is the trader's take-profit and our target is the trader's stop, and they follow the trader's changes;
//       - the size is set so reaching that stop loses $100 (at most 1 lot);
//       - a trader with no take-profit: 0.3 lots and a $300 safety stop;
//     the first version (style 'fixed', 12-15 Dec): 0.3 lots and the nearer of the trader's take-profit or a $100 loss;
//   * at most 3 flipped trades open at once, and one per trader;
//   * a trader is dropped once flipping them has lost $200 in total;
//   * no new trades on a day the book has lost $400; size halves 1,500 below the best point, quarters at 2,000, stops at 2,500.
// The flipped trade closes when the trader closes (part-closes follow), or at its own stop.
//
// Two records of every flipped trade:
//   paper  filled from the hub's live prices (the spread is paid; no commission is modelled);
//   demo   when the owner has put their TradeLocker Demo login in /etc/ipfx-flip.env, the same trade is placed on that one account
//          (demo.tradelocker.com only, and never on an account IPFX already uses) and its real fills are recorded.
// The limits are worked out on the paper record so both records take the same trades.
// It never trades real money: the TradeLocker address is fixed to the demo server and known IPFX accounts are refused.
import fs from 'node:fs';
import { join } from 'node:path';
import { INSTRUMENTS } from './price-feed.mjs';

export const DEFAULTS = { mode: 'paper', style: 'mirror', lots: 0.3, maxLots: 1, lossOver: 100, hours: 72, maxOpen: 3, perTrader: 1, dropAfter: 200,
  dailyStop: 400, maxLossPerTrade: 100, safetyStop: 300, feePerLot: null, ladder: [1500, 2000, 2500] };
const ENV_KEYS = { FLIP_MODE: 'mode', FLIP_LOTS: 'lots', FLIP_LOSS_OVER: 'lossOver', FLIP_HOURS: 'hours', FLIP_MAX_OPEN: 'maxOpen',
  FLIP_PER_TRADER: 'perTrader', FLIP_DROP_AFTER: 'dropAfter', FLIP_DAILY_STOP: 'dailyStop', FLIP_MAX_LOSS_PER_TRADE: 'maxLossPerTrade',
  FLIP_FEE_PER_LOT: 'feePerLot', FLIP_STYLE: 'style', FLIP_MAX_LOTS: 'maxLots', FLIP_SAFETY_STOP: 'safetyStop' };   // one commission per lot for every instrument; unset = the E8 table below
// E8 commission per lot, round turn, by instrument type (matches E8 trade history: XAUUSD 0.10 lot = $0.60).
export const E8_FEES = { forex: 6, metal: 6, index: 0, crypto: 0 };
export const feeFor = (cfg, symbol, lots) => {
  const rate = cfg.feePerLot != null ? cfg.feePerLot : E8_FEES[INSTRUMENTS[symbol]?.[1]] ?? 6;
  return round(-rate * lots) || 0;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TL_BASE = 'https://demo.tradelocker.com/backend-api';
// IPFX symbol -> TradeLocker name (same table as supabase/functions/_shared/tradelocker-feed.ts)
export const TL_NAMES = {
  EURUSD: 'EURUSD', GBPUSD: 'GBPUSD', USDJPY: 'USDJPY', AUDUSD: 'AUDUSD', USDCAD: 'USDCAD', USDCHF: 'USDCHF', NZDUSD: 'NZDUSD',
  GBPJPY: 'GBPJPY', EURJPY: 'EURJPY', EURGBP: 'EURGBP', EURCAD: 'EURCAD', AUDCAD: 'AUDCAD', XAUUSD: 'XAUUSD', XAGUSD: 'XAGUSD',
  XPTUSD: 'XPTUSD', XPDUSD: 'XPDUSD', SPXUSD: 'SPX500', NSXUSD: 'NAS100', DJI: 'US30', UK100: 'UK100', GER40: 'DE40', FRA40: 'F40',
  JPN225: 'JP225', US2000: 'RUS2000', BTCUSD: 'BTCUSD', ETHUSD: 'ETHUSD', ADAUSD: 'ADAUSD',
};
export const round = (v, d = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const dirOf = (side) => (side === 'buy' ? 1 : -1);
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const short = (u) => String(u).slice(0, 8);
// How a flipped trade ended, in the words of a broker's trade history.
const EXIT_TYPES = { flip_stop: 'Stop loss', flip_target: 'Take profit', trader_trade_gone: 'Trader closed', partial: 'Partial', close: 'Trader closed', manual: 'Trader closed',
  sl: 'Trader stop loss', stop_loss: 'Trader stop loss', tp: 'Trader take profit', take_profit: 'Trader take profit' };
export const exitType = (r) => EXIT_TYPES[r] || (r ? 'Trader closed (' + String(r).replace(/_/g, ' ').slice(0, 30) + ')' : 'Trader closed');
const RANGES = { today: 0, '7d': 7, '30d': 30, all: null };

export function parseEnv(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (!m) continue;
    let v = m[2]; if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}
export function configFrom(envVars) {
  const c = { ...DEFAULTS, ladder: [...DEFAULTS.ladder] };
  for (const [k, field] of Object.entries(ENV_KEYS)) {
    if (envVars[k] == null || envVars[k] === '') continue;
    if (field === 'mode') { c.mode = envVars[k] === 'off' ? 'off' : 'paper'; continue; }
    if (field === 'style') { c.style = envVars[k] === 'fixed' ? 'fixed' : 'mirror'; continue; }
    const n = Number(envVars[k]); if (Number.isFinite(n) && n >= 0) c[field] = n;
  }
  c.lots = Math.min(5, Math.max(0.01, c.lots));          // a paper test never needs more than 5 lots
  c.maxLots = Math.min(5, Math.max(0.01, c.maxLots));
  return c;
}
// Size after the drawdown ladder (measured from the book's best point). 0 = stopped.
export function ladderFactor(cfg, cum, peak) {
  const fall = peak - cum, [half, quarter, stop] = cfg.ladder;
  return fall >= stop ? 0 : fall >= quarter ? 0.25 : fall >= half ? 0.5 : 1;
}
export function sizeFor(cfg, cum, peak) {
  const f = ladderFactor(cfg, cum, peak);
  return f === 0 ? 0 : Math.max(0.01, Math.round(cfg.lots * f * 100) / 100);
}
// The flipped trade's stop: the trader's take-profit (where the flip loses) or the $ cap, whichever is nearer the entry.
export function stopFor({ side, open, lots, scale, cap, traderTp, digits = 5 }) {
  const capDist = cap / (lots * scale), d = dirOf(side);
  let dist = capDist;
  const tp = Number(traderTp);
  if (tp > 0) { const tpDist = -d * (tp - open); if (tpDist > 0 && tpDist < capDist) dist = tpDist; }
  return round(open - d * dist, digits);
}
// Mirror style: the flip's stop is the trader's take-profit and its target the trader's stop. Size so the stop loses `risk`
// (at most maxLots); with no usable take-profit, `lots` and a safety stop of `safety` dollars. A take-profit that is further
// than the safety stop at that size is never used as the stop.
export function mirrorPlan({ side, open, scale, traderTp, traderSl, risk, lots, maxLots, safety, digits = 5 }) {
  const d = dirOf(side), tp = Number(traderTp), sl = Number(traderSl);
  const tpDist = tp > 0 ? -d * (tp - open) : 0;                   // how far the trader's take-profit is against the flip
  let size = lots, stopDist = safety / (lots * scale);
  if (tpDist > 0) {
    size = Math.min(maxLots, Math.max(0.01, Math.floor((risk / (tpDist * scale)) * 100) / 100));
    stopDist = Math.min(tpDist, safety / (size * scale));
  }
  const slDist = sl > 0 ? d * (sl - open) : 0;                    // the trader's stop, in the flip's favour
  return { lots: round(size, 2), stop: round(open - d * stopDist, digits), target: slDist > 0 ? round(sl, digits) : null };
}
// The trader moved their stop or take-profit: the flip follows (the stop never further than the safety stop at its size).
export function mirrorMove(p, { traderTp, traderSl, safety }) {
  const d = dirOf(p.side), tp = Number(traderTp), sl = Number(traderSl), cap = safety / (p.lots * p.scale);
  const tpDist = tp > 0 ? -d * (tp - p.open) : 0;
  const stop = round(p.open - d * (tpDist > 0 ? Math.min(tpDist, cap) : cap), p.digits ?? 5);
  const target = sl > 0 && d * (sl - p.open) > 0 ? round(sl, p.digits ?? 5) : null;
  return { stop, target };
}
export const pnlUsd = (side, open, close, lots, scale) => dirOf(side) * (close - open) * lots * scale;

export class FlipBook {
  constructor({ quotes, rpc, risk = null, log = () => {}, stateDir, envPath = '/etc/ipfx-flip.env', now = () => Date.now(), fetchImpl = fetch, push = null }) {
    this.quotes = quotes; this.rpc = rpc; this.risk = risk; this.log = log; this.now = now; this.fetch = fetchImpl;
    this.envPath = envPath; this.statePath = stateDir ? join(stateDir, 'flip-book.json') : null; this.logPath = stateDir ? join(stateDir, 'flip-trades.jsonl') : null;
    this.cfg = { ...DEFAULTS }; this.env = {};
    this.traders = new Map();     // user id -> { f: first trade ms, e: first-72h result, a: Set(account ids) }
    this.blocked = new Set(); this.v3 = new Set(); this.tradersAt = 0; this.tradersError = null;
    this.s = { startedAt: now(), positions: {}, perTrader: {}, dropped: [], days: {}, cum: 0, peak: 0, trades: 0, skipped: {}, demo: { startBalance: null } };
    this.demo = null;             // TlDemo when a login is configured
    this.pushImpl = push; this.dirty = false;
    this.stats = { events: 0, opened: 0, closed: 0, stopped: 0, demoErrors: 0, lastError: null };
  }

  // ---------- setup ----------
  load() {
    if (!this.statePath) return;
    try { const s = JSON.parse(fs.readFileSync(this.statePath, 'utf8')); if (s && s.positions) this.s = { ...this.s, ...s }; } catch { /* first start */ }
  }
  save() {
    if (!this.statePath || !this.dirty) return;
    this.dirty = false;
    try { fs.writeFileSync(this.statePath + '.tmp', JSON.stringify(this.s)); fs.renameSync(this.statePath + '.tmp', this.statePath); }
    catch (e) { this.log('flip save failed', String(e)); }
  }
  readEnv() {
    let vars = {};
    try { vars = parseEnv(fs.readFileSync(this.envPath, 'utf8')); } catch { /* no file: paper only, default rules */ }
    this.env = vars; this.cfg = configFrom(vars);
    const login = vars.FLIP_TL_EMAIL && vars.FLIP_TL_PASSWORD && vars.FLIP_TL_SERVER
      ? { email: vars.FLIP_TL_EMAIL, password: vars.FLIP_TL_PASSWORD, server: vars.FLIP_TL_SERVER, accountId: vars.FLIP_TL_ACCOUNT_ID || null,
        block: String(vars.FLIP_TL_BLOCK || '').split(/[\s,]+/).filter(Boolean) } : null;
    const key = login ? `${login.email}|${login.server}|${login.accountId}|${login.password.length}` : null;
    if (key !== this.demoKey) { this.demoKey = key; this.demo = login ? new TlDemo({ login, fetchImpl: this.fetch, now: this.now, log: this.log }) : null; }
  }
  async loadTraders() {
    try {
      const r = await this.rpc('flip_book_traders', { p_hours: this.cfg.hours });
      this.traders = new Map((r?.traders || []).map((t) => [t.u, { f: Number(t.f), e: Number(t.e), a: new Set(t.a || []) }]));
      this.blocked = new Set((r?.blocked || []).map(String));
      if (Array.isArray(r?.v3)) this.v3 = new Set(r.v3.map(String));   // every v3 account (shadow books, hub/flip-shadow.mjs)
      this.tradersAt = this.now(); this.tradersError = null;
    } catch (e) { this.tradersError = String(e.message || e).slice(0, 160); this.log('flip traders failed', this.tradersError); }
  }
  start() {
    this.load(); this.readEnv(); this.loadTraders();
    setInterval(() => this.readEnv(), 60_000).unref();
    setInterval(() => this.loadTraders(), 600_000).unref();
    setInterval(() => this.tick(), 250).unref();
    setInterval(() => { this.syncFromRisk(); this.save(); }, 5_000).unref();
    setInterval(() => this.reconcileDemo().catch((e) => this.demoError(e)), 60_000).unref();
    setInterval(() => this.dailyNote(), 60_000).unref();
  }

  // ---------- decisions ----------
  skip(reason) { this.s.skipped[reason] = (this.s.skipped[reason] || 0) + 1; this.dirty = true; return reason; }
  openCount(u) { return Object.values(this.s.positions).filter((p) => !u || p.u === u).length; }
  // Why a trade is not flipped (null = flip it).
  reason(ev, t) {
    if (this.cfg.mode === 'off') return 'off';
    if (!t || !t.a.has(ev.a)) return 'not_v3_loser';
    if (!(t.e < -this.cfg.lossOver)) return 'first_72h_loss_too_small';
    if ((Number(ev.te) || this.now()) < t.f + this.cfg.hours * 3600_000) return 'inside_first_72h';
    if (this.s.dropped.includes(ev.u)) return 'trader_dropped';
    if ((this.s.days[dayOf(this.now())] || 0) <= -this.cfg.dailyStop) return 'daily_stop';
    if (ladderFactor(this.cfg, this.s.cum, this.s.peak) === 0) return 'drawdown_stop';
    if (this.openCount() >= this.cfg.maxOpen) return 'max_open';
    if (this.openCount(ev.u) >= this.cfg.perTrader) return 'one_per_trader';
    const q = this.quotes.get(ev.s);
    if (!q || this.now() - (q.at || 0) > 15_000) return 'no_live_price';
    return null;
  }
  onIntent(ev) {
    if (!ev || !UUID.test(String(ev.id))) return;
    this.stats.events++;
    try {
      if (ev.k === 'open') this.open(ev);
      else if (ev.k === 'close' || ev.k === 'partial') this.close(ev);
      else if (ev.k === 'modify') this.modify(ev);
    } catch (e) { this.stats.lastError = String(e).slice(0, 160); this.log('flip error', String(e)); }
  }
  open(ev) {
    if (this.s.positions[ev.id] || !UUID.test(String(ev.u)) || !UUID.test(String(ev.a))) return;
    if (!(ev.sd === 'buy' || ev.sd === 'sell') || !(Number(ev.sc) > 0) || typeof ev.s !== 'string') return;
    const t = this.traders.get(ev.u);
    const why = this.reason(ev, t);
    if (why) { if (why !== 'not_v3_loser') this.skip(why); return; }
    const q = this.quotes.get(ev.s), side = ev.sd === 'buy' ? 'sell' : 'buy';
    const scale = Number(ev.sc), digits = INSTRUMENTS[ev.s]?.[0] ?? 5, open = side === 'buy' ? q.a : q.b;
    const f = ladderFactor(this.cfg, this.s.cum, this.s.peak);
    let lots, stop, target = null;
    if (this.cfg.style === 'fixed') {
      lots = sizeFor(this.cfg, this.s.cum, this.s.peak);
      stop = stopFor({ side, open, lots, scale, cap: this.cfg.maxLossPerTrade, traderTp: ev.tp, digits });
    } else {
      ({ lots, stop, target } = mirrorPlan({ side, open, scale, traderTp: ev.tp, traderSl: ev.sl, risk: this.cfg.maxLossPerTrade * f,
        lots: Math.max(0.01, round(this.cfg.lots * f, 2)), maxLots: this.cfg.maxLots, safety: this.cfg.safetyStop * f, digits }));
    }
    const p = { id: ev.id, u: ev.u, s: ev.s, side, lots, scale, digits, open, openedAt: this.now(), traderOpen: Number(ev.p), traderTp: Number(ev.tp) || null,
      traderSl: Number(ev.sl) || null, style: this.cfg.style, exitSum: 0, exitQty: 0, stop, target, safety: this.cfg.safetyStop * f, remaining: 1, realised: 0, demo: null };
    this.s.positions[ev.id] = p; this.s.trades++; this.stats.opened++; this.dirty = true;
    this.log('flip open', short(ev.u), ev.s, side, lots, open, 'stop', p.stop, 'target', p.target);
    if (this.demo) this.demoOpen(p);
  }
  modify(ev) {
    const p = this.s.positions[ev.id]; if (!p || p.style !== 'mirror') return;
    p.traderTp = Number(ev.tp) || null; p.traderSl = Number(ev.sl) || null;
    Object.assign(p, mirrorMove(p, { traderTp: ev.tp, traderSl: ev.sl, safety: p.safety ?? this.cfg.safetyStop }));
    this.dirty = true;
  }
  close(ev) {
    const p = this.s.positions[ev.id]; if (!p) return;
    const fraction = ev.k === 'partial' ? Math.min(1, Math.max(0, Number(ev.f) || 0)) : 1;
    const q = this.quotes.get(p.s);
    const px = q ? (p.side === 'buy' ? q.b : q.a) : Number(ev.p);
    this.settle(p, px, fraction, ev.k === 'partial' ? 'partial' : String(ev.r || 'close'));
  }
  // Close all (fraction 1) or part of what is left.
  settle(p, px, fraction, reason) {
    const part = fraction >= 1 ? p.remaining : p.remaining * fraction;
    p.realised += pnlUsd(p.side, p.open, px, p.lots * part, p.scale);
    p.exitSum = (p.exitSum || 0) + px * part; p.exitQty = (p.exitQty || 0) + part;
    if (this.demo && p.demo?.positionId && !p.demo.closed) this.demoClose(p, p.remaining - part < 1e-9 ? 0 : round(p.lots * part, 2));
    p.remaining -= part;
    if (p.remaining > 1e-9) { this.dirty = true; return; }
    p.fee = feeFor(this.cfg, p.s, p.lots);
    const res = round(p.realised + p.fee), day = dayOf(this.now());          // the book counts results after commission
    this.s.cum = round(this.s.cum + res); this.s.peak = Math.max(this.s.peak, this.s.cum);
    this.s.days[day] = round((this.s.days[day] || 0) + res);
    this.s.perTrader[p.u] = round((this.s.perTrader[p.u] || 0) + res);
    if (this.s.perTrader[p.u] <= -this.cfg.dropAfter && !this.s.dropped.includes(p.u)) { this.s.dropped.push(p.u); this.log('flip trader dropped', short(p.u)); }
    p.close = p.exitQty > 0 ? round(p.exitSum / p.exitQty, p.digits ?? 5) : px; p.closedAt = this.now(); p.reason = reason; p.result = round(p.realised);
    delete this.s.positions[p.id];
    if (!(p.demoSending || p.demo?.positionId) || p.demo?.closed) this.record(p);
    else this.s.awaitingDemo = { ...(this.s.awaitingDemo || {}), [p.id]: p };
    this.stats.closed++; this.dirty = true;
    this.log('flip close', short(p.u), p.s, reason, 'result', res, 'book', this.s.cum);
  }
  record(p) {
    if (!this.logPath) return;
    const row = { id: p.id, trader: short(p.u), symbol: p.s, side: p.side, lots: p.lots, open: p.open, close: p.close, opened_at: new Date(p.openedAt).toISOString(),
      closed_at: new Date(p.closedAt).toISOString(), reason: p.reason, stop: p.stop, tp: p.target ?? null, style: p.style ?? 'fixed', paper_usd: p.result, fee: p.fee ?? 0, digits: p.digits ?? 5,
      demo: p.demo ? { open: p.demo.px ?? null, close: p.demo.closePx ?? null, usd: p.demo.usd ?? null, error: p.demo.error ?? null } : null };
    try { fs.appendFileSync(this.logPath, JSON.stringify(row) + '\n'); } catch (e) { this.log('flip log failed', String(e)); }
  }
  // Each flipped trade's own stop, checked on every price.
  tick() {
    for (const p of Object.values(this.s.positions)) {
      const q = this.quotes.get(p.s); if (!q || this.now() - (q.at || 0) > 15_000) continue;
      const px = p.side === 'buy' ? q.b : q.a;
      if (p.side === 'buy' ? px <= p.stop : px >= p.stop) { this.stats.stopped++; this.settle(p, px, 1, 'flip_stop'); }
      else if (p.target && (p.side === 'buy' ? px >= p.target : px <= p.target)) { this.stats.targets = (this.stats.targets || 0) + 1; this.settle(p, px, 1, 'flip_target'); }
    }
  }
  // A close that never reached the hub (a restart): the trader's trade has left the position watcher while its account is still watched.
  syncFromRisk() {
    const r = this.risk; if (!r || !r.lastFull || this.now() - r.lastFull > 120_000) return;
    for (const p of Object.values(this.s.positions)) {
      const acct = this.traders.get(p.u); if (!acct) continue;
      if (r.trades.has(p.id) || this.now() - p.openedAt < 15_000) { p.goneSince = null; continue; }
      const watched = [...acct.a].some((a) => r.accounts.has(a));
      if (!watched) continue;
      p.goneSince ??= this.now();
      if (this.now() - p.goneSince > 15_000) {
        const q = this.quotes.get(p.s);
        if (q) this.settle(p, p.side === 'buy' ? q.b : q.a, 1, 'trader_trade_gone');
      }
    }
  }

  // ---------- demo account ----------
  demoError(e) { this.stats.demoErrors++; this.stats.lastError = String(e.message || e).slice(0, 160); this.log('flip demo', this.stats.lastError); }
  async demoOpen(p) {
    p.demoSending = true;
    try {
      const d = this.demo; await d.ready(this.blocked);
      if (this.s.demo.startBalance == null && d.balance != null) this.s.demo.startBalance = d.balance;
      p.demo = { ...(await d.open(p)) };
      if (!p.demo.positionId) p.demo.error = 'fill not found';
    } catch (e) { p.demo = { error: String(e.message || e).slice(0, 120) }; this.demoError(e); }
    p.demoSending = false; this.dirty = true;
    // the trader closed while the order was on its way: close the demo trade too
    if (p.closedAt) { if (p.demo?.positionId) await this.demoClose(p, 0); else { delete this.s.awaitingDemo?.[p.id]; this.record(p); } }
  }
  async demoClose(p, qty) {
    try {
      const fill = await this.demo.close(p.demo.positionId, qty);
      if (qty === 0 || !qty) this.finishDemo(p, fill?.price ?? null);
    } catch (e) {
      // already closed at the broker (its own stop): find the closing fill
      const fill = await this.demo.closingFill(p.demo.positionId).catch(() => null);
      if (fill) this.finishDemo(p, fill.price); else { p.demo.error = String(e.message || e).slice(0, 120); this.demoError(e); }
    }
  }
  finishDemo(p, px) {
    p.demo.closed = true; p.demo.closePx = px;
    if (px != null && p.demo.px != null) p.demo.usd = round(pnlUsd(p.side, p.demo.px, px, p.lots, p.scale));
    if (this.s.awaitingDemo?.[p.id]) { delete this.s.awaitingDemo[p.id]; this.record(p); }
    this.dirty = true;
  }
  // Once a minute: positions the broker's stop closed, and the account balance.
  async reconcileDemo() {
    if (!this.demo) return;
    await this.demo.ready(this.blocked);
    const open = await this.demo.positionIds();
    for (const p of [...Object.values(this.s.positions), ...Object.values(this.s.awaitingDemo || {})]) {
      if (!p.demo?.positionId || p.demo.closed) continue;
      if (open.has(p.demo.positionId)) { if (p.closedAt) await this.demoClose(p, 0); continue; }   // a close that failed earlier
      const fill = await this.demo.closingFill(p.demo.positionId).catch(() => null);
      if (fill) { p.demo.brokerClosed = true; this.finishDemo(p, fill.price); }
    }
    await this.demo.refreshBalance();
    if (this.s.demo.startBalance == null && this.demo.balance != null) { this.s.demo.startBalance = this.demo.balance; this.dirty = true; }
  }

  // ---------- reporting ----------
  dailyNote() {
    const d = new Date(this.now()), today = dayOf(this.now());
    if (d.getUTCHours() !== 7 || this.s.notedDay === today) return;
    this.s.notedDay = today; this.dirty = true;
    const topic = this.env.NTFY_TOPIC; if (!topic) return;
    const y = dayOf(this.now() - 86_400_000), yres = this.s.days[y] || 0;
    const demo = this.demo?.balance != null && this.s.demo.startBalance != null ? `\nDemo account: ${fmt(this.demo.balance - this.s.demo.startBalance)} since the start.` : '';
    const msg = `Yesterday: ${fmt(yres)}. Since the start: ${fmt(this.s.cum)} from ${this.s.trades} trades (worst fall ${fmt(this.s.cum - this.s.peak)} now, ${this.openCount()} open, ${this.s.dropped.length} traders dropped).${demo}`;
    const send = this.pushImpl || ((title, body) => this.fetch('https://ntfy.sh/' + topic, { method: 'POST', headers: { Title: title, Priority: 'low', Tags: 'chart_with_upwards_trend' }, body, signal: AbortSignal.timeout(10_000) }));
    Promise.resolve(send('Flipped book (paper)', msg)).catch(() => {});
  }
  // Public (/health): counts only. Private (/flip, hub secret): the full picture.
  summary() {
    return { mode: this.cfg.mode, demo: this.demo ? (this.demo.ok ? 'connected' : 'not connected') : 'none', traders: this.traders.size, open: this.openCount(),
      trades: this.s.trades, tradersAgeS: this.tradersAt ? Math.round((this.now() - this.tradersAt) / 1000) : null, tradersError: this.tradersError, ...this.stats };
  }
  report() {
    let recent = [];
    try { recent = fs.readFileSync(this.logPath, 'utf8').trim().split('\n').slice(-50).map((l) => JSON.parse(l)); } catch { /* none yet */ }
    const eligible = [...this.traders.entries()].filter(([u, t]) => t.e < -this.cfg.lossOver && !this.s.dropped.includes(u)).length;
    return { rules: this.cfg, startedAt: new Date(this.s.startedAt).toISOString(), result: this.s.cum, bestPoint: this.s.peak, fallFromBest: round(this.s.cum - this.s.peak),
      trades: this.s.trades, days: this.s.days, open: Object.values(this.s.positions).map((p) => ({ trader: short(p.u), symbol: p.s, side: p.side, lots: p.lots, open: p.open, stop: p.stop, tp: p.target ?? null, demo: p.demo?.px ?? null })),
      eligibleTraders: eligible, dropped: this.s.dropped.map(short), perTrader: Object.fromEntries(Object.entries(this.s.perTrader).map(([u, v]) => [short(u), v])),
      skipped: this.s.skipped, demo: { configured: !!this.demo, connected: !!this.demo?.ok, balance: this.demo?.balance ?? null, startBalance: this.s.demo.startBalance,
        error: this.demo?.error ?? null }, recent };
  }
  // The trade history page (team workspace): every closed flip in the range like a broker's history, plus open flips at the live price.
  trades(range = '7d') {
    const days = Object.hasOwn(RANGES, range) ? RANGES[range] : 7, now = this.now();
    const from = days == null ? 0 : days === 0 ? Date.parse(dayOf(now)) : now - days * 86_400_000;
    let rows = [];
    try {
      rows = fs.readFileSync(this.logPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((r) => r && Date.parse(r.closed_at) >= from);
    } catch { /* no trades yet */ }
    const closed = rows.reverse().slice(0, 2000).map((r) => {
      const fee = Number(r.fee) || 0, pnl = Number(r.paper_usd) || 0;
      return { id: String(r.id).slice(0, 8), trader: r.trader, symbol: r.symbol, side: r.side, lots: r.lots, digits: r.digits ?? 5,
        openedAt: r.opened_at, open: r.open, stop: r.stop, tp: r.tp ?? null, closedAt: r.closed_at, close: r.close, exitType: exitType(r.reason),
        fee, swap: 0, pnl, net: round(pnl + fee), demoUsd: r.demo?.usd ?? null };
    });
    const open = Object.values(this.s.positions).map((p) => {
      const q = this.quotes.get(p.s), mark = q ? (p.side === 'buy' ? q.b : q.a) : null;
      const live = mark == null ? null : round(p.realised + pnlUsd(p.side, p.open, mark, p.lots * p.remaining, p.scale));
      return { id: p.id.slice(0, 8), trader: short(p.u), symbol: p.s, side: p.side, lots: round(p.lots * p.remaining, 2), digits: p.digits ?? 5,
        openedAt: new Date(p.openedAt).toISOString(), open: p.open, stop: p.stop, tp: p.target ?? null, mark, priceAgeS: q ? Math.round((now - (q.at || 0)) / 1000) : null, pnl: live };
    });
    const sum = (k) => round(closed.reduce((a, r) => a + (Number(r[k]) || 0), 0));
    return { at: new Date(now).toISOString(), range: Object.hasOwn(RANGES, range) ? range : '7d', mode: this.cfg.mode,
      summary: { trades: closed.length, won: closed.filter((r) => r.net > 0).length, pnl: sum('pnl'), fee: sum('fee'), swap: 0, net: sum('net'), amount: round(closed.reduce((a, r) => a + r.lots, 0), 2),
        openPnl: round(open.reduce((a, r) => a + (r.pnl || 0), 0)) },
      book: { result: this.s.cum, bestPoint: this.s.peak, fallFromBest: round(this.s.cum - this.s.peak), trades: this.s.trades, startedAt: new Date(this.s.startedAt).toISOString(),
        eligible: [...this.traders.entries()].filter(([u, t]) => t.e < -this.cfg.lossOver && !this.s.dropped.includes(u)).length, dropped: this.s.dropped.length,
        nextLots: sizeFor(this.cfg, this.s.cum, this.s.peak), nextRisk: round(this.cfg.maxLossPerTrade * ladderFactor(this.cfg, this.s.cum, this.s.peak)), today: this.s.days[dayOf(now)] || 0 },
      rules: { style: this.cfg.style, maxLots: this.cfg.maxLots, safetyStop: this.cfg.safetyStop, lots: this.cfg.lots, maxOpen: this.cfg.maxOpen, lossOver: this.cfg.lossOver, hours: this.cfg.hours, dropAfter: this.cfg.dropAfter, dailyStop: this.cfg.dailyStop,
        maxLossPerTrade: this.cfg.maxLossPerTrade, feePerLot: this.cfg.feePerLot },
      open, closed };
  }
}
const fmt = (v) => (v >= 0 ? '+$' : '-$') + Math.abs(Math.round(v)).toLocaleString('en-GB');

// TradeLocker demo account (demo.tradelocker.com only). Logs in with the owner's demo login, picks the account, maps instruments.
export class TlDemo {
  constructor({ login, fetchImpl = fetch, now = () => Date.now(), log = () => {} }) {
    this.login = login; this.fetch = fetchImpl; this.now = now; this.log = log;
    this.tok = null; this.tokAt = 0; this.acct = null; this.inst = new Map(); this.ok = false; this.error = null; this.balance = null; this.cfg = null;
  }
  async req(path, init = {}, auth = true) {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) { headers.Authorization = 'Bearer ' + this.tok.accessToken; if (this.acct) headers.accNum = String(this.acct.accNum); }
    const r = await this.fetch(TL_BASE + path, { ...init, headers, signal: AbortSignal.timeout(8_000) });
    const raw = await r.text();
    const body = (() => { try { return JSON.parse(raw.replace(/("(?:id|accountId|tradableInstrumentId|orderId|positionId)"\s*:\s*)(-?\d{16,})(?=\s*[,}])/g, '$1"$2"')); } catch { return {}; } })();
    if (r.status === 401 && auth) this.tok = null;
    if (!r.ok) throw new Error(`TL ${r.status} ${path.split('?')[0].replace(/\d{5,}/g, '#')}`);
    return body?.d ?? body;
  }
  async ready(blocked) {
    if (this.tok && this.acct && this.now() - this.tokAt < 20 * 60_000) return;
    try {
      if (this.tok?.refreshToken && this.acct) {
        try { const t = await this.req('/auth/jwt/refresh', { method: 'POST', body: JSON.stringify({ refreshToken: this.tok.refreshToken }) }, false); this.tok = { accessToken: t.accessToken, refreshToken: t.refreshToken }; this.tokAt = this.now(); return; }
        catch { this.tok = null; }
      }
      const t = await this.req('/auth/jwt/token', { method: 'POST', body: JSON.stringify({ email: this.login.email, password: this.login.password, server: this.login.server }) }, false);
      if (!t?.accessToken) throw new Error('TL login refused');
      this.tok = { accessToken: t.accessToken, refreshToken: t.refreshToken }; this.tokAt = this.now(); this.acct = null;
      const list = (await this.req('/auth/jwt/all-accounts')).accounts || [];
      // The owner's E8 account is under the same TradeLocker login and is also on the demo server, so the account is never
      // guessed: it must be named exactly (FLIP_TL_ACCOUNT_ID), must not look like E8, and must not be one IPFX already uses.
      if (!this.login.accountId) throw new Error('refused: FLIP_TL_ACCOUNT_ID is not set');
      const pick = list.filter((a) => String(a.id) === String(this.login.accountId) || String(a.accNum) === String(this.login.accountId));
      if (pick.length !== 1) throw new Error('refused: the TradeLocker Demo account was not found on this login');
      const a0 = pick[0], ids = [String(a0.id), String(a0.accNum)];
      if (ids.some((x) => blocked?.has(x) || this.login.block?.includes(x))) throw new Error('refused: this account is already used by IPFX (E8, books or the price feed)');
      if (/e8/i.test(`${a0.name ?? ''} ${a0.brokerName ?? ''} ${a0.server ?? ''} ${this.login.server}`)) throw new Error('refused: this looks like an E8 account');
      this.acct = { id: String(a0.id), accNum: String(a0.accNum) }; this.balance = Number(a0.accountBalance) || null;
      const instruments = (await this.req(`/trade/accounts/${this.acct.id}/instruments`)).instruments || [];
      const byName = new Map(instruments.map((i) => [String(i.name || '').toUpperCase(), i]));
      this.inst.clear();
      for (const [sym, name] of Object.entries(TL_NAMES)) {
        const row = byName.get(name) || byName.get(sym) || instruments.find((i) => String(i.name || '').toUpperCase().startsWith(name));
        const route = (row?.routes || []).find((r) => String(r.type).toUpperCase() === 'TRADE') || row?.routes?.[0];
        if (row && route) this.inst.set(sym, { id: String(row.tradableInstrumentId ?? row.id), route: Number(route.id) });
      }
      this.cfg = await this.req('/trade/config');
      this.ok = true; this.error = null;
      this.log('flip demo connected', this.inst.size, 'instruments');
    } catch (e) { this.ok = false; this.error = String(e.message || e).slice(0, 160); throw e; }
  }
  rows(data, key) {
    const cols = (this.cfg?.[key + 'Config']?.columns || []).map((c) => c.id), raw = data?.[key] || [];
    return raw.map((r) => (Array.isArray(r) ? Object.fromEntries(cols.map((c, i) => [c, r[i]])) : r));
  }
  async open(p) {
    const i = this.inst.get(p.s); if (!i) throw new Error('symbol not on the demo account: ' + p.s);
    const body = { qty: p.lots, routeId: i.route, side: p.side, validity: 'IOC', type: 'market', price: 0, tradableInstrumentId: Number(i.id),
      strategyId: 'ipfxflip_' + p.id.replace(/-/g, '').slice(0, 20), stopLoss: p.stop, stopLossType: 'absolute',
      ...(p.target ? { takeProfit: p.target, takeProfitType: 'absolute' } : {}) };
    const r = await this.req(`/trade/accounts/${this.acct.id}/orders`, { method: 'POST', body: JSON.stringify(body) });
    const orderId = String(r?.orderId ?? r?.id ?? '');
    const fill = await this.findFill((o) => (orderId && String(o.id) === orderId) || o.strategyId === body.strategyId);
    return { orderId, positionId: fill?.positionId ? String(fill.positionId) : null, px: fill ? Number(fill.avgPrice) : null, at: this.now() };
  }
  async close(positionId, qty) {
    await this.req(`/trade/positions/${encodeURIComponent(positionId)}`, { method: 'DELETE', body: JSON.stringify({ qty: qty > 0 ? qty : 0 }) });
    return qty > 0 ? null : this.closingFill(positionId);
  }
  async closingFill(positionId) {
    const o = await this.findFill((x) => String(x.positionId) === String(positionId) && !(x.isOpen === true || String(x.isOpen) === 'true'));
    return o ? { price: Number(o.avgPrice) } : null;
  }
  async findFill(match, waits = [150, 400, 900, 1500]) {
    for (const w of waits) {
      await new Promise((r) => setTimeout(r, w));
      try {
        const list = this.rows(await this.req(`/trade/accounts/${this.acct.id}/ordersHistory`), 'ordersHistory')
          .filter((o) => String(o.status || '').toLowerCase() === 'filled' && Number(o.avgPrice) > 0 && match(o))
          .sort((a, b) => Number(b.lastModified || 0) - Number(a.lastModified || 0));
        if (list[0]) return list[0];
      } catch { /* try again */ }
    }
    return null;
  }
  async positionIds() {
    const rows = this.rows(await this.req(`/trade/accounts/${this.acct.id}/positions`), 'positions');
    return new Set(rows.map((r) => String(r.id ?? r.positionId)));
  }
  async refreshBalance() {
    const list = (await this.req('/auth/jwt/all-accounts')).accounts || [];
    const a = list.find((x) => String(x.id) === this.acct.id);
    if (a) this.balance = Number(a.accountBalance) || this.balance;
  }
}
