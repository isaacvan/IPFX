-- 9 Dec 2026 (owner: start the simple Stage 2 now, Terms 2.11): the same Stage 2 and Stage 3 amendments as
-- 20261209120000, effective 9 Dec 2026 14:30 UTC instead of 10 Dec 00:00 UTC. The table is append-only, so the 10 Dec rows
-- stay; they carry the same patches, so applying both changes nothing. A trader on the keep-old list whose run started
-- before 14:30 skips both (infinity_v2_assign_version compares each one-step amendment with the run start).
begin;
insert into public.infinity_rules_amendments(rules_version, stage, effective_at, patch, note)
select m.rules_version, m.stage, '2026-12-09 14:30:00+00', m.patch, 'Owner 9 Dec 2026: simple Stage 2 starts 9 Dec 14:30 UTC (Terms 2.11)'
  from public.infinity_rules_amendments m
 where m.rules_version='infinity_v3' and m.effective_at='2026-12-10 00:00:00+00' and m.stage in (2,3)
   and not exists (select 1 from public.infinity_rules_amendments x where x.rules_version=m.rules_version and x.stage=m.stage and x.effective_at='2026-12-09 14:30:00+00');
commit;
