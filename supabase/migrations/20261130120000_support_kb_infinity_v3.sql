-- Support chatbot: Infinity v3 answers (runs started or restarted from 30 November 2026).
-- Stage answers now describe v3 with fixed text (the old {{p:infinity_s*}} placeholders read the v1 presets), with a
-- short note for v1 and v2 runs. Stage 4 matches the public Infinity page. An answer the owner edited is never overwritten.
begin;

create temporary table kb_v3 (id text primary key, topic text, title text, keywords text[], answer text, follow_ups text[]) on commit drop;

insert into kb_v3 values
($q$infinity-v3-rules$q$, $q$infinity$q$, $q$What are the Infinity v3 rules?$q$,
 array[$q$infinity v3$q$, $q$v3$q$, $q$new rules$q$, $q$new infinity rules$q$, $q$december rules$q$, $q$infinity rules$q$, $q$what changed$q$, $q$rules$q$, $q$50k$q$, $q$$50k$q$, $q$50000$q$, $q$50,000$q$],
 $q$**Infinity v3** applies to every run started or restarted from **30 November 2026**.

| | Stage 1 | Stage 2 | Stage 3 | Stage 4 |
|---|---|---|---|---|
| Account | $50,000 | $5,000 | $10,000 | $25,000 default, agreed with you |
| Profit target | 8% | 6% | 6% | none |
| Counted trades / trading days | none | 40 / 10 | 60 / 15 | none |
| Consistency score | none | 1.5 this stage and 1.5 lifetime | 1.5 this stage and 3.0 lifetime | none |
| Best day / top 3 wins | none | 40% / 50% | 35% / 40% | none |
| Daily loss / max drawdown (fixed) | 2.5% / 6% | 3% / 8% | 3% / 8% | 4% / 10% default |
| Stop loss · risk per trade | not required · no limit | required · 0.5% | required · 0.5% | required · 0.75% default |

- **Stage 1 is one step.** Up to **2% profit a day** counts toward the 8% target, so it takes at least four winning days. Size limits: 50 lots per order (20 on gold), leverage 1:30 forex and 1:15 metals and indices.
- **Stages 2 and 3:** profit counts only on trades held 5 minutes or more; crypto and JPN225 profit does not count. Pauses after losses and stop-outs, and no trading 5 minutes either side of high-impact news.
- **Fixed drawdown:** the floor is measured from your starting balance and never moves. Daily loss is measured from your closed balance at 00:00 UTC.
- **Stage 4** is agreed with you, with rules more lenient than Stage 3.
- Payouts are unchanged: 85% of combined Stage 2 and Stage 3 profit, $500 minimum, $700 maximum.$q$,
 array[$q$Infinity Stage 1 rules$q$, $q$What is a counted trade and the consistency score?$q$, $q$Which rules apply to my run?$q$]),

($q$infinity-stage1$q$, $q$infinity$q$, $q$Infinity Stage 1 rules$q$,
 array[$q$stage 1$q$, $q$stage one$q$, $q$infinity stage 1$q$, $q$first stage$q$, $q$prove it$q$, $q$stage 1 rules$q$, $q$evaluation stage$q$, $q$no stop loss$q$, $q$lot size$q$, $q$max lots$q$, $q$leverage$q$],
 $q$**Stage 1 (Infinity v3) — $50,000 evaluation account, free:**
- Profit target **8% ($4,000)**, then close your trades to pass
- Only **up to 2% ($1,000) of profit per day** counts toward the target (by closing time, UTC), so passing takes at least four winning days. Losing days count in full.
- Daily loss limit **2.5% ($1,250)**, measured from your closed balance at 00:00 UTC
- Maximum drawdown **6%, fixed**: your equity must stay above **$47,000**
- **No stop loss** and **no per-trade risk limit** required
- Size limits: **50 lots per order (20 on gold)**, 100 open positions and pending orders together; leverage 1:30 on forex, 1:15 on metals and indices, 1:1 on crypto
- No minimum trades, days or score
- One free attempt per calendar month

Runs started before 30 November 2026 keep their own rules (Infinity v1 or v2). Ask "Which rules apply to my run?"$q$,
 array[$q$What are the Infinity v3 rules?$q$, $q$Infinity Stage 2 rules$q$]),

($q$infinity-profit-cap$q$, $q$infinity$q$, $q$How much profit counts per day in Stage 1?$q$,
 array[$q$daily profit cap$q$, $q$profit cap$q$, $q$cap on profit$q$, $q$cant make more than$q$, $q$max profit per day$q$, $q$profit limit per day$q$, $q$capped profit$q$, $q$2% a day$q$, $q$profit per day$q$],
 $q$On **Infinity v3 Stage 1**, at most **2% of the starting balance ($1,000) of profit per UTC day** counts toward the 8% ($4,000) target. Days are grouped by when your trades close. You can keep trading and keep the profit in your balance; it just doesn't count toward the target above $1,000 that day. Losing days count in full. It means passing takes at least four winning days, so one lucky day can't pass the stage.

Stages 2 and 3 have no daily profit limit; instead, no single day may be more than 40% (Stage 3: 35%) of your counted profit.$q$,
 array[$q$Infinity Stage 1 rules$q$]),

($q$infinity-stage2$q$, $q$infinity$q$, $q$Infinity Stage 2 rules$q$,
 array[$q$stage 2$q$, $q$stage two$q$, $q$infinity stage 2$q$, $q$second stage$q$, $q$get funded stage$q$, $q$$5000 stage$q$, $q$funded simulation$q$, $q$stage 2 rules$q$, $q$trading days$q$, $q$top 3 wins$q$],
 $q$**Stage 2 (Infinity v3) — $5,000 simulated account, 85% provisional profit share:**
- Profit target **6% ($300)** of counted profit
- At least **40 counted trades** over at least **10 trading days**
- Consistency score **1.5** this stage and **1.5 lifetime** (all your Stage 2 and 3 trading, earlier runs included), worked out per trading day
- No single day over **40%** of your counted profit, and your **3 biggest wins** at most **50%** of it
- Daily loss **3% ($150)**; maximum drawdown **8% ($400), fixed**
- **Stop loss on every trade** (at least 8 times the spread), max risk **0.5% ($25)** per counted trade
- Profit counts only on trades held 5 minutes or more; crypto and JPN225 profit doesn't count
- Pauses: 10 minutes on an instrument after a stop-out, 15 minutes after a losing trade, the rest of the day after 3 losing trades or a 2% loss; no trading 5 minutes either side of high-impact news; no new orders 21:55–22:15 UTC
- A verified identity is needed to move up to Stage 3

The Stage 2 share is shown as held after you pass. It cannot be withdrawn before full Stage 3 completion, and the minimum withdrawal is $500.

Runs started before 30 November 2026 keep their own rules (Infinity v1 or v2).$q$,
 array[$q$How do Infinity payouts work?$q$, $q$What is a counted trade and the consistency score?$q$]),

($q$infinity-stage3$q$, $q$infinity$q$, $q$Infinity Stage 3 rules$q$,
 array[$q$stage 3$q$, $q$stage three$q$, $q$infinity stage 3$q$, $q$third stage$q$, $q$qualification$q$, $q$$10000 stage$q$, $q$stage 3 rules$q$, $q$qualify$q$, $q$lifetime score$q$],
 $q$**Stage 3 (Infinity v3) — $10,000 qualification account:**
- Profit target **6% ($600)** of counted profit
- At least **60 counted trades** over at least **15 trading days**
- Consistency score **1.5** this stage and **3.0 lifetime** (all your Stage 2 and 3 trading, earlier runs included)
- No single day over **35%** of your counted profit, and your **3 biggest wins** at most **40%** of it
- Daily loss **3% ($300)**; maximum drawdown **8% ($800), fixed**
- Stop loss on every trade, max risk **0.5% ($50)** per counted trade, with the same pauses and news rule as Stage 2

After full Stage 3 completion, eligible Stage 2 and Stage 3 shares combine for one payout request: 85% of that profit, at least $500 and at most $700, after identity and review checks. Stage 4 allocation is reviewed separately.

Runs started before 30 November 2026 keep their own rules (Infinity v1 or v2).$q$,
 array[$q$What is the quant review?$q$, $q$How do Infinity payouts work?$q$]),

($q$infinity-stage4$q$, $q$infinity$q$, $q$Infinity Stage 4 (professional review)$q$,
 array[$q$stage 4$q$, $q$stage four$q$, $q$infinity stage 4$q$, $q$professional$q$, $q$stage 4 capital$q$, $q$how much capital stage 4$q$, $q$500k$q$, $q$scale to 500k$q$, $q$capital allocation$q$, $q$scaling$q$, $q$scale up$q$, $q$capital increase$q$, $q$grow my account$q$],
 $q$**Stage 4 is an agreement between you and us, not another test.** $25K is only the default account we can open automatically. If your record is strong, we expect to offer much larger allocations from the start, **up to $300K or more**, and up to $500K or above in exceptional cases.

- **Rules:** designed to be considerably more lenient than Stage 3, and **everything can be negotiated** with you: account size, daily loss and drawdown limits, risk per trade, profit split, payout frequency and scaling. Terms are agreed in writing.
- **Profit split:** 85% to you as standard.
- **Payouts:** bi-weekly, $500 minimum.
- **Duration:** ongoing.

We make the final decision on size and terms, and no amount is guaranteed. Completing Stage 3 does not guarantee a live account. Stage 4 stays simulated until live-market access has had separate legal, treasury, broker and operational approval.$q$,
 array[$q$What is the quant review?$q$]),

($q$infinity-overview$q$, $q$infinity$q$, $q$Tell me about the Infinity Challenge$q$,
 array[$q$infinity$q$, $q$infinity challenge$q$, $q$free challenge$q$, $q$4 stages$q$, $q$four stages$q$, $q$stages$q$, $q$free account$q$, $q$start free$q$, $q$how does the infinity challenge work$q$, $q$how does infinity work$q$, $q$infinity explained$q$, $q$how many stages$q$, $q$how many stages are there$q$, $q$number of stages$q$],
 $q$The **[Infinity Challenge](/infinity.html)** is our free four-stage pathway. From 30 November 2026 (Infinity v3):

1. **Stage 1 — $50,000 evaluation, free:** reach 8% inside the loss limits, counting up to 2% profit a day. No stop loss or per-trade risk limit needed.
2. **Stage 2 — $5,000:** 6% target with 40 counted trades over 10 trading days and a consistency score of 1.5. 85% provisional profit share, held.
3. **Stage 3 — $10,000:** 6% target with 60 counted trades over 15 trading days and a lifetime score of 3.0. Then one combined payout request: 85%, $500 minimum, $700 maximum.
4. **Stage 4 — $25K default, up to $300K+:** agreed with you, with rules more lenient than Stage 3.

One free Stage 1 attempt per calendar month. Like every challenge it needs an approved application.$q$,
 array[$q$What are the Infinity v3 rules?$q$, $q$Is the Infinity Challenge really free?$q$]),

($q$infinity-v2-which-rules$q$, $q$infinity$q$, $q$Which rules apply to my run, v1, v2 or v3?$q$,
 array[$q$which rules$q$, $q$v1$q$, $q$infinity v1$q$, $q$my rules$q$, $q$started before november$q$, $q$started before december$q$, $q$old rules$q$, $q$switch to v2$q$, $q$switch to v3$q$, $q$switch$q$, $q$keep my rules$q$],
 $q$Your run keeps the rules it started with, including in its later stages.

- **Started before 1 November 2026:** Infinity v1, until it ends (a breach) or you restart.
- **Started or restarted in November 2026:** Infinity v2 (see the [Infinity v2 rules page](/infinity-v2.html)).
- **Started or restarted from 30 November 2026:** Infinity v3 (the [Infinity page](/infinity.html)).
- **Moving to v3:** a run cannot be switched to v3. Use your monthly Stage 1 attempt with **Restart Challenge** on IPFX Markets to start a fresh v3 run. A v1 run can still be switched to v2 when it has no open positions or pending orders.

The badge next to the CHALLENGE/DEMO toggle on IPFX Markets shows which version your account is on.$q$,
 array[$q$What are the Infinity v3 rules?$q$, $q$How do I restart my Infinity challenge?$q$]),

($q$infinity-v2-restart$q$, $q$infinity$q$, $q$How do I restart my Infinity challenge?$q$,
 array[$q$restart$q$, $q$restart challenge$q$, $q$reset$q$, $q$start again$q$, $q$new attempt$q$, $q$one restart$q$, $q$monthly restart$q$, $q$restart this month$q$, $q$start from zero$q$],
 $q$Every trader has **one free Stage 1 attempt each calendar month**, and it resets on the 1st.

1. On IPFX Markets, click **Restart Challenge** next to the CHALLENGE/DEMO toggle (it shows how many restarts you have left).
2. Close any open positions and cancel pending orders first.
3. Read the requirements, tick the agreement box and click **Agree and restart**.

From 30 November 2026 a restart starts a new **$50,000 Stage 1 account on Infinity v3**. Your current run ends and its progress does not carry over; your records and any payouts already due are kept.$q$,
 array[$q$What are the Infinity v3 rules?$q$]),

($q$infinity-v2-rules$q$, $q$infinity$q$, $q$What are the Infinity v2 rules (runs started in November 2026)?$q$,
 array[$q$infinity v2$q$, $q$v2$q$, $q$november rules$q$, $q$v2 rules$q$, $q$no minimum days$q$],
 $q$**Infinity v2** applies to runs started or restarted from **1 November to 30 November 2026 (17:00 UTC)**, until they end or restart. New runs from 30 November 2026 are Infinity v3.

| | Stage 1 | Stage 2 | Stage 3 | Stage 4 |
|---|---|---|---|---|
| Account | $1,000 | $5,000 | $10,000 | $25,000 |
| Profit target | 4% | 7% | 8% | none |
| Counted trades | 20 | 40 | 50 | none |
| Consistency score | 1.0 | 1.65 this stage and 2.0 overall | 2.0 overall | none |
| Best day | 35% | 35% | 30% | payout filters |
| Daily loss / max drawdown | 2.5% / 5% | 2% / 4% | 2% / 4% | 2% / 4% |

- **No minimum days or sessions** and **no daily profit cap**.
- **Stop loss** on every trade, at least **8 times the spread**. You can move it either way within your risk limit, never remove it; if you don't set one within 30 seconds, IPFX adds one.
- **Hold at least 5 minutes** for profit to count. Losses always count.
- **After a stop-out** the instrument pauses for **10 minutes**.
- **Daily loss** is measured from your closed balance at 00:00 UTC.
- **Verified identity** is needed to move from Stage 2 to Stage 3.
- Payouts: 85% of combined Stage 2 and Stage 3 profit, $500 minimum, $700 maximum.$q$,
 array[$q$What is a counted trade and the consistency score?$q$, $q$Which rules apply to my run?$q$]),

($q$infinity-v2-counted-trades$q$, $q$infinity$q$, $q$What is a counted trade and the consistency score?$q$,
 array[$q$counted trade$q$, $q$counted trades$q$, $q$consistency score$q$, $q$overall score$q$, $q$lifetime score$q$, $q$score$q$, $q$what is r$q$, $q$r result$q$, $q$how is the score calculated$q$, $q$split tickets$q$, $q$trading day$q$],
 $q$A **counted trade** is one trade, or several trades on the same instrument and direction opened while one of them is still open or within **15 minutes** of the last entry. They share one risk limit and count once.

Each counted trade gets a result in **R**: its profit or loss divided by the risk to your opening stop.

**Infinity v3 (Stages 2 and 3):** the score is worked out per **trading day**. Each day's result is the sum of that day's R (each counted trade counts up to +5R). Your score is the average day result multiplied by the square root of the number of trading days, divided by the spread of your day results (treated as at least 0.5). Steady winning days raise it; one big day does not. Your **lifetime score** uses all your v3 Stage 2 and 3 trading, earlier runs included. Stage 1 has no score.

**Infinity v2:** the score is your average R (capped at plus or minus 5R) divided by (the spread of your R results, treated as at least 0.5, divided by the square root of the number of counted trades).

IPFX Markets shows your score at all times and tells you the new score after each counted trade.$q$,
 array[$q$What are the Infinity v3 rules?$q$, $q$Which rules apply to my run?$q$]);

insert into public.support_kb (id, topic, title, keywords, answer, follow_ups, is_active)
select id, topic, title, keywords, answer, follow_ups, true from kb_v3
on conflict (id) do update set topic = excluded.topic, title = excluded.title, keywords = excluded.keywords,
  answer = excluded.answer, follow_ups = excluded.follow_ups, is_active = true, updated_at = now()
where public.support_kb.edited_by_owner is not true;

commit;
