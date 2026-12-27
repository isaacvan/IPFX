// Trades the signals minute by minute on bid and ask. Rules of the house, all of them against the strategy:
//   - a decision on a completed bar acts at the open of the next minute;
//   - buys pay the ask and sells get the bid, stops and market orders also slip;
//   - a price that jumps past a stop fills where it jumped to;
//   - a minute that touches both the stop and the target counts as the stop;
//   - commission, and a financing charge for each night held, come out of every trade.
// Results are in R: multiples of the money risked between entry and the first stop.
import { tradingDay } from './market.mjs';
import { minutes } from './signals.mjs';

export const SWAP_PER_YEAR = 0.02; // financing charged on every position held overnight, either direction

export function simulate(ctx, spec, sig, inst, { costMultiplier = 1, from = 0, to = ctx.bars.length } = {}) {
  const { q, bars, first } = ctx;
  const trades = [], marks = new Map(), worst = new Map(); // day -> open R at the close / at its worst
  const stats = { ambiguous: 0, skippedTightStop: 0 };
  const perDay = new Map();
  const extra = costMultiplier - 1;
  const spreadExtra = (k) => (extra > 0 ? (extra * (q.ao[k] - q.bo[k])) / 2 : 0);
  let i = Math.max(from, sig.warmup, 1);
  while (i < to - 1 && i < bars.length - 1) {
    const side = sig.long[i] ? 1 : sig.short[i] ? -1 : 0;
    if (!side || !sig.allowed[i] || (sig.long[i] && sig.short[i])) { i++; continue; }
    const k = first[i + 1];
    if (k >= q.n) break;
    const day = tradingDay(q.time[k]);
    if (spec.max_trades_per_day && (perDay.get(day) || 0) >= spec.max_trades_per_day) { i++; continue; }

    const slip = (price) => (price * inst.slippageBps * costMultiplier) / 10_000;
    const open = side > 0 ? q.ao[k] : q.bo[k];
    const entry = open + side * (slip(open) + spreadExtra(k));
    let dist = 0;
    if (spec.stop.type === 'atr') dist = sig.stopAtr[i] == null ? 0 : spec.stop.value * sig.stopAtr[i];
    else if (spec.stop.type === 'pips') dist = spec.stop.value * inst.pip;
    else if (spec.stop.type === 'percent') dist = (spec.stop.value / 100) * entry;
    else { const level = side > 0 ? sig.swing.lo[i] : sig.swing.hi[i]; dist = level == null ? 0 : side * (entry - level); }
    const spread = q.ao[k] - q.bo[k];
    if (!(dist > 2 * spread)) { if (dist > 0) stats.skippedTightStop++; i++; continue; }
    let stop = entry - side * dist;
    let target = null;
    if (spec.target.type === 'rr') target = entry + side * spec.target.value * dist;
    else if (spec.target.type === 'atr') target = sig.targetAtr[i] == null ? null : entry + side * spec.target.value * sig.targetAtr[i];
    else if (spec.target.type === 'pips') target = entry + side * spec.target.value * inst.pip;
    else if (spec.target.type === 'percent') target = entry * (1 + (side * spec.target.value) / 100);

    // the price a position can be closed at: bid for buys, ask for sells
    const cO = side > 0 ? q.bo : q.ao, cH = side > 0 ? q.bh : q.al, cL = side > 0 ? q.bl : q.ah, cC = side > 0 ? q.bc : q.ac;
    const R = (px) => (side * (px - entry)) / dist;
    let j = i + 1, m = k, exit = null, reason = null, mae = 0, mfe = 0, nights = 0, lastDay = day, movedToEntry = false;
    const exitSig = side > 0 ? sig.longExit : sig.shortExit;
    let exitAtBarOpen = false;
    for (; m < q.n; m++) {
      const d = tradingDay(q.time[m]);
      if (d !== lastDay) {
        marks.set(lastDay, (marks.get(lastDay) || 0) + R(cC[m - 1]));
        const weekday = ((lastDay + 3) % 7) + 1;
        nights += weekday === 3 ? 3 : 1; // Wednesday night carries the weekend, as brokers charge it
        lastDay = d;
      }
      // a new signal bar has started: act on what the finished one said
      if (j + 1 < first.length && m === first[j + 1]) {
        const timeUp = spec.max_bars && j - i >= spec.max_bars;
        if (exitSig[j] || timeUp || sig.sessionOver[j]) {
          exit = cO[m] - side * (slip(cO[m]) + spreadExtra(m)); reason = exitSig[j] ? 'rule' : timeUp ? 'time' : 'session'; exitAtBarOpen = true;
          j++;
          break;
        }
        if (spec.trail.type !== 'none') {
          const back = spec.trail.type === 'pips' ? spec.trail.value * inst.pip : sig.trailAtr[j] == null ? null : spec.trail.value * sig.trailAtr[j];
          if (back != null) { const level = bars[j].close - side * back; if (side * (level - stop) > 0) stop = level; }
        }
        j++;
      }
      const gapStop = side * (cO[m] - stop) <= 0, gapTarget = target != null && side * (cO[m] - target) >= 0;
      const hitStop = side * (cL[m] - stop) <= 0, hitTarget = target != null && side * (cH[m] - target) >= 0;
      if (gapStop) { exit = cO[m] - side * (slip(cO[m]) + spreadExtra(m)); reason = 'stop_gap'; }
      else if (gapTarget) { exit = cO[m] - side * spreadExtra(m); reason = 'target'; }
      else if (hitStop) { exit = stop - side * (slip(stop) + spreadExtra(m)); reason = 'stop'; if (hitTarget) stats.ambiguous++; }
      else if (hitTarget) { exit = target - side * spreadExtra(m); reason = 'target'; }
      const low = exit != null ? (reason.startsWith('stop') ? R(exit) : reason === 'target' && gapTarget ? 0 : R(cL[m])) : R(cL[m]);
      if (low < mae) mae = low;
      if (low < (worst.get(lastDay) || 0)) worst.set(lastDay, low);
      if (exit != null) break;
      const high = R(cH[m]);
      if (high > mfe) mfe = high;
      if (spec.breakeven_at_r && !movedToEntry && high >= spec.breakeven_at_r) { movedToEntry = true; if (side * (entry - stop) > 0) stop = entry; }
    }
    if (exit == null) break; // still open when the data ends: not counted
    const commission = inst.commission(entry) * costMultiplier;
    const swap = (nights * entry * SWAP_PER_YEAR * costMultiplier) / 365;
    const r = R(exit) - (commission + swap) / dist;
    const costR = (spread * costMultiplier + slip(entry) + (reason === 'target' ? 0 : slip(exit)) + commission + swap) / dist;
    perDay.set(day, (perDay.get(day) || 0) + 1);
    trades.push({
      symbol: inst.symbol, side, entryTime: q.time[k], exitTime: q.time[m] + 60, entry, exit, r, costR, reason, nights,
      maeR: Math.min(mae, r, 0), mfeR: Math.max(mfe, r, 0), adx: sig.adx[i], stopDist: dist,
    });
    // the bar holding the exit may signal the next trade when it closes; after an exit at a bar's open, the bar before it may
    i = exitAtBarOpen ? j - 1 : Math.max(i + 1, j);
    if (exitAtBarOpen && exitSig[i] === 1 && !(side > 0 ? sig.short[i] : sig.long[i])) i++;
  }
  return { trades, marks, worst, stats };
}

export { minutes };
