// The routine "reference unavailable" note goes to the Oracle hub's own log, one line per symbol per hour, and never to the database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFeedLog } from '../hub/feed-log.mjs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const MESSAGE = 'Infinity v2 reference unavailable; current IPFX spread';
const lines = (p) => readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const temp = () => mkdtempSync(join(tmpdir(), 'feed-log-'));

test('the engine sends this note to the hub and no longer writes it to the database', () => {
  const engine = read('supabase/functions/trading-engine/index.ts');
  const fn = engine.slice(engine.indexOf('function noteReferenceFallback'), engine.indexOf('async function copyInfinityV2Open'));
  assert.ok(fn.includes('new URL("/feed-log", url)') && fn.includes(MESSAGE) && fn.includes('3_600_000'));
  assert.ok(!/logFeedEvent|db\./.test(fn), 'no database use in the note');
  assert.ok(engine.includes('if (p.fallback) noteReferenceFallback(symbol);'));
  assert.ok(!engine.includes(`logFeedEvent(db, "outage", symbol, "${MESSAGE}")`));
});

test('one line per symbol and message per hour; the next hour is recorded again', () => {
  const dir = temp(), path = join(dir, 'n.jsonl'); let t = Date.parse('2026-12-07T10:00:00Z');
  const f = createFeedLog({ path, now: () => t });
  for (let i = 0; i < 50; i++) { f.note({ event: 'outage', symbol: 'AUDUSD', detail: MESSAGE }); f.note({ event: 'outage', symbol: 'NSXUSD', detail: MESSAGE }); }
  assert.equal(lines(path).length, 2);
  t += 3600_000;
  f.note({ event: 'outage', symbol: 'AUDUSD', detail: MESSAGE });
  assert.equal(lines(path).length, 3);
  assert.deepEqual(f.stats, { received: 101, written: 3, failed: 0 });
  rmSync(dir, { recursive: true, force: true });
});

test('bad input is ignored, long text is cut, and the file cannot grow without limit', () => {
  const dir = temp(), path = join(dir, 'n.jsonl');
  const f = createFeedLog({ path, maxBytes: 300 });
  for (const bad of [null, {}, { event: 'other', detail: 'x' }, { event: 'outage', symbol: '../x', detail: 'x' }, { event: 'outage', detail: 5 }]) assert.equal(f.note(bad), false);
  assert.equal(existsSync(path), false);
  for (let i = 0; i < 12; i++) f.note({ event: 'outage', symbol: 'EURUSD', detail: i + 'y'.repeat(500) });
  assert.ok(existsSync(path + '.1'));
  assert.ok(lines(path).every((l) => l.detail.length === 200));
  rmSync(dir, { recursive: true, force: true });
});

test('a write failure is counted and never thrown', () => {
  const dir = temp();
  const f = createFeedLog({ path: dir });                    // a folder cannot be appended to
  assert.equal(f.note({ event: 'outage', symbol: 'EURUSD', detail: MESSAGE }), false);
  assert.equal(f.stats.failed, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('the running hub accepts the note only with the secret and reports it on /health', async () => {
  const dir = temp(), port = 18000 + Math.floor(Math.random() * 2000), secret = 's'.repeat(40), base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['server.mjs'], { cwd: resolve('hub'), env: { ...process.env, PORT: String(port), SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_ANON_KEY: 'anon', HUB_SECRET: secret, STATE_DIRECTORY: dir }, stdio: 'ignore' });
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) { try { up = (await fetch(base + '/health')).ok; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    assert.ok(up, 'hub started');
    const body = JSON.stringify({ event: 'outage', symbol: 'GBPJPY', detail: MESSAGE });
    assert.equal((await fetch(base + '/feed-log', { method: 'POST', body })).status, 401);
    for (let i = 0; i < 3; i++) assert.equal((await fetch(base + '/feed-log', { method: 'POST', headers: { 'x-hub-secret': secret }, body })).status, 200);
    assert.deepEqual((await (await fetch(base + '/health')).json()).feedLog, { received: 3, written: 1, failed: 0 });
    assert.equal(lines(join(dir, 'feed-notes.jsonl'))[0].symbol, 'GBPJPY');
  } finally {
    if (proc.exitCode === null) { const gone = new Promise((r) => proc.once('exit', r)); proc.kill(); await gone; }
    rmSync(dir, { recursive: true, force: true });
  }
});
