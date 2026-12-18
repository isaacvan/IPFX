// Business news for the owner's phone (18 Dec 2026, owner: "get updates ... see how they are performing at each stage").
// The watchdog asks the database (team_events, hub secret) once every 5 minutes what happened since the last look:
// a stage passed, a funded account opened, a payout asked for. Each becomes one push. At 07:00 UTC it also sends
// yesterday's figures. Pushes go through ntfy.sh, so they carry no emails or names: details are on the Stages page.
export const EVERY_MS = 5 * 60_000;
export const PAGE = 'https://ipfxcapital.com/workspace/stages.html';
const usd = (v) => '$' + Number(v || 0).toLocaleString('en-GB', { maximumFractionDigits: 0 });
const pct = (v) => (v == null ? '' : ` (${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(2)}%)`);
const prog = (p) => (p === 'traditional' ? 'Traditional' : 'Infinity');

export function due(prev, now) { return !prev?.lastAt || now - prev.lastAt >= EVERY_MS - 5_000; }

// prev: {lastAt, since, digestDay}; ev: team_events result (null when the call failed); returns {state, send}.
export function businessEvents(prev, ev, now) {
  const s = { ...(prev || {}) }, send = [];
  s.lastAt = now;
  if (!ev) return { state: s, send };
  const first = !s.since;                     // the first look only sets the starting point
  s.since = ev.at;
  if (!first) {
    const passed = ev.passed || [];
    if (passed.length > 3) send.push({ title: `${passed.length} traders passed a stage`, message: passed.map((p) => `${prog(p.prog)} Stage ${p.stage} ${usd(p.size)}${pct(p.ret)}`).join('\n') + '\nDetails: ' + PAGE, priority: 'default', tags: 'tada' });
    else for (const p of passed) send.push({ title: `Stage ${p.stage} passed`, message: `A trader passed ${prog(p.prog)} Stage ${p.stage} on ${usd(p.size)}${pct(p.ret)}. Details: ${PAGE}`, priority: 'default', tags: 'tada' });
    for (const f of ev.funded || []) send.push({ title: 'Funded account opened', message: `A ${usd(f.size)} funded account was opened. Details: ${PAGE}`, priority: 'default', tags: 'moneybag' });
    for (const p of ev.payouts || []) send.push({ title: 'Payout requested', message: `A trader asked for a payout of ${p.currency || 'USD'} ${Number(p.amount || 0).toFixed(2)}. It needs your review.`, priority: 'high', tags: 'money_with_wings' });
  }
  const d = new Date(now), today = d.toISOString().slice(0, 10), y = ev.yesterday;
  if (s.digestDay === undefined) s.digestDay = today;
  if (d.getUTCHours() >= 7 && s.digestDay !== today && y) {
    send.push({ title: 'IPFX yesterday', priority: 'low', tags: 'busts_in_silhouette', message: [
      `Joined: ${y.joined}. Challenges started: ${y.started}.`,
      `Passed a stage: ${y.passed}. Failed: ${y.failed}.`,
      `Active challenges now: ${y.active}. ID checks waiting: ${y.idPending}.`,
      `Stages page: ${PAGE}`,
    ].join('\n') });
    s.digestDay = today;
  }
  return { state: s, send };
}
