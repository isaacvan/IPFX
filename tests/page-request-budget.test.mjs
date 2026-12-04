// 4 Dec 2026: open trading pages ask the server less often while the hub is feeding them.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const page = read('trading.html');
const between = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return src.slice(i, j); };
const tickOnce = () => new Promise((r) => setImmediate(r));

function statePage(over = {}) {
  let timer, debounce;
  const c = vm.createContext({
    now: 1_000_000, sent: [], engineBusy: false, hubUp: true, hubAcctPush: true, hubRisk: true,
    hasSession: () => true, pollsPaused: () => false, authHeld: () => false, ensureAccountStream() {},
    setInterval: (fn) => { timer = fn; }, setTimeout: (fn) => { debounce = fn; return 1; }, clearTimeout() {}, ...over,
  });
  c.hubLive = () => c.hubUp;
  c.Date = { now: () => c.now };
  // each request stays open until the test answers it
  c.engineCall = () => new Promise((resolve) => c.sent.push(() => { vm.runInContext('lastStateAt=Date.now()', c); resolve({ ok: true }); }));
  vm.runInContext(between(page, 'let autoStateBusy=null;', 'if(hasSession()){')
    + 'let lastStateAt=0,acctChan=null,acctChanOk=false,acctPending=false,acctDebounce=null;\n'
    + between(page, 'function onAccountChanged(){', 'function updateOrdPrices('), c);
  const run = async (seconds) => { for (let i = 0; i < seconds; i++) { timer(); await tickOnce(); while (c.answer !== false && c.sent.length) { c.sent.shift()(); c.count = (c.count || 0) + 1; await tickOnce(); } c.now += 1000; } };
  return { c, run, tick: async () => { timer(); await tickOnce(); }, nudge: async () => { vm.runInContext('onAccountChanged()', c); debounce(); await tickOnce(); } };
}

test('safety refresh: every 90s with hub pushes and watcher, 30s with pushes only, 4s with no push route', async () => {
  for (const [over, expected] of [[{}, 4], [{ hubRisk: false }, 12], [{ hubUp: false }, 90]]) {
    const { c, run } = statePage(over);
    await run(360);
    assert.equal(c.count, expected, JSON.stringify(over));
  }
});

test('automatic refreshes share one request, and a change reported during it is fetched again afterwards', async () => {
  const { c, tick, nudge } = statePage();
  vm.runInContext('autoState(); autoState();', c);
  await tick();
  assert.equal(c.sent.length, 1, 'load, sign-in event and timer share the request in flight');
  await nudge();
  await tick();
  assert.equal(c.sent.length, 1, 'nothing is sent on top of it');
  c.sent.shift()(); await tickOnce();
  await tick();
  assert.equal(c.sent.length, 1, 'the reported change is fetched as soon as the earlier reply lands');
});

test('a reconnected hub catches up once, and risk checks keep their schedule', () => {
  assert.match(page, /syncHubSubs\(\);if\(lastStateAt&&Date\.now\(\)-lastStateAt>10000\)acctPending=true;/);
  assert.match(page, /if\(pushing&&hubRisk&&hubLive\(\)\)return since>=\(exposed\?30000:60000\);/);
  assert.match(page, /if\(pushing\)return since>=2250;/);
});

test('first-version status check: only a live v1 run, at most every 10 minutes, never from a hidden tab', async () => {
  const src = read('assets/js/infinity-v2-ui.js');
  const c = vm.createContext({ now: 5_000_000, calls: 0, acc: null, document: { hidden: false }, hasSession: () => true, updateControls() {} });
  c.Date = { now: () => c.now };
  c.account = () => c.acc;
  c.call = async () => { c.calls++; return { infinity: {} }; };
  vm.runInContext('let status=null;\n' + between(src, "let statusAt=0,statusFor='';", 'function updateControls()'), c);
  const ask = async (force) => { await c.refreshStatus(force); return c.calls; };
  assert.equal(await ask(), 0, 'no account yet');
  c.acc = { id: 'a', rules_version: 'infinity_v3', status: 'active' };
  assert.equal(await ask(), 0, 'later rules never show the switch button');
  c.acc = { id: 'b', rules_version: 'infinity_v1', status: 'active' };
  assert.equal(await ask(), 1);
  c.now += 60_000; assert.equal(await ask(), 1);
  c.now += 600_000; c.document.hidden = true; assert.equal(await ask(), 1);
  c.document.hidden = false; assert.equal(await ask(), 2);
  assert.equal(await ask(true), 3, 'an explicit refresh always asks');
});

test('restart status: re-checked every 30 minutes and never from a hidden tab', async () => {
  const src = read('assets/js/infinity-restart.js');
  const c = vm.createContext({ now: 5_000_000, calls: 0, document: { hidden: false }, PREVIEW: false, signedIn: () => true });
  c.Date = { now: () => c.now };
  c.call = async () => { c.calls++; return { ok: true, j: { infinity: {} } }; };
  vm.runInContext('let status=null,statusAt=0;\n' + between(src, 'async function loadStatus(force) {', 'function renderButton()'), c);
  const ask = async (force) => { await c.loadStatus(force); return c.calls; };
  assert.equal(await ask(true), 1);
  c.now += 1_700_000; assert.equal(await ask(false), 1);
  c.now += 200_000; c.document.hidden = true; assert.equal(await ask(false), 1);
  c.document.hidden = false; assert.equal(await ask(false), 2);
  assert.equal(await ask(true), 3);
});
