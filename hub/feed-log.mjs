// Frequent, informational price-feed notes from the trading engine (7 Dec 2026). They used to be rows in the Supabase
// feed_health_events table (about 11-16k a day, nearly all "reference unavailable"); they are kept here instead, in a small
// file on the hub, one line per event + symbol + message per hour. Rare faults (stale, spike, no quote) stay in the database.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

const EVENTS = new Set(['stale', 'outage', 'reconnect', 'spike', 'bad_quote']);

export function createFeedLog({ path, everyMs = 3600_000, maxBytes = 5 * 1024 * 1024, now = () => Date.now(), log = () => {} }) {
  const written = new Map();                       // event|symbol|detail -> when it was last written
  const stats = { received: 0, written: 0, failed: 0 };
  function note(body) {
    const { event, symbol = null, detail } = body ?? {};
    if (!EVENTS.has(event) || typeof detail !== 'string' || (symbol !== null && !/^[A-Z0-9]{2,12}$/.test(symbol))) return false;
    stats.received++;
    const at = now(), text = detail.slice(0, 200), key = `${event}|${symbol}|${text}`;
    if (at - (written.get(key) ?? -Infinity) < everyMs) return false;
    try {
      mkdirSync(dirname(path), { recursive: true });
      // One older file is kept, so the log can never grow without limit.
      try { if (statSync(path).size >= maxBytes) renameSync(path, path + '.1'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      appendFileSync(path, JSON.stringify({ at: new Date(at).toISOString(), event, symbol, detail: text }) + '\n');
    } catch (e) { stats.failed++; log('feed log write failed', String(e).slice(0, 120)); return false; }
    if (written.size >= 5000) written.clear();
    written.set(key, at);
    stats.written++;
    return true;
  }
  return { note, stats };
}
