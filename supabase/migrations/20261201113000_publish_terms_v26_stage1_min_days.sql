-- 1 Dec 2026 (owner: Stage 1 minimum winning days, new runs only). Terms 2.6. Only change from 2.5: Infinity v3 Stage 1 runs
-- started or restarted from 1 December 2026 11:00 UTC need 5 winning days of at least 0.5% (US$250) each, as well as the
-- profit target (clause 4.6B.2 "Stage 1 winning day" and the 4.6B.3 table). Earlier runs keep no minimum. The rule itself
-- is the dated amendment in 20261201110000_infinity_v3_stage1_min_days. New applications, runs and restarts accept 2.6.
begin;
insert into public.platform_legal_documents(version,kind,source_sha256,document_url)
 values('2026-12-01-2.6','terms','0c30c60df92cd351e117d4286276a91e7ace293df94dd10499bf7caea4068c1d','/legal/2026-12-01-v2.6/terms.html')
 on conflict (version) do nothing;
update public.platform_legal_current set version='2026-12-01-2.6' where kind='terms';
update public.infinity_v2_settings set v3_terms_version='2026-12-01-2.6' where singleton;
commit;
