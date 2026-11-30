-- 30 Nov 2026: self-service bot API keys (owner: "I encourage bots").
-- Before this, keys existed only for the 90 people with a public.person row and could not be created, replaced or
-- revoked by the trader. Now every signed-in trader can:
--   fn_my_bot_key_create()  -> new key, shown once (the plaintext is never stored; only its SHA-256 hash).
--                              Any earlier active key stops working at the same moment.
--   fn_my_bot_key_revoke()  -> the active key stops working.
--   fn_my_bot_key_status()  -> fingerprint (last 6 characters), created and last-used times.
-- The trading engine already accepts X-IPFX-Bot-Token for trading actions only (no payouts, KYC or settings) and
-- resolves the account itself; it now also records last_used_at (at most once a minute per key).
begin;

alter table public.api_token add column if not exists last_used_at timestamptz;

create or replace function public.fn_my_bot_key_create()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); pid uuid; plain text; fp text;
begin
  if uid is null then raise exception 'NOT_SIGNED_IN'; end if;
  insert into public.person (auth_user_id) values (uid) on conflict (auth_user_id) do nothing;
  select id into pid from public.person where auth_user_id = uid;
  -- one new key per minute is plenty; stops a script from churning keys
  if exists (select 1 from public.api_token where person_id = pid and created_at > now() - interval '1 minute') then
    raise exception 'TRY_AGAIN_IN_A_MINUTE';
  end if;
  update public.api_token set revoked_at = now(), rotated_at = now(), updated_at = now()
   where person_id = pid and revoked_at is null;
  delete from public.api_token_pending_reveal where person_id = pid;
  plain := 'ipfx_bot_' || encode(extensions.gen_random_bytes(24), 'hex');
  fp := right(plain, 6);
  insert into public.api_token (person_id, scope_text, token_hash_sha256, key_fingerprint)
  values (pid, array['trade:own_account'], public.fn_sha256(plain), fp);
  return jsonb_build_object('key', plain, 'fingerprint', fp);
end $$;

create or replace function public.fn_my_bot_key_revoke()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); n int;
begin
  if uid is null then raise exception 'NOT_SIGNED_IN'; end if;
  update public.api_token t set revoked_at = now(), updated_at = now()
    from public.person p where p.id = t.person_id and p.auth_user_id = uid and t.revoked_at is null;
  get diagnostics n = row_count;
  delete from public.api_token_pending_reveal r using public.person p where p.id = r.person_id and p.auth_user_id = uid;
  return jsonb_build_object('revoked', n);
end $$;

create or replace function public.fn_my_bot_key_status()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce((select jsonb_build_object('active', true, 'fingerprint', t.key_fingerprint, 'created_at', t.created_at, 'last_used_at', t.last_used_at)
    from public.api_token t join public.person p on p.id = t.person_id
   where p.auth_user_id = auth.uid() and t.revoked_at is null and (t.expires_at is null or t.expires_at > now())
   order by t.created_at desc limit 1), jsonb_build_object('active', false)) $$;

revoke all on function public.fn_my_bot_key_create() from public, anon;
revoke all on function public.fn_my_bot_key_revoke() from public, anon;
revoke all on function public.fn_my_bot_key_status() from public, anon;
grant execute on function public.fn_my_bot_key_create() to authenticated;
grant execute on function public.fn_my_bot_key_revoke() to authenticated;
grant execute on function public.fn_my_bot_key_status() to authenticated;

commit;
