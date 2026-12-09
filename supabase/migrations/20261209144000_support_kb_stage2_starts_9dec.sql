-- 9 Dec 2026: the simple Stage 2 starts 9 Dec 2026 14:30 UTC (Terms 2.11); chatbot answers say 9 December. Full answers,
-- identical to supabase/seed/support_kb.json; skipped where the owner edited the answer.
begin;
update public.support_kb set answer=$q$The **[Infinity Challenge](/infinity.html)** is our free four-stage pathway. From 30 November 2026 (Infinity v3):

1. **Stage 1 — $50,000 evaluation, free:** reach 8% inside the loss limits, counting up to 2% profit a day. No stop loss or per-trade risk limit needed.
2. **Stage 2 — $100,000:** the same simple rules as Stage 1: 10% target, counting up to 1% profit a day, over at least 10 winning days, with your 3 best trades at most half of the profit. No stop loss or risk limit; no weekend holding. 85% provisional profit share, held (from 9 December 2026).
3. **Stage 3 — $10,000:** 6% target with 60 counted trades over 15 trading days and a stage score of 1.5. Then one combined payout request: 85%, $500 minimum, $700 maximum.
4. **Stage 4 — $25K default, up to $300K+:** agreed with you, with rules more lenient than Stage 3.

One free Stage 1 attempt per calendar month. Like every challenge it needs an approved application.$q$, updated_at=now() where public.support_kb.id='infinity-overview' and public.support_kb.edited_by_owner is not true;
update public.support_kb set answer=$q$**Stage 2 (Infinity v3, every Stage 2 opened from 9 December 2026) — $100,000 simulated account, 85% provisional profit share. It works like Stage 1:**
- Profit target **10% ($10,000)**, then close your trades to pass
- Only **up to 1% ($1,000) of profit per day** counts toward the target (by closing time, UTC). Losing days count in full.
- **At least 10 winning days**: a winning day is a UTC day (by closing time) with at least **0.5% ($500)** closed profit
- Your **3 best trades** can make at most **50%** of your closed profit
- Daily loss limit **2% ($2,000)**; maximum drawdown **6%, fixed**: your equity must stay above **$94,000**
- **No stop loss**, no per-trade risk limit, no minimum trades and no score. Size limits as Stage 1: 50 lots per order (20 on gold)
- **No weekend holding:** open trades close at **Friday 20:45 UTC**, and new orders open again on Sunday at 21:00 UTC
- A verified identity is needed to move up to Stage 3

The Stage 2 share is shown as held after you pass. It cannot be withdrawn before full Stage 3 completion, and the minimum withdrawal is $500.

**A Stage 2 opened before 9 December 2026** keeps its rules: $5,000, 6% target, 40 counted trades over 10 trading days, consistency score 1.5 this stage and lifetime, stop loss on every trade at 0.5% risk. If your run started before 9 December 2026 and you'd rather keep that earlier Stage 2, email **enquiries@ipfxcapital.com** before you pass Stage 1. Ask "Which rules apply to my run?"$q$, updated_at=now() where public.support_kb.id='infinity-stage2' and public.support_kb.edited_by_owner is not true;
update public.support_kb set answer=$q$**Infinity v3** applies to every run started or restarted from **30 November 2026**. The Stage 2 column applies to every Stage 2 opened from **9 December 2026**, including from runs that started earlier; a Stage 2 opened before then keeps its $5,000 rules (6% target, 40 counted trades over 10 days, score 1.5, stop loss at 0.5% risk).

| | Stage 1 | Stage 2 | Stage 3 | Stage 4 |
|---|---|---|---|---|
| Account | $50,000 | $100,000 | $10,000 | $25,000 default, agreed with you |
| Profit target | 8% | 10% | 6% | none |
| Counted trades / trading days | none | none, 10 winning days | 60 / 15 | none |
| Consistency score | none | none | 1.5 this stage | none |
| Best day / top 3 wins | none | none / 50% | 35% / 40% | none |
| Daily loss / max drawdown (fixed) | 2.5% / 6% | 2% / 6% | 3% / 8% | 4% / 10% default |
| Stop loss · risk per trade | not required · no limit | not required · no limit | required · 0.5% | required · 0.75% default |

- **Stage 1 is one step.** Up to **2% profit a day** counts toward the 8% target, and runs started from 1 December 2026 11:00 UTC need at least 5 winning days of at least 0.5% ($250) each. Size limits: 50 lots per order (20 on gold), leverage 1:30 forex and 1:15 metals and indices.
- **Stage 2 works like Stage 1:** up to **1% profit a day** counts toward the 10% target, at least 10 winning days of 0.5% ($500), and no weekend holding (open trades close at Friday 20:45 UTC).
- **Stage 3:** profit counts only on trades held 5 minutes or more; crypto and JPN225 profit does not count. Pauses after losses and stop-outs, and no trading 5 minutes either side of high-impact news.
- **Fixed drawdown:** the floor is measured from your starting balance and never moves. Daily loss is measured from your closed balance at 00:00 UTC.
- **Stage 4** is agreed with you, with rules more lenient than Stage 3.
- Payouts are unchanged: 85% of combined Stage 2 and Stage 3 profit, $500 minimum, $700 maximum.$q$, updated_at=now() where public.support_kb.id='infinity-v3-rules' and public.support_kb.edited_by_owner is not true;
commit;
