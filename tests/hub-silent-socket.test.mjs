// 3 Dec 2026: a hub socket that goes silent (phone sleep, network switch) must be dropped and reopened at once,
// instead of leaving the page polling Supabase every 0.75-2.25 s until the browser notices the dead link.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import vm from 'node:vm';
const page = fs.readFileSync(new URL('../trading.html', import.meta.url), 'utf8');
const a = page.indexOf('function hubDrop()'), b = page.indexOf('async function connectHub()');
const hubStart = page.indexOf('let hubWs=null,hubOk=false');

test('the silence check and drop are in place, and the hub heartbeat (5 s) is well inside the 15 s limit', () => {
  assert.ok(a > hubStart && b > a);
  assert.match(page, /Date\.now\(\)-Math\.max\(hubLastMsg,hubWsAt\)>15000/);
  assert.match(page, /async function connectHub\(\)\{\n  hubCheckStale\(\);/);
  assert.match(page, /ws\.onmessage=\(ev\)=>\{\n      if\(hubWs!==ws\)return;/);
  const hub = fs.readFileSync(new URL('../hub/server.mjs', import.meta.url), 'utf8');
  assert.match(hub, /\}, 5_000\)\.unref\(\);/);
});

function run(js, state) {
  const closed = [];
  const ctx = { Date, Math, hubConnecting: false, hubRetryAt: 0, ...state, hubCloses: closed };
  vm.createContext(ctx);
  vm.runInContext(js, ctx);
  return ctx;
}
const fns = page.slice(a, b);

test('a socket silent for over 15 s is closed, state cleared and the retry is a short, spread delay', () => {
  let closed = 0;
  const ws = { close() { closed++; }, onclose() {}, onmessage() {} };
  const ctx = run(fns, { hubWs: ws, hubOk: true, hubRisk: true, hubAcctPush: true, hubSubsKey: 'EURUSD', hubLastMsg: Date.now() - 20000, hubWsAt: Date.now() - 60000 });
  vm.runInContext('hubCheckStale()', ctx);
  assert.equal(closed, 1); assert.equal(ctx.hubWs, null); assert.equal(ctx.hubOk, false); assert.equal(ctx.hubRisk, false); assert.equal(ctx.hubSubsKey, '');
  assert.equal(ws.onclose, null, 'a late close event from the dead socket cannot touch the new one');
  const wait = ctx.hubRetryAt - Date.now(); assert.ok(wait >= 200 && wait <= 1600, 'retry in ' + wait);
});

test('a healthy socket, or one still opening, is left alone', () => {
  let closed = 0;
  const ws = { close() { closed++; } };
  const ctx = run(fns, { hubWs: ws, hubOk: true, hubLastMsg: Date.now() - 3000, hubWsAt: Date.now() - 60000 });
  vm.runInContext('hubCheckStale()', ctx); assert.equal(closed, 0); assert.equal(ctx.hubWs, ws);
  const fresh = run(fns, { hubWs: ws, hubOk: false, hubLastMsg: 0, hubWsAt: Date.now() - 4000 });
  vm.runInContext('hubCheckStale()', fresh); assert.equal(closed, 0, 'opened 4 s ago, nothing heard yet: wait');
  const stuck = run(fns, { hubWs: ws, hubOk: false, hubLastMsg: 0, hubWsAt: Date.now() - 20000 });
  vm.runInContext('hubCheckStale()', stuck); assert.equal(closed, 1, 'still not authenticated after 20 s: drop');
});

test('coming back from the background clears the old retry delay and drops a quiet socket', () => {
  const i = page.indexOf("document.addEventListener('visibilitychange'"); const blk = page.slice(i, i + 700);
  assert.match(blk, /hubBackoff=1000;hubRetryAt=Date\.now\(\)\+Math\.random\(\)\*1000;/);
  assert.match(blk, /if\(hubWs&&Date\.now\(\)-hubLastMsg>6000\)hubDrop\(\);/);
});

test('the polling schedule and the risk rules are unchanged', () => {
  assert.match(page, /if\(pushing&&hubRisk&&hubLive\(\)\)return since>=\(exposed\?30000:60000\);/);
  assert.match(page, /if\(pushing\)return since>=2250;/);
});
