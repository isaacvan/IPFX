-- Owner copying (E8) of a trader who often trades without a stop loss (owner request, 3 Dec 2026).
-- 1. While the connection's position loss cap is ON, a source trade may be copied without its own stop:
--    the broker stop is placed where the copy loses the cap (ongoingSizing in _shared/ongoing-execution.ts).
-- 2. While the owner's own daily loss limit is also ON, one copy on that connection may risk up to the cap
--    (instead of the $25 per-trade book limit). The daily limit, drawdown ladder, crowding and exposure caps still apply.
-- With either switch off nothing changes. Patches the live functions in place and refuses unreviewed versions.
-- Rollback: turn the position loss cap off (no new no-stop copies, no larger copies).
begin;

do $claim$
declare src text;
  anchor text := 'or t.symbol is null or t.sl is null or t.sl::text in(';
  patched text := 'or t.symbol is null or (t.sl is null and not coalesce(c.position_loss_cap_on and c.position_loss_cap_usd is not null,false)) or t.sl::text in(';
begin
  if md5(pg_get_functiondef('public.ongoing_copy_claim(uuid)'::regprocedure)) <> '4ad20181949afc1402f14c04c70f82e9' then raise exception 'NO_STOP_CLAIM_SOURCE_DRIFT'; end if;
  src := pg_get_functiondef('public.ongoing_copy_claim(uuid)'::regprocedure);
  if array_length(string_to_array(src, anchor), 1) <> 2 then raise exception 'NO_STOP_CLAIM_ANCHOR'; end if;
  execute replace(src, anchor, patched);
end $claim$;

do $access$
declare src text;
  anchor text := 't.sl is not null and public.ongoing_copy_route';
  patched text := '(t.sl is not null or coalesce(c.position_loss_cap_on and c.position_loss_cap_usd is not null,false)) and public.ongoing_copy_route';
begin
  if md5(pg_get_functiondef('public.ongoing_copy_access(text,uuid,boolean)'::regprocedure)) <> '2441e92541973bcbb7cde60cd681ce55' then raise exception 'NO_STOP_ACCESS_SOURCE_DRIFT'; end if;
  src := pg_get_functiondef('public.ongoing_copy_access(text,uuid,boolean)'::regprocedure);
  if array_length(string_to_array(src, anchor), 1) <> 2 then raise exception 'NO_STOP_ACCESS_ANCHOR'; end if;
  execute replace(src, anchor, patched);
end $access$;

do $risk$
declare src text;
  anchor text := 'books := array[p_book];';
  patched text := '-- Owner copy with a fixed broker stop: one copy may risk up to the loss cap, only while the owner''s own daily loss limit is on.
    if public.ongoing_copy_owner_daily_loss(la.id) is not null then
      per_trade := greatest(per_trade, coalesce((select c.position_loss_cap_usd from public.ongoing_copy_intents i
        join public.ongoing_copy_connections c on c.id = i.connection_id
        where i.source_trade_id = p_trade and c.account_id = la.id and c.position_loss_cap_on), per_trade));
    end if;
    books := array[p_book];';
begin
  if md5(pg_get_functiondef('public.ab_reserve_risk(text,uuid,uuid,text,numeric,numeric)'::regprocedure)) <> '64355a65e9f97fa132a105e72c107e15' then raise exception 'NO_STOP_RISK_SOURCE_DRIFT'; end if;
  src := pg_get_functiondef('public.ab_reserve_risk(text,uuid,uuid,text,numeric,numeric)'::regprocedure);
  if array_length(string_to_array(src, anchor), 1) <> 2 then raise exception 'NO_STOP_RISK_ANCHOR'; end if;
  execute replace(src, anchor, patched);
end $risk$;

commit;
