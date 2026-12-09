-- 9 Dec 2026 (owner): Terms 2.10. Only change from 2.9: a trader whose run started before 10 Dec 2026 can ask, before passing
-- Stage 1, to keep the earlier Stage 2 (clause 4.6B.1; honoured through infinity_stage2_keep_old).
begin;
insert into public.platform_legal_documents(version,kind,source_sha256,document_url)
 values('2026-12-09-2.10','terms','86426db7b1c4f5051880f487521c9446f87242dadf2ce2e3c18b30438a051666','/legal/2026-12-09-v2.10/terms.html')
 on conflict (version) do nothing;
update public.platform_legal_current set version='2026-12-09-2.10' where kind='terms';
update public.infinity_v2_settings set v3_terms_version='2026-12-09-2.10' where singleton;
commit;
