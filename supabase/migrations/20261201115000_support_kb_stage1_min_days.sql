-- 1 Dec 2026: chatbot answers for the Infinity v3 Stage 1 minimum of 5 winning days (Terms 2.6). Full answers, identical to
-- supabase/seed/support_kb.json; skipped where the owner edited the answer.
begin;
update public.support_kb set answer=$q$**Stage 1 (Infinity v3) — $50,000 evaluation account, free:**
- Profit target **8% ($4,000)**, then close your trades to pass
- Only **up to 2% ($1,000) of profit per day** counts toward the target (by closing time, UTC). Losing days count in full.
- **At least 5 winning days** for runs started from 1 December 2026 11:00 UTC: a winning day is a UTC day (by closing time) with at least **0.5% ($250)** closed profit
- Daily loss limit **2.5% ($1,250)**, measured from your closed balance at 00:00 UTC
- Maximum drawdown **6%, fixed**: your equity must stay above **$47,000**
- **No stop loss** and **no per-trade risk limit** required
- Size limits: **50 lots per order (20 on gold)**, 100 open positions and pending orders together; leverage 1:30 on forex, 1:15 on metals and indices, 1:1 on crypto
- No minimum trades or score
- One free attempt per calendar month

Runs started before 30 November 2026 keep their own rules (Infinity v1 or v2). Ask "Which rules apply to my run?"$q$, updated_at=now() where public.support_kb.id='infinity-stage1' and public.support_kb.edited_by_owner is not true;
update public.support_kb set answer=$q$On **Infinity v3 Stage 1**, at most **2% of the starting balance ($1,000) of profit per UTC day** counts toward the 8% ($4,000) target. Days are grouped by when your trades close. You can keep trading and keep the profit in your balance; it just doesn't count toward the target above $1,000 that day. Losing days count in full. One lucky day can't pass the stage. Runs started from 1 December 2026 11:00 UTC also need at least 5 winning days, each with at least 0.5% ($250) closed profit.

Stages 2 and 3 have no daily profit limit; instead, no single day may be more than 40% (Stage 3: 35%) of your counted profit.$q$, updated_at=now() where public.support_kb.id='infinity-profit-cap' and public.support_kb.edited_by_owner is not true;
update public.support_kb set answer=$q$**Infinity v3** applies to every run started or restarted from **30 November 2026**.

| | Stage 1 | Stage 2 | Stage 3 | Stage 4 |
|---|---|---|---|---|
| Account | $50,000 | $5,000 | $10,000 | $25,000 default, agreed with you |
| Profit target | 8% | 6% | 6% | none |
| Counted trades / trading days | none | 40 / 10 | 60 / 15 | none |
| Consistency score | none | 1.5 this stage and 1.5 lifetime | 1.5 this stage and 3.0 lifetime | none |
| Best day / top 3 wins | none | 40% / 50% | 35% / 40% | none |
| Daily loss / max drawdown (fixed) | 2.5% / 6% | 3% / 8% | 3% / 8% | 4% / 10% default |
| Stop loss · risk per trade | not required · no limit | required · 0.5% | required · 0.5% | required · 0.75% default |

- **Stage 1 is one step.** Up to **2% profit a day** counts toward the 8% target, and runs started from 1 December 2026 11:00 UTC need at least 5 winning days of at least 0.5% ($250) each. Size limits: 50 lots per order (20 on gold), leverage 1:30 forex and 1:15 metals and indices.
- **Stages 2 and 3:** profit counts only on trades held 5 minutes or more; crypto and JPN225 profit does not count. Pauses after losses and stop-outs, and no trading 5 minutes either side of high-impact news.
- **Fixed drawdown:** the floor is measured from your starting balance and never moves. Daily loss is measured from your closed balance at 00:00 UTC.
- **Stage 4** is agreed with you, with rules more lenient than Stage 3.
- Payouts are unchanged: 85% of combined Stage 2 and Stage 3 profit, $500 minimum, $700 maximum.$q$, updated_at=now() where public.support_kb.id='infinity-v3-rules' and public.support_kb.edited_by_owner is not true;
update public.support_kb set answer=$q$**Minimum trading days:**
{{cmp:min_days}}

**Minimum trades:**
{{cmp:min_trades}}

A trading day is a calendar day on which at least one trade was opened **and** closed. For accounts opened on or after {{c:rules_v2_date}}, a trade only counts if it was held at least **60 seconds**, partial closes don't create extra counted trades, and a day counts as profitable only if it closes at least 0.25% of the starting balance in profit.

**Infinity v3 Stage 1:** runs started from 1 December 2026 11:00 UTC need at least **5 winning days**, each a UTC day with at least 0.5% ($250) closed profit. Earlier v3 runs have no minimum.

**Infinity v2 (from 1 November 2026):** new and restarted runs have no minimum days or sessions and no daily profit cap. You pass on counted trades and a consistency score instead. Ask "What are the Infinity v2 rules?" for the details. The text above describes Infinity v1, which still applies to runs started before 1 November 2026.$q$, updated_at=now() where public.support_kb.id='minimum-days-trades' and public.support_kb.edited_by_owner is not true;
commit;
