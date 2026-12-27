// Latest earnings for the public Payouts page (27 Dec 2026). Winning Infinity trades, with no names or ids.
// Visitors only ever read the copy held here. The database is asked after a trade closes (at most once a minute)
// and otherwise every ten minutes, so page traffic adds nothing to Supabase.
export function createEarnings({ rpc, log = () => {}, now = Date.now, gapMs = 60_000, maxAgeMs = 600_000, settleMs = 5_000 }) {
  let rows = [], days = [], traders = 0, top = 0, okAt = 0, triedAt = -Infinity, busy = false, timer = null;
  // Only the fields named here ever leave the server, whatever the database sends.
  const clean = (r) => ({ date: String(r.date), account: Number(r.account), amount: Number(r.amount) });
  const cleanDay = (d) => ({ date: String(d.date), total: Number(d.total), count: Number(d.count) });
  async function refresh() {
    if (busy) return;
    busy = true; triedAt = now();
    try {
      const got = await rpc('public_earnings', {});
      if (Array.isArray(got?.rows) && Array.isArray(got.days)) {
        rows = got.rows.slice(0, 100).map(clean); days = got.days.map(cleanDay);
        traders = Number(got.traders) || 0; top = Number(got.top) || 0; okAt = now();
      }
    } catch (e) { log('earnings failed', String(e).slice(0, 160)); }        // keep showing the last good copy
    finally { busy = false; }
  }
  // A trade just closed: read again shortly, but never more often than gapMs.
  function poke() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; refresh(); }, Math.max(settleMs, triedAt + gapMs - now()));
    timer.unref?.();
  }
  function start() {
    refresh();
    setInterval(() => { if (now() - triedAt >= maxAgeMs) refresh(); }, 60_000).unref?.();
  }
  return { refresh, poke, start, snapshot: () => ({ ok: okAt > 0, at: okAt, rows, days, traders, top }) };
}
