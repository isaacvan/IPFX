-- 30 Nov 2026 (owner: "publish"): Terms 2.5. Only change from 2.4: clause 8.4 now allows bots through the IPFX trading
-- API with a personal key and no prior approval (same rules, no exploitation, trader responsible, key revocable), and
-- the Platform definition mentions the API. New applications, runs and restarts accept 2.5 from now on.
begin;
insert into public.platform_legal_documents(version,kind,source_sha256,document_url)
 values('2026-12-01-2.5','terms','15f5c17c6d61a52ce03e78ca471a3d49ea4f4bc0455b37ba3b25815b5971963f','/legal/2026-12-01-v2.5/terms.html')
 on conflict (version) do nothing;
update public.platform_legal_current set version='2026-12-01-2.5' where kind='terms';
update public.infinity_v2_settings set v3_terms_version='2026-12-01-2.5' where singleton;
commit;
