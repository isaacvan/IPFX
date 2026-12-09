-- 9 Dec 2026 (owner): Terms 2.11. Only change from 2.10: the simple Stage 2 starts 9 Dec 2026 14:30 UTC instead of
-- 10 Dec 2026 00:00 UTC (clauses 4.6B.1, 4.6B.3A).
begin;
insert into public.platform_legal_documents(version,kind,source_sha256,document_url)
 values('2026-12-09-2.11','terms','93fa618c7fdf8614ba0f8230d0f3d81793674724a139623bcbf301b9ee7b6e14','/legal/2026-12-09-v2.11/terms.html')
 on conflict (version) do nothing;
update public.platform_legal_current set version='2026-12-09-2.11' where kind='terms';
update public.infinity_v2_settings set v3_terms_version='2026-12-09-2.11' where singleton;
commit;
