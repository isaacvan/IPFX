# Builds supabase/migrations/20261127100000_infinity_v3_foundation.sql from the live v2 definitions (generalised to the
# v2 family) plus the hand-written v3 parts. Every patch asserts it applied exactly once.
import re, os, glob
G = 'gen/'
def load(n):
    s = open(G + n + '.sql', encoding='utf-8').read()
    s = re.sub(r'\n\s*\n', '\n', s)            # the export doubled blank lines
    return s.rstrip().rstrip(';') + ';\n'
def patch(s, old, new, name):
    assert s.count(old) == 1, (name, old[:80], s.count(old))
    return s.replace(old, new)

parts = [open('head.sql', encoding='utf-8').read(), open('progress.sql', encoding='utf-8').read()]

# --- trade guard: drawdown floor helper, snapshot room shares, leverage margin, v3 conduct checks
s = load('infinity_v2_trade_guard')
s = patch(s, "room:=least((eq-(greatest(coalesce(a.trailing_peak,a.starting_balance),a.balance)-a.starting_balance*a.max_drawdown_pct/100-coalesce(a.total_paid_out,0)))*0.20,",
             "room:=least((eq-public.infinity_dd_floor(a))*coalesce((r->>'room_dd_share')::numeric,0.20),", 'tg room')
s = patch(s, "-a.starting_balance*a.daily_loss_pct/100))*0.25);", "-a.starting_balance*a.daily_loss_pct/100))*coalesce((r->>'room_daily_share')::numeric,0.25));", 'tg daily share')
s = patch(s, "margin:=new.open_price*new.volume*scale/100;", "margin:=new.open_price*new.volume*scale/public.infinity_v3_leverage(r,new.symbol);", 'tg margin')
s = patch(s, "margin:=margin+other.open_price*other.volume*scale/100;", "margin:=margin+other.open_price*other.volume*scale/public.infinity_v3_leverage(r,other.symbol);", 'tg margin2')
s = patch(s, " if margin>eq then raise exception 'INSUFFICIENT_MARGIN';end if;",
             " if margin>eq then raise exception 'INSUFFICIENT_MARGIN';end if;\n if tg_op='INSERT' and new.infinity_pending_id is null then perform public.infinity_v3_entry_check(a,new.symbol,proposed,'open');end if;", 'tg entry')
# stop/target edits on v3 obey the news blackout (the automatic stop is exempt inside the check)
s = patch(s, " if new.sl is not null and (tg_op='INSERT' or new.sl is distinct from old.sl or new.tp is distinct from old.tp or new.trail_distance is distinct from old.trail_distance) then",
             " if tg_op='UPDATE' and (new.sl is distinct from old.sl or new.tp is distinct from old.tp or new.trail_distance is distinct from old.trail_distance) then perform public.infinity_v3_entry_check(a,new.symbol,null,'edit');end if;\n if new.sl is not null and (tg_op='INSERT' or new.sl is distinct from old.sl or new.tp is distinct from old.tp or new.trail_distance is distinct from old.trail_distance) then", 'tg edit')
parts.append(s)

# --- pending guard: conduct checks when a pending order is placed
s = load('infinity_v2_pending_guard')
s = patch(s, " p:=public.infinity_v2_price(new.symbol);", " if tg_op='INSERT' then perform public.infinity_v3_entry_check(a,new.symbol,null,'pending');end if;\n p:=public.infinity_v2_price(new.symbol);", 'pg entry')
parts.append(s)

# --- breach enforcement: lock mode
s = load('fn_enforce_infinity_from_quotes')
s = patch(s, "in('static','trailing_intraday','trailing_eod','trailing_balance'))", "in('static','trailing_intraday','trailing_eod','trailing_balance','trailing_balance_lock'))", 'enf modes')
s = patch(s, " if a.drawdown_mode='trailing_balance' then peak:=greatest(peak,a.balance); end if;", " if a.drawdown_mode in('trailing_balance','trailing_balance_lock') then peak:=greatest(peak,a.balance); end if;", 'enf peak')
s = patch(s, "  else peak-a.starting_balance*a.max_drawdown_pct/100-coalesce(a.total_paid_out,0) end,2);",
             "  when a.drawdown_mode='trailing_balance_lock' then least(peak-a.starting_balance*a.max_drawdown_pct/100,a.starting_balance)-coalesce(a.total_paid_out,0)\n  else peak-a.starting_balance*a.max_drawdown_pct/100-coalesce(a.total_paid_out,0) end,2);", 'enf floor')
parts.append(s)

# --- progress: v3 dispatch
s = load('infinity_v2_progress')
s = patch(s, " select * into a from public.trading_accounts where id=p_account;", " select * into a from public.trading_accounts where id=p_account;\n if a.rules_version='infinity_v3' then return public.infinity_v3_progress(p_account);end if;", 'prog dispatch')
parts.append(s)

# --- account config: v3 takes limits and (at creation) the starting balance from its snapshot
s = load('infinity_v2_account_config')
s = patch(s, " new.max_risk_per_trade_pct:=(new.infinity_rules_snapshot->>'risk_pct')::numeric;",
 " new.max_risk_per_trade_pct:=(new.infinity_rules_snapshot->>'risk_pct')::numeric;\n"
 " if new.rules_version='infinity_v3' then\n"
 "   new.daily_loss_pct:=(new.infinity_rules_snapshot->>'daily_loss_pct')::numeric;new.max_drawdown_pct:=(new.infinity_rules_snapshot->>'max_drawdown_pct')::numeric;\n"
 "   new.drawdown_mode:=new.infinity_rules_snapshot->>'drawdown_mode';\n"
 "   if tg_op='INSERT' and (new.infinity_rules_snapshot->>'starting_balance') is not null then\n"
 "     new.starting_balance:=(new.infinity_rules_snapshot->>'starting_balance')::numeric;new.balance:=new.starting_balance;\n"
 "     new.day_start_equity:=new.starting_balance;new.trailing_peak:=new.starting_balance;\n"
 "   end if;\n"
 " end if;", 'cfg')
parts.append(s)

# --- monthly restart email for v3 runs
s = load('fn_infinity_monthly_auto_restart')
s = patch(s, "case when exists(select 1 from public.trading_accounts where id=new_acct and public.infinity_v2_family(rules_version)) then 'infinity_monthly_restart_v2'",
             "case when exists(select 1 from public.trading_accounts where id=new_acct and rules_version='infinity_v3') then 'infinity_monthly_restart_v3' when exists(select 1 from public.trading_accounts where id=new_acct and public.infinity_v2_family(rules_version)) then 'infinity_monthly_restart_v2'", 'monthly')
parts.append(s)

# --- restart: accept the terms of whichever version is live
s = open('fn/fn_restart_infinity_v2.sql', encoding='utf-8').read(); s = re.sub(r'\n\s*\n', '\n', s).rstrip().rstrip(';') + ';\n'
s = patch(s, "p_terms is distinct from s.terms_version then", "p_terms is distinct from (case when s.infinity_v3_enabled and stamp>=s.v3_cutover_at then s.v3_terms_version else s.terms_version end) then", 'restart terms')
s = patch(s, "jsonb_build_object('programme','infinity_v2','action','restart'", "jsonb_build_object('programme',case when s.infinity_v3_enabled and stamp>=s.v3_cutover_at then 'infinity_v3' else 'infinity_v2' end,'action','restart'", 'restart programme')
parts.append(s)

# --- every other generalised function, unchanged apart from the family check
done = {'infinity_v2_trade_guard','infinity_v2_pending_guard','fn_enforce_infinity_from_quotes','infinity_v2_progress','infinity_v2_account_config','fn_infinity_monthly_auto_restart'}
for f in sorted(glob.glob(G + '*.sql')):
    n = os.path.basename(f)[:-4]
    if n in done: continue
    parts.append(load(n))

parts.append(open('tail.sql', encoding='utf-8').read())
out = '\n'.join(parts)
assert "'infinity_v2')" not in out.replace("id='infinity_v2')", "")
open(r'C:/Users/paula/New folder/ipfx-mobile/supabase/migrations/20261127100000_infinity_v3_foundation.sql', 'w', encoding='utf-8', newline='\n').write(out)
print('ok', len(out), 'chars,', out.count('CREATE OR REPLACE FUNCTION') + out.count('create or replace function'), 'functions')
