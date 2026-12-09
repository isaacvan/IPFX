-- 9 Dec 2026 (Terms 2.10): the Stage 2 chatbot answer says a trader on an older run can ask to keep the earlier Stage 2.
-- Full answer, identical to supabase/seed/support_kb.json; skipped where the owner edited the answer.
begin;
update public.support_kb set answer=$q$**Stage 2 (Infinity v3, every Stage 2 opened from 10 December 2026) — $100,000 simulated account, 85% provisional profit share. It works like Stage 1:**
- Profit target **10% ($10,000)**, then close your trades to pass
- Only **up to 1% ($1,000) of profit per day** counts toward the target (by closing time, UTC). Losing days count in full.
- **At least 10 winning days**: a winning day is a UTC day (by closing time) with at least **0.5% ($500)** closed profit
- Your **3 best trades** can make at most **50%** of your closed profit
- Daily loss limit **2% ($2,000)**; maximum drawdown **6%, fixed**: your equity must stay above **$94,000**
- **No stop loss**, no per-trade risk limit, no minimum trades and no score. Size limits as Stage 1: 50 lots per order (20 on gold)
- **No weekend holding:** open trades close at **Friday 20:45 UTC**, and new orders open again on Sunday at 21:00 UTC
- A verified identity is needed to move up to Stage 3

The Stage 2 share is shown as held after you pass. It cannot be withdrawn before full Stage 3 completion, and the minimum withdrawal is $500.

**A Stage 2 opened before 10 December 2026** keeps its rules: $5,000, 6% target, 40 counted trades over 10 trading days, consistency score 1.5 this stage and lifetime, stop loss on every trade at 0.5% risk. If your run started before 10 December 2026 and you'd rather keep that earlier Stage 2, email **enquiries@ipfxcapital.com** before you pass Stage 1. Ask "Which rules apply to my run?"$q$, updated_at=now() where public.support_kb.id='infinity-stage2' and public.support_kb.edited_by_owner is not true;
commit;
