-- 8 Dec 2026 (owner: "Publish Terms and send"): Terms 2.7. Only change from 2.6: new clause 5.5, the comeback fee waiver.
-- No trading, programme or payout rule changes. New applications, runs and restarts accept 2.7 from now on.
begin;
insert into public.platform_legal_documents(version,kind,source_sha256,document_url)
 values('2026-12-08-2.7','terms','14124a7a63888e6e4b1b7f20ec9b3f16a88194d6e58276ab5da83587e2e41b51','/legal/2026-12-08-v2.7/terms.html')
 on conflict (version) do nothing;
update public.platform_legal_current set version='2026-12-08-2.7' where kind='terms';
update public.infinity_v2_settings set v3_terms_version='2026-12-08-2.7' where singleton;
commit;
