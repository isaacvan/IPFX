-- 7 Dec 2026: the Oracle server handles unsubscribes for the emails it sends. This lets it record them here, so every
-- other email we send honours them. It can only add to the do-not-email list, never read or remove.
begin;
create or replace function public.hub_add_unsubscribes(p_secret text, p_emails text[])
returns integer language plpgsql volatile security definer set search_path to '' as $$
declare n integer;
begin
  if not public.hub_check(p_secret) then raise exception 'not authorised' using errcode = '42501'; end if;
  if coalesce(cardinality(p_emails), 0) > 500 then raise exception 'too many at once'; end if;
  insert into public.email_suppressions (email, reason, source, detail)
  select distinct lower(trim(e)), 'unsubscribe', 'oracle_mail', 'Unsubscribe link in an email sent from the Oracle server'
    from unnest(p_emails) e where e ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
  on conflict (email) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.hub_add_unsubscribes(text, text[]) from public, authenticated;
grant execute on function public.hub_add_unsubscribes(text, text[]) to anon;
commit;
