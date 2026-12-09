-- 9 Dec 2026 (owner: every run reaches the new Stage 2): Terms 2.9. Only change from 2.8: the simple Stage 2 applies to every
-- Infinity v3 Stage 2 account opened from 10 Dec 2026 00:00 UTC, including from runs that started earlier, and no Stage 3
-- opened from then has a lifetime score. A Stage 2 or 3 already open keeps its rules.
begin;
insert into public.platform_legal_documents(version,kind,source_sha256,document_url)
 values('2026-12-09-2.9','terms','3a1ab12c7deb21a0cb44bc84c7fa2adb9668e078fe3b5d3bb2d2f35ee2fc0e99','/legal/2026-12-09-v2.9/terms.html')
 on conflict (version) do nothing;
update public.platform_legal_current set version='2026-12-09-2.9' where kind='terms';
update public.infinity_v2_settings set v3_terms_version='2026-12-09-2.9' where singleton;
commit;
