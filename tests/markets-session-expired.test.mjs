// A sign-in the server refuses (4 Dec 2026): one card, no once-a-second polling, renewal when possible.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../trading.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const section = (a, b) => { const i = html.indexOf(a), j = html.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return html.slice(i, j); };

function fakeDom() {
  const ids = new Map();
  function el() {
    const parts = {}, node = {
      children: [], dataset: {}, className: '', textContent: '', parent: null, _id: '',
      get id() { return this._id; }, set id(v) { this._id = v; },
      classList: { contains: c => node.className.split(' ').includes(c) },
      setAttribute() {},
      querySelector: s => (parts[s] ||= el()),
      append(...n) { for (const c of n) node.appendChild(c); },
      appendChild(c) { c.parent = node; node.children.push(c); if (c._id) ids.set(c._id, c); return c; },
      prepend(c) { c.parent = node; node.children.unshift(c); if (c._id) ids.set(c._id, c); },
      insertBefore(c, before) { c.parent = node; const k = before ? node.children.indexOf(before) : node.children.length; node.children.splice(k, 0, c); },
      remove() { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); node.parent = null; if (node._id) ids.delete(node._id); },
    };
    return node;
  }
  return { createElement: el, getElementById: id => ids.get(id) || null, box: el() };
}

function auth(refresh) {
  const dom = fakeDom(), feed = [];
  const c = vm.createContext({
    stored: 'dead', now: 1_000_000, refreshes: 0, lastTicketPoll: 5, document: dom,
    engineToken: () => c.stored, engToastBox: () => dom.box, setFeed: (s, l) => feed.push(l), signInAgain() {},
    getSbEngine: () => ({ auth: { refreshSession: async () => { c.refreshes++; return refresh(c); } } }),
    setTimeout: () => 1, clearTimeout() {},
  });
  c.Date = { now: () => c.now };
  vm.runInContext(section('let authHold=null', 'async function signInAgain(){'), c);
  const held = () => vm.runInContext('authHeld()', c);
  return { c, dom, feed, held };
}
const gone = () => ({ data: {}, error: { name: 'AuthApiError', status: 400 } });

test('a dead session gets one card, a Sign in badge and a growing wait', async () => {
  const f = auth(gone);
  const [a, b] = await Promise.all([f.c.onSignInRejected('dead'), f.c.onSignInRejected('dead')]);
  assert.deepEqual([a, b, f.c.refreshes], ['signin', 'signin', 1]);
  assert.equal(f.dom.box.children.length, 1);
  assert.equal(f.feed.at(-1), 'SIGN IN');
  const waits = [];
  for (let i = 0; i < 6; i++) {
    let ms = 0; const start = f.c.now;
    while (f.held()) { ms += 1000; f.c.now = start + ms; }
    waits.push(ms);
    await f.c.onSignInRejected('dead');
  }
  assert.deepEqual(waits, [5000, 10000, 20000, 40000, 60000, 60000]);
  assert.equal(f.dom.box.children.length, 1);
});

test('a session that can be renewed shows nothing', async () => {
  const f = auth(c => { c.stored = 'fresh'; return { data: { session: { access_token: 'fresh' } } }; });
  assert.equal(await f.c.onSignInRejected('dead'), 'renewed');
  assert.equal(f.dom.box.children.length, 0);
  assert.equal(f.held(), false);
  // Still refused with the renewed session: no renewal loop, the page waits instead.
  assert.equal(await f.c.onSignInRejected('fresh'), 'signin');
  assert.equal(f.c.refreshes, 1);
  assert.equal(f.held(), true);
});

test('an unreachable sign-in service reads as reconnecting and is retried sooner', async () => {
  const f = auth(() => ({ data: {}, error: { name: 'AuthRetryableFetchError', status: 0 } }));
  assert.equal(await f.c.onSignInRejected('dead'), 'offline');
  assert.equal(f.feed.at(-1), 'RECONNECTING');
  f.c.now += 5001;
  assert.equal(await f.c.onSignInRejected('dead'), 'offline');
  assert.equal(f.c.refreshes, 2);
});

test('a new sign-in or an accepted request clears the wait and the card', async () => {
  const f = auth(gone);
  await f.c.onSignInRejected('dead');
  f.c.stored = null;                       // the library removed the dead session: the card stays
  assert.equal(f.held(), true);
  assert.equal(f.dom.box.children.length, 1);
  f.c.stored = 'new-sign-in';
  assert.equal(f.held(), false);
  assert.equal(f.dom.box.children.length, 0);
  assert.equal(f.feed.at(-1), 'CONNECTING');
  assert.equal(f.c.lastTicketPoll, 0);
});

test('a repeated warning replaces itself instead of stacking; successes still stack', () => {
  const dom = fakeDom();
  const c = vm.createContext({ document: dom, engToastBox: () => dom.box, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(section('function alertParts(', 'function engToastBox(){') + section('function engineMsg(', '// Announces positions the ENGINE closed'), c);
  for (let i = 0; i < 5; i++) c.engineMsg('Connection is slow — account state could not be refreshed.');
  assert.equal(dom.box.children.length, 1);
  c.engineMsg('Stop loss added', true); c.engineMsg('Stop loss added', true);
  assert.equal(dom.box.children.length, 3);
});

test('a refused background refresh is silent; a refused order says nothing was sent', async () => {
  const messages = [];
  const c = vm.createContext({
    engineState: null, selectedAccountMode: 'demo', accountModeIntent: 'demo', blockInfinityTradeAttempt: () => false,
    ENGINE_URL: 'https://fixture.invalid', AbortController, setTimeout: () => 1, clearTimeout() {},
    freshToken: async () => 'dead', onSignInRejected: async () => 'signin', engineMsg: m => messages.push(m),
    fetch: async () => ({ ok: false, status: 401, json: async () => ({ ok: false }) }),
  });
  vm.runInContext(section('async function engineCall(body){', '// Non-trading engine calls'), c);
  assert.equal(await c.engineCall({ action: 'state' }), null);
  assert.deepEqual(messages, []);
  assert.equal(await c.engineCall({ action: 'close' }), null);
  assert.deepEqual(messages, ['Nothing was sent — your sign-in was not accepted.']);
});

test('the state refresh waits 4s after a failure and stops while the sign-in is refused', () => {
  let tick;
  const c = vm.createContext({
    now: 1_000_000, calls: 0, held: false, engineBusy: false, acctChan: null, hubAcctPush: false,
    hasSession: () => true, pollsPaused: () => false, hubLive: () => false, ensureAccountStream() {},
    authHeld: () => c.held, autoState: () => { c.calls++; }, autoStateBusy: null, hubRisk: false, setInterval: fn => { tick = fn; },
  });
  c.Date = { now: () => c.now };
  vm.runInContext('let lastStateAt=0,acctChanOk=false,acctPending=false;\n' + section('let lastStateTry=0;', 'function updateOrdPrices('), c);
  const run = seconds => { for (let i = 0; i < seconds; i++) { tick(); c.now += 1000; } };
  run(20);
  assert.equal(c.calls, 5);                // every 4s, not every second
  c.held = true; run(20);
  assert.equal(c.calls, 5);
});

test('an account with two-step verification gives its code in the Markets sign-in before the sheet closes', async () => {
  const fields = {};
  const field = id => (fields[id] ||= { id, value: '', textContent: '', hidden: false, required: true, disabled: false, dataset: {}, parentElement: { hidden: false }, focus() {} });
  const applied = [], verified = [];
  const c = vm.createContext({
    document: { getElementById: field }, setTimeout: () => 1, applyDesktopSession: s => applied.push(s), closeDesktopAuth() {},
    waitForSbEngine: async () => ({ auth: {
      signInWithPassword: async () => ({ data: { session: 'password-only' } }),
      mfa: { listFactors: async () => ({ data: { totp: [{ id: 'factor-1', status: 'verified' }] } }),
        challengeAndVerify: async a => { verified.push(a); return {}; } },
    } }),
    getSbEngine: () => ({ auth: { getSession: async () => ({ data: { session: 'two-step' } }) } }),
  });
  vm.runInContext(section('let authSigningIn=false', 'async function waitForSbEngine('), c);
  field('desktopAuthEmail').value = 'a@example.test'; field('desktopAuthPassword').value = 'synthetic';
  await c.connectDesktopAccount({ preventDefault() {} });
  assert.deepEqual(applied, []);                       // the sheet stays open for the code
  assert.equal(field('desktopAuthPassword').value, '');
  assert.equal(field('desktopAuthCodeField').hidden, false);
  field('desktopAuthCode').value = '123 456';
  await c.connectDesktopAccount({ preventDefault() {} });
  assert.equal(JSON.stringify(verified), '[{"factorId":"factor-1","code":"123456"}]');
  assert.deepEqual(applied, ['two-step']);
  assert.match(html, /if\(authSigningIn&&event!=='SIGNED_OUT'\)return;/);
});
