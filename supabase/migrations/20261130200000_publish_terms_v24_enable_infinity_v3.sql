-- GO-LIVE (apply only on the owner's explicit go-ahead): publish Terms 2.4 (clause 4.6B, Infinity v3; automatic stop-loss
-- wording in 4.6.6/4.6A.4) and switch Infinity v3 on. The cutover stays 1 Dec 2026 00:00 UTC: runs and restarts before it
-- are still Infinity v2 and accept Terms 2.3; from the cutover every new run and restart is Infinity v3 and accepts 2.4.
-- terms.html serves the same text as /legal/2026-12-01-v2.4/terms.html, and the application form records 2026-12-01-2.4.
begin;
insert into public.platform_legal_documents(version,kind,source_sha256,document_url)
 values('2026-12-01-2.4','terms','018e9185d7f6f719e7288a4e3eeea61cbd79de8bd03866d2e8d3816b35b67342','/legal/2026-12-01-v2.4/terms.html')
 on conflict (version) do nothing;
update public.platform_legal_current set version='2026-12-01-2.4' where kind='terms';
update public.infinity_v2_settings set v3_terms_version='2026-12-01-2.4', infinity_v3_enabled=true,
  v3_cutover_at='2026-12-01T00:00:00Z' where singleton;
commit;
