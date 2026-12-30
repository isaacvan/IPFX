-- biquote.io as a live price source (30 Dec 2026). FXCM's public page stopped answering on 29 Dec 07:50 UTC.
-- 1. Register the source, so orders priced from it can be recorded (order_audit_events.source_id points here).
-- 2. Let the hub save its prices. Nothing else in hub_put_quotes changes.
begin;
insert into public.market_data_sources(id,display_name,tier,is_official,enabled,notes)
values ('biquote','biquote.io live bid/ask','testing',false,true,
  'Main IPFX Markets quote source from 30 Dec 2026, streamed to the Oracle hub. Terms allow commercial use and display; owner confirmed permission.')
on conflict(id) do nothing;
do $$
declare d text := pg_get_functiondef('public.hub_put_quotes(text,jsonb,jsonb)'::regprocedure);
begin
  if position('''biquote''' in d) > 0 then return; end if;
  if position('r.source in (''fxcm-basic'', ''tradelocker'')' in d) = 0 then raise exception 'hub_put_quotes is not the expected version'; end if;
  execute replace(d, 'r.source in (''fxcm-basic'', ''tradelocker'')', 'r.source in (''fxcm-basic'', ''tradelocker'', ''biquote'')');
end $$;
commit;
