-- Owner 1 Dec 2026: send the 545 held Infinity v3 launch emails at 12:00 UK (UTC in December), after the wording change for
-- Stage 1's 5 winning days. One-off database job (runs even if no app is open), then removes itself. The outbox sends 60
-- every 5 minutes, so they finish by about 12:45.
select cron.schedule('ipfx-release-launch-545', '0 12 1 12 *', $c$
  update public.email_events set status='queued', error_message=null
   where template_key='infinity_v3_launch' and status='skipped' and error_message like 'HELD by owner 30 Nov 20:50%';
  select cron.unschedule('ipfx-release-launch-545');
$c$);
