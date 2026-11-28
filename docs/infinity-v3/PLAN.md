# Infinity v3 (December 2026 rules) build plan

Owner decision 26 Nov 2026: adopt every fix in the rules review (artifact GLRjnoq2yAZCuiimCE2LgM) and the December
rules report (artifact D3FXZGDf65NkCknGHP4pWG). Never name the copy venue (E8) in anything public: website, terms,
rules pages, trader emails, Markets UI. Internal code/docs may.

## Rollout (same pattern as v2 on 1 Nov)
- New runs and restarts from 1 Dec 2026 00:00 UTC are `infinity_v3`. Existing v1/v2 runs keep their rules until they end
  or the trader restarts (free monthly restart). No switch of a running account to v3.
- Everything ships gated: `infinity_v2_settings.infinity_v3_enabled=false` until the owner says go and Terms 2.5 is published.

## Architecture
v3 is a member of the v2 family. Every database function and engine path that tests `rules_version='infinity_v2'`
tests `public.infinity_v2_family(rules_version)` instead, so v2 accounts behave exactly as today. New behaviour is
switched on only by keys present in the v3 rules snapshot.

## Rules (snapshot keys in brackets)
Stage 1, $50,000 (owner decisions 27-28 Nov 2026):
- target 8% [target_pct]; profit above 2% of the starting balance in one UTC day (by close time) does not count
  toward it, losing days count in full [daily_profit_cap_pct] (so at least 4 days); flat to pass
- daily loss 2.5% of starting balance below the day's starting balance, floating included, hard [daily_loss_pct]
- maximum drawdown 6% of the starting balance, fixed [drawdown_mode=static]
- no stop loss required [stop_required=false]: no deadline, no automatic stop, no no-stop close (engine, hub, DB)
- no per-trade or total risk limit [risk_limit=false, risk_pct=null]
- size: 50 lots per order, 20 on XAUUSD [max_lots_per_order(_symbols)]; open positions + pending orders <= 100
  [max_open_and_pending]; 2,000 positions and 2,000 order requests per UTC day; burst limit 20 per 10 s (platform guard)
- leverage caps FX 1:30, metals/indices/energy 1:15, crypto 1:1 [leverage]; news and weekends allowed
- one Stage 1 restart per calendar month (preset max_attempts_per_month=1); no monthly fee for now
Stages 2 ($5,000) and 3 ($10,000):
- target 6%, daily 3%, fixed 8% drawdown [drawdown_mode=static], risk 0.5%, v2 guards (8 spreads, 5-min hold for counted
  profit, 3x total risk, 10-min symbol pause after stop-out, burst limit, +5R cap)
- min counted trades 40/60, min trading days 10/15, best day 40%/35%, top-3 wins 50%/40% of counted profit
- score on trading days (sum of capped R per UTC day): stage >= 1.5; S2 lifetime >= 1.5; S3 lifetime >= 3.0
  (lifetime = every v3 Stage 2/3 counted trade of the person, failed runs included)
- crypto and JPN225 trades do not count toward target/score (losses still count)
- 15-min cool-down after a losing trade; soft pause for the day after 3 losing counted trades or -2%
- no new orders or stop/target edits from 5 min before to 5 min after high-impact news on the symbol's currencies;
  no new orders 21:55-22:15 UTC
- new trade risk at most 1.5x the median opening risk of the last 20 counted trades (after 5)
- identity verification to move to Stage 3 (unchanged); no time limit; one closed trade every 60 days
- payout 85% up to $700, paid in two halves: at Stage 3 completion, and after 40 Stage 4 counted trades above the high-water mark
Stage 4: unchanged rules; copy-side decay monitor and scaling later.
Copy policy: copy from Stage 2 pass only.

## Phases
A. DB foundation (gated): v3 rules row, settings, family helper, generalised functions, drawdown lock mode, v3 guards.
B. v3 progress and stage advance; payout halves.
C. Engine (family helper, restart, status, messages) and hub watcher mode.
D. Markets UI rules/progress text, phone, Infinity page, rules page, Terms 2.5, emails (launch + mobile), public stats.
E. Tests (PGlite), deploy gated, owner go-ahead, enable for 1 Dec 00:00 UTC.
F. After launch: inactivity closer, Stage 4 decay/scaling, payout second half release, copy-after-Stage-2 allocator rule.
