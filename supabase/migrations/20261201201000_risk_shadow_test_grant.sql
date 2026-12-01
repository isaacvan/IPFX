-- Follow-up to 20261201200000: the engine (service_role) needs insert rights on the request log, otherwise its inserts fail silently.
grant insert on public.risk_hub_requests to service_role;
grant usage on sequence public.risk_hub_requests_id_seq to service_role;
