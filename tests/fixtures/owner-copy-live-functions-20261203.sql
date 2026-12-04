-- Exact live definitions on 3 Dec 2026 (pg_get_functiondef), used to rehearse 20261204090000.
--@@
CREATE OR REPLACE FUNCTION public.ongoing_copy_owner_daily_loss(p_account bigint)
 RETURNS numeric
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select c.daily_loss_usd from public.ongoing_copy_connections c where c.account_id=p_account and c.connected and c.daily_loss_on limit 1;
$function$
;
--@@
CREATE OR REPLACE FUNCTION public.ongoing_copy_claim(p_trade uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare t public.trades;c public.ongoing_copy_connections;s public.ongoing_copy_selections;
begin
 select * into t from public.trades where id=p_trade;if not found then return jsonb_build_object('handled',false);end if;
 select * into s from public.ongoing_copy_selections where person_id=public.ab_person_of(t.user_id);if not found then return jsonb_build_object('handled',false);end if;
 select * into c from public.ongoing_copy_connections where id=s.connection_id for update;
 select * into s from public.ongoing_copy_selections where person_id=public.ab_person_of(t.user_id);
 if not found or s.connection_id<>c.id then return jsonb_build_object('handled',true,'ok',false,'reason','SELECTION_CHANGED_NO_SEND');end if;
 if exists(select 1 from public.ongoing_copy_intents where connection_id=c.id and source_trade_id=t.id)then return jsonb_build_object('handled',true,'ok',false,'reason','DUPLICATE_NO_SEND');end if;
 if public.ongoing_copy_route(t.user_id,t.account_id)is distinct from 'a' then return jsonb_build_object('handled',true,'ok',false,'reason','EXECUTION_OFF_OR_TRADER_INELIGIBLE');end if;
 if t.status is distinct from 'open'or t.parent_trade_id is not null or t.external_source is not null
  or t.side is null or t.side not in('buy','sell')or t.symbol is null or t.sl is null or t.sl::text in('NaN','Infinity','-Infinity')
  or t.volume is null or t.volume<=0 or t.volume::text in('NaN','Infinity','-Infinity')
  or t.opened_at is null or t.opened_at<greatest(s.selected_since,c.enabled_since)or t.opened_at>clock_timestamp()+interval '1 second'
  then return jsonb_build_object('handled',true,'ok',false,'reason','NEW_ELIGIBLE_SOURCE_WITH_STOP_REQUIRED');end if;
 if c.trader_max_open is not null and (select count(*) from public.book_orders o join public.trades st on st.id=o.source_trade_id where o.ongoing_copy_connection_id=c.id and o.event='open' and o.person_id=s.person_id
   and o.status in('sent','filled','reconciliation_required') and st.status='open'
   and not exists(select 1 from public.book_orders e where e.book=o.book and e.source_trade_id=o.source_trade_id and e.event='close' and e.dispatch_state='confirmed'))>=c.trader_max_open
  then return jsonb_build_object('handled',true,'ok',false,'reason','TRADER_OPEN_COPY_LIMIT');end if;
 if c.trader_daily_cut_usd is not null and coalesce((select sum(e.pnl_usd) from public.book_orders e join public.book_orders o on o.book=e.book and o.source_trade_id=e.source_trade_id and o.event='open'
   where o.ongoing_copy_connection_id=c.id and o.person_id=s.person_id and e.event<>'open' and e.status='closed' and e.updated_at>=date_trunc('day',now() at time zone 'utc') at time zone 'utc'),0)<=-c.trader_daily_cut_usd
  then return jsonb_build_object('handled',true,'ok',false,'reason','TRADER_DAILY_LOSS_CUT');end if;
 insert into public.ongoing_copy_intents(connection_id,source_trade_id)values(c.id,t.id);
 return jsonb_build_object('handled',true,'ok',true,'ongoing',true,'connection_id',c.id,'destination_id',c.account_id,'broker_lots',coalesce(s.lots,c.broker_lots),'size_mode',case when s.lots is not null then 'fixed' else c.size_mode end,'risk_per_trade_usd',c.risk_per_trade_usd,'stop_multiple',c.stop_multiple,'max_trade_risk_usd',c.max_trade_risk_usd,'position_loss_cap_usd',case when c.position_loss_cap_on then c.position_loss_cap_usd end);
end $function$
;
--@@
CREATE OR REPLACE FUNCTION public.ongoing_copy_access(p_book text, p_trade uuid, p_exit boolean DEFAULT false)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 select exists(select 1 from public.ongoing_copy_intents i join public.ongoing_copy_connections c on c.id=i.connection_id
 join public.ladder_accounts d on d.id=c.account_id join public.trades t on t.id=i.source_trade_id
 where i.source_trade_id=p_trade and p_book='l'||c.account_id and d.role in('monitor','ladder')and not d.execution_enabled
 and d.account_id=c.broker_account_id and d.api_env=c.api_env and d.server=c.broker_server
 and (case when p_exit then exists(select 1 from public.book_orders o where o.book=p_book and o.source_trade_id=p_trade and o.event='open'and o.ongoing_copy_connection_id=c.id)
 else i.state='reserved'and t.status='open'and t.sl is not null and public.ongoing_copy_route(t.user_id,t.account_id)='a' end));
$function$
;
--@@
CREATE OR REPLACE FUNCTION public.ab_reserve_risk(p_book text, p_trade uuid, p_person uuid, p_symbol text, p_signed_lots numeric, p_risk_usd numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare lim public.ab_risk_limits; s public.ab_settings; halted boolean; la public.ladder_accounts;
        per_trade numeric; open_max numeric; trader_max numeric; stop_usd numeric; cap_usd numeric; net_max numeric; room_mult numeric; min_frac numeric;
        open_risk numeric; trader_open numeric; sym_net numeric; day_pnl numeric; day_loss numeric; room numeric; allowed numeric; rid bigint; crowd int; crowd_max int;
        ratio numeric := 1; books text[]; peak numeric; cur numeric; dd numeric; dd_factor numeric := 1;
begin
  if p_book ~ '^l[0-9]+$' then
    select * into la from public.ladder_accounts where id = substr(p_book, 2)::bigint for update;
    if la is null or (not la.execution_enabled and not public.ongoing_copy_access(p_book,p_trade,false)) or la.status not in ('evaluation', 'funded') then
      return jsonb_build_object('ok', false, 'reason', 'ladder account not enabled');
    end if;
    select * into lim from public.ab_risk_limits where book = 'a';
    per_trade := la.size_usd * coalesce(lim.per_trade_max_pct, 0.5) / 100; open_max := la.size_usd * 0.025;
    trader_max := la.size_usd * 0.01; stop_usd := coalesce(public.ongoing_copy_owner_daily_loss(la.id), la.size_usd * 0.02); cap_usd := la.size_usd * 0.02;
    -- Safe E8 limits (2026-11-19): unless the owner has set this account's own daily loss, the book A limits apply,
    -- scaled to the account size, and the tighter of the two wins.
    ratio := la.size_usd / coalesce(nullif(lim.account_size_usd, 0), 50000);
    if public.ongoing_copy_owner_daily_loss(la.id) is null then
      per_trade := least(per_trade, coalesce(lim.per_trade_max_usd * ratio, per_trade));
      open_max := least(open_max, coalesce(lim.open_risk_max_usd * ratio, open_max));
      trader_max := least(trader_max, coalesce(lim.per_trader_open_max_usd * ratio, trader_max));
      stop_usd := least(stop_usd, coalesce(lim.daily_loss_stop_usd * ratio, stop_usd));
    end if;
    books := array[p_book];
    net_max := lim.symbol_net_lots_max * la.size_usd / coalesce(lim.account_size_usd, 50000);
    room_mult := lim.room_multiple; min_frac := lim.min_fill_fraction; crowd_max := lim.crowd_max;
  else
    select * into lim from public.ab_risk_limits where book = p_book for update;
    if lim is null then return jsonb_build_object('ok', false, 'reason', 'no limits for book'); end if;
    per_trade := lim.per_trade_max_usd; open_max := lim.open_risk_max_usd; trader_max := lim.per_trader_open_max_usd;
    stop_usd := lim.daily_loss_stop_usd; cap_usd := lim.daily_profit_cap_usd; net_max := lim.symbol_net_lots_max;
    room_mult := lim.room_multiple; min_frac := lim.min_fill_fraction; crowd_max := lim.crowd_max;
    -- Books A and B share one total: their open risk and today's loss count together (2026-11-19).
    books := case when p_book in ('a', 'b') then array['a', 'b'] else array[p_book] end;
  end if;
  select * into s from public.ab_settings where singleton;
  select trading_halted into halted from public.platform_config limit 1;
  if s is null or s.book_halt is null or halted is null then
    return jsonb_build_object('ok', false, 'reason', 'risk halt configuration unavailable');
  end if;
  if s.book_halt or halted then return jsonb_build_object('ok', false, 'reason', 'halted'); end if;
  if p_risk_usd is null or p_risk_usd <= 0 then return jsonb_build_object('ok', false, 'reason', 'no measurable risk (stop loss required)'); end if;
  if exists (select 1 from public.ab_risk_reservations where book = p_book and source_trade_id = p_trade) then
    return jsonb_build_object('ok', false, 'reason', 'duplicate');
  end if;
  update public.ab_risk_reservations set status = 'expired', released_at = now()
   where book = p_book and status = 'active' and created_at < now() - interval '2 minutes'
     and not exists (select 1 from public.book_orders o where o.source_trade_id = ab_risk_reservations.source_trade_id
                     and o.book = p_book and o.event = 'open' and o.status in ('sent', 'filled', 'reconciliation_required'));
  select coalesce(sum(risk_usd), 0) into open_risk from public.ab_risk_reservations where book = any(books) and status = 'active';
  select coalesce(sum(risk_usd), 0) into trader_open from public.ab_risk_reservations where book = p_book and status = 'active' and person_id = p_person;
  select coalesce(sum(signed_lots), 0) into sym_net from public.ab_risk_reservations where book = p_book and status = 'active' and symbol = p_symbol;
  select coalesce(sum(pnl_usd), 0) into day_pnl from public.book_daily_pnl where book = any(books) and day = (now() at time zone 'utc')::date;
  day_loss := greatest(-day_pnl, 0);
  if la.id is not null then day_loss := greatest(day_loss, coalesce((select -g.today_net from public.ab_equity_guard g where g.account_id = la.id and g.read_at > now() - interval '2 minutes' and g.today_net < 0), 0)); end if;
  if day_loss >= stop_usd then return jsonb_build_object('ok', false, 'reason', 'daily loss stop reached'); end if;
  if cap_usd is not null and day_pnl >= cap_usd then return jsonb_build_object('ok', false, 'reason', 'daily profit cap reached: extra profit would be removed'); end if;
  -- Crowding: many traders taking the same instrument and direction at once (a signal service, one news
  -- release) are one bet, not many. At most crowd_max such copies per book within 15 minutes.
  select count(*) into crowd from public.ab_risk_reservations
   where book = p_book and status = 'active' and symbol = p_symbol and sign(signed_lots) = sign(p_signed_lots)
     and created_at > now() - interval '15 minutes';
  if crowd_max is not null and crowd >= crowd_max then return jsonb_build_object('ok', false, 'reason', 'crowded: same instrument and direction already copied'); end if;
  if abs(sym_net + p_signed_lots) > net_max and abs(sym_net + p_signed_lots) > abs(sym_net) then
    return jsonb_build_object('ok', false, 'reason', 'symbol net exposure cap');
  end if;
  -- Drawdown ladder (2026-11-19): from the books' best cumulative result, half size past dd_halve_usd, a quarter past
  -- dd_quarter_usd, and no new copies past dd_stop_usd (all scaled to the account size; null = off).
  if lim.dd_stop_usd is not null then
    with d as (select day, sum(pnl_usd) p from public.book_daily_pnl where book = any(books) group by day),
         c as (select day, sum(p) over (order by day) cum from d)
    select greatest(coalesce(max(cum), 0), 0), coalesce((select cum from c order by day desc limit 1), 0) into peak, cur from c;
    dd := peak - cur;
    if dd >= lim.dd_stop_usd * ratio then return jsonb_build_object('ok', false, 'reason', 'drawdown stop reached', 'drawdown', round(dd, 2)); end if;
    if lim.dd_quarter_usd is not null and dd >= lim.dd_quarter_usd * ratio then dd_factor := 0.25;
    elsif lim.dd_halve_usd is not null and dd >= lim.dd_halve_usd * ratio then dd_factor := 0.5; end if;
  end if;
  room := dd_factor * least(per_trade, open_max - open_risk, trader_max - trader_open, (stop_usd - day_loss - open_risk) / case when la.id is not null and public.ongoing_copy_owner_daily_loss(la.id) is not null then 1 else room_mult end);
  allowed := least(p_risk_usd, room);
  if allowed < p_risk_usd * min_frac or allowed <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'risk room exhausted', 'room', greatest(room, 0));
  end if;
  insert into public.ab_risk_reservations (book, source_trade_id, person_id, symbol, signed_lots, risk_usd)
  values (p_book, p_trade, p_person, p_symbol, p_signed_lots * (allowed / p_risk_usd), allowed) returning id into rid;
  return jsonb_build_object('ok', true, 'reservation_id', rid, 'allowed_usd', round(allowed, 2), 'fraction', allowed / p_risk_usd);
end $function$
;
