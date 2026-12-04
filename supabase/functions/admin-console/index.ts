// ============================================================
// IPFX Capital — admin-console Edge Function
//
// Powers the admin/verification page. Every action requires the
// caller to be listed in public.admins (fail-closed). Uses the
// service role internally so the browser never holds it.
//
// Actions (POST JSON):
//   { action:"overview" }
//       -> { is_admin, traders:[...] } for every trader/account
//   { action:"set_mirror", user_id, enabled, metaapi_account_id?, region?, volume_multiplier? }
//       -> enable/disable live mirroring for one trader
//   { action:"payout_create", account_id }
//       -> snapshot current owed into a pending payout
//   { action:"payout_mark_paid", payout_id }
//   { action:"set_split", user_id, profit_split_pct }
//   { action:"trader_flags" }
//       -> { flags:[...] } one severity-sorted triage row per trader who
//          needs attention today, merging breach proximity, behavioural
//          vetoes, KYC/jurisdiction/investigation state, shared-IP leads
//          and crowded-book exposure into a single view
//   { action:"trade_safety_review", status?:"open"|"reviewed"|"dismissed" }
//       -> { flags:[...] } persisted per-trade flags written by the
//          trade_safety_flags DB trigger (unusual size, missing stop,
//          risk-cap breach, cap-hugging, drawdown swing, revenge sizing)
//   { action:"trade_safety_mark", flag_id, status:"reviewed"|"dismissed"|"open" }
//       -> mark one trade_safety_flags row reviewed/dismissed
// ============================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { allowRequest, readJsonObject, RequestError, requestId, safeErrorCode } from "../_shared/request-guards.ts";
import { sendLifecycleEmail } from "../_shared/lifecycle-email.ts";
import { insertAccountFromPreset, rootPresetId } from "../_shared/provisioning.ts";
import { IDENTITY_STOP_REASON } from "../_shared/infinity-auto-approval.mjs";
import { classifyTrader } from "../_shared/trader-risk.ts";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "https://ipfxcapital.com",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const err = (m: string, s = 400) => json({ ok: false, error: m }, s);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENTITY_FIELDS = "legal_first_name,legal_middle_names,legal_last_name,date_of_birth,phone_e164,address_line_1,address_line_2,city,region,postal_code,country_code,nationality_code";
// What the review queues show by default. Date of birth, phone and street address never leave the server until the
// owner clicks "Show details" (kyc_identity_reveal: owner + MFA, rate limited, audited first).
// deno-lint-ignore no-explicit-any
function maskIdentity(i: any) {
  if (!i) return null;
  const born = typeof i.date_of_birth === "string" ? Date.parse(i.date_of_birth + "T12:00:00Z") : NaN;
  const phone = String(i.phone_e164 ?? "");
  return {
    user_id: i.user_id ?? null, legal_first_name: i.legal_first_name ?? null, legal_last_name: i.legal_last_name ?? null,
    age: Number.isFinite(born) ? Math.floor((Date.now() - born) / 31_557_600_000) : null,
    phone_hint: phone.length >= 4 ? "\u2022\u2022\u2022\u2022" + phone.slice(-3) : null,
    city: i.city ?? null, country_code: i.country_code ?? null, nationality_code: i.nationality_code ?? null, masked: true,
  };
}

// deno-lint-ignore no-explicit-any
type Db = any;
// deno-lint-ignore no-explicit-any
type Trade = any;

function tokenAal(token: string): string | null {
  try {
    const raw = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = raw + '='.repeat((4 - raw.length % 4) % 4);
    return String(JSON.parse(atob(padded)).aal ?? '');
  } catch (_) { return null; }
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const stddev = (xs: number[]) => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};

// Bucket a UTC hour (0-23) into the FX session it falls in.
function sessionOf(hourUtc: number): "Asia" | "London" | "Overlap" | "New York" | "Off-hours" {
  if (hourUtc >= 0 && hourUtc < 8) return "Asia";
  if (hourUtc >= 8 && hourUtc < 13) return "London";
  if (hourUtc >= 13 && hourUtc < 17) return "Overlap";
  if (hourUtc >= 17 && hourUtc < 22) return "New York";
  return "Off-hours";
}

// ============================================================
// buildStrategyProfile — reconstructs a trader's playbook purely from
// their own trade records: which instruments, which side, how they use
// SL/TP, how long they hold, when they trade, how they size positions,
// and whether their behaviour shows martingale sizing or revenge
// trading after a loss. Everything here is derived, not self-reported.
// ============================================================
function buildStrategyProfile(allTrades: Trade[]) {
  const trades = [...allTrades].sort((a, b) => new Date(a.opened_at).getTime() - new Date(b.opened_at).getTime());
  const closed = trades.filter((t) => t.status === "closed" && t.closed_at && t.pnl !== null);
  const n = closed.length;

  if (n === 0) {
    return {
      trades_total: trades.length, trades_closed: 0,
      summary_text: trades.length
        ? "No closed trades yet — not enough history to infer a strategy."
        : "This account has not placed any trades.",
    };
  }

  // --- symbol breakdown ---
  const bySymbol = new Map<string, Trade[]>();
  for (const t of closed) { const k = t.symbol; if (!bySymbol.has(k)) bySymbol.set(k, []); bySymbol.get(k)!.push(t); }
  const symbolBreakdown = [...bySymbol.entries()].map(([symbol, ts]) => {
    const wins = ts.filter((t) => Number(t.pnl) > 0).length;
    const pnl = ts.reduce((s, t) => s + Number(t.pnl), 0);
    return { symbol, trades: ts.length, pct: r2((ts.length / n) * 100), win_rate: r2((wins / ts.length) * 100), total_pnl: r2(pnl) };
  }).sort((a, b) => b.trades - a.trades);
  const topSymbolPct = symbolBreakdown[0]?.pct ?? 0;

  // --- side bias ---
  const buys = closed.filter((t) => t.side === "buy").length;
  const sideBias = { buy_pct: r2((buys / n) * 100), sell_pct: r2(((n - buys) / n) * 100) };

  // --- SL/TP usage & planned R:R (distance as % of entry price, scale-free across instruments) ---
  const withSl = trades.filter((t) => t.sl !== null);
  const withTp = trades.filter((t) => t.tp !== null);
  const slDist: number[] = [], tpDist: number[] = [], rr: number[] = [];
  for (const t of trades) {
    const entry = Number(t.open_price);
    if (!entry) continue;
    const sD = t.sl !== null ? Math.abs(entry - Number(t.sl)) / entry * 100 : null;
    const tD = t.tp !== null ? Math.abs(Number(t.tp) - entry) / entry * 100 : null;
    if (sD !== null) slDist.push(sD);
    if (tD !== null) tpDist.push(tD);
    if (sD !== null && tD !== null && sD > 0) rr.push(tD / sD);
  }

  // --- hold time ---
  const holdMins = closed.map((t) => (new Date(t.closed_at).getTime() - new Date(t.opened_at).getTime()) / 60000);
  const avgHold = mean(holdMins), medHold = median(holdMins);
  const style = avgHold < 15 ? "scalper" : avgHold < 240 ? "intraday trader" : avgHold < 2880 ? "swing trader" : "position trader";

  // --- session activity ---
  const sessionCounts: Record<string, number> = { Asia: 0, London: 0, Overlap: 0, "New York": 0, "Off-hours": 0 };
  for (const t of closed) sessionCounts[sessionOf(new Date(t.opened_at).getUTCHours())]++;
  const sessionPct = Object.fromEntries(Object.entries(sessionCounts).map(([k, v]) => [k, r2((v / n) * 100)]));
  const dominantSession = Object.entries(sessionCounts).sort((a, b) => b[1] - a[1])[0][0];

  // --- position sizing & martingale detection ---
  const vols = closed.map((t) => Number(t.volume));
  const avgVol = mean(vols), volStd = stddev(vols);
  let martingaleOpportunities = 0, martingaleHits = 0;
  for (let i = 0; i < closed.length - 1; i++) {
    const cur = closed[i], next = closed[i + 1];
    if (Number(cur.pnl) < 0) {
      martingaleOpportunities++;
      if (Number(next.volume) > Number(cur.volume) * 1.3) martingaleHits++;
    }
  }
  const martingaleScore = martingaleOpportunities ? r2((martingaleHits / martingaleOpportunities) * 100) : 0;

  // --- cadence & revenge-trading detection ---
  let revengeCount = 0, gapOpportunities = 0;
  const gapMins: number[] = [];
  for (let i = 0; i < closed.length - 1; i++) {
    const cur = closed[i], next = closed[i + 1];
    const gap = (new Date(next.opened_at).getTime() - new Date(cur.closed_at).getTime()) / 60000;
    if (gap >= 0) { gapMins.push(gap); gapOpportunities++; }
    if (Number(cur.pnl) < 0 && gap >= 0 && gap < 5 && Number(next.volume) >= Number(cur.volume)) revengeCount++;
  }
  const revengePct = gapOpportunities ? r2((revengeCount / gapOpportunities) * 100) : 0;
  const avgGapMins = mean(gapMins);

  // --- discipline: how trades actually closed ---
  const reasonCounts: Record<string, number> = { sl: 0, tp: 0, manual: 0, breach: 0 };
  for (const t of closed) { const r = t.close_reason || "manual"; reasonCounts[r] = (reasonCounts[r] ?? 0) + 1; }
  const ruleBasedPct = r2(((reasonCounts.sl + reasonCounts.tp) / n) * 100);

  // --- overall performance ---
  const wins = closed.filter((t) => Number(t.pnl) > 0);
  const losses = closed.filter((t) => Number(t.pnl) < 0);
  const grossWin = wins.reduce((s, t) => s + Number(t.pnl), 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + Number(t.pnl), 0));
  const winRate = r2((wins.length / n) * 100);
  const profitFactor = grossLoss > 0 ? r2(grossWin / grossLoss) : null;
  const bestWin = wins.length ? Math.max(...wins.map((t) => Number(t.pnl))) : 0;
  const consistencyPct = grossWin > 0 ? r2((bestWin / grossWin) * 100) : 0; // % of all profit from one trade

  // --- plain-English summary ---
  const parts: string[] = [];
  parts.push(`Primarily a ${style} (avg hold ${avgHold < 60 ? Math.round(avgHold) + "m" : (avgHold / 60).toFixed(1) + "h"})`);
  if (symbolBreakdown.length) parts.push(`trading mostly ${symbolBreakdown[0].symbol} (${symbolBreakdown[0].pct}% of trades)`);
  parts.push(`most active in the ${dominantSession} session (${sessionPct[dominantSession]}%)`);
  parts.push(`${sideBias.buy_pct > 60 ? "long-biased" : sideBias.sell_pct > 60 ? "short-biased" : "balanced long/short"}`);
  if (withSl.length / trades.length > 0.8) parts.push(`consistently uses stop-losses (${r2((withSl.length / trades.length) * 100)}% of orders)`);
  else if (withSl.length / trades.length < 0.3) parts.push(`rarely sets a stop-loss (only ${r2((withSl.length / trades.length) * 100)}% of orders) — a real risk flag`);
  if (rr.length) parts.push(`planned R:R averages 1:${mean(rr).toFixed(2)}`);
  if (martingaleScore > 40) parts.push(`⚠ shows martingale-like sizing — volume increases after a loss ${martingaleScore}% of the time`);
  if (revengePct > 20) parts.push(`⚠ shows revenge-trading signs — re-entered within 5 minutes of a loss, at equal/larger size, ${revengePct}% of the time`);
  if (consistencyPct > 50) parts.push(`⚠ ${consistencyPct}% of total profit came from a single trade — win rate may not be repeatable`);

  return {
    trades_total: trades.length, trades_closed: n,
    win_rate: winRate, profit_factor: profitFactor,
    symbol_breakdown: symbolBreakdown, top_symbol_concentration_pct: topSymbolPct,
    side_bias: sideBias,
    sl_usage_pct: r2((withSl.length / trades.length) * 100),
    tp_usage_pct: r2((withTp.length / trades.length) * 100),
    avg_sl_distance_pct: slDist.length ? r2(mean(slDist)) : null,
    avg_tp_distance_pct: tpDist.length ? r2(mean(tpDist)) : null,
    avg_planned_rr: rr.length ? r2(mean(rr)) : null,
    hold_time: { avg_minutes: r2(avgHold), median_minutes: r2(medHold), style },
    session_activity: sessionPct, dominant_session: dominantSession,
    sizing: { avg_volume: r2(avgVol), volume_stddev: r2(volStd), martingale_score_pct: martingaleScore, martingale_flag: martingaleScore > 40 },
    cadence: { avg_gap_minutes: r2(avgGapMins), revenge_trade_pct: revengePct, revenge_flag: revengePct > 20 },
    discipline: { close_reasons: reasonCounts, rule_based_close_pct: ruleBasedPct },
    consistency_pct: consistencyPct,
    summary_text: parts.join("; ") + ".",
  };
}

function dailyPerformance(allTrades: Trade[], startingBalance: number) {
  const byDay = new Map<string, number>();
  for (const trade of allTrades) {
    if (trade.status !== "closed" || !trade.closed_at || trade.pnl === null) continue;
    const day = new Date(trade.closed_at).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) || 0) + Number(trade.pnl));
  }
  const dates = [...byDay.keys()].sort();
  if (!dates.length || !(startingBalance > 0)) return { points: [], sharpe_ratio: null, calendar_days: 0 };
  const first = new Date(`${dates[0]}T00:00:00Z`).getTime();
  const last = new Date(`${dates.at(-1)}T00:00:00Z`).getTime();
  const points: { day: string; pnl: number; cumulative_pnl: number }[] = [];
  const returns: number[] = [];
  let cumulative = 0;
  for (let t = first; t <= last && points.length < 366; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    const pnl = byDay.get(day) || 0;
    const before = startingBalance + cumulative;
    if (!(before > 0)) break;
    returns.push(pnl / before);
    cumulative += pnl;
    points.push({ day, pnl: r2(pnl), cumulative_pnl: r2(cumulative) });
  }
  const avg = mean(returns);
  const volatility = stddev(returns);
  const sharpe = points.length >= 30 && byDay.size >= 20 && volatility > 0
    ? r2(Math.sqrt(365) * avg / volatility) : null;
  return { points, sharpe_ratio: sharpe, calendar_days: points.length };
}

// ============================================================
// computeReadiness — deterministic, fail-closed scoring of whether a
// trader's history is statistically solid enough to trust with mirrored
// signals. Every number here is a named, standard statistical/quant
// formula (a t-test on out-of-sample trade P&L; the classic
// first-passage probability of a random walk with drift hitting one
// barrier before another) — not a trained model, not a black box, so
// it can be checked by hand. All probabilities are ESTIMATES from a
// normal/Brownian approximation of trade P&L; real return
// distributions have fatter tails than this assumes, so read outputs
// as directional confidence, not exact odds. Fails closed: any
// missing or insufficient data returns mirror_ready:false with a
// stated reason, never a fabricated number.
// ============================================================

const MIN_TRADES = 30;          // floor to compute anything at all
const READY_TRADES = 150;       // recommended minimum before "ready"
const READY_DAYS = 60;          // recommended minimum calendar span
const READY_T_STAT = 2.33;      // ~99% one-sided confidence bar, checked out-of-sample
const MAX_CONSISTENCY_PCT = 25; // no single trade may be > 25% of gross profit
const PAYOUT_TARGET_FRACTION = 0.01; // "first payout" defined as 1% of starting balance realized

// Standard normal CDF (Abramowitz-Stegun erf approximation).
function normalCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * y);
}

// P(a Brownian-motion-with-drift walk hits +targetUp before -targetDown),
// given per-trade mean mu and stdev sigma. Classic first-passage formula
// used for risk-of-ruin calculations; degrades to the fair-walk ratio
// targetDown/(targetUp+targetDown) as mu -> 0.
function passageProbability(mu: number, sigma: number, targetUp: number, targetDown: number): number | null {
  if (!(sigma > 0) || !(targetUp > 0) || !(targetDown > 0)) return null;
  const clampExp = (x: number) => Math.exp(Math.max(-700, Math.min(700, x)));
  if (Math.abs(mu) < 1e-9) return targetDown / (targetUp + targetDown);
  const k = 2 * mu / (sigma * sigma);
  const num = 1 - clampExp(-k * targetDown);
  const den = 1 - clampExp(-k * (targetUp + targetDown));
  if (Math.abs(den) < 1e-12) return mu > 0 ? 1 : 0;
  return Math.max(0, Math.min(1, num / den));
}

// Did floating loss inside a trade ever reach the daily-loss or overall drawdown floor? Uses the worst price each trade is recorded to have
// seen (ipfx_trade_lows, observed from our own ticks). It measures each trade on its own: the closed balance when it opened plus that
// trade's worst floating loss, so other trades open at the same time are not added.
// The overall floor follows the account's rule: peak closed balance minus the allowance (trailing), or the start minus the allowance (static).
// "hit" is true when any recorded price reached the floor, false only when every trade's whole life was recorded and none did, and
// null (unknown) otherwise: a missing or part-recorded trade must never read as "not hit".
type TradeLow = { low: number; at: string | null; openPrice: number; scannedUntil: string | null; incomplete: boolean };
function drawdownCheck(a: Record<string, unknown>, trades: Record<string, unknown>[], lows: Map<string, TradeLow>, historyTruncated = false) {
  const num = (v: unknown) => Number(v ?? 0);
  const start = num(a.starting_balance), ddAllow = start * num(a.max_drawdown_pct) / 100, dlAllow = start * num(a.daily_loss_pct) / 100;
  if (!(start > 0) || !(ddAllow > 0)) return null;
  const closed = trades.filter((t) => t.status === "closed" && t.closed_at).sort((x, y) => Date.parse(String(x.closed_at)) - Date.parse(String(y.closed_at)));
  const balAt = (ms: number) => { let b = start, peak = start; for (const t of closed) { if (Date.parse(String(t.closed_at)) > ms) break; b += num(t.pnl); peak = Math.max(peak, b); } return { b, peak }; };
  const trailing = String(a.drawdown_mode ?? "static") !== "static";
  let checked = 0, partlyChecked = 0, notChecked = 0;
  const openFreshAfter = Date.now() - 5 * 60_000;
  let worstDaily: { margin: number; trade: unknown; low: number } | null = null, worstOverall: { margin: number; trade: unknown; low: number } | null = null;
  for (const t of trades) {
    const l = lows.get(String(t.id));
    // A low measured from a different entry price belongs to a different position.
    if (!l || !Number.isFinite(l.low) || l.openPrice !== num(t.open_price)) { notChecked++; continue; }
    const needUntil = t.status === "closed" ? Date.parse(String(t.closed_at)) : openFreshAfter;
    if (!l.incomplete && Date.parse(String(l.scannedUntil)) >= needUntil) checked++; else partlyChecked++;
    const opened = Date.parse(String(t.opened_at)), vol = num(t.volume);
    const loss = Math.min(0, l.low * vol);
    const worst = balAt(opened).b + loss;
    const lowAt = l.at ? Date.parse(l.at) : opened, d = new Date(lowAt);
    const dayStartMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const dailyFloor = balAt(dayStartMs - 1).b - dlAllow;
    const peak = trailing ? balAt(opened).peak : start;
    const overallFloor = peak - ddAllow;
    const md = worst - dailyFloor, mo = worst - overallFloor;
    if (!worstDaily || md < worstDaily.margin) worstDaily = { margin: md, trade: t.id, low: loss };
    if (!worstOverall || mo < worstOverall.margin) worstOverall = { margin: mo, trade: t.id, low: loss };
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const unproven = partlyChecked > 0 || notChecked > 0 || historyTruncated;
  const verdict = (reached: boolean) => reached ? true : unproven ? null : false;
  return {
    trades_checked: checked, trades_partly_checked: partlyChecked, trades_not_checked: notChecked, history_truncated: historyTruncated,
    mode: trailing ? "trailing closed balance" : "static",
    daily_loss_allowance: r2(dlAllow), overall_drawdown_allowance: r2(ddAllow),
    daily: worstDaily ? { hit: verdict(worstDaily.margin <= 0), closest_margin: r2(worstDaily.margin), floating_loss_in_that_trade: r2(worstDaily.low), trade_id: worstDaily.trade } : null,
    overall: worstOverall ? { hit: verdict(worstOverall.margin <= 0), closest_margin: r2(worstOverall.margin), floating_loss_in_that_trade: r2(worstOverall.low), trade_id: worstOverall.trade } : null,
  };
}

// The same boxes the trader sees on their Challenge tab ("every box must be ticked at the same time"), so the team can tell who can
// actually move up. Read-only: it only reads progress and the qualification / counted-profit functions the engine itself uses.
// deno-lint-ignore no-explicit-any
async function stageChecklist(db: any, a: Record<string, unknown>, openTrades: number): Promise<{ title: string; items: { done: boolean; text: string }[]; ready: boolean; v2?: boolean; review_required?: boolean } | null> {
  if (a.status !== "active" && a.status !== "passed") return null;
  // Infinity v3 (December rules, 1 Dec 2026): show exactly what infinity_v3_progress checks, from the run's own rules
  // snapshot (including dated amendments such as Stage 1's winning days), so this list can never disagree with the pass.
  if (a.rules_version === "infinity_v3") {
    const { data: p, error } = await db.rpc("infinity_v2_progress", { p_account: a.id });
    if (error || !p) throw new Error("V3_PROGRESS_UNAVAILABLE");
    const r = (p.rules ?? {}) as Record<string, unknown>, unmet: string[] = Array.isArray(p.unmet) ? p.unmet : [];
    const ok = (code: string) => !unmet.includes(code), money = (v: unknown) => "$" + Number(v ?? 0).toFixed(2);
    const start = Number(a.starting_balance ?? 0), stg = Number(a.stage), items: { done: boolean; text: string }[] = [];
    if (Number(r.target_pct) > 0) {
      const cap = r.daily_profit_cap_pct != null ? ` (at most ${money(start * Number(r.daily_profit_cap_pct) / 100)} a day counts)` : "";
      items.push({ done: ok("PROFIT_TARGET"), text: `Counted profit ${money(p.counted_profit)} of ${money(p.target)}${cap}` });
    }
    if (Number(r.min_trading_days) > 0) {
      const minDay = r.min_day_profit_pct != null ? ` of at least ${Number(r.min_day_profit_pct)}% (${money(start * Number(r.min_day_profit_pct) / 100)})` : "";
      items.push({ done: ok("TRADING_DAYS"), text: stg === 1 ? `${p.days}/${r.min_trading_days} winning days${minDay}` : `${p.days}/${r.min_trading_days} trading days` });
    }
    if (Number(r.min_counted_trades) > 0) items.push({ done: ok("COUNTED_TRADES"), text: `${p.n}/${r.min_counted_trades} counted trades` });
    if (r.stage_score != null) items.push({ done: ok("STAGE_SCORE"), text: `Stage score ${p.score == null ? "not yet measurable" : Number(p.score).toFixed(2)} / ${r.stage_score}` });
    if (r.lifetime_score != null) items.push({ done: ok("LIFETIME_SCORE"), text: `Lifetime score ${p.lifetime_score == null ? "not yet measurable" : Number(p.lifetime_score).toFixed(2)} / ${r.lifetime_score}` });
    if (r.best_day_share != null) items.push({ done: ok("BEST_DAY"), text: `Best day ${p.best_day_share == null ? "n/a" : (Number(p.best_day_share) * 100).toFixed(1) + "%"} of counted profit (maximum ${(Number(r.best_day_share) * 100).toFixed(0)}%)` });
    if (r.top3_share != null) items.push({ done: ok("TOP_TRADES"), text: `3 biggest wins ${p.top3_share == null ? "n/a" : (Number(p.top3_share) * 100).toFixed(1) + "%"} of counted profit (maximum ${(Number(r.top3_share) * 100).toFixed(0)}%)` });
    if (stg === 4) items.push({ done: ok("PERFORMANCE_BREACH"), text: "Last trades within the performance limit" });
    items.push({ done: ok("NOT_FLAT"), text: "No open positions or pending orders" });
    items.push({ done: ok("INTEGRITY_REVIEW"), text: "Integrity review clear" });
    if (stg === 2) items.push({ done: ok("IDENTITY_VERIFICATION"), text: "Identity verified (needed for Stage 3)" });
    return { title: `Infinity v3 — Stage ${a.stage}`, items, ready: p.eligible === true, v2: true, review_required: p.integrity_hold === true };
  }
  if(a.rules_version === "infinity_v2") {
    const {data:p,error}=await db.rpc("infinity_v2_progress",{p_account:a.id});if(error||!p)throw new Error("V2_SCORE_UNAVAILABLE");
    const r=p.rules,items:{done:boolean;text:string}[]=[];
    if(r.target_pct)items.push({done:Number(p.counted_profit)>=Number(p.target),text:`Counted profit $${Number(p.counted_profit).toFixed(2)} of $${Number(p.target).toFixed(2)}`});
    if(r.min_counted_trades)items.push({done:p.n>=r.min_counted_trades,text:`${p.n}/${r.min_counted_trades} counted trades`});
    if(r.stage_score!=null)items.push({done:p.score>=r.stage_score,text:`Stage score ${Number(p.score).toFixed(3)} / ${r.stage_score}`});
    if(r.combined_score!=null)items.push({done:p.combined_score>=r.combined_score,text:`Combined score ${Number(p.combined_score).toFixed(3)} / ${r.combined_score}`});
    if(r.best_day_share!=null)items.push({done:p.best_day_share!=null&&p.best_day_share<=r.best_day_share,text:`Best day ${p.best_day_share==null?'unavailable':(p.best_day_share*100).toFixed(1)+'%'} / maximum ${(r.best_day_share*100).toFixed(0)}%`});
    items.push({done:!p.unmet.includes("NOT_FLAT"),text:"No open positions or pending orders"});
    items.push({done:!p.integrity_hold,text:"Integrity review clear"});
    if(Number(a.stage)===2)items.push({done:!p.identity_required,text:"Identity verified (needed for Stage 3)"});
    return {title:`Infinity v2 — Stage ${a.stage}`,items,ready:p.eligible===true,v2:true,review_required:p.integrity_hold===true};
  }
  const num = (v: unknown) => Number(v ?? 0);
  const usd = (v: number) => "$" + v.toFixed(2);
  const [prog, qual, counted, closedRows] = await Promise.all([
    db.from("account_progress").select("*").eq("account_id", a.id).maybeSingle(),
    db.rpc("qualification_progress_v2", { p_account: a.id }),
    a.challenge_type === "infinity" ? db.rpc("fn_infinity_counted_profit", { p_account: a.id }) : Promise.resolve({ data: null }),
    a.challenge_type === "infinity" ? db.from("trades").select("pnl,closed_at").eq("account_id", a.id).eq("status", "closed").not("closed_at", "is", null).limit(10000) : Promise.resolve({ data: null }),
  ]);
  const P = prog.data ?? {}, start = num(a.starting_balance), bal = num(a.balance);
  const items: { done: boolean; text: string }[] = [];
  if (a.profit_target_pct != null && num(a.profit_target_pct) > 0) {
    const target = Math.round(start * (1 + num(a.profit_target_pct) / 100) * 100) / 100;
    items.push({ done: bal >= target, text: `Balance ${usd(bal)} of ${usd(target)} target` });
  }
  const C = counted.data as Record<string, unknown> | null;
  if (C?.applies) items.push({ done: C.met === true, text: `${usd(Math.max(0, num(C.counted_usd)))} of ${usd(num(C.target_usd))} counted profit (max ${usd(num(C.cap_usd))} a day counts)` });
  if (num(a.min_trading_days) > 0) items.push({ done: num(P.trading_days) >= num(a.min_trading_days), text: `${num(P.trading_days)}/${num(a.min_trading_days)} trading days` });
  if (num(a.min_trades) > 0) items.push({ done: num(P.trades_closed) >= num(a.min_trades), text: `${num(P.trades_closed)}/${num(a.min_trades)} closed trades` });
  if (a.min_profitable_days_pct != null) items.push({ done: num(P.profitable_days_pct) >= num(a.min_profitable_days_pct), text: `${num(P.profitable_days_pct)}% profitable days (need ${num(a.min_profitable_days_pct)}%)` });
  const q = qual.data as Record<string, unknown> | null, rules = q?.rules as Record<string, unknown> | undefined;
  // The profit target can rise: no single day may be more than max_best_day_share of all the winning days added together, so a big
  // day forces the winning days to add up to best day / share. This is the profit they really have to reach.
  let realTarget: number | null = null;
  if (closedRows.data && rules) {
    const byDay = new Map<string, number>();
    for (const t of closedRows.data as { pnl: unknown; closed_at: string }[]) {
      const d = String(t.closed_at).slice(0, 10);
      byDay.set(d, (byDay.get(d) ?? 0) + num(t.pnl));
    }
    const days = [...byDay.values()], best = days.length ? Math.max(...days) : 0, pos = days.filter((d) => d > 0).reduce((x, y) => x + y, 0);
    const share = num(rules.max_best_day_share) || 0.35, target = start * num(a.profit_target_pct) / 100;
    if (best > 0) {
      const need = Math.round(best / share * 100) / 100;
      realTarget = Math.max(target, need);
      items.unshift({ done: pos >= need, text: need > target + 0.005
        ? `Profit they really must reach: ${usd(need)} in winning days (raised from the ${usd(target)} target because their best day was ${usd(best)}, which can be at most ${(share * 100).toFixed(0)}% of winning days). They have ${usd(pos)}, so ${usd(Math.max(0, need - pos))} to go`
        : `Winning days add up to ${usd(pos)} (need ${usd(need)} so the best day ${usd(best)} stays within ${(share * 100).toFixed(0)}%)` });
    }
  }
  if (q?.applies && rules) {
    const best = q.best_day_share == null ? null : num(q.best_day_share), lim = num(rules.max_best_day_share);
    items.push({ done: num(q.elapsed_days) >= num(rules.min_elapsed_days), text: `${num(q.elapsed_days).toFixed(1)}/${num(rules.min_elapsed_days)} elapsed observation days` });
    items.push({ done: num(q.meaningful_days) >= num(rules.min_trading_days), text: `${num(q.meaningful_days)}/${num(rules.min_trading_days)} meaningful trading days` });
    items.push({ done: num(q.exposure_sessions) >= num(rules.min_sessions), text: `${num(q.exposure_sessions)}/${num(rules.min_sessions)} exposure sessions` });
    items.push({ done: best !== null && best <= lim, text: `Best positive day ${best === null ? "not yet measurable" : (best * 100).toFixed(1) + "%"} (maximum ${(lim * 100).toFixed(0)}%)` });
  } else if (a.challenge_type === "infinity") {
    items.push({ done: false, text: "Qualification evidence unavailable" });
  }
  items.push({ done: openTrades === 0, text: openTrades === 0 ? "Flat (no open trades)" : `${openTrades} open trade${openTrades === 1 ? "" : "s"}: the stage completes once flat` });
  const stage = a.phase === "funded" ? "Funded" : a.stage ? `Stage ${a.stage}` : "";
  return { title: `${String(a.challenge_type ?? "Challenge")}${stage ? " — " + stage : ""}`, items, ready: items.every((i) => i.done) };
}

function computeReadiness(allTrades: Trade[], acct: Record<string, unknown>) {
  const closed = [...allTrades]
    .filter((t) => t.status === "closed" && t.closed_at && t.pnl !== null)
    .sort((a, b) => new Date(a.opened_at).getTime() - new Date(b.opened_at).getTime());
  const n = closed.length;
  const reasons: string[] = [];
  const checklist: { key: string; label: string; pass: boolean; detail: string }[] = [];

  const daysSpan = n >= 2
    ? (new Date(closed[n - 1].closed_at).getTime() - new Date(closed[0].opened_at).getTime()) / 86400000
    : 0;

  checklist.push({ key: "min_trades", label: `${READY_TRADES}+ closed trades`, pass: n >= READY_TRADES, detail: `${n} closed trades` });
  checklist.push({ key: "min_days", label: `${READY_DAYS}+ day history`, pass: daysSpan >= READY_DAYS, detail: `${r2(daysSpan)} days of history` });

  if (n < MIN_TRADES) {
    reasons.push(`Only ${n} closed trades — need at least ${MIN_TRADES} before anything here is statistically meaningful.`);
    return {
      trades_closed: n, days_span: r2(daysSpan),
      mean_pnl: null, stdev_pnl: null, t_stat: null, p_edge_real: null,
      prob_pass_evaluation: null, prob_first_payout: null,
      mirror_ready: false, checklist, reasons,
    };
  }

  const pnls = closed.map((t) => Number(t.pnl));
  const meanPnl = mean(pnls);
  const stdevPnl = stddev(pnls);

  // Out-of-sample check: the edge is graded on the SECOND half only.
  // Grading yourself on the same data you estimated the edge from is
  // exactly the overfitting trap this system exists to catch.
  const mid = Math.floor(n / 2);
  const secondHalf = pnls.slice(mid);
  const oosMean = mean(secondHalf);
  const oosStdev = stddev(secondHalf);
  const oosN = secondHalf.length;
  const tStat = oosStdev > 0 && oosN > 1 ? (oosMean * Math.sqrt(oosN)) / oosStdev : null;
  const pEdgeReal = tStat !== null ? Math.round(normalCdf(tStat) * 10000) / 10000 : null;

  checklist.push({
    key: "oos_edge",
    label: `out-of-sample confidence >= ${Math.round(normalCdf(READY_T_STAT) * 1000) / 10}%`,
    pass: tStat !== null && tStat >= READY_T_STAT,
    detail: pEdgeReal !== null
      ? `${r2(pEdgeReal * 100)}% confidence the edge is real (2nd-half t=${r2(tStat!)}, n=${oosN})`
      : "not enough closed trades in the 2nd half yet",
  });

  const wins = pnls.filter((p) => p > 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const bestWin = wins.length ? Math.max(...wins) : 0;
  const consistencyPct = grossWin > 0 ? r2((bestWin / grossWin) * 100) : 0;
  checklist.push({
    key: "consistency", label: `no single trade > ${MAX_CONSISTENCY_PCT}% of gross profit`,
    pass: consistencyPct <= MAX_CONSISTENCY_PCT, detail: `${consistencyPct}% of profit from the single best trade`,
  });

  // Martingale / revenge-trading flags — same detection buildStrategyProfile uses.
  let martingaleOpportunities = 0, martingaleHits = 0, revengeCount = 0, gapOpportunities = 0;
  for (let i = 0; i < n - 1; i++) {
    const cur = closed[i], next = closed[i + 1];
    if (Number(cur.pnl) < 0) {
      martingaleOpportunities++;
      if (Number(next.volume) > Number(cur.volume) * 1.3) martingaleHits++;
    }
    const gap = (new Date(next.opened_at).getTime() - new Date(cur.closed_at).getTime()) / 60000;
    if (gap >= 0) gapOpportunities++;
    if (Number(cur.pnl) < 0 && gap >= 0 && gap < 5 && Number(next.volume) >= Number(cur.volume)) revengeCount++;
  }
  const martingaleFlag = martingaleOpportunities > 0 && martingaleHits / martingaleOpportunities > 0.4;
  const revengeFlag = gapOpportunities > 0 && revengeCount / gapOpportunities > 0.2;
  checklist.push({ key: "no_martingale", label: "no martingale sizing pattern", pass: !martingaleFlag, detail: martingaleFlag ? "volume increases after losses > 40% of the time" : "clean" });
  checklist.push({ key: "no_revenge", label: "no revenge-trading pattern", pass: !revengeFlag, detail: revengeFlag ? "re-enters within 5min of a loss at equal/larger size > 20% of the time" : "clean" });

  const start = Number(acct.starting_balance);
  const balance = Number(acct.balance);
  const ddFloor = r2(start * (1 - Number(acct.max_drawdown_pct) / 100) - Number(acct.total_paid_out ?? 0));
  const targetAmt = r2(start * (1 + Number(acct.profit_target_pct) / 100));
  const distDown = r2(balance - ddFloor);
  const distUp = r2(targetAmt - balance);

  const probPass = acct.status === "passed" ? 1
    : acct.status === "breached" ? 0
    : (distUp > 0 && distDown > 0 ? passageProbability(meanPnl, stdevPnl, distUp, distDown) : null);

  // A breached account can never trade again, so neither probability can
  // be anything but 0 going forward regardless of what the math says.
  const payoutTarget = r2(start * PAYOUT_TARGET_FRACTION);
  const probFirstPayout = acct.status === "breached" ? 0
    : (distDown > 0 ? passageProbability(meanPnl, stdevPnl, payoutTarget, distDown) : null);

  // A breached account is dead — never "ready" regardless of what its
  // historical stats say, since there is nothing left here to mirror.
  const statsPass = checklist.every((c) => c.pass);
  const allPass = statsPass && acct.status !== "breached";
  if (!statsPass) reasons.push(...checklist.filter((c) => !c.pass).map((c) => `Fails "${c.label}" — ${c.detail}`));
  if (acct.status === "breached") reasons.push("This account is breached — nothing to mirror here even if its historical stats look good.");

  return {
    trades_closed: n, days_span: r2(daysSpan),
    mean_pnl: r2(meanPnl), stdev_pnl: r2(stdevPnl),
    t_stat: tStat !== null ? r2(tStat) : null, p_edge_real: pEdgeReal,
    prob_pass_evaluation: probPass !== null ? Math.round(probPass * 10000) / 10000 : null,
    prob_first_payout: probFirstPayout !== null ? Math.round(probFirstPayout * 10000) / 10000 : null,
    mirror_ready: allPass,
    checklist, reasons,
  };
}

// ============================================================
// midChallengeSignal — early read on a trader while their challenge is
// still running, when the sample is far too small for the t-test in
// computeReadiness (which wants ~150 trades; mid-challenge you have 10-40).
//
// THE FAILURE MODE THIS EXISTS TO AVOID
// The naive version of "spot good traders early" ranks by running P&L,
// which mostly surfaces whoever is on a lucky streak. Five winning
// trades is not evidence. So instead of the raw sample mean, this uses a
// BAYESIAN POSTERIOR with a deliberately sceptical prior centred on zero
// edge, which shrinks the estimate toward "no skill" in proportion to
// how little data there is.
//
//   prior      mu ~ N(0, tau^2), tau = 0.25 * sigma  (edges are small
//              relative to trade-to-trade noise, until proven otherwise)
//   posterior  mu | data ~ N( k * xbar , k * sigma^2 / n ),  k = n/(n+16)
//
// MEASURED CALIBRATION (Monte Carlo, 600 simulated zero-edge traders per
// bucket, scoring threshold 70):
//   n=20 -> 3.5% false positives     n=40 -> 4.0%     n=60 -> 4.3%
// So roughly 1 in 25 traders with NO real edge will still score 70+.
// Treat this as a SCREEN, not a decision. And note the multiple-comparisons
// problem: screening 60 traders and taking the top few will surface those
// false positives preferentially, which is exactly why computeReadiness
// re-tests survivors out-of-sample at a much higher bar before anything
// acts on the result.
//
// The shrinkage factor k is the whole point:
//   n=10  -> k=0.38   a hot start is discounted by ~62%
//   n=40  -> k=0.71
//   n=150 -> k=0.90   only now is the raw mean nearly trusted
//
// Everything downstream (pass probability, ranking) is driven by the
// SHRUNK posterior mean, never the raw sample mean. Behavioural vetoes
// are applied on top, because a trader who is up via martingale is the
// worst possible person to back, not the best.
// ============================================================

const PRIOR_STRENGTH = 16;   // pseudo-trades of "no edge" the prior is worth
const MIN_SIGNAL_TRADES = 12; // below this, report insufficient-data rather than a number
const MIN_LOSING_TRADES = 3;  // no losses observed = no information about the downside tail

function midChallengeSignal(
  allTrades: Trade[],
  acct: Record<string, unknown>,
  progress: { trading_days: number; trades_closed: number; profitable_days_pct: number | null } | null,
) {
  const closed = [...allTrades]
    .filter((t) => t.status === "closed" && t.closed_at && t.pnl !== null)
    .sort((a, b) => new Date(a.opened_at).getTime() - new Date(b.opened_at).getTime());
  const n = closed.length;

  const start = Number(acct.starting_balance);
  const balance = Number(acct.balance);
  const targetPct = Number(acct.profit_target_pct ?? 0);
  const ddPct = Number(acct.max_drawdown_pct ?? 10);
  const ddFloor = r2(start * (1 - ddPct / 100) - Number(acct.total_paid_out ?? 0));
  const targetAmt = targetPct > 0 ? r2(start * (1 + targetPct / 100)) : null;
  const distDown = r2(balance - ddFloor);
  const distUp = targetAmt === null ? null : r2(targetAmt - balance);
  const pctToTarget = targetAmt === null ? null
    : r2(Math.min(100, Math.max(0, ((balance - start) / (targetAmt - start)) * 100)));

  const base = {
    trades_closed: n,
    pct_of_target_reached: pctToTarget,
    distance_to_target: distUp,
    distance_to_floor: distDown,
    trading_days: progress?.trading_days ?? null,
  };

  if (n < MIN_SIGNAL_TRADES) {
    return {
      ...base, status: "insufficient_data",
      raw_mean_pnl: null, shrunk_mean_pnl: null, shrinkage: null,
      p_edge_positive: null, prob_pass: null, signal_score: null,
      vetoes: [], note: `Only ${n} closed trades — no read until at least ${MIN_SIGNAL_TRADES}.`,
    };
  }

  const pnls = closed.map((t) => Number(t.pnl));
  const rawMean = mean(pnls);
  const losses = pnls.filter((p) => p < 0).length;

  // Sigma floor. A near-constant return series is not certainty about
  // the edge, it is a sample that has not yet met a bad day -- a grid or
  // martingale system looks exactly like this right up until it doesn't.
  const sigma = Math.max(stddev(pnls), Math.abs(rawMean) * 0.5);

  // Normal-Normal conjugate update with a zero-centred sceptical prior.
  const k = n / (n + PRIOR_STRENGTH);
  const postMean = k * rawMean;
  const postVar = sigma > 0 ? (k * sigma * sigma) / n : 0;
  const postSd = Math.sqrt(Math.max(postVar, 0));
  const pEdge = postSd > 0 ? normalCdf(postMean / postSd) : 0.5;

  // Pass probability uses the SHRUNK drift, so an early hot streak does
  // not translate into a confident forecast.
  const probPass = (distUp !== null && distUp > 0 && distDown > 0 && sigma > 0)
    ? passageProbability(postMean, sigma, distUp, distDown)
    : (distUp !== null && distUp <= 0 ? 1 : null);

  // ---- behavioural vetoes: disqualifying regardless of P&L ----
  const vetoes: string[] = [];
  let martOpp = 0, martHit = 0, revenge = 0, gapOpp = 0;
  for (let i = 0; i < n - 1; i++) {
    const cur = closed[i], next = closed[i + 1];
    if (Number(cur.pnl) < 0) {
      martOpp++;
      if (Number(next.volume) > Number(cur.volume) * 1.3) martHit++;
    }
    const gap = (new Date(next.opened_at).getTime() - new Date(cur.closed_at).getTime()) / 60000;
    if (gap >= 0) gapOpp++;
    if (Number(cur.pnl) < 0 && gap >= 0 && gap < 5 && Number(next.volume) >= Number(cur.volume)) revenge++;
  }
  if (martOpp > 0 && martHit / martOpp > 0.4) vetoes.push("martingale sizing after losses");
  if (gapOpp > 0 && revenge / gapOpp > 0.2) vetoes.push("revenge trading within 5min of a loss");

  const wins = pnls.filter((p) => p > 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const bestWin = wins.length ? Math.max(...wins) : 0;
  const concentration = grossWin > 0 ? r2((bestWin / grossWin) * 100) : 0;
  if (concentration > 40) vetoes.push(`${concentration}% of gross profit from one trade`);

  const noStop = closed.filter((t) => t.sl === null).length;
  if (n > 0 && noStop / n > 0.5) vetoes.push("no stop-loss on the majority of trades");

  // Composite 0-100, deliberately multiplicative so a veto or a weak edge
  // collapses the score rather than being averaged away by a good P&L.
  //
  // edgeStrength is a STEEP transform of the posterior confidence: it
  // maps 0.5 -> 0 and only approaches 1 near certainty. Cubing it is what
  // stopped a zero-edge trader who happened to be up scoring 71/100 in
  // testing (they now score ~9).
  const edgeStrength = Math.pow(Math.max(0, (pEdge - 0.5) / 0.5), 3);
  const passComponent = probPass ?? 0;
  const vetoPenalty = vetoes.length === 0 ? 1 : Math.pow(0.45, vetoes.length);

  // Hard cap until enough losing trades exist to say anything about the
  // downside. Without losses there is no drawdown information at all.
  const riskBlind = losses < MIN_LOSING_TRADES;
  let score = Math.round(100 * edgeStrength * (0.4 + 0.6 * passComponent) * vetoPenalty);
  if (riskBlind) score = Math.min(score, 35);

  return {
    ...base,
    status: "scored",
    raw_mean_pnl: r2(rawMean),
    shrunk_mean_pnl: r2(postMean),
    shrinkage: r2(k),
    stdev_pnl: r2(sigma),
    p_edge_positive: Math.round(pEdge * 10000) / 10000,
    losing_trades: losses,
    risk_blind: riskBlind,
    prob_pass: probPass === null ? null : Math.round(probPass * 10000) / 10000,
    signal_score: score,
    concentration_pct: concentration,
    vetoes,
    note: riskBlind
      ? `Only ${losses} losing trade(s) — the downside is unmeasured, so the score is capped at 35 regardless of profit.`
      : vetoes.length
      ? `Score suppressed by ${vetoes.length} behavioural flag(s).`
      : `Posterior discounts the raw mean by ${Math.round((1 - k) * 100)}% at n=${n}.`,
  };
}

Deno.serve(async (req) => {
  const traceId = requestId(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return err("POST only", 405);

  // authenticate
  const bearerToken = (req.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  const authClient = createClient(
    Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!,
    { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } },
  );
  const { data: { user } } = await authClient.auth.getUser();
  if (!user) return err("Not signed in", 401);

  const db: Db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  let body: Record<string, unknown>;
  try { body = await readJsonObject(req, 32_768); }
  catch (error) { return err(error instanceof RequestError && error.status === 413 ? "request too large" : "bad json", error instanceof RequestError ? error.status : 400); }

  try {
    if (!await allowRequest(db, "admin:request", user.id, 120, 60)) return err("Too many admin requests — wait before retrying.", 429);
  } catch (error) {
    console.error(JSON.stringify({ event: "admin_rate_limit", request_id: traceId, code: safeErrorCode(error) }));
    return err("Admin request protection unavailable", 503);
  }

  // admin gate (fail-closed)
  const { data: adminRow } = await db.from("admins").select("user_id").eq("user_id", user.id).maybeSingle();
  const isAdmin = !!adminRow;
  if (!isAdmin) return json({ ok: true, is_admin: false, traders: [] });
  const ownerEmail = String(Deno.env.get("IPFX_OWNER_EMAIL") || "paulade491@gmail.com").trim().toLowerCase();
  const isOwner = String(user.email || "").trim().toLowerCase() === ownerEmail;

  const action = body.action;
  const challengesLaunched = Date.now() >= Date.parse("2026-10-08T23:00:00Z"); // 9 Oct 2026, 00:00 UK
  if (action === "team_access_check") return json({ ok: true, team_access: isOwner });
  const ownerOnlyActions = new Set(["risk_analytics", "risk_policy_update", "trader_detail", "application_queue", "application_decide", "kyc_queue", "kyc_document_url", "kyc_identity_reveal", "chatbot_overview", "kb_save", "kb_delete", "config_save", "gap_resolve", "advance_stage", "infinity_v2_review"]);
  if (ownerOnlyActions.has(String(action)) && !isOwner) return err("Owner access only", 403);
  // Money movement is owner-only; resuming trading after a halt is owner-only (any admin may HALT).
  const ownerMoneyActions = new Set(["payout_approve", "payout_mark_paid"]);
  if (ownerMoneyActions.has(String(action)) && !isOwner) return err("Owner approval required for payouts", 403);
  if (action === "set_platform_halt" && body.halted !== true && !isOwner) return err("Only the owner can resume trading", 403);
  const sensitiveActions = new Set(["risk_analytics", "risk_policy_update", "trader_detail", "kyc_queue", "kyc_document_url", "kyc_identity_reveal", "application_queue", "application_decide", "set_kyc_status", "user_search", "audit_log",
    "payout_create", "payout_approve", "payout_mark_paid", "payout_void", "set_split", "set_investigation_hold", "grant_challenge", "reset_account", "close_account", "set_mirror", "advance_stage", "infinity_v2_review"]);
  const needsMfa = sensitiveActions.has(String(action)) || (action === "set_platform_halt" && body.halted !== true);
  if (needsMfa && tokenAal(bearerToken) !== "aal2") {
    return err("Multi-factor authentication is required for this action.", 403);
  }

  // Every state-changing action below logs here: who, what, on whom,
  // when, plus arbitrary detail. Never surfaced to traders — only
  // through this same admin-gated function (the "audit_log" action).
  async function logAdmin(actionName: string, opts: { targetUser?: string; targetAccount?: string; detail?: Record<string, unknown> } = {}) {
    try {
      await db.from("admin_audit_log").insert({
        actor_id: user!.id, action: actionName,
        target_user_id: opts.targetUser ?? null, target_account_id: opts.targetAccount ?? null,
        detail: opts.detail ?? null,
      });
    } catch (_) { /* audit logging must never block the underlying action */ }
  }
  // Money actions write their audit row BEFORE acting and refuse to act if the audit write fails.
  async function logAdminStrict(actionName: string, opts: { targetUser?: string; targetAccount?: string; detail?: Record<string, unknown> } = {}): Promise<boolean> {
    const { error } = await db.from("admin_audit_log").insert({
      actor_id: user!.id, action: actionName,
      target_user_id: opts.targetUser ?? null, target_account_id: opts.targetAccount ?? null,
      detail: opts.detail ?? null,
    });
    return !error;
  }

  if (action === "overview") {
    const [{ data: accounts }, { data: profiles }, { data: targets }, { data: summary }, { data: payouts }, { data: stats }, { data: risk }, { data: claims }, { data: kycRows }, { data: platCfg }, { data: sharedIps }, { data: archivedRuns }] =
      await Promise.all([
        db.from("trading_accounts").select("*").neq("phase", "demo").is("access_revoked_at", null).order("created_at", { ascending: false }),
        db.from("user_profiles").select("user_id,full_name,referral_code,restricted_jurisdiction"),
        db.from("mirror_targets").select("*"),
        db.from("trader_payout_summary").select("*"),
        db.from("payouts").select("*").order("created_at", { ascending: false }),
        db.from("trader_stats").select("*"),
        db.from("trader_risk").select("*"),
        db.from("challenge_claims").select("challenge_type,account_type").limit(100000),
        db.from("trader_kyc").select("user_id,status"),
        db.from("platform_config").select("*").eq("id", true).maybeSingle(),
        db.from("shared_ip_accounts").select("*").limit(50),
        // Runs a trader gave up to restart on Infinity v2: kept in full, shown on the Traders page as "previous run".
        db.from("trading_accounts").select("id,user_id,label,status,stage,challenge_type,rules_version,starting_balance,balance,created_at,access_revoked_at").eq("access_revoked_reason", "voluntary_infinity_v2_restart").order("created_at", { ascending: false }),
      ]);
    // Trader detector state (Codex v2). Fetched separately and tolerantly:
    // until its migrations are applied the table doesn't exist, and the
    // performance board must still work -- it just reports the detector as
    // not deployed instead of failing the whole overview.
    const detByAcct = new Map<string, Record<string, unknown>>();
    let detectorDeployed = false;
    try {
      const { data: detRows, error: detErr } = await db.from("trader_detector_states").select("*");
      if (!detErr) {
        detectorDeployed = true;
        for (const d of detRows ?? []) detByAcct.set(d.trading_account_id, d);
      }
    } catch (_) { /* not deployed */ }

    const kycByUser = new Map<string, string>();
    for (const k of kycRows ?? []) kycByUser.set(k.user_id, k.status);
    const restrictedByUser = new Set<string>();
    for (const p of profiles ?? []) if (p.restricted_jurisdiction) restrictedByUser.add(p.user_id);
    const statByAcct = new Map<string, Record<string, unknown>>();
    for (const s of stats ?? []) statByAcct.set(s.account_id, s);
    const riskByAcct = new Map<string, Record<string, unknown>>();
    for (const r of risk ?? []) riskByAcct.set(r.account_id, r);

    // emails via admin API (one page covers a small firm)
    const emailById = new Map<string, string>();
    try {
      const { data: list } = await db.auth.admin.listUsers({ page: 1, perPage: 1000 });
      for (const u of list?.users ?? []) emailById.set(u.id, u.email ?? "");
    } catch (_) { /* emails optional */ }

    const nameById = new Map<string, string>();
    for (const p of profiles ?? []) nameById.set(p.user_id, p.full_name ?? "");
    const targetByUser = new Map<string, Record<string, unknown>>();
    for (const t of targets ?? []) targetByUser.set(t.user_id, t);
    const sumByAcct = new Map<string, Record<string, unknown>>();
    for (const s of summary ?? []) sumByAcct.set(s.account_id, s);

    // Each archived run with its own numbers, grouped by trader, so the current run is never mixed with the old one.
    const previousByUser = new Map<string, Record<string, unknown>[]>();
    for (const r of archivedRuns ?? []) {
      const st = statByAcct.get(r.id as string), rk = riskByAcct.get(r.id as string);
      const list = previousByUser.get(r.user_id as string) ?? [];
      list.push({
        account_id: r.id, label: r.label, stage: Number(r.stage ?? 1), status: r.status, rules_version: r.rules_version ?? "infinity_v1",
        started_at: r.created_at, ended_at: r.access_revoked_at, starting_balance: Number(r.starting_balance), balance: Number(r.balance),
        realized_pnl: Math.round((Number(r.balance) - Number(r.starting_balance)) * 100) / 100,
        stats: st ? { trades: Number(st.trades), win_rate: st.win_rate == null ? null : Number(st.win_rate), profit_factor: st.profit_factor == null ? null : Number(st.profit_factor), best_trade: Number(st.best_trade), worst_trade: Number(st.worst_trade), max_drawdown_pct: rk ? Number(rk.max_drawdown_pct) : null }
          : { trades: 0, win_rate: null, profit_factor: null, best_trade: 0, worst_trade: 0, max_drawdown_pct: null },
      });
      previousByUser.set(r.user_id as string, list);
    }
    const traders = (accounts ?? []).map((a: Record<string, unknown>) => {
      const s = sumByAcct.get(a.id as string);
      const tg = targetByUser.get(a.user_id as string);
      const st = statByAcct.get(a.id as string);
      const start = Number(a.starting_balance);
      const bal = Number(a.balance);
      return {
        user_id: a.user_id,
        account_id: a.id,
        full_name: nameById.get(a.user_id as string) || "—",
        email: emailById.get(a.user_id as string) || "",
        status: a.status,
        phase: a.phase ?? "evaluation",
        challenge_type: a.challenge_type ?? "traditional",
        stage: Number(a.stage ?? 1),
        rules_version: a.rules_version ?? null,
        started_at: a.created_at,
        previous_runs: a.challenge_type === "infinity" ? (previousByUser.get(a.user_id as string) ?? []) : [],
        detector: (() => {
          const d = detByAcct.get(a.id as string);
          return d ? {
            state: d.state, since: d.state_since, previous_state: d.previous_state ?? null,
            data_status: d.data_status ?? "OK", last_checked_at: d.last_checked_at ?? d.updated_at ?? null,
          } : null;
        })(),
        investigation_hold: !!a.investigation_hold,
        kyc_status: kycByUser.get(a.user_id as string) ?? "unverified",
        restricted_jurisdiction: restrictedByUser.has(a.user_id as string),
        starting_balance: start,
        balance: bal,
        realized_pnl: Math.round((bal - start) * 100) / 100,
        profit_split_pct: Number(a.profit_split_pct ?? 85),
        realized_profit_unpaid: s ? Number(s.realized_profit_unpaid) : 0,
        trader_share_owed: s ? Number(s.trader_share_owed) : 0,
        mirror_enabled: !!a.mirror_enabled,
        mirror_target: tg ? { metaapi_account_id: tg.metaapi_account_id, region: tg.region, enabled: tg.enabled, volume_multiplier: tg.volume_multiplier, target_type: tg.target_type ?? "own_broker", firm_name: tg.firm_name ?? null } : null,
        stats: (() => {
          const rk = riskByAcct.get(a.id as string);
          const gw = st ? Number(st.gross_win) : 0;
          const bt = st ? Number(st.best_trade) : 0;
          // consistency: biggest single win as a share of all wins. Lower = steadier.
          const consistency = gw > 0 ? Math.round((bt / gw) * 100) : null;
          // Cheap heads-up only (uses aggregates already fetched here, not
          // a full recompute) — the real, out-of-sample-checked probability
          // lives in trader_detail's readiness block. This just flags who's
          // worth opening; it is never itself grounds to enable mirroring.
          const readyHint = Number(st?.trades ?? 0) >= READY_TRADES && (consistency == null || consistency <= MAX_CONSISTENCY_PCT);
          return st
            ? { trades: Number(st.trades), win_rate: st.win_rate == null ? null : Number(st.win_rate), profit_factor: st.profit_factor == null ? null : Number(st.profit_factor), avg_trade: Number(st.avg_trade), best_trade: bt, worst_trade: Number(st.worst_trade), max_drawdown_pct: rk ? Number(rk.max_drawdown_pct) : null, consistency_pct: consistency, mirror_ready_hint: readyHint }
            : { trades: 0, win_rate: null, profit_factor: null, avg_trade: 0, best_trade: 0, worst_trade: 0, max_drawdown_pct: null, consistency_pct: null, mirror_ready_hint: false };
        })(),
      };
    });

    // ---- firm back-office rollup (money in/out, liability, exposure) ----
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const accts = accounts ?? [];
    const passed = accts.filter((a: Record<string, unknown>) => a.status === "passed").length;
    const breached = accts.filter((a: Record<string, unknown>) => a.status === "breached").length;
    const active = accts.filter((a: Record<string, unknown>) => a.status === "active").length;
    const mirrored = accts.filter((a: Record<string, unknown>) => a.mirror_enabled).length;
    const payoutLiability = r2((summary ?? []).reduce((s: number, x: Record<string, unknown>) => s + Number(x.trader_share_owed || 0), 0));
    const paidRows = (payouts ?? []).filter((p: Record<string, unknown>) => p.status === "paid");
    const pendingRows = (payouts ?? []).filter((p: Record<string, unknown>) => p.status === "requested" || p.status === "approved");
    const totalPaid = r2(paidRows.reduce((s: number, p: Record<string, unknown>) => s + Number(p.trader_share || 0), 0));
    const pendingPayouts = r2(pendingRows.reduce((s: number, p: Record<string, unknown>) => s + Number(p.trader_share || 0), 0));
    const netTraderPnl = r2(accts.reduce((s: number, a: Record<string, unknown>) => s + (Number(a.balance) - Number(a.starting_balance)), 0));
    const firm = {
      accounts_total: accts.length,
      active, passed, breached, mirrored,
      pass_rate: (passed + breached) > 0 ? Math.round((passed / (passed + breached)) * 1000) / 10 : null,
      challenge_claims: (claims ?? []).length,
      payout_liability: payoutLiability,   // owed to traders right now
      pending_payouts: pendingPayouts,     // recorded but not yet paid
      total_paid: totalPaid,               // money out to date
      net_trader_pnl: netTraderPnl,        // firm's net simulated position (neg = traders up)
    };

    return json({
      ok: true, is_admin: true, firm, traders, payouts: payouts ?? [],
      detector_deployed: detectorDeployed,
      platform: { trading_halted: !!platCfg?.trading_halted, halted_reason: platCfg?.halted_reason ?? null, halted_at: platCfg?.halted_at ?? null },
      shared_ip_accounts: sharedIps ?? [],
      // Counts for the Queues tabs, so every tab shows its number without being opened.
      queue_counts: { kyc_pending: (kycRows ?? []).filter((k: { status: string }) => k.status === "pending").length },
    });
  }

  if (action === "set_mirror") {
    const target_user = String(body.user_id ?? "");
    if (!target_user) return err("user_id required");
    const enabled = body.enabled === true;

    if (enabled) {
      const acctId = body.metaapi_account_id ? String(body.metaapi_account_id).trim() : "";
      if (!acctId) return err("metaapi_account_id required to enable");
      const region = body.region ? String(body.region) : "new-york";
      const mult = Number(body.volume_multiplier ?? 1) || 1;
      const targetType = body.target_type === "prop_firm" ? "prop_firm" : "own_broker";
      const firmName = body.firm_name ? String(body.firm_name).trim().slice(0, 80) : null;

      // one target per user: update if present, else insert
      const { data: existing } = await db.from("mirror_targets").select("id").eq("user_id", target_user).maybeSingle();
      const fields = {
        metaapi_account_id: acctId, region, volume_multiplier: mult,
        target_type: targetType, firm_name: firmName, enabled: true,
      };
      if (existing) {
        await db.from("mirror_targets").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", existing.id);
      } else {
        await db.from("mirror_targets").insert({ user_id: target_user, ...fields });
      }
    } else {
      await db.from("mirror_targets").update({ enabled: false, updated_at: new Date().toISOString() }).eq("user_id", target_user);
    }

    // the engine reads trading_accounts.mirror_enabled on the active account
    await db.from("trading_accounts").update({ mirror_enabled: enabled }).eq("user_id", target_user).eq("status", "active").is("access_revoked_at", null);
    await logAdmin("set_mirror", { targetUser: target_user, detail: { enabled, target_type: body.target_type ?? null } });
    return json({ ok: true });
  }

  // Same friendly-error mapping used by trading-engine — kept in sync by
  // hand since these are two separate Deno deployments.
  const RPC_ERROR_MESSAGES: Record<string, string> = {
    account_not_found: "Account not found.",
    not_funded: "This account isn't funded yet.",
    account_not_in_good_standing: "Account isn't in good standing.",
    investigation_hold: "Account is under investigation hold.",
    kyc_not_verified: "Trader's KYC isn't verified yet.",
    nothing_owed: "No payable profit for this period.",
    consistency_check_failed: "A single trade is more than 25% of this period's profit — needs manual review.",
    payout_not_found: "Payout not found.",
    not_requested: "This payout isn't in the requested state.",
    not_approved: "This payout isn't approved yet.",
    insufficient_balance: "Account balance is too low to cover this payout.",
    cannot_void_paid: "A paid payout can't be voided.",
    already_void: "This payout is already void.",
  };
  const cleanRpc = (raw: string) => {
    const code = raw.split(":")[0].trim();
    if (code === "too_soon" || code === "below_minimum") return raw.split(":")[1]?.trim() ?? raw;
    return RPC_ERROR_MESSAGES[code] ?? raw;
  };

  if (action === "set_split") {
    const target_user = String(body.user_id ?? "");
    const pct = Number(body.profit_split_pct);
    if (!target_user || !isFinite(pct) || pct < 0 || pct > 100) return err("bad split");
    // Guard against retroactively changing what's owed on profit already
    // earned under the old rate: block the change while any funded
    // account for this trader has outstanding unpaid profit. Pay out
    // first, then change the split.
    const { data: fundedAccts } = await db.from("trading_accounts").select("id").eq("user_id", target_user).eq("phase", "funded");
    for (const a of fundedAccts ?? []) {
      const { data: s } = await db.from("trader_payout_summary").select("realized_profit_unpaid").eq("account_id", a.id).maybeSingle();
      if (s && Number(s.realized_profit_unpaid) > 0) {
        return err("This trader has unpaid profit outstanding — pay it out before changing the split, or the change would retroactively affect profit already earned.", 409);
      }
    }
    await db.from("trading_accounts").update({ profit_split_pct: pct }).eq("user_id", target_user).eq("status", "active");
    await logAdmin("set_split", { targetUser: target_user, detail: { profit_split_pct: pct } });
    return json({ ok: true });
  }

  // Admin-initiated payout: same gated, transactional path a trader's own
  // request goes through. Every amount enters the manual review queue;
  // p_is_admin identifies the initiator and cannot auto-approve. The
  // compliance gates (funded, good
  // standing, KYC, min days, consistency) is re-checked inside the
  // function itself — nothing here can bypass them.
  if (action === "payout_create") {
    const account_id = String(body.account_id ?? "");
    if (!account_id) return err("account_id required");
    if (!(await logAdminStrict("payout_create_intent", { targetAccount: account_id }))) return err("Audit log unavailable — action refused", 503);
    const idem = `admin_${user.id}_${account_id}_${Date.now()}`;
    const { data, error } = await db.rpc("fn_request_payout", {
      p_account_id: account_id, p_requested_by: user.id, p_is_admin: true,
      p_idempotency_key: idem, p_payout_method_id: null,
    });
    if (error) return err(cleanRpc(error.message), 409);
    await logAdmin("payout_create", { targetAccount: account_id, detail: { payout_id: data?.id, status: data?.status, trader_share: data?.trader_share } });
    return json({ ok: true, payout: data, trader_share: Number(data?.trader_share ?? 0) });
  }

  if (action === "payout_approve") {
    const payout_id = String(body.payout_id ?? "");
    if (!payout_id) return err("payout_id required");
    if (!(await logAdminStrict("payout_approve_intent", { detail: { payout_id } }))) return err("Audit log unavailable — action refused", 503);
    const { data, error } = await db.rpc("fn_approve_payout", { p_payout_id: payout_id, p_admin_id: user.id });
    if (error) return err(cleanRpc(error.message), 409);
    await logAdmin("payout_approve", { targetAccount: data?.account_id, detail: { payout_id, trader_share: data?.trader_share } });
    if (data?.user_id) await sendLifecycleEmail(db, "payout_approved", data.user_id, { amount: Number(data.trader_share ?? 0).toFixed(2), currency: data.currency ?? "USD" });
    return json({ ok: true, payout: data });
  }

  if (action === "payout_mark_paid") {
    const payout_id = String(body.payout_id ?? "");
    if (!payout_id) return err("payout_id required");
    const external_reference = String(body.external_reference ?? "").trim().slice(0, 120);
    if (external_reference.length < 4) return err("Enter the reference from your completed manual transfer before marking paid", 400);
    if (!(await logAdminStrict("payout_mark_paid_intent", { detail: { payout_id, external_reference } }))) return err("Audit log unavailable — action refused", 503);
    const { data, error } = await db.rpc("fn_mark_paid", { p_payout_id: payout_id, p_admin_id: user.id });
    if (error) return err(cleanRpc(error.message), 409);
    await logAdmin("payout_mark_paid", { targetAccount: data?.account_id, detail: { payout_id, trader_share: data?.trader_share, external_reference } });
    if (data?.user_id) await sendLifecycleEmail(db, "payout_paid", data.user_id, { amount: Number(data.trader_share ?? 0).toFixed(2), currency: data.currency ?? "USD", payout_method: "your registered payout method" });
    // Referral commission (if any) fires only once a payout is actually
    // paid, per "10% ... within 30 days of their first payout" — never
    // on merely requested/approved.
    try { await db.rpc("fn_maybe_award_referral", { p_payout_id: payout_id }); } catch (_) { /* non-fatal */ }
    return json({ ok: true, payout: data });
  }

  if (action === "payout_void") {
    const payout_id = String(body.payout_id ?? "");
    const reason = String(body.reason ?? "").trim().slice(0, 300);
    if (!payout_id) return err("payout_id required");
    if (!reason) return err("A reason is required to void a payout");
    if (!(await logAdminStrict("payout_void_intent", { detail: { payout_id } }))) return err("Audit log unavailable — action refused", 503);
    const { data, error } = await db.rpc("fn_void_payout", { p_payout_id: payout_id, p_admin_id: user.id, p_reason: reason });
    if (error) return err(cleanRpc(error.message), 409);
    await logAdmin("payout_void", { targetAccount: data?.account_id, detail: { payout_id, reason } });
    return json({ ok: true, payout: data });
  }

  if (action === "set_kyc_status") {
    const target_user = String(body.user_id ?? "");
    const status = String(body.status ?? "");
    if (!target_user || !["unverified", "pending", "verified", "rejected"].includes(status)) return err("bad kyc status");
    const note = body.note ? String(body.note).slice(0, 300) : null;
    await logAdmin("set_kyc_status", { targetUser: target_user, detail: { status, note } });
    // Applications are approved automatically and the documents are checked afterwards, so this is the "stop" lever:
    // rejecting the identity check stops the trader's challenge accounts at once (no new trades), and verifying it
    // later gives back exactly the accounts this stopped. Practice accounts have status "demo", so are never matched.
    // The accounts are changed first: if that fails the check stays where it is (still in the queue) and nobody is emailed.
    let stopped = 0, restored = 0;
    const changedAt = new Date().toISOString();
    if (status === "rejected") {
      const { data: rows, error: stopError } = await db.from("trading_accounts").update({
        access_revoked_at: changedAt, access_revoked_reason: IDENTITY_STOP_REASON, updated_at: changedAt,
      }).eq("user_id", target_user).eq("status", "active").is("access_revoked_at", null).select("id");
      if (stopError) return err("The account could not be stopped, so nothing was rejected. Please try again.", 500);
      stopped = rows?.length ?? 0;
    } else if (status === "verified") {
      const { data: rows, error: restoreError } = await db.from("trading_accounts").update({
        access_revoked_at: null, access_revoked_reason: null, updated_at: changedAt,
      }).eq("user_id", target_user).eq("access_revoked_reason", IDENTITY_STOP_REASON).select("id");
      if (restoreError) return err("The stopped account could not be restored, so nothing was verified. Please try again.", 500);
      restored = rows?.length ?? 0;
    }
    if (stopped || restored) await logAdmin("identity_check_account_access", { targetUser: target_user, detail: { status, stopped, restored } });
    const { error } = await db.from("trader_kyc").upsert({
      user_id: target_user, status, note,
      verified_by: status === "verified" ? user.id : null,
      verified_at: status === "verified" ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    });
    if (error) return err("could not update KYC status", 500);
    if (status === "verified") await sendLifecycleEmail(db, "kyc_approved", target_user, {});
    if (status === "rejected") await sendLifecycleEmail(db, "kyc_rejected", target_user, { note: note ?? "The documents could not be read or did not match your profile." });
    return json({ ok: true, accounts_stopped: stopped, accounts_restored: restored });
  }

  // Owner-only manual promotion: the owner decides who moves up, whether or not every progression box is ticked.
  if (action === "advance_stage") {
    const account_id = String(body.account_id ?? "");
    if (!account_id) return err("account_id required");
    const { data: acc } = await db.from("trading_accounts").select("id,user_id,stage,challenge_type,status").eq("id", account_id).maybeSingle();
    if (!acc) return err("Account not found", 404);
    if (!(await logAdminStrict("advance_stage", { targetUser: acc.user_id, targetAccount: account_id, detail: { from_stage: acc.stage, owner_override: true } }))) return err("Could not record the audit entry, so nothing was changed", 500);
    const { data, error } = await db.rpc("fn_owner_advance_infinity_stage", { p_account: account_id, p_expected_user: acc.user_id });
    if (error) return err("Could not move this trader up: " + error.message.slice(0, 120), 409);
    if (!data?.ok) return err("Not moved: " + String(data?.reason ?? "unknown").replace(/_/g, " ").toLowerCase() + (data?.reason === "OPEN_POSITIONS" ? ". Wait until they have no open trades." : ""), 409);
    return json({ ok: true, next_stage: data.next_stage, already_created: !!data.already_created });
  }

  // Which active Infinity accounts have every stage box ticked right now (the same checklist the trader sees), so the team can approve
  // them to the next stage from the Traders page. Cheap candidates only: a v2 run, or a v1 run whose balance has reached its profit target.
  if (action === "stage_ready") {
    const { data: accts } = await db.from("trading_accounts").select("*").eq("challenge_type", "infinity").eq("phase", "evaluation").eq("status", "active")
      .is("access_revoked_at", null).lte("stage", 3).order("created_at", { ascending: false }).limit(3000);
    const cand = (accts ?? []).filter((a: Record<string, unknown>) => a.rules_version === "infinity_v2"
      || (Number(a.profit_target_pct) > 0 && Number(a.balance) >= Number(a.starting_balance) * (1 + Number(a.profit_target_pct) / 100))).slice(0, 200);
    const openBy = new Map<string, number>();
    for (let i = 0; i < cand.length; i += 200) {
      const { data: op } = await db.from("trades").select("account_id").eq("status", "open").in("account_id", cand.slice(i, i + 200).map((a: Record<string, unknown>) => a.id));
      for (const r of op ?? []) openBy.set(String(r.account_id), (openBy.get(String(r.account_id)) ?? 0) + 1);
    }
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < cand.length; i += 8) {
      const batch = await Promise.all(cand.slice(i, i + 8).map(async (a: Record<string, unknown>) => {
        const r = await stageChecklist(db, a, openBy.get(String(a.id)) ?? 0).catch(() => null);
        return r ? { account_id: a.id, user_id: a.user_id, stage: Number(a.stage), rules_version: a.rules_version ?? null, ready: r.ready === true,
          missing: r.items.filter((x: { done: boolean }) => !x.done).map((x: { text: string }) => x.text) } : null;
      }));
      out.push(...batch.filter(Boolean) as Record<string, unknown>[]);
    }
    return json({ ok: true, checked: cand.length, accounts: out });
  }

  if (action === "infinity_v2_review") {
    const account_id=String(body.account_id??""), reason=String(body.reason??"").trim();
    if(reason.length<10)return err("Describe the evidence you reviewed (at least 10 characters).",400);
    if(!(await logAdminStrict("infinity_v2_review",{targetAccount:account_id,detail:{reason}})))return err("Could not record the audit entry.",500);
    const {data,error}=await db.rpc("infinity_v2_record_review",{p_account:account_id,p_actor:user.id,p_reason:reason});
    if(error)return err(error.message,409);return json(data);
  }
  if (action === "set_investigation_hold") {
    const account_id = String(body.account_id ?? "");
    const hold = body.hold === true;
    const note = body.note ? String(body.note).slice(0, 300) : null;
    if (!account_id) return err("account_id required");
    await db.from("trading_accounts").update({
      investigation_hold: hold, investigation_note: hold ? note : null, updated_at: new Date().toISOString(),
    }).eq("id", account_id);
    await logAdmin("set_investigation_hold", { targetAccount: account_id, detail: { hold, note } });
    return json({ ok: true });
  }

  // ---- platform kill switch ----
  if (action === "set_platform_halt") {
    const halted = body.halted === true;
    const reason = body.reason ? String(body.reason).slice(0, 300) : null;
    if (halted && !reason) return err("A reason is required to halt trading");
    await db.from("platform_config").update({
      trading_halted: halted, halted_reason: halted ? reason : null,
      halted_by: halted ? user.id : null, halted_at: halted ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    }).eq("id", true);
    await logAdmin("set_platform_halt", { detail: { halted, reason } });
    return json({ ok: true });
  }

  // ---- firm concentration risk ----
  // A prop firm's real financial exposure is not one trader doing well, it
  // is MANY traders crowded into the same position. If 40 accounts are all
  // long EURUSD and it gaps up, every one of them profits simultaneously
  // and the firm owes payouts on all of it at once. This quantifies that.
  //
  // Framing note: the firm LOSES when traders WIN, so "adverse" here means
  // the market moving in the traders' favour.
  if (action === "firm_risk") {
    const CONTRACT: Record<string, number> = {
      XAUUSD: 100, XPTUSD: 100, XPDUSD: 100, XAGUSD: 5000,
      SPXUSD: 10, NSXUSD: 10, DJI: 10, UK100: 10, GER40: 10, FRA40: 10, JPN225: 10, US2000: 10,
      // CME futures: dollars per 1.00 of price (must match trading-engine INSTRUMENTS)
      ES: 50, MES: 5, NQ: 20, MNQ: 2, YM: 5, MYM: 0.5, RTY: 50, M2K: 5, CL: 1000, MCL: 100, GC: 100, MGC: 10, NG: 10000, ZB: 1000, ZN: 1000,
    };
    const contractFor = (s: string) => CONTRACT[s] ?? 100000; // forex default

    const { data: openTrades } = await db.from("trades")
      .select("account_id,user_id,symbol,side,volume,open_price").eq("status", "open").limit(20000);
    const { data: acctRows } = await db.from("trading_accounts")
      .select("id,user_id,phase,status,profit_split_pct").eq("status", "active");

    const acctById = new Map<string, Record<string, unknown>>();
    for (const a of acctRows ?? []) acctById.set(a.id as string, a);

    const bySym = new Map<string, {
      symbol: string; long_lots: number; short_lots: number; accounts: Set<string>;
      long_accounts: Set<string>; short_accounts: Set<string>; notional: number;
    }>();

    for (const t of openTrades ?? []) {
      const acct = acctById.get(t.account_id as string);
      if (!acct) continue; // ignore positions on non-active accounts
      const sym = String(t.symbol);
      if (!bySym.has(sym)) bySym.set(sym, {
        symbol: sym, long_lots: 0, short_lots: 0, accounts: new Set(),
        long_accounts: new Set(), short_accounts: new Set(), notional: 0,
      });
      const g = bySym.get(sym)!;
      const lots = Number(t.volume);
      const notional = lots * contractFor(sym) * Number(t.open_price);
      g.notional += notional;
      g.accounts.add(t.account_id as string);
      if (t.side === "buy") { g.long_lots += lots; g.long_accounts.add(t.account_id as string); }
      else { g.short_lots += lots; g.short_accounts.add(t.account_id as string); }
    }

    // Per-symbol exposure, plus what a 1% favourable-to-traders move costs.
    const MOVE = 0.01;
    const rows = [...bySym.values()].map((g) => {
      const netLots = r2(g.long_lots - g.short_lots);
      const grossLots = r2(g.long_lots + g.short_lots);
      // Crowding: how one-sided the book is on this symbol. 100% = everyone
      // on the same side, which is the dangerous case.
      const crowding = grossLots > 0 ? r2((Math.abs(netLots) / grossLots) * 100) : 0;
      // Net notional moves with the crowd; a 1% move on the NET position is
      // what the firm actually pays out (offsetting sides cancel).
      const netNotional = r2(Math.abs(netLots) / (grossLots || 1) * g.notional);
      const traderPnlOn1pct = r2(netNotional * MOVE);
      return {
        symbol: g.symbol,
        accounts: g.accounts.size,
        long_accounts: g.long_accounts.size,
        short_accounts: g.short_accounts.size,
        long_lots: r2(g.long_lots), short_lots: r2(g.short_lots),
        net_lots: netLots, gross_lots: grossLots,
        crowding_pct: crowding,
        direction: netLots > 0 ? "long" : netLots < 0 ? "short" : "flat",
        gross_notional: r2(g.notional),
        net_notional: netNotional,
        firm_cost_1pct_move: traderPnlOn1pct,
      };
    }).sort((a, b) => b.firm_cost_1pct_move - a.firm_cost_1pct_move);

    const totalCost = r2(rows.reduce((s, r) => s + r.firm_cost_1pct_move, 0));
    const totalGross = r2(rows.reduce((s, r) => s + r.gross_notional, 0));
    // Payout share is what the firm actually hands over on funded accounts.
    const fundedIds = new Set((acctRows ?? []).filter((a: Record<string, unknown>) => a.phase === "funded").map((a: Record<string, unknown>) => a.id));
    const fundedOpen = (openTrades ?? []).filter((t: Record<string, unknown>) => fundedIds.has(t.account_id));

    return json({
      ok: true,
      symbols: rows,
      totals: {
        symbols_held: rows.length,
        open_positions: (openTrades ?? []).length,
        accounts_with_positions: new Set((openTrades ?? []).map((t: Record<string, unknown>) => t.account_id)).size,
        gross_notional: totalGross,
        firm_cost_1pct_move: totalCost,
        funded_open_positions: fundedOpen.length,
      },
      note: "firm_cost_1pct_move = what traders would collectively gain (and the firm owe) if each symbol moved 1% in the crowd's favour. Offsetting long/short interest is netted out first.",
    });
  }

  // ---- mid-challenge watchlist ----
  // Every live evaluation account, scored while the challenge is still
  // running. Ranked by signal_score, which is driven by the SHRUNK
  // posterior edge rather than running P&L — so a hot streak on eight
  // trades does not outrank a steady edge on sixty.
  if (action === "watchlist") {
    const { data: accts } = await db.from("trading_accounts")
      .select("*").eq("status", "active").neq("phase", "funded");
    if (!accts || !accts.length) return json({ ok: true, watchlist: [] });

    const ids = accts.map((a: Record<string, unknown>) => a.id);
    const [{ data: trades }, { data: profiles }, { data: prog }] = await Promise.all([
      db.from("trades").select("*").in("account_id", ids).order("opened_at", { ascending: true }).limit(20000),
      db.from("user_profiles").select("user_id,full_name"),
      db.from("account_progress").select("*").in("account_id", ids),
    ]);
    const nameBy = new Map<string, string>();
    for (const p of profiles ?? []) nameBy.set(p.user_id, p.full_name ?? "");
    const progBy = new Map<string, Record<string, unknown>>();
    for (const p of prog ?? []) progBy.set(p.account_id as string, p);
    const tradesBy = new Map<string, Trade[]>();
    for (const t of trades ?? []) {
      const k = t.account_id as string;
      if (!tradesBy.has(k)) tradesBy.set(k, []);
      tradesBy.get(k)!.push(t);
    }

    const rows = accts.map((a: Record<string, unknown>) => {
      const pr = progBy.get(a.id as string);
      const p = pr ? {
        trading_days: Number(pr.trading_days ?? 0),
        trades_closed: Number(pr.trades_closed ?? 0),
        profitable_days_pct: pr.profitable_days_pct == null ? null : Number(pr.profitable_days_pct),
      } : null;
      return {
        account_id: a.id, user_id: a.user_id,
        full_name: nameBy.get(a.user_id as string) || "—",
        challenge_type: a.challenge_type ?? "traditional",
        stage: Number(a.stage ?? 1),
        starting_balance: Number(a.starting_balance),
        balance: Number(a.balance),
        signal: midChallengeSignal(tradesBy.get(a.id as string) ?? [], a, p),
      };
    }).sort((x: Record<string, unknown>, y: Record<string, unknown>) => {
      const sx = (x.signal as Record<string, unknown>).signal_score;
      const sy = (y.signal as Record<string, unknown>).signal_score;
      return (Number(sy ?? -1)) - (Number(sx ?? -1));
    });

    return json({ ok: true, watchlist: rows, scored_at: new Date().toISOString() });
  }

  // ============================================================
  // trader_flags — single triage view: every signal this file already
  // computes elsewhere (breach proximity, behavioural vetoes, KYC state,
  // investigation holds, restricted jurisdiction, shared-IP multi-
  // accounting leads, crowded-book contribution), synthesised into one
  // severity-sorted "who needs a look today, and why" list. Nothing here
  // is a new detector — it is a merge of the readiness/mid-challenge/
  // firm_risk/compliance signals that otherwise live in separate panels.
  // Fail-closed: a trader with no data anywhere just doesn't appear.
  // ============================================================
  if (action === "trader_flags") {
    const SEV_RANK: Record<string, number> = { critical: 3, high: 2, medium: 1, low: 0 };

    const [{ data: accounts }, { data: profiles }, { data: kycRows }, { data: sharedIps }, { data: openTrades }] =
      await Promise.all([
        db.from("trading_accounts").select("*").neq("phase", "demo").neq("status", "void"),
        db.from("user_profiles").select("user_id,full_name,restricted_jurisdiction"),
        db.from("trader_kyc").select("user_id,status,note,updated_at"),
        db.from("shared_ip_accounts").select("*"),
        db.from("trades").select("account_id,user_id,symbol,side,volume,open_price").eq("status", "open").limit(20000),
      ]);
    if (!accounts || !accounts.length) return json({ ok: true, flags: [], scored_at: new Date().toISOString() });

    const nameBy = new Map<string, string>();
    const restrictedBy = new Set<string>();
    for (const p of profiles ?? []) {
      nameBy.set(p.user_id, p.full_name ?? "");
      if (p.restricted_jurisdiction) restrictedBy.add(p.user_id);
    }
    const kycBy = new Map<string, Record<string, unknown>>();
    for (const k of kycRows ?? []) kycBy.set(k.user_id, k);
    const sharedByUser = new Map<string, { client_ip: string; distinct_users: number }[]>();
    for (const row of sharedIps ?? []) {
      for (const uid of (row.user_ids as string[]) ?? []) {
        if (!sharedByUser.has(uid)) sharedByUser.set(uid, []);
        sharedByUser.get(uid)!.push({ client_ip: row.client_ip, distinct_users: Number(row.distinct_users) });
      }
    }

    // closed-trade history per account, only for the accounts we're scoring
    const activeAccts = accounts.filter((a: Record<string, unknown>) => a.status !== "breached" || a.investigation_hold);
    const ids = accounts.map((a: Record<string, unknown>) => a.id);
    const { data: allTrades } = await db.from("trades").select("*").in("account_id", ids).limit(40000);
    const tradesBy = new Map<string, Trade[]>();
    for (const t of allTrades ?? []) {
      const k = t.account_id as string;
      if (!tradesBy.has(k)) tradesBy.set(k, []);
      tradesBy.get(k)!.push(t);
    }

    // crowded-book contribution: same netting logic as firm_risk, but we
    // only need each account's share of its symbol's dominant side.
    const CONTRACT: Record<string, number> = {
      XAUUSD: 100, XPTUSD: 100, XPDUSD: 100, XAGUSD: 5000,
      SPXUSD: 10, NSXUSD: 10, DJI: 10, UK100: 10, GER40: 10, FRA40: 10, JPN225: 10, US2000: 10,
      // CME futures: dollars per 1.00 of price (must match trading-engine INSTRUMENTS)
      ES: 50, MES: 5, NQ: 20, MNQ: 2, YM: 5, MYM: 0.5, RTY: 50, M2K: 5, CL: 1000, MCL: 100, GC: 100, MGC: 10, NG: 10000, ZB: 1000, ZN: 1000,
    };
    const contractFor = (s: string) => CONTRACT[s] ?? 100000;
    const symAgg = new Map<string, { longLots: number; shortLots: number }>();
    const acctLots = new Map<string, { symbol: string; side: string; lots: number }[]>();
    for (const t of openTrades ?? []) {
      const sym = String(t.symbol);
      const lots = Number(t.volume);
      if (!symAgg.has(sym)) symAgg.set(sym, { longLots: 0, shortLots: 0 });
      const g = symAgg.get(sym)!;
      if (t.side === "buy") g.longLots += lots; else g.shortLots += lots;
      const aid = t.account_id as string;
      if (!acctLots.has(aid)) acctLots.set(aid, []);
      acctLots.get(aid)!.push({ symbol: sym, side: t.side as string, lots });
    }

    const results: Record<string, unknown>[] = [];

    for (const a of activeAccts) {
      const aid = a.id as string;
      const trades = tradesBy.get(aid) ?? [];
      const sig = midChallengeSignal(trades, a, null);
      const flags: { severity: string; category: string; label: string; detail?: string }[] = [];

      // -- breach proximity (evaluation and funded accounts alike) --
      if (a.status === "active" && sig.distance_to_floor !== null) {
        const start = Number(a.starting_balance);
        const ddPct = Number(a.max_drawdown_pct ?? 10);
        const budget = r2(start * ddPct / 100);
        const pctLeft = budget > 0 ? r2((sig.distance_to_floor / budget) * 100) : null;
        if (pctLeft !== null && pctLeft <= 30) {
          flags.push({
            severity: pctLeft <= 15 ? "critical" : "high",
            category: "near_breach",
            label: `${pctLeft}% of drawdown budget left`,
            detail: `Balance sits $${sig.distance_to_floor} above the breach floor, out of a $${budget} total budget.`,
          });
        }
      }

      // -- investigation hold --
      if (a.investigation_hold) {
        flags.push({ severity: "critical", category: "investigation", label: "Under investigation hold", detail: (a.investigation_note as string) || "No note recorded." });
      }

      // -- KYC --
      const kyc = kycBy.get(a.user_id as string);
      if (kyc?.status === "rejected") {
        flags.push({ severity: "high", category: "kyc", label: "KYC rejected", detail: (kyc.note as string) || "" });
      } else if (kyc?.status === "pending") {
        const ageDays = Math.round((Date.now() - new Date(kyc.updated_at as string).getTime()) / 86400000);
        if (ageDays >= 3) flags.push({ severity: ageDays >= 7 ? "high" : "medium", category: "kyc", label: `KYC pending review for ${ageDays} day(s)` });
      }

      // -- restricted jurisdiction --
      if (restrictedBy.has(a.user_id as string)) {
        const acute = a.phase === "funded" || !!a.mirror_enabled;
        flags.push({
          severity: acute ? "critical" : "medium",
          category: "jurisdiction",
          label: acute ? "Restricted jurisdiction on a funded/mirrored account" : "Flagged as a restricted jurisdiction",
        });
      }

      // -- behavioural vetoes (martingale, revenge trading, concentration, no stop-loss) --
      if (sig.status === "scored" && sig.vetoes.length) {
        flags.push({
          severity: sig.vetoes.length >= 2 ? "high" : "medium",
          category: "behavior",
          label: sig.vetoes.join("; "),
          detail: sig.note,
        });
      }

      // -- shared IP / possible multi-accounting --
      const shared = sharedByUser.get(a.user_id as string);
      if (shared?.length) {
        const others = Math.max(...shared.map((s) => s.distinct_users)) - 1;
        flags.push({
          severity: "medium",
          category: "shared_ip",
          label: `Shares an IP with ${others} other account(s)`,
          detail: "Innocent causes (household, office, VPN) are common — this is a lead, not proof.",
        });
      }

      // -- crowded-book contribution --
      for (const pos of acctLots.get(aid) ?? []) {
        const g = symAgg.get(pos.symbol);
        if (!g) continue;
        const dominant = g.longLots >= g.shortLots ? "buy" : "sell";
        const dominantLots = Math.max(g.longLots, g.shortLots);
        const grossLots = g.longLots + g.shortLots;
        const crowding = grossLots > 0 ? (Math.abs(g.longLots - g.shortLots) / grossLots) * 100 : 0;
        if (pos.side === dominant && crowding >= 70 && dominantLots > 0 && pos.lots / dominantLots >= 0.2) {
          flags.push({
            severity: "low",
            category: "concentration",
            label: `Holds ${r2((pos.lots / dominantLots) * 100)}% of the crowded ${pos.symbol} ${dominant === "buy" ? "long" : "short"} book`,
            detail: "A large single contributor to a one-sided book — worth knowing about before that symbol moves.",
          });
        }
      }

      // -- surfaced opportunity: a genuinely strong mid-challenge signal, not just a problem --
      if (sig.status === "scored" && !sig.vetoes.length && "risk_blind" in sig && sig.risk_blind === false && (sig.signal_score ?? 0) >= 70 && a.phase !== "funded") {
        flags.push({ severity: "low", category: "opportunity", label: `High-quality signal (score ${sig.signal_score}) — worth a closer look`, detail: sig.note });
      }

      if (!flags.length) continue;
      flags.sort((x, y) => SEV_RANK[y.severity] - SEV_RANK[x.severity]);
      results.push({
        user_id: a.user_id, account_id: aid,
        full_name: nameBy.get(a.user_id as string) || "—",
        status: a.status, phase: a.phase ?? "evaluation",
        balance: Number(a.balance), starting_balance: Number(a.starting_balance),
        max_severity: flags[0].severity, flag_count: flags.length,
        flags,
      });
    }

    results.sort((x, y) => {
      const s = SEV_RANK[y.max_severity as string] - SEV_RANK[x.max_severity as string];
      return s !== 0 ? s : (y.flag_count as number) - (x.flag_count as number);
    });

    return json({ ok: true, flags: results, scored_at: new Date().toISOString() });
  }

  // ---- trade_safety_flags review queue (see 20260909193000_trade_safety_flags.sql
  // and 20260909211500_trade_safety_flags_v2.sql) ----
  // These are persisted, per-trade, trigger-written flags -- a different
  // layer from "trader_flags" above, which computes aggregate behavioural
  // signals live on every call. This surfaces the DB-level event log:
  // UNUSUAL_SAME_SYMBOL_SIZE, REQUIRED_STOP_MISSING, ACCOUNT_STOP_RISK_LIMIT,
  // CAP_HUGGING, DRAWDOWN_SWING, REVENGE_SIZING. Read-only list plus one
  // state change (mark reviewed/dismissed) -- it never touches an account.
  if (action === "trade_safety_review") {
    const status = ["open", "reviewed", "dismissed"].includes(String(body.status)) ? String(body.status) : "open";
    const pageSize = Math.min(200, Math.max(20, Number(body.page_size) || 100));
    const before = typeof body.before === "string" && !Number.isNaN(Date.parse(body.before)) ? body.before : null;
    let flagQuery = db.from("trade_safety_flags")
      .select("id,trade_id,account_id,user_id,reason,evidence,status,created_at")
      .eq("status", status).order("created_at", { ascending: false }).limit(pageSize + 1);
    if (before) flagQuery = flagQuery.lt("created_at", before);
    const { data: rawFlagRows, error: flagErr } = await flagQuery;
    if (flagErr) return err("Could not load trade safety flags", 500);
    const hasMore = (rawFlagRows?.length ?? 0) > pageSize;
    const flagRows = (rawFlagRows ?? []).slice(0, pageSize);
    const userIds = [...new Set((flagRows ?? []).map((f: Record<string, unknown>) => f.user_id as string))];
    const { data: profiles } = userIds.length
      ? await db.from("user_profiles").select("user_id,full_name").in("user_id", userIds)
      : { data: [] };
    const nameBy = new Map<string, string>((profiles ?? []).map((p: Record<string, unknown>) => [p.user_id as string, p.full_name as string]));
    const out = (flagRows ?? []).map((f: Record<string, unknown>) => ({ ...f, full_name: nameBy.get(f.user_id as string) || "—" }));
    return json({ ok: true, status, flags: out, has_more: hasMore, next_cursor: hasMore ? flagRows.at(-1)?.created_at ?? null : null });
  }

  if (action === "trade_safety_mark") {
    const flag_id = body.flag_id ? String(body.flag_id) : null;
    const newStatus = String(body.status);
    if (!flag_id || !["reviewed", "dismissed", "open"].includes(newStatus)) return err("flag_id and a valid status are required");
    const { error: updateErr } = await db.from("trade_safety_flags").update({ status: newStatus }).eq("id", flag_id);
    if (updateErr) return err("Could not update flag", 500);
    await logAdmin("trade_safety_mark", { detail: { flag_id, status: newStatus } });
    return json({ ok: true });
  }

  // ---- admin audit log (read-only, admin-gated by definition since
  // this whole function already is) ----
  if (action === "audit_log") {
    const target_user = body.user_id ? String(body.user_id) : null;
    const pageSize = Math.min(200, Math.max(20, Number(body.page_size) || 100));
    const before = typeof body.before === "string" && !Number.isNaN(Date.parse(body.before)) ? body.before : null;
    let q = db.from("admin_audit_log").select("*").order("created_at", { ascending: false }).limit(pageSize + 1);
    if (target_user) q = q.eq("target_user_id", target_user);
    if (before) q = q.lt("created_at", before);
    const { data: rows } = await q;
    const hasMore = (rows?.length ?? 0) > pageSize;
    const entries = (rows ?? []).slice(0, pageSize);
    return json({ ok: true, entries, has_more: hasMore, next_cursor: hasMore ? entries.at(-1)?.created_at ?? null : null });
  }

  // ---- private trader intelligence: every trade a trader has taken,
  // full execution audit, and an auto-inferred strategy profile.
  // Admin-only (gated above); nothing here is visible to the trader.
  if (action === "trader_detail") {
    const target_user = String(body.user_id ?? "");
    if (!target_user) return err("user_id required");

    const [{ data: accountsFor }, { data: profile }, { data: identity }] = await Promise.all([
      db.from("trading_accounts").select("*").eq("user_id", target_user).neq("phase", "demo").order("created_at", { ascending: false }),
      db.from("user_profiles").select("full_name,referral_code").eq("user_id", target_user).maybeSingle(),
      db.from("trader_identity_private").select("legal_first_name,legal_middle_names,legal_last_name,date_of_birth,phone_e164,address_line_1,address_line_2,city,region,postal_code,country_code,nationality_code,updated_at").eq("user_id", target_user).maybeSingle(),
    ]);
    if (!accountsFor || !accountsFor.length) return err("No accounts for this trader", 404);

    let email = "";
    try {
      const { data: u } = await db.auth.admin.getUserById(target_user);
      email = u?.user?.email ?? "";
    } catch (_) { /* optional */ }

    const accountIds = accountsFor.map((a: Record<string, unknown>) => a.id);
    const [{ data: allTrades }, { data: auditEvents }, { data: chartLayout }, { data: strategyHypotheses }, { data: paperPlans }] = await Promise.all([
      db.from("trades").select("*").in("account_id", accountIds).order("opened_at", { ascending: false }).limit(2000),
      db.from("order_audit_events").select("*").eq("user_id", target_user).order("server_ts", { ascending: false }).limit(2000),
      db.from("user_chart_layouts").select("studies,timeframe,chart_style,updated_at").eq("user_id", target_user).maybeSingle(),
      db.from("trader_strategy_hypotheses").select("account_id,cutoff_date,family,confidence,evidence,contradictions,model_version,created_at").in("account_id", accountIds).order("cutoff_date", { ascending: false }).order("confidence", { ascending: false }).limit(60),
      db.from("trader_strategy_paper_plans").select("account_id,prediction_day,family,predicted_symbol,predicted_side,predicted_session,predicted_trade_count,predicted_sl_distance_pct,predicted_tp_distance_pct,status,actual_summary,comparison_score,model_version,created_at,compared_at").in("account_id", accountIds).order("prediction_day", { ascending: false }).limit(60),
    ]);

    const auditByTrade = new Map<string, Record<string, unknown>[]>();
    for (const ev of auditEvents ?? []) {
      const tid = ev.trade_id as string | null;
      if (!tid) continue;
      if (!auditByTrade.has(tid)) auditByTrade.set(tid, []);
      auditByTrade.get(tid)!.push(ev);
    }
    const tradesWithAudit = (allTrades ?? []).map((t: Record<string, unknown>) => ({
      ...t, audit: auditByTrade.get(t.id as string) ?? [],
    }));

    // one profile per account (a trader may have multiple challenge accounts
    // over time) plus a combined profile across everything.
    const lowsByTrade = new Map<string, TradeLow>();
    try {
      const ids = (allTrades ?? []).map((t: Record<string, unknown>) => String(t.id));
      for (let i = 0; i < ids.length; i += 400) {
        const { data: lr } = await db.from("ipfx_trade_lows").select("trade_id,low_per_lot_usd,low_at,open_price,scanned_until,incomplete").in("trade_id", ids.slice(i, i + 400)).not("low_per_lot_usd", "is", null);
        for (const r of lr ?? []) lowsByTrade.set(String(r.trade_id), { low: Number(r.low_per_lot_usd), at: r.low_at ? String(r.low_at) : null, openPrice: Number(r.open_price), scannedUntil: r.scanned_until ? String(r.scanned_until) : null, incomplete: r.incomplete !== false });
      }
    } catch (_) { /* the check just reports trades as not checked */ }
    const stageReqs = await Promise.all(accountsFor.map((a: Record<string, unknown>) =>
      stageChecklist(db, a, (allTrades ?? []).filter((t: Record<string, unknown>) => t.account_id === a.id && t.status === "open").length)
        .catch(() => null)));
    const perAccount = accountsFor.map((a: Record<string, unknown>, i: number) => {
      const ts = (allTrades ?? []).filter((t: Record<string, unknown>) => t.account_id === a.id);
      return {
        account_id: a.id, label: a.label, status: a.status, created_at: a.created_at,
        profile: buildStrategyProfile(ts), readiness: computeReadiness(ts, a),
        mid_challenge: midChallengeSignal(ts, a, null),
        stage_requirements: stageReqs[i],
        drawdown_check: drawdownCheck(a, ts, lowsByTrade, (allTrades ?? []).length >= 2000),
      };
    });
    const combinedProfile = buildStrategyProfile(allTrades ?? []);
    const rejects = (auditEvents ?? []).filter((e: Record<string, unknown>) => e.event === "reject");

    // Personal-data reads are denied if the audit trail is unavailable. This
    // is intentionally stricter than ordinary operational admin actions.
    const { error: piiAuditError } = await db.from("admin_audit_log").insert({
      actor_id: user.id, action: "trader_identity_view", target_user_id: target_user,
      detail: { fields: identity ? Object.keys(identity) : [], reason: "trader_detail" },
    });
    if (piiAuditError) return err("Personal information is unavailable because the audit trail could not be written.", 503);

    return json({
      ok: true,
      user_id: target_user,
      full_name: profile?.full_name || "—",
      email,
      identity: identity ?? null,
      accounts: accountsFor,
      trades: tradesWithAudit,
      reject_events: rejects,
      per_account_profile: perAccount,
      combined_profile: combinedProfile,
      chart_layout: chartLayout ?? null,
      strategy_hypotheses: strategyHypotheses ?? [],
      paper_plans: paperPlans ?? [],
    });
  }

  // ---------------- accounts, users, promos, KYC (owner tools) ----------------

  // Voids any open positions at their entry price (zero P&L) so a closed or
  // reset account never leaves orphaned "open" trades behind.
  async function voidOpenTrades(accountId: string) {
    const { data: openTrades } = await db.from("trades").select("id,open_price").eq("account_id", accountId).eq("status", "open");
    for (const t of openTrades ?? []) {
      await db.from("trades").update({
        status: "closed", close_price: t.open_price, pnl: 0, close_reason: "admin_closed",
        closed_at: new Date().toISOString(),
      }).eq("id", t.id).eq("status", "open");
    }
    await db.from("pending_orders").update({ status: "cancelled", resolved_at: new Date().toISOString() })
      .eq("account_id", accountId).eq("status", "pending");
    return (openTrades ?? []).length;
  }

  if (action === "user_search") {
    const q = String(body.q ?? "").trim().toLowerCase();
    const onlyWithoutAccount = body.without_account === true;
    const users: Array<{ id: string; email: string; created_at: string; email_confirmed_at: string | null; name: string }> = [];
    for (let page = 1; page <= 10; page++) {
      const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 });
      if (error || !data?.users?.length) break;
      for (const u of data.users) {
        users.push({ id: u.id, email: u.email ?? "", created_at: u.created_at, email_confirmed_at: u.email_confirmed_at ?? null,
          name: String(u.user_metadata?.full_name ?? "") });
      }
      if (data.users.length < 1000) break;
    }
    let matches = q ? users.filter((u) => u.email.toLowerCase().includes(q) || u.name.toLowerCase().includes(q) || u.id === q) : users;
    const ids = matches.map((u) => u.id);
    const accountsByUser = new Map<string, Array<Record<string, unknown>>>();
    for (let i = 0; i < ids.length; i += 200) {
      const { data: accts } = await db.from("trading_accounts")
        .select("id,user_id,label,status,phase,challenge_type,preset_id,starting_balance,balance,breach_reason,created_at")
        .in("user_id", ids.slice(i, i + 200)).order("created_at", { ascending: false });
      for (const a of accts ?? []) {
        const list = accountsByUser.get(a.user_id) ?? [];
        list.push(a);
        accountsByUser.set(a.user_id, list);
      }
    }
    if (onlyWithoutAccount) matches = matches.filter((u) => !accountsByUser.has(u.id));
    const page = matches.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 50);
    const { data: kycRows } = await db.from("trader_kyc").select("user_id,status").in("user_id", page.map((u) => u.id));
    const kyc = new Map((kycRows ?? []).map((k: { user_id: string; status: string }) => [k.user_id, k.status]));
    return json({
      ok: true, total: matches.length,
      users: page.map((u) => ({ ...u, kyc_status: kyc.get(u.id) ?? "unverified", accounts: accountsByUser.get(u.id) ?? [] })),
    });
  }

  if (action === "presets") {
    const { data } = await db.from("challenge_presets").select("id,label,challenge_type,stage,starting_balance,fee_usd")
      .eq("stage", 1).order("challenge_type").order("starting_balance");
    return json({ ok: true, presets: data ?? [] });
  }

  if (action === "grant_challenge") {
    if (!challengesLaunched) return err("Challenges have not launched yet. Use practice accounts for testing.", 403);
    const target_user = String(body.user_id ?? "");
    const preset_id = String(body.preset_id ?? "");
    if (!target_user || !preset_id) return err("user_id and preset_id required");
    const { data: preset } = await db.from("challenge_presets").select("*").eq("id", preset_id).eq("stage", 1).maybeSingle();
    if (!preset) return err("Unknown or non-starting preset");
    if (preset_id === "trad_100k_p1") {
      const { data: claim } = await db.from("challenge_claims").select("id,promo_code")
        .eq("user_id", target_user).eq("account_type", "traditional").eq("challenge_type", "100k")
        .not("promo_code", "is", null).limit(1).maybeSingle();
      if (!claim) return err("A redeemed Traditional $100K challenge code is required.", 403);
    }
    const { data: active } = await db.from("trading_accounts").select("id").eq("user_id", target_user)
      .eq("status", "active").is("access_revoked_at", null).limit(1);
    if (active && active.length) return err("This trader already has an active account — close or reset it first", 409);
    const fee = body.fee_usd === undefined || body.fee_usd === null ? 0 : Number(body.fee_usd);
    if (!Number.isFinite(fee) || fee < 0) return err("Invalid fee");
    const account = await insertAccountFromPreset(db, target_user, preset, fee);
    if (!account) return err("Could not create the account", 500);
    await logAdmin("grant_challenge", { targetUser: target_user, targetAccount: account.id, detail: { preset_id, fee_usd: fee } });
    await sendLifecycleEmail(db, "challenge_activated", target_user, {
      challenge_name: preset.label, account_size: "$" + Number(preset.starting_balance).toLocaleString("en-US"),
      trading_platform: "IPFX Markets",
    });
    return json({ ok: true, account });
  }

  if (action === "reset_account" || action === "close_account") {
    if (action === "reset_account" && !challengesLaunched) return err("Challenges have not launched yet. Prelaunch history cannot become a fresh challenge.", 403);
    const account_id = String(body.account_id ?? "");
    if (!account_id) return err("account_id required");
    const reason = String(body.reason ?? "").trim().slice(0, 200);
    const { data: acctRow } = await db.from("trading_accounts").select("*").eq("id", account_id).maybeSingle();
    if (!acctRow) return err("Account not found", 404);
    if (action === "reset_account") {
      if (acctRow.access_revoked_at) return err("Archived prelaunch history cannot be reset. Use a fresh approved challenge instead.", 409);
      const root = rootPresetId(acctRow.preset_id);
      if (!root) return err("This account has no challenge preset (created by the old free sign-up) — use Grant challenge instead", 409);
      const { data: preset } = await db.from("challenge_presets").select("*").eq("id", root).maybeSingle();
      if (!preset) return err("Starting preset not found", 500);
      const { data: otherActive } = await db.from("trading_accounts").select("id")
        .eq("user_id", acctRow.user_id).eq("status", "active").is("access_revoked_at", null)
        .neq("id", account_id).limit(1);
      if (otherActive && otherActive.length) return err("The trader has another active account — close it before resetting", 409);
      const voided = await voidOpenTrades(account_id);
      if (acctRow.status === "active") {
        await db.from("trading_accounts").update({ status: "breached", breach_reason: "reset_by_admin" + (reason ? ": " + reason : ""), updated_at: new Date().toISOString() }).eq("id", account_id);
      }
      const fresh = await insertAccountFromPreset(db, acctRow.user_id, preset, acctRow.challenge_fee_usd ?? null);
      if (!fresh) return err("Old account closed but the new one could not be created — use Grant challenge", 500);
      await logAdmin("reset_account", { targetUser: acctRow.user_id, targetAccount: account_id, detail: { new_account: fresh.id, root_preset: root, voided_positions: voided, reason } });
      await sendLifecycleEmail(db, "challenge_activated", acctRow.user_id, {
        challenge_name: preset.label, account_size: "$" + Number(preset.starting_balance).toLocaleString("en-US"),
        trading_platform: "IPFX Markets",
      });
      return json({ ok: true, account: fresh, voided_positions: voided });
    }
    if (acctRow.status !== "active") return err("Only an active account can be closed", 409);
    const voided = await voidOpenTrades(account_id);
    await db.from("trading_accounts").update({
      status: "breached", breach_reason: "closed_by_admin" + (reason ? ": " + reason : ""), updated_at: new Date().toISOString(),
    }).eq("id", account_id);
    await logAdmin("close_account", { targetUser: acctRow.user_id, targetAccount: account_id, detail: { voided_positions: voided, reason } });
    return json({ ok: true, voided_positions: voided });
  }

  if (action === "promo_list") {
    const { data: codes } = await db.from("promo_codes").select("*").order("created_at", { ascending: false });
    return json({ ok: true, promos: codes ?? [] });
  }

  if (action === "promo_create") {
    const code = String(body.code ?? "").trim().toUpperCase();
    const size = String(body.size ?? "").trim().toLowerCase();
    const maxUses = body.max_uses === null || body.max_uses === undefined || body.max_uses === "" ? null : Number(body.max_uses);
    if (!/^[A-Z0-9]{4,24}$/.test(code)) return err("Code must be 4-24 letters or digits");
    if (!/^\d{2,3}k$/.test(size)) return err("Size must look like 25k");
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) return err("Max uses must be a whole number, or blank for unlimited");
    const { data: preset } = await db.from("challenge_presets").select("label").eq("id", `trad_${size}_p1`).maybeSingle();
    if (!preset) return err("No Traditional challenge exists at that size");
    const challengeName = String(body.challenge_name ?? "").trim() || `Traditional ${size.toUpperCase()} Challenge`;
    const { error } = await db.from("promo_codes").insert({
      code, challenge_type: size, challenge_name: challengeName, max_uses: maxUses, use_count: 0, is_active: true,
    });
    if (error) return err(error.code === "23505" ? "That code already exists" : "Could not create the code", 409);
    await logAdmin("promo_create", { detail: { code, size, max_uses: maxUses } });
    return json({ ok: true });
  }

  if (action === "promo_set_active") {
    const code = String(body.code ?? "").trim().toUpperCase();
    if (!code) return err("code required");
    const { error } = await db.from("promo_codes").update({ is_active: body.active === true }).eq("code", code);
    if (error) return err("Could not update the code", 500);
    await logAdmin("promo_set_active", { detail: { code, active: body.active === true } });
    return json({ ok: true });
  }

  if (action === "risk_analytics") {
    const since = new Date(Date.now() - 366 * 24 * 60 * 60 * 1000).toISOString();
    const until = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    const [{ data: accounts }, { data: profiles }, { data: trades }, { data: macroEvents }, { data: policies }, { data: decisions }, { data: flags }, { data: assessments }] = await Promise.all([
      db.from("trading_accounts").select("*").neq("phase", "demo").is("access_revoked_at", null).order("created_at", { ascending: false }),
      db.from("user_profiles").select("user_id,full_name"),
      db.from("trades").select("id,account_id,user_id,symbol,side,volume,open_price,close_price,sl,tp,status,close_reason,pnl,opened_at,closed_at").gte("opened_at", since).order("opened_at", { ascending: false }).limit(20000),
      db.from("macro_calendar_events").select("provider_event_id,event_at,country,currency,importance,event_name").gte("event_at", since).lte("event_at", until),
      db.from("mirror_risk_policies").select("*"),
      db.from("mirror_risk_decisions").select("*").order("created_at", { ascending: false }).limit(5000),
      db.from("trade_safety_flags").select("account_id,user_id,reason,status,created_at").eq("status", "open").order("created_at", { ascending: false }).limit(5000),
      db.from("trader_detector_assessments").select("trading_account_id,as_of_at,state,forecast_id,calibrated_future_probability,independent_idea_count,effective_sample_size,active_trading_days,data_quality,copyability_score").order("as_of_at", { ascending: false }).limit(5000),
    ]);
    const names = new Map((profiles ?? []).map((p: Record<string, unknown>) => [p.user_id, p.full_name || "—"]));
    const policyByUser = new Map((policies ?? []).map((p: Record<string, unknown>) => [p.user_id, p]));
    const assessmentByAccount = new Map<string, Record<string, unknown>>();
    for (const assessment of assessments ?? []) {
      const key = String(assessment.trading_account_id);
      if (!assessmentByAccount.has(key)) assessmentByAccount.set(key, assessment);
    }
    const emailByUser = new Map<string, string>();
    try {
      for (let page = 1; page <= 10; page++) {
        const { data: users } = await db.auth.admin.listUsers({ page, perPage: 1000 });
        for (const u of users?.users ?? []) emailByUser.set(u.id, u.email ?? "");
        if ((users?.users?.length ?? 0) < 1000) break;
      }
    } catch (_) { /* email is optional */ }
    const rows: Record<string, unknown>[] = [];
    const styleUpserts = [];
    for (const account of accounts ?? []) {
      const accountTrades = (trades ?? []).filter((t: Record<string, unknown>) => t.account_id === account.id);
      const style = classifyTrader(accountTrades, macroEvents ?? []);
      const profile = buildStrategyProfile(accountTrades);
      const daily = dailyPerformance(accountTrades, Number(account.starting_balance));
      const assessment = assessmentByAccount.get(String(account.id));
      const calibratedProbability = assessment?.forecast_id && assessment.calibrated_future_probability != null
        ? Number(assessment.calibrated_future_probability) : null;
      const accountDecisions = (decisions ?? []).filter((d: Record<string, unknown>) => d.account_id === account.id);
      const accountFlags = (flags ?? []).filter((f: Record<string, unknown>) => f.account_id === account.id);
      const policy = policyByUser.get(account.user_id) ?? { mode: "observe", min_multiplier: 0.1, unusual_size_multiple: 3, news_multiplier: 0.25 };
      styleUpserts.push({ account_id: account.id, user_id: account.user_id, category: style.category, confidence: style.confidence, evidence: style.evidence, classifier_version: "simple-v1", calculated_at: new Date().toISOString() });
      rows.push({
        user_id: account.user_id, account_id: account.id, full_name: names.get(account.user_id) || "—",
        email: emailByUser.get(account.user_id) || "", label: account.label, status: account.status,
        phase: account.phase, challenge_type: account.challenge_type, balance: Number(account.balance),
        starting_balance: Number(account.starting_balance), category: style.category,
        category_confidence: style.confidence, category_evidence: style.evidence,
        profile, daily_performance: daily, assessment: assessment ? {
          state: assessment.state, as_of_at: assessment.as_of_at,
          profitability_probability: calibratedProbability,
          independent_idea_count: assessment.independent_idea_count,
          effective_sample_size: assessment.effective_sample_size,
          active_trading_days: assessment.active_trading_days,
          data_quality: assessment.data_quality, copyability_score: assessment.copyability_score,
        } : null, policy, open_flags: accountFlags,
        last_decision: accountDecisions[0] ?? null,
        risk_decisions: accountDecisions.slice(0, 30),
      });
    }
    if (styleUpserts.length) await db.from("trader_style_profiles").upsert(styleUpserts, { onConflict: "account_id" });
    const categoryCounts = Object.fromEntries(["scalper", "news_event_trader", "swing_trader", "high_frequency_trader", "unclassified"].map((category) => [category, rows.filter((r) => r.category === category).length]));
    return json({ ok: true, is_admin: true, owner: true, rows, category_counts: categoryCounts, macro_provider: "Trading Economics", calculated_at: new Date().toISOString() });
  }

  if (action === "risk_policy_update") {
    const targetUser = String(body.user_id ?? "");
    const mode = String(body.mode ?? "");
    if (!UUID.test(targetUser) || !["observe", "adaptive", "blocked"].includes(mode)) return err("Valid user_id and mode are required");
    const values = {
      user_id: targetUser, mode,
      min_multiplier: Math.max(0.01, Math.min(1, Number(body.min_multiplier ?? 0.1))),
      unusual_size_multiple: Math.max(1.5, Math.min(20, Number(body.unusual_size_multiple ?? 3))),
      news_multiplier: Math.max(0, Math.min(1, Number(body.news_multiplier ?? 0.25))),
      note: String(body.note ?? "").slice(0, 500) || null,
      updated_by: user.id, updated_at: new Date().toISOString(),
    };
    const { error: policyError } = await db.from("mirror_risk_policies").upsert(values, { onConflict: "user_id" });
    if (policyError) return err("Could not update mirror-risk policy", 500);
    await logAdmin("risk_policy_update", { targetUser, detail: { mode, min_multiplier: values.min_multiplier, unusual_size_multiple: values.unusual_size_multiple, news_multiplier: values.news_multiplier } });
    return json({ ok: true, policy: values });
  }

  if (action === "application_queue") {
    const queueStatus = String(body.status ?? "pending");
    if (!["pending", "approved", "denied"].includes(queueStatus)) return err("Invalid application status");
    const page = Math.min(10000, Math.max(0, Math.floor(Number(body.page) || 0)));
    const pageSize = 50;
    const { data: rows, error, count } = await db.from("challenge_enrolment_requests").select("*", { count: "exact" })
      .eq("status", queueStatus).order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(page * pageSize, page * pageSize + pageSize - 1);
    if (error) return err("Could not load applications", 503);
    const userIds = [...new Set((rows ?? []).map((row: Record<string, any>) => row.user_id))];
    const presetIds = [...new Set((rows ?? []).map((row: Record<string, any>) => row.preset_id))];
    const [{ data: identities }, { data: presets }, { data: authUsers }, { data: kycRows }, { data: documentRows }] = await Promise.all([
      userIds.length
        ? db.from("trader_identity_private").select("user_id,legal_first_name,legal_middle_names,legal_last_name,date_of_birth,phone_e164,address_line_1,address_line_2,city,region,postal_code,country_code,nationality_code").in("user_id", userIds)
        : Promise.resolve({ data: [] }),
      presetIds.length
        ? db.from("challenge_presets").select("id,label,starting_balance,fee_usd").in("id", presetIds)
        : Promise.resolve({ data: [] }),
      db.rpc("fn_application_contacts", { p_users: userIds }),
      userIds.length
        ? db.from("trader_kyc").select("user_id,status,note,updated_at").in("user_id", userIds)
        : Promise.resolve({ data: [] }),
      userIds.length
        ? db.from("kyc_submissions").select("id,user_id,doc_type,storage_path,created_at").in("user_id", userIds).order("created_at", { ascending: false }).limit(3000)
        : Promise.resolve({ data: [] }),
    ]);
    const identityByUser = new Map((identities ?? []).map((item: Record<string, any>) => [item.user_id, item]));
    const presetById = new Map((presets ?? []).map((item: Record<string, any>) => [item.id, item]));
    const emailByUser = new Map((authUsers ?? []).map((item: { user_id: string; email: string | null }) => [item.user_id, item.email ?? null]));
    const kycByUser = new Map((kycRows ?? []).map((item: Record<string, any>) => [item.user_id, item]));
    const latestDocuments = new Map<string, Record<string, unknown>>();
    for (const item of documentRows ?? []) {
      const key = item.user_id + ':' + item.doc_type;
      if (!latestDocuments.has(key)) latestDocuments.set(key, item);
    }
    // Documents are listed by id only. A link is created for ONE document, on request, by kyc_document_url.
    const uniqueDocuments = [...latestDocuments.values()];
    const out = (rows ?? []).map((row: Record<string, any>) => ({
      ...row,
      email: emailByUser.get(row.user_id) ?? null,
      identity: maskIdentity(identityByUser.get(row.user_id)),
      preset: presetById.get(row.preset_id) ?? null,
      kyc: kycByUser.get(row.user_id) ?? { status: 'unverified' },
      documents: uniqueDocuments.filter((item) => item.user_id === row.user_id).map((item: Record<string, any>) => ({
        id: item.id, doc_type: item.doc_type, uploaded_at: item.created_at,
      })),
    }));
    const { error: auditError } = await db.from("admin_audit_log").insert({
      actor_id: user.id, action: "challenge_application_queue_view", detail: { trader_ids: out.map((r: Record<string, any>) => r.user_id) },
    });
    if (auditError) return err("Applications are unavailable because the audit trail could not be written.", 503);
    return json({ ok: true, applications: out, status: queueStatus, page, page_size: pageSize, total: count ?? null, has_more: count == null ? out.length === pageSize : (page + 1) * pageSize < count });
  }

  if (action === "application_decide") {
    const applicationId = String(body.application_id ?? "");
    const status = String(body.status ?? "");
    const note = String(body.note ?? "").trim().slice(0, 1000) || null;
    if (!UUID.test(applicationId) || !["approved", "denied"].includes(status)) return err("Choose Yes or No");
    const { data: current } = await db.from("challenge_enrolment_requests")
      .select("user_id,status,challenge_type,preset_id,trading_account_id")
      .eq("id", applicationId).maybeSingle();
    if (!current) return err("Application not found", 404);
    if (status === "approved" && current.preset_id === "trad_100k_p1") {
      const { data: claim } = await db.from("challenge_claims").select("id")
        .eq("user_id", current.user_id).eq("account_type", "traditional").eq("challenge_type", "100k")
        .not("promo_code", "is", null).limit(1).maybeSingle();
      if (!claim) return err("A redeemed Traditional $100K challenge code is required.", 403);
    }
    const decidedAt = new Date().toISOString();
    const retentionReviewAt = new Date(Date.now() + (status === "approved" ? 5 * 365.25 : 1 * 365.25) * 24 * 60 * 60 * 1000).toISOString();
    const { data: kyc } = await db.from("trader_kyc").select("status").eq("user_id", current.user_id).maybeSingle();
    if (status === "approved" && !["pending", "verified"].includes(String(kyc?.status ?? ""))) {
      return err("This trader has no reviewable identity documents", 409);
    }
    let kycPromoted = false;
    if (status === "approved" && kyc?.status !== "verified") {
      const { error: kycError } = await db.from("trader_kyc").upsert({
        user_id: current.user_id, status: "verified", note,
        verified_by: user.id, verified_at: decidedAt, updated_at: decidedAt,
      }, { onConflict: "user_id" });
      if (kycError) return err("Could not verify identity documents; the challenge was not approved", 503);
      kycPromoted = true;
    }
    const { error } = await db.from("challenge_enrolment_requests").update({
      status, decision_note: note, reviewed_by: user.id,
      reviewed_at: decidedAt, updated_at: decidedAt, retention_review_at: retentionReviewAt,
    }).eq("id", applicationId);
    if (error) {
      if (kycPromoted) await db.from("trader_kyc").update({
        status: "pending", note: null, verified_by: null, verified_at: null,
        updated_at: new Date().toISOString(),
      }).eq("user_id", current.user_id);
      return err("Could not update application", 503);
    }
    if (status === "approved") {
      const { error: retentionError } = await db.from("kyc_submissions")
        .update({ retention_review_at: retentionReviewAt })
        .eq("user_id", current.user_id).eq("legal_hold", false);
      if (retentionError) {
        await db.from("challenge_enrolment_requests").update({
          status: current.status, reviewed_by: null, reviewed_at: null,
          decision_note: "Approval could not be completed; document retention could not be recorded.",
          updated_at: new Date().toISOString(),
        }).eq("id", applicationId);
        return err("The challenge was not approved because document retention could not be recorded", 503);
      }
    }
    let accountId = current.trading_account_id ?? null;
    if (accountId) {
      const { data: linked } = await db.from("trading_accounts").select("access_revoked_at")
        .eq("id", accountId).maybeSingle();
      if (!linked || linked.access_revoked_at) accountId = null;
    }
    // Infinity is free: a Yes decision can safely issue the account at once.
    // Paid programmes are only unlocked for checkout by approval; payment
    // remains a separate server-verified step.
    if (status === "approved" && current.challenge_type === "infinity" && !accountId && challengesLaunched) {
      const { data: preset } = await db.from("challenge_presets").select("*").eq("id", current.preset_id).maybeSingle();
      if (!preset) return err("Approved, but the Infinity preset is unavailable", 503);
      const account = await insertAccountFromPreset(db, current.user_id, preset, 0);
      if (!account) {
        await db.from("challenge_enrolment_requests").update({
          status: current.status, reviewed_by: null, reviewed_at: null,
          decision_note: "Approval could not be completed; no account was issued.",
          updated_at: new Date().toISOString(),
        }).eq("id", applicationId);
        return err("The decision was not saved because the Infinity account could not be issued", 503);
      }
      accountId = account.id;
      await db.from("trading_accounts").update({ approval_request_id: applicationId }).eq("id", accountId);
      await db.from("challenge_enrolment_requests").update({
        trading_account_id: accountId, updated_at: new Date().toISOString(),
      }).eq("id", applicationId);
      // Tell the trader straight away that they are approved and can trade. Never blocks or fails the decision; until an
      // email provider is configured the message is recorded in email_events as "queued".
      if(account.rules_version === "infinity_v2") await sendLifecycleEmail(db,"infinity_approved_v2",current.user_id,{
        trading_url:"https://ipfxcapital.com/trading.html",dashboard_url:"https://ipfxcapital.com/dashboard.html"
      });
      else await sendLifecycleEmail(db, "infinity_approved", current.user_id, {
        trading_url: "https://ipfxcapital.com/trading.html", dashboard_url: "https://ipfxcapital.com/dashboard.html",
      });
    }
    if (accountId && status === "denied") {
      await db.from("trading_accounts").update({
        access_revoked_at: decidedAt, access_revoked_reason: "manual_challenge_approval_denied",
        updated_at: decidedAt,
      }).eq("id", accountId);
    } else if (accountId && status === "approved" && challengesLaunched) {
      await db.from("trading_accounts").update({
        access_revoked_at: null, access_revoked_reason: null, updated_at: decidedAt,
      }).eq("id", accountId).eq("approval_request_id", applicationId);
    }
    await logAdmin("challenge_application_decide", {
      targetUser: current.user_id,
      targetAccount: accountId ?? undefined,
      detail: {
        application_id: applicationId, preset_id: current.preset_id,
        before: current.status, after: status, decision_note: note,
      },
    });
    return json({ ok: true, status, account_id: accountId });
  }

  // Full identity details for ONE applicant, on request. Owner + MFA (checked above), limited per hour and per day,
  // and the audit row is written BEFORE the details are returned (no audit row, no details).
  if (action === "kyc_identity_reveal") {
    const targetId = String(body.user_id ?? "");
    if (!UUID.test(targetId)) return err("Unknown applicant", 400);
    try {
      if (!await allowRequest(db, "admin:kyc_identity_hour", user.id, 60, 3600)) return err("Identity view limit reached for this hour. The limit protects personal information.", 429);
      if (!await allowRequest(db, "admin:kyc_identity_day", user.id, 300, 86400)) return err("Identity view limit reached for today. The limit protects personal information.", 429);
    } catch (error) {
      console.error(JSON.stringify({ event: "kyc_identity_rate_limit", request_id: traceId, code: safeErrorCode(error) }));
      return err("Identity protection unavailable", 503);
    }
    const { data: identity } = await db.from("trader_identity_private").select(IDENTITY_FIELDS).eq("user_id", targetId).maybeSingle();
    if (!identity) return err("No identity details on file", 404);
    const revealIp = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || null;
    if (!await logAdminStrict("kyc_identity_reveal", { targetUser: targetId, detail: { ip: revealIp } })) return err("Personal information is unavailable because the audit trail could not be written.", 503);
    return json({ ok: true, identity });
  }

  // The ONLY place a link to an identity document is created: one document, on request, valid for 60 seconds.
  // Owner + MFA (checked above), limited per day with no hourly document cap; the audit row is written BEFORE the link
  // is made (no audit row, no link). Rate-limit counters and every view are watched by the Brain.
  if (action === "kyc_document_url") {
    const documentId = String(body.document_id ?? "");
    if (!UUID.test(documentId)) return err("Unknown document", 400);
    try {
      if (!await allowRequest(db, "admin:kyc_document_day", user.id, 450, 86400)) return err("Document view limit reached for today. The limit protects identity documents.", 429);
    } catch (error) {
      console.error(JSON.stringify({ event: "kyc_document_rate_limit", request_id: traceId, code: safeErrorCode(error) }));
      return err("Document protection unavailable", 503);
    }
    const { data: doc } = await db.from("kyc_submissions").select("id,user_id,doc_type,storage_path").eq("id", documentId).maybeSingle();
    if (!doc) return err("Document not found", 404);
    const clientIp = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || null;
    const audited = await logAdminStrict("kyc_document_view", { targetUser: doc.user_id, detail: { document_id: doc.id, doc_type: doc.doc_type, ip: clientIp, ttl_seconds: 60 } });
    if (!audited) return err("Documents are unavailable because the audit trail could not be written.", 503);
    const { data: signed, error: signError } = await db.storage.from("kyc-documents").createSignedUrl(doc.storage_path, 60);
    if (signError || !signed?.signedUrl) return err("Document could not be opened", 502);
    return json({ ok: true, url: signed.signedUrl, expires_in: 60, doc_type: doc.doc_type });
  }

  if (action === "kyc_queue") {
    const { data: pending } = await db.from("trader_kyc").select("user_id,status,updated_at").eq("status", "pending").order("updated_at");
    const out = [];
    // Each trader's four lookups are independent, so a batch of 8 traders runs at once (it used to be one call after another).
    const pendingRows = pending ?? [];
    // Applications are approved automatically, so some of these traders are already trading: those are checked first.
    const tradingUsers = new Set<string>();
    for (let i = 0; i < pendingRows.length; i += 200) {
      const { data: live, error: liveError } = await db.from("trading_accounts").select("user_id")
        .in("user_id", pendingRows.slice(i, i + 200).map((r: { user_id: string }) => r.user_id))
        .eq("status", "active").is("access_revoked_at", null);
      if (liveError) return err("Could not check which of these traders are already trading. Please try again.", 503);
      for (const a of live ?? []) tradingUsers.add(a.user_id);
    }
    for (let i = 0; i < pendingRows.length; i += 8) {
      const batch = await Promise.all(pendingRows.slice(i, i + 8).map(async (row: { user_id: string; updated_at: string }) => {
        const [{ data: au }, { data: docs }, { data: profile }, { data: identity }] = await Promise.all([
          db.auth.admin.getUserById(row.user_id),
          db.from("kyc_submissions").select("id,doc_type,created_at").eq("user_id", row.user_id).order("created_at", { ascending: false }).limit(8),
          db.from("user_profiles").select("full_name,country_code").eq("user_id", row.user_id).maybeSingle(),
          db.from("trader_identity_private")
            .select("legal_first_name,legal_middle_names,legal_last_name,date_of_birth,phone_e164,address_line_1,address_line_2,city,region,postal_code,country_code,nationality_code")
            .eq("user_id", row.user_id).maybeSingle(),
        ]);
        const files = (docs ?? []).map((d: { id: string; doc_type: string; created_at: string }) => ({ id: d.id, doc_type: d.doc_type, uploaded_at: d.created_at }));
        return {
          user_id: row.user_id, submitted_at: row.updated_at, email: au?.user?.email ?? null, already_trading: tradingUsers.has(row.user_id),
          full_name: profile?.full_name ?? au?.user?.user_metadata?.full_name ?? null, country: profile?.country_code ?? null,
          identity: maskIdentity(identity ? { ...identity, user_id: row.user_id } : null), documents: files,
        };
      }));
      out.push(...batch);
    }
    const { error: queueAuditError } = await db.from("admin_audit_log").insert({
      actor_id: user.id, action: "kyc_queue_identity_view",
      detail: { trader_ids: out.map((r) => r.user_id), signed_url_seconds: 300 },
    });
    if (queueAuditError) return err("KYC records are unavailable because the audit trail could not be written.", 503);
    out.sort((a, b) => Number(b.already_trading) - Number(a.already_trading)); // stable: oldest first within each group
    return json({ ok: true, queue: out });
  }

  // ---- Support chatbot: knowledge base, facts and unanswered questions (owner only) ----
  if (action === "chatbot_overview") {
    const [kb, cfg, gaps] = await Promise.all([
      db.from("support_kb").select("id,topic,title,keywords,answer,follow_ups,is_active,edited_by_owner,updated_at").order("topic").order("title"),
      db.from("support_config").select("key,value,description,edited_by_owner,updated_at").order("key"),
      db.from("support_chat_log").select("question,created_at").eq("answered", false).eq("resolved", false)
        .gte("created_at", new Date(Date.now() - 30 * 86400_000).toISOString()).order("created_at", { ascending: false }).limit(500),
    ]);
    if (kb.error || cfg.error || gaps.error) return err("Could not load the chatbot data", 500);
    const tally = new Map<string, { question: string; count: number; last: string }>();
    for (const g of gaps.data ?? []) {
      const key = String(g.question).toLowerCase().trim();
      const cur = tally.get(key);
      if (cur) cur.count++; else tally.set(key, { question: g.question, count: 1, last: g.created_at });
    }
    const gapList = [...tally.values()].sort((a, b) => b.count - a.count || (a.last < b.last ? 1 : -1)).slice(0, 60);
    return json({ ok: true, entries: kb.data ?? [], config: cfg.data ?? [], gaps: gapList });
  }

  if (action === "kb_save") {
    const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
    const title = String(body.title ?? "").trim();
    const answer = String(body.answer ?? "").trim();
    const topic = String(body.topic ?? "general").trim().toLowerCase().slice(0, 40) || "general";
    const id = String(body.id ?? "").trim() || slug(title);
    const list = (v: unknown, max: number, len: number) =>
      (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean).map((x) => x.slice(0, len)).slice(0, max);
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(id)) return err("The id must be 2-64 characters: lowercase letters, numbers and hyphens");
    if (title.length < 3 || title.length > 200) return err("The question/title must be 3-200 characters");
    if (answer.length < 3 || answer.length > 4000) return err("The answer must be 3-4000 characters");
    if (topic.length < 2) return err("Choose a topic");
    const row = {
      id, topic, title, answer,
      keywords: list(body.keywords, 40, 120), follow_ups: list(body.follow_ups, 6, 70),
      is_active: body.is_active !== false, edited_by_owner: true, embedding: null,
      updated_at: new Date().toISOString(), updated_by: user.id,
    };
    const { error: saveError } = await db.from("support_kb").upsert(row, { onConflict: "id" });
    if (saveError) return err("Could not save the entry", 500);
    await logAdmin("kb_save", { detail: { id, is_active: row.is_active } });
    return json({ ok: true, id });
  }

  if (action === "kb_delete") {
    const id = String(body.id ?? "");
    if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(id)) return err("Bad id");
    const { error: delError } = await db.from("support_kb").delete().eq("id", id);
    if (delError) return err("Could not delete the entry", 500);
    await logAdmin("kb_delete", { detail: { id } });
    return json({ ok: true });
  }

  if (action === "config_save") {
    const key = String(body.key ?? "").trim();
    const value = String(body.value ?? "").trim();
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(key)) return err("Bad key");
    if (!value || value.length > 1000) return err("The value must be 1-1000 characters");
    const { error: cfgError } = await db.from("support_config").upsert(
      { key, value, edited_by_owner: true, updated_at: new Date().toISOString(), updated_by: user.id }, { onConflict: "key" });
    if (cfgError) return err("Could not save the fact", 500);
    await logAdmin("config_save", { detail: { key } });
    return json({ ok: true });
  }

  if (action === "gap_resolve") {
    const question = String(body.question ?? "").slice(0, 300);
    if (!question) return err("Missing question");
    const pattern = question.replace(/[\\%_]/g, "\\$&"); // match this exact text; no wildcards
    await db.from("support_chat_log").update({ resolved: true }).ilike("question", pattern).eq("answered", false);
    return json({ ok: true });
  }

  // ---- on-site feedback inbox (feedback.html -> feedback_submissions) ----
  if (action === "feedback_list") {
    const pageSize = Math.min(200, Math.max(20, Number(body.page_size) || 100));
    const before = typeof body.before === "string" && !Number.isNaN(Date.parse(body.before)) ? body.before : null;
    const statusFilter = ["new", "in_progress", "resolved", "dismissed"].includes(String(body.status)) ? String(body.status) : null;
    let q = db.from("feedback_submissions").select("*").order("created_at", { ascending: false }).limit(pageSize + 1);
    if (statusFilter) q = q.eq("status", statusFilter);
    if (before) q = q.lt("created_at", before);
    const { data: rows, error } = await q;
    if (error) return err("feedback unavailable", 503);
    const { data: counts } = await db.from("feedback_submissions").select("status");
    const byStatus: Record<string, number> = { new: 0, in_progress: 0, resolved: 0, dismissed: 0 };
    for (const r of counts ?? []) if (r.status in byStatus) byStatus[r.status]++;
    const hasMore = (rows?.length ?? 0) > pageSize;
    const entries = (rows ?? []).slice(0, pageSize);
    return json({ ok: true, entries, counts: byStatus, has_more: hasMore, next_cursor: hasMore ? entries.at(-1)?.created_at ?? null : null });
  }
  if (action === "feedback_update") {
    const id = String(body.id ?? "");
    if (!UUID.test(id)) return err("Unknown feedback item", 400);
    const status = ["new", "in_progress", "resolved", "dismissed"].includes(String(body.status)) ? String(body.status) : null;
    if (!status) return err("Invalid status", 400);
    const note = typeof body.note === "string" ? body.note.slice(0, 5000) : undefined;
    const patch: Record<string, unknown> = { status, handled_by: user.id, handled_at: new Date().toISOString() };
    if (note !== undefined) patch.admin_note = note;
    const { error } = await db.from("feedback_submissions").update(patch).eq("id", id);
    if (error) return err("could not update feedback", 503);
    await logAdmin("feedback_update", { detail: { id, status } });
    return json({ ok: true });
  }

  return err("unknown action");
});
