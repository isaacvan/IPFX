-- 9 Dec 2026 (owner: make the simple Stage 2 live): Terms 2.8. Only change from 2.7: the simple Stage 2 (clause 4.6B.3A)
-- for Infinity v3 runs whose Stage 1 starts from 10 Dec 2026 00:00 UTC, with no weekend holding on that stage and no
-- lifetime score on their Stage 3. Runs started earlier keep their Stage 2 and 3. New applications, runs and restarts
-- accept 2.8 from now on.
begin;
insert into public.platform_legal_documents(version,kind,source_sha256,document_url)
 values('2026-12-09-2.8','terms','4532707b48e8c2511cc4d5435f257b54d496adf38d6295de39565ed6bd6e229d','/legal/2026-12-09-v2.8/terms.html')
 on conflict (version) do nothing;
update public.platform_legal_current set version='2026-12-09-2.8' where kind='terms';
update public.infinity_v2_settings set v3_terms_version='2026-12-09-2.8' where singleton;
commit;
