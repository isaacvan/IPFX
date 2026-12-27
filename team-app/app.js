/* IPFX Team for iPhone: one home-screen app for the owner.
   Inbox: copies of IPFX emails with a drafted reply (Oracle ipfx-inbox, hub.ipfxcapital.com/inbox/*). Nothing is sent
   until the owner taps Send and confirms. Today and Stages reuse the existing team data (admin-console, hub /team/stages). */
(() => {
  'use strict';
  const SB_URL = 'https://agulweemteoeagscmppy.supabase.co';
  const SB_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFndWx3ZWVtdGVvZWFnc2NtcHB5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjU4MzU0ODIsImV4cCI6MjA4MTQxMTQ4Mn0.I70jN5DCuCn8OtISqvTRzuzGFaYd2pV8vviEED6gFlQ';
  const HUB = 'https://hub.ipfxcapital.com';
  const sb = window.supabase.createClient(SB_URL, SB_ANON);
  const $ = (id) => document.getElementById(id);
  const main = $('main'), top = $('top'), topRow = $('topRow'), bar = $('bar');
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const num = (v) => v == null ? '—' : Number(v).toLocaleString('en-GB');
  const usd = (v, dp = 0) => v == null ? '—' : (Number(v) < 0 ? '−$' : '$') + Math.abs(Number(v)).toLocaleString('en-GB', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  const standalone = window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const LOGIN = '/team-login.html?next=' + encodeURIComponent('/team-app/');
  const OWNER = 'paulade491@gmail.com';
  function lockOut() {
    clearInterval(timer); document.querySelector('.tabbar')?.remove(); document.getElementById('bar').innerHTML = '';
    document.getElementById('topRow').innerHTML = '<h1>IPFX Team</h1>';
    document.getElementById('main').innerHTML = '<div class="empty" style="padding-top:80px"><b style="color:#fff;font-size:18px">This app is private</b><br><br>It only opens for the IPFX owner account.</div>';
    if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
  }

  // ---------- time ----------
  const ukFmt = (o) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', ...o });
  function ago(iso) {
    const t = Date.parse(iso); if (!Number.isFinite(t)) return '';
    const s = (Date.now() - t) / 1000;
    if (s < 60) return 'now'; if (s < 3600) return Math.floor(s / 60) + 'm'; if (s < 86400) return Math.floor(s / 3600) + 'h';
    if (s < 6 * 86400) return ukFmt({ weekday: 'short' }).format(t);
    return ukFmt({ day: 'numeric', month: 'short' }).format(t);
  }
  const when = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? ukFmt({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t) : '—'; };

  // ---------- sign-in ----------
  let session = null;
  let auth = async function auth() {
    const { data } = await sb.auth.getSession();
    session = data.session;
    if (!session) { location.replace(LOGIN); throw new Error('sign in'); }
    const { data: aal } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aal?.currentLevel !== 'aal2') { location.replace(LOGIN); throw new Error('two-step'); }
    // Private app: the owner's account only. The servers check this too (hub and inbox allow only the owner's user id).
    if (String(session.user?.email || '').trim().toLowerCase() !== OWNER) { lockOut(); throw new Error('Signed out'); }
    return session.access_token;
  }
  let hub = async function hub(path, opts = {}) {
    const token = await auth();
    const r = await fetch(HUB + path, { ...opts, cache: 'no-store', signal: AbortSignal.timeout(opts.timeout || 20000),
      headers: { Authorization: 'Bearer ' + token, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) } });
    if (r.status === 401) { location.replace(LOGIN); throw new Error('Signed out'); }
    if (opts.blob) { if (!r.ok) throw new Error('Not available'); return r.blob(); }
    const j = await r.json().catch(() => null);
    if (r.status === 403) throw new Error(j?.error === 'two_step' ? 'Sign in again with your authenticator code' : 'This account cannot open the inbox');
    if (!r.ok || !j?.ok) { const e = new Error(j?.error || 'The Oracle server did not answer. Try again.'); e.code = j?.error; e.data = j; throw e; }
    return j;
  }
  let edge = async function edge(fn, body) {
    const token = await auth();
    const r = await fetch(SB_URL + '/functions/v1/' + fn, { method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(25000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (r.status === 401) { location.replace(LOGIN); throw new Error('Signed out'); }
    if (!r.ok || !j || j.ok === false) throw new Error(j?.error || j?.reason || 'Not available right now');
    return j;
  }

  // ---------- UI helpers ----------
  // Colour-coded icons (rows, headers, stat cards): each kind of thing always has the same colour and symbol.
  const P = {
    mail: '<path d="M4 6h16v12H4z"/><path d="M4 7l8 6 8-6"/>',
    inbox: '<path d="M3 13l2.5-7.5A2 2 0 0 1 7.4 4h9.2a2 2 0 0 1 1.9 1.5L21 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 13h5l1.5 2.5h5L16 13h5"/>',
    today: '<path d="M4 13h7V4H4zM13 20h7v-9h-7zM4 20h7v-4H4zM13 4v5h7V4z"/>',
    results: '<path d="M3 17l5-5 4 3 8-9"/><path d="M15 6h5v5"/>',
    stages: '<path d="M4 19h4v-5H4zM10 19h4V9h-4zM16 19h4V4h-4z"/>',
    more: '<circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/>',
    people: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 4.5a3 3 0 0 1 0 6M18 14c2 .6 3 2.6 3 6"/>',
    queue: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M3.5 6l1.2 1.2L7 5M3.5 12l1.2 1.2L7 11M3.5 18l1.2 1.2L7 17"/>',
    book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/>',
    money: '<rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.6"/><path d="M7 9v.01M17 15v.01"/>',
    receipt: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
    flip: '<path d="M7 4L3 8l4 4"/><path d="M3 8h13"/><path d="M17 20l4-4-4-4"/><path d="M21 16H8"/>',
    play: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M10 9l5 3-5 3z"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
    shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/>',
    chat: '<path d="M4 5h16v11H9l-5 4z"/>',
    warn: '<path d="M12 3l10 18H2z"/><path d="M12 10v4M12 17.5v.01"/>',
    pause: '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
    check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8"/>',
    out: '<path d="M14 4h5v16h-5"/><path d="M10 8l-4 4 4 4M6 12h10"/>',
    bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
    send: '<path d="M4 12l16-8-6 16-2.5-6.5z"/>',
    test: '<path d="M9 3h6M10 3v6L4.5 19a1.5 1.5 0 0 0 1.3 2h12.4a1.5 1.5 0 0 0 1.3-2L14 9V3"/><path d="M7.5 15h9"/>',
    server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  };
  const ic = (name, color, big) => `<span class="ic ${color}${big ? ' big' : ''}" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${P[name] || ''}</svg></span>`;
  const TAB = { inbox: ['inbox', 'blue'], today: ['today', 'violet'], results: ['results', 'green'], stages: ['stages', 'amber'], more: ['more', 'cyan'], backtests: ['test', 'blue'] };
  let curTab = 'inbox';

  function toast(text, bad = false) {
    document.querySelectorAll('.toast').forEach((t) => t.remove());
    const el = document.createElement('div'); el.className = 'toast' + (bad ? ' bad' : ''); el.setAttribute('role', 'status'); el.textContent = text;
    document.body.appendChild(el); setTimeout(() => el.remove(), bad ? 4500 : 2200);
  }
  function sheet(html, bind) {
    return new Promise((resolve) => {
      const s = document.createElement('div'); s.className = 'scrim';
      s.innerHTML = `<div class="sheet" role="dialog" aria-modal="true"><div class="grab"></div>${html}</div>`;
      const close = (v) => { s.remove(); resolve(v); };
      s.addEventListener('click', (e) => { if (e.target === s || e.target.closest('[data-close]')) close(null); });
      document.body.appendChild(s); bind?.(s, close);
    });
  }
  function header({ title, back, right = '' }) {
    top.classList.toggle('sub', !!back);
    topRow.innerHTML = back
      ? `<button class="iconbtn back" type="button" id="backBtn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>${esc(back.label)}</button><h1>${esc(title)}</h1>${right || '<span class="spacer"></span>'}`
      : `<div class="ttl"><div class="eyebrow">IPFX Team · ${esc(ukFmt({ weekday: 'short', day: 'numeric', month: 'short' }).format(new Date()))}</div><h1>${esc(title)}</h1></div>${right}`;
    if (back) $('backBtn').addEventListener('click', () => { if (history.length > 1 && back.history) history.back(); else location.hash = back.hash; });
    document.title = title + ' · IPFX Team';
  }
  const refreshBtn = '<button class="iconbtn" type="button" id="refresh" aria-label="Refresh"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/></svg></button>';
  function setTab(tab) { curTab = tab; document.body.dataset.tab = tab; document.querySelectorAll('.tabbar a').forEach((a) => { if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }); }
  function setBar(html) { bar.innerHTML = html ? `<div class="actionbar">${html}</div>` : ''; main.classList.toggle('withbar', !!html); }
  addEventListener('scroll', () => top.classList.toggle('scrolled', scrollY > 4), { passive: true });

  // ---------- Backtests (Oracle ipfx-backtest, hub.ipfxcapital.com/backtests/*): approve reports before they go out ----------
  // A report sends itself 24 hours after it is ready unless it is held, discarded or sent first.
  let testBox = 'open';
  function testBadge(items) {
    const n = (items || []).filter((t) => t.status === 'ready' || t.status === 'failed').length, b = $('badgeTests');
    if (b) { b.textContent = n > 99 ? '99+' : n; b.classList.toggle('hide', !n); }
    return n;
  }
  function inTime(ms) { const m = Math.max(0, Math.round((ms - Date.now()) / 60000)); return m >= 90 ? Math.round(m / 60) + 'h' : m + 'm'; }
  function testChips(t) {
    const c = [];
    if (t.status === 'ready') c.push(t.autoSendAt ? `<span class="chip blue">Sends itself in ${inTime(t.autoSendAt)}</span>` : '<span class="chip orange">Waiting for you</span>');
    if (t.status === 'queued') c.push('<span class="chip">In the queue</span>');
    if (t.status === 'running') c.push('<span class="chip blue">Testing…</span>');
    if (t.status === 'failed') c.push('<span class="chip red">Needs attention</span>');
    if (t.status === 'sent') c.push(`<span class="chip">Sent ${esc(ago(new Date(t.sentAt).toISOString()))}${t.sentBy === 'auto' ? ' automatically' : ''}</span>`);
    if (t.status === 'discarded') c.push('<span class="chip">Discarded</span>');
    if (t.verdict) c.push(`<span class="chip">${esc(t.verdict)}</span>`);
    return c.join('');
  }
  async function Backtests(_, g) {
    header({ title: 'Backtests', right: refreshBtn });
    const load = async () => {
      const j = await hub('/backtests/list?box=' + testBox);
      if (testBox === 'open') testBadge(j.items);
      if (!live(g)) return;
      const noKey = j.claude === false ? '<div class="errbox">New requests cannot be read until the Claude API key is added: <a href="#more" style="color:inherit;font-weight:650">More, then Inbox server, then Add Claude API key</a>.</div>' : '';
      main.innerHTML = `${noKey}<div class="seg" role="tablist"><button type="button" role="tab" data-box="open" aria-selected="${testBox === 'open'}">To check</button><button type="button" role="tab" data-box="done" aria-selected="${testBox === 'done'}">Done</button></div>
        ${j.items.length ? `<div class="list">${j.items.map((t) => `<button class="cell" type="button" data-id="${esc(t.id)}">${ic('test', 'blue')}<span class="b">
          <span class="l1"><span class="who">${esc(t.strategy)}</span><span class="t">${esc(ago(new Date(t.submittedAt).toISOString()))}</span></span>
          <span class="subj">${esc(t.name)}</span><span class="chips">${testChips(t)}</span></span></button>`).join('')}</div>`
          : `<div class="empty">${testBox === 'open' ? 'No reports waiting. Requests from the backtest page appear here.' : 'Sent and discarded reports appear here.'}</div>`}
        <p class="note">A finished report sends itself after 24 hours unless you hold or discard it. Requests with anything unusual wait for you.</p>`;
    };
    main.onclick = (e) => {
      const b = e.target.closest('[data-box]'); if (b) { testBox = b.dataset.box; load().catch((x) => toast(x.message, true)); }
      const c = e.target.closest('[data-id]'); if (c) location.hash = 'test/' + c.dataset.id;
    };
    $('refresh').onclick = () => load().then(() => toast('Updated')).catch((x) => toast(x.message, true));
    await load();
    timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 30000);
  }
  const ask = (title, text, ok, danger) => sheet(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="btns"><button class="btn ${danger ? '' : 'primary'}" type="button" data-ok>${esc(ok)}</button><button class="btn" type="button" data-close>Cancel</button></div>`,
    (s, close) => s.querySelector('[data-ok]').addEventListener('click', () => close(true)));
  async function Test(id, g) {
    header({ title: 'Backtest', back: { label: 'Backtests', hash: 'backtests' } });
    let note = null;
    const load = async () => {
      const t = (await hub('/backtests/job/' + encodeURIComponent(id))).job;
      if (!live(g)) return;
      const act = async (action, body, done) => {
        try { await hub(`/backtests/${action}/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify(body || {}), timeout: 30000 }); toast(done); await load(); }
        catch (x) { toast(x.message, true); }
      };
      main.innerHTML = `
        <div class="card"><div style="font-weight:700;font-size:19px;overflow-wrap:anywhere">${esc(t.strategy)}</div>
          <div class="note" style="margin:4px 0 0">${esc(t.name)} · ${esc(t.email)} · asked ${esc(when(new Date(t.submittedAt).toISOString()))}</div>
          <div class="chips">${testChips(t)}</div></div>
        ${t.holdReason || t.error ? `<div class="h2">For you</div><div class="ownernote"><b>${t.error ? 'Problem' : 'Not sending by itself'}</b>${esc(t.error || t.holdReason)}</div>` : ''}
        <div class="h2">What they wrote</div>
        <div class="card"><div class="note" style="margin:0 0 6px">${esc([t.request.instruments, t.request.timeframe, t.request.format].filter(Boolean).join(' · '))}</div><div class="mailtext">${esc(t.request.description)}</div></div>
        ${t.summary ? `<div class="h2">What was tested</div><div class="card"><div class="mailtext">${esc([t.summary, ...t.assumptions.map((a) => '• ' + a), ...t.omitted.map((a) => '• Not tested: ' + a)].join('\n'))}</div></div>` : ''}
        ${t.html ? `<div class="h2">The email they will get</div><iframe id="mailview" title="Email preview" sandbox="allow-same-origin" style="width:100%;border:0;border-radius:14px;background:#0a0a0c;min-height:480px"></iframe>` : ''}
        ${t.status === 'ready' && t.kind === 'report' ? '<button class="more" type="button" id="editNote">Change the analyst note</button>' : ''}
        ${t.status === 'ready' ? '<div class="btns" style="margin-top:14px;display:flex;gap:10px"><button class="btn" type="button" id="hold">Hold</button><button class="btn" type="button" id="discard">Discard</button></div>' : ''}
        ${t.status === 'failed' ? '<div style="margin-top:14px;display:flex;gap:10px"><button class="btn primary" type="button" id="retry">Run again</button><button class="btn" type="button" id="discard">Discard</button></div>' : ''}
        ${note ? '<p class="note">Your new note goes in the email when you tap Send now.</p>' : ''}`;
      const view = $('mailview');
      if (view) { view.onload = () => { view.style.height = view.contentDocument.documentElement.scrollHeight + 'px'; }; view.srcdoc = t.html; }
      setBar(t.status === 'ready' ? '<button class="btn primary" type="button" id="sendNow">Send now</button>' : '');
      $('sendNow')?.addEventListener('click', async () => { if (await ask('Send this report?', 'It goes to ' + t.email + ' now.', 'Send now')) act('send', note ? { note } : {}, 'Sent to ' + t.email); });
      $('hold')?.addEventListener('click', () => act('hold', {}, 'Held: it will not send by itself'));
      $('retry')?.addEventListener('click', () => act('retry', {}, 'Running again'));
      $('discard')?.addEventListener('click', async () => { if (await ask('Discard this request?', 'Nothing is sent to them.', 'Discard', true)) act('discard', {}, 'Discarded'); });
      $('editNote')?.addEventListener('click', async () => {
        const next = await sheet(`<h3>Analyst note</h3><textarea id="noteIn" style="min-height:180px">${esc(note ?? t.note)}</textarea><div class="btns"><button class="btn primary" type="button" data-ok>Keep this note</button><button class="btn" type="button" data-close>Cancel</button></div>`,
          (s, close) => s.querySelector('[data-ok]').addEventListener('click', () => close(s.querySelector('#noteIn').value.trim())));
        if (next) { note = next; toast('Saved for sending'); load(); }
      });
    };
    await load();
  }

  // ---------- router ----------
  let view = null, timer = null, gen = 0;
  function route() {
    clearInterval(timer); timer = null; gen++;
    const [name, id] = (location.hash.slice(1) || 'inbox').split('/');
    setBar('');
    const views = { inbox: Inbox, msg: Message, reply: Reply, today: Today, results: Results, stages: Stages, more: More, backtests: Backtests, test: Test };
    view = views[name] || Inbox;
    setTab({ msg: 'inbox', reply: 'inbox', test: 'backtests' }[name] || name);
    scrollTo(0, 0);
    view(id, gen).catch((e) => { if (!/sign in|two-step|Signed out/.test(e.message)) main.innerHTML = `<div class="errbox">${esc(e.message)}</div><button class="btn" type="button" onclick="location.reload()">Try again</button>`; });
  }
  addEventListener('hashchange', route);
  const live = (g) => g === gen;

  // ---------- Inbox ----------
  let box = 'open', cache = { open: null, done: null };
  function badge(n) { const b = $('badgeInbox'); b.textContent = n > 99 ? '99+' : n; b.classList.toggle('hide', !(n > 0)); if (navigator.setAppBadge) (n > 0 ? navigator.setAppBadge(n) : navigator.clearAppBadge?.())?.catch?.(() => {}); }
  function chipsFor(m) {
    const c = [];
    if (m.status === 'drafting') c.push('<span class="chip blue">Writing draft…</span>');
    else if (m.status === 'draft') c.push(m.needsOwner ? '<span class="chip orange">Needs your decision</span>' : '<span class="chip green">Draft ready</span>');
    else if (m.status === 'sent') c.push('<span class="chip">Replied ' + esc(ago(m.sentAt)) + '</span>');
    else if (m.automated) c.push('<span class="chip">Automatic email</span>');
    else c.push('<span class="chip red">No draft</span>');
    if (m.category && m.category !== 'other') c.push(`<span class="chip ${CAT[m.category] || 'indigo'}">${esc(m.category)}</span>`);
    if (m.attachments) c.push(`<span class="chip">📎 ${m.attachments}</span>`);
    if (m.alias && m.alias !== 'enquiries') c.push(`<span class="chip">${esc(m.alias)}@</span>`);
    return c.join('');
  }
  // Round initials, coloured by what the email needs: amber = your decision, green = draft ready, blue = drafting, red = no draft, grey = done or automatic
  function avatar(m) {
    const col = m.status === 'sent' || m.archived ? 'grey' : m.automated ? 'grey' : m.status === 'drafting' ? 'blue' : m.status === 'draft' ? (m.needsOwner ? 'amber' : 'green') : 'red';
    const name = (m.from.name || m.from.address || '?').replace(/[^A-Za-z0-9 ]/g, ' ').trim();
    const ini = (name.split(/\s+/).slice(0, 2).map((w) => w[0]).join('') || '?').toUpperCase();
    return `<span class="av ${col}">${esc(ini)}</span>`;
  }
  const CAT = { 'account problem': 'violet', payout: 'green', 'id check': 'cyan', 'rules question': 'blue', complaint: 'red', business: 'indigo', spam: 'grey', 'billing': 'pink' };
  function renderInbox(j) {
    const items = j.items || [];
    const install = !standalone && /iPhone|iPad/.test(navigator.userAgent) ? '<div class="install"><b>Add to your Home Screen:</b> in Safari tap <b>•••</b> (bottom right), then <b>Share</b>, then <b>Add to Home Screen</b> (under <b>View More</b> if you can\'t see it), then <b>Add</b>. On older iPhones tap the Share button <span aria-hidden="true">⬆︎</span> first. IPFX Team then opens full screen like an app.</div>' : '';
    const noKey = j.claude === false ? '<div class="errbox">Drafting is switched off until the Claude API key is added: <a href="#more" style="color:inherit;font-weight:650">More, then Inbox server, then Add Claude API key</a>. Emails still arrive here.</div>' : '';
    main.innerHTML = `${install}${noKey}<div class="seg" role="tablist"><button type="button" role="tab" data-box="open" aria-selected="${box === 'open'}">To answer${j.counts?.open ? ' (' + j.counts.open + ')' : ''}</button><button type="button" role="tab" data-box="done" aria-selected="${box === 'done'}">Done</button></div>
      ${items.length ? `<div class="list">${items.map((m) => `<button class="cell" type="button" data-id="${esc(m.id)}">${avatar(m)}<span class="b">
        <span class="l1"><span class="who">${esc(m.from.name || m.from.address)}</span><span class="t">${esc(ago(m.receivedAt))}</span></span>
        <span class="subj">${esc(m.subject)}</span><span class="sum">${esc(m.summary)}</span><span class="chips">${chipsFor(m)}</span></span></button>`).join('')}</div>`
      : `<div class="empty">${box === 'open' ? 'Nothing to answer. New IPFX emails appear here with a draft reply.' : 'Answered and archived emails appear here.'}</div>`}
      <p class="note">Copies of emails sent to IPFX addresses. Your own inbox still gets them too.</p>`;
  }
  async function Inbox(_, g) {
    header({ title: 'Inbox', right: refreshBtn });
    if (cache[box]) renderInbox(cache[box]);
    const load = async () => {
      const j = await hub('/inbox/list?box=' + box);
      cache[box] = j; badge(j.counts?.open || 0);
      if (live(g)) renderInbox(j);
    };
    main.onclick = (e) => {
      const b = e.target.closest('[data-box]'); if (b) { box = b.dataset.box; cache[box] ? renderInbox(cache[box]) : (main.querySelector('.list,.empty') && (main.querySelector('.list,.empty').outerHTML = '<div class="working"><div class="spin"></div></div>')); load().catch((x) => toast(x.message, true)); return; }
      const c = e.target.closest('[data-id]'); if (c) location.hash = 'msg/' + c.dataset.id;
    };
    $('refresh').onclick = () => load().then(() => toast('Updated')).catch((x) => toast(x.message, true));
    await load();
    timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 20000);
  }

  // ---------- one email ----------
  const msgCache = new Map();
  function splitQuoted(text) {
    const lines = String(text || '').replace(/\r/g, '').split('\n');
    const i = lines.findIndex((l, k) => k > 0 && (/^On .{6,120} wrote:\s*$/.test(l) || /^-{2,}\s*Original Message/i.test(l) || /^From: .+/.test(l) && lines[k + 1]?.startsWith('Sent:') || /^>/.test(l) && lines.slice(k).every((x) => !x.trim() || x.startsWith('>'))));
    return i > 0 ? [lines.slice(0, i).join('\n').trim(), lines.slice(i).join('\n').trim()] : [String(text || '').trim(), ''];
  }
  function traderCard(t) {
    if (!t) return '';
    if (!t.found) return '<div class="card"><div class="note" style="margin:0">No trader account uses this email address. They may have signed up with another one.</div></div>';
    const a = t.account;
    const rows = [['Name', t.name || '—'], ['Joined', t.joined ? when(t.joined) : '—'], ['ID check', t.id_check || '—']];
    if (a) {
      rows.push(['Account', `${a.type === 'infinity' ? 'Infinity' : a.type || 'Account'}${a.stage ? ' · Stage ' + a.stage : ''} · ${a.status}`]);
      rows.push(['Balance', `${usd(a.balance, 2)} of ${usd(a.start)}`]);
      if (a.target != null) rows.push(['Counted profit', `${usd(a.counted, 2)} of ${usd(a.target)}`]);
      if (a.min_days) rows.push(['Winning days', `${a.days ?? 0} of ${a.min_days}`]);
      if (a.breach) rows.push(['Failed', a.breach.replace(/_/g, ' ')]);
      rows.push(['Trades', num(a.trades)]);
    }
    if (t.accounts > 1) rows.push(['Accounts', num(t.accounts)]);
    return `<div class="card"><dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div>`;
  }
  function attachments(m) {
    if (!m.attachments?.length) return '';
    const imgs = m.attachments.filter((a) => /^image\/(png|jpeg|gif|webp)$/.test(a.type)), files = m.attachments.filter((a) => !imgs.includes(a));
    return `<div class="h2">Attachments</div>${imgs.length ? `<div class="thumbs">${imgs.map((a) => `<img alt="${esc(a.filename)}" data-att="${a.n}">`).join('')}</div>` : ''}
      ${files.map((a) => `<button class="file" type="button" data-file="${a.n}">📄 ${esc(a.filename)} <span class="note" style="margin:0">${Math.max(1, Math.round(a.size / 1024))} KB</span></button>`).join('')}`;
  }
  async function loadAttachments(m) {
    for (const img of main.querySelectorAll('img[data-att]')) {
      hub(`/inbox/att/${m.id}/${img.dataset.att}`, { blob: true }).then((b) => {
        const u = URL.createObjectURL(b); img.src = u;
        img.onclick = () => sheet(`<img src="${u}" alt="" style="width:100%;border-radius:12px;max-height:75vh;object-fit:contain"><div class="btns" style="margin-top:12px"><button class="btn" data-close type="button">Close</button></div>`);
      }).catch(() => { img.alt = 'Could not load'; });
    }
    main.querySelectorAll('[data-file]').forEach((b) => b.addEventListener('click', async () => {
      try { const blob = await hub(`/inbox/att/${m.id}/${b.dataset.file}`, { blob: true }); const u = URL.createObjectURL(blob); window.open(u, '_blank'); setTimeout(() => URL.revokeObjectURL(u), 60000); }
      catch (x) { toast(x.message, true); }
    }));
  }
  async function Message(id, g) {
    header({ title: 'Email', back: { label: 'Inbox', hash: 'inbox' }, right: '<button class="iconbtn" type="button" id="archive" style="min-width:76px;justify-content:flex-end">Archive</button>' });
    const cached = msgCache.get(id);
    const render = (j) => {
      const m = j.msg, [mine, quoted] = splitQuoted(m.text), d = m.draft;
      $('archive').textContent = m.archived ? 'Restore' : 'Archive';
      main.innerHTML = `
        <div class="card"><div style="font-weight:700;font-size:17px">${esc(m.from.name || m.from.address)}</div>
          <div class="note" style="margin:2px 0 0">${esc(m.from.address)}${m.replyTo && m.replyTo !== m.from.address ? ' · replies to ' + esc(m.replyTo) : ''}</div>
          <div style="font-size:19px;font-weight:650;margin-top:10px;overflow-wrap:anywhere">${esc(m.subject)}</div>
          <div class="note" style="margin:4px 0 0">${esc(when(m.receivedAt))} · to ${esc(m.alias)}@ipfxcapital.com</div></div>
        ${d?.needs_owner_decision || d?.owner_note ? `<div class="h2">For you</div><div class="ownernote"><b>${d.needs_owner_decision ? 'Needs your decision' : 'Note'}</b>${esc(d.owner_note || 'Check the draft before sending.')}</div>` : ''}
        <div class="h2">Their email</div>
        <div class="card"><div class="mailtext">${esc(mine || '(empty message)')}</div>${quoted ? `<button class="more" type="button" id="showQuoted">Show earlier text</button><div class="mailtext quoted hide" id="quoted" style="margin-top:10px">${esc(quoted)}</div>` : ''}</div>
        ${attachments(m)}
        <div class="h2">Their account</div>${traderCard(m.trader) || '<div class="card"><div class="note" style="margin:0">Looked up when the draft is written.</div></div>'}
        ${j.thread?.length ? `<div class="h2">Earlier emails (${j.thread.length})</div><div class="list">${j.thread.map((x) => `<button class="cell" type="button" data-id="${esc(x.id)}"><span class="b"><span class="l1"><span class="who">${esc(x.subject)}</span><span class="t">${esc(ago(x.receivedAt))}</span></span><span class="sum">${esc(x.text.slice(0, 200))}</span>${x.sent.length ? '<span class="chips"><span class="chip">Replied</span></span>' : ''}</span></button>`).join('')}</div>` : ''}
        ${m.sent?.length ? `<div class="h2">Your replies</div>${m.sent.map((s) => `<div class="card"><div class="note" style="margin:0 0 6px">${esc(when(s.at))} · to ${esc(s.to)}${s.edited ? ' · edited by you' : ''}</div><div class="mailtext">${esc(s.body)}</div></div>`).join('')}` : ''}`;
      $('showQuoted')?.addEventListener('click', (e) => { $('quoted').classList.remove('hide'); e.target.remove(); });
      main.querySelectorAll('[data-id]').forEach((c) => c.addEventListener('click', () => { location.hash = 'msg/' + c.dataset.id; }));
      loadAttachments(m);
      const label = m.sent?.length ? 'Reply again' : m.status === 'drafting' ? 'Respond · draft in progress' : d ? 'Respond' : 'Respond · write a draft';
      setBar(`<button class="btn primary" type="button" id="respond">${esc(label)}</button>`);
      $('respond').onclick = () => { location.hash = 'reply/' + m.id; };
      $('archive').onclick = async () => {
        try { await hub('/inbox/archive/' + m.id, { method: 'POST', body: JSON.stringify({ undo: !!m.archived }) }); cache.open = cache.done = null; toast(m.archived ? 'Restored' : 'Archived'); location.hash = 'inbox'; }
        catch (x) { toast(x.message, true); }
      };
    };
    if (cached) render(cached);
    const j = await hub('/inbox/msg/' + encodeURIComponent(id));
    msgCache.set(id, j);
    if (live(g)) render(j);
  }

  // ---------- reply: preview, edit, redraft, send ----------
  function bodyHtml(body) {
    return String(body || '').replace(/\r/g, '').trim().split(/\n\s*\n/).map((b) => {
      const lines = b.split('\n');
      if (lines.every((l) => /^\s*([-•*]|\d+[.)])\s+/.test(l))) {
        const ol = /^\s*\d/.test(lines[0]);
        return `<${ol ? 'ol' : 'ul'}>${lines.map((l) => `<li>${esc(l.replace(/^\s*([-•*]|\d+[.)])\s+/, ''))}</li>`).join('')}</${ol ? 'ol' : 'ul'}>`;
      }
      return `<p>${lines.map(esc).join('<br>')}</p>`;
    }).join('');
  }
  const QUICK = [
    ['Shorter', 'Make it shorter and simpler.'],
    ['Friendlier', 'Make it warmer and friendlier, same facts.'],
    ['More detail', 'Explain in more detail, using their account figures.'],
    ['Holding reply', 'Write a short holding reply: thank them, say we are checking and will reply soon. No decisions.'],
    ['Say no politely', 'Politely say we cannot do what they ask, and explain the rule simply.'],
  ];
  async function Reply(id, g) {
    header({ title: 'Reply', back: { label: 'Email', hash: 'msg/' + id } });
    let j = msgCache.get(id) || await hub('/inbox/msg/' + encodeURIComponent(id));
    let editing = false, local = null;   // local = {subject, body, to} once the owner edits
    const m0 = j.msg;
    const draftOf = (m) => local || (m.draft ? { subject: m.draft.subject, body: m.draft.body, to: m.replyTo || m.from.address } : null);

    const askRedraft = async (instruction) => {
      if (local && !confirm('Redrafting replaces your edits. Continue?')) return;
      try { await hub('/inbox/draft/' + id, { method: 'POST', body: JSON.stringify({ instruction }) }); local = null; editing = false; j.msg.status = 'drafting'; render(); poll(); }
      catch (x) { toast(x.message, true); }
    };
    const custom = () => sheet(`<h3>Tell Claude what to change</h3><p>For example: "Say we will reverse the loss" or "Ask which email they signed up with".</p><textarea id="ins" maxlength="2000" placeholder="Your instruction"></textarea><div class="btns"><button class="btn primary" type="button" id="go">Redraft</button><button class="btn" type="button" data-close>Cancel</button></div>`,
      (s, close) => { const t = s.querySelector('#ins'); setTimeout(() => t.focus(), 250); s.querySelector('#go').onclick = () => { const v = t.value.trim(); if (!v) return t.focus(); close(); askRedraft(v); }; });

    function render() {
      if (!live(g)) return;
      const m = j.msg, d = draftOf(m);
      if (m.status === 'drafting') {
        main.innerHTML = `<div class="working"><div class="spin"></div><div><b>Writing a draft…</b><br>Checking their account and reading the email. This usually takes 20 to 60 seconds.</div></div>`;
        setBar(''); return;
      }
      if (!d) {
        main.innerHTML = `${m.draftError ? `<div class="errbox">${esc(m.draftError)}</div>` : ''}<div class="empty">No draft yet for this email.</div>`;
        setBar('<button class="btn primary" type="button" id="write">Write a draft</button>');
        $('write').onclick = () => askRedraft(''); return;
      }
      const from = (m.alias || 'enquiries') + '@ipfxcapital.com';
      const note = m.draft?.needs_owner_decision || m.draft?.owner_note ? `<div class="ownernote" style="margin-bottom:12px"><b>${m.draft.needs_owner_decision ? 'Needs your decision' : 'Note'}</b>${esc(m.draft.owner_note || '')}</div>` : '';
      const sentInfo = m.sent?.length ? `<div class="errbox" style="background:rgba(52,211,153,.1);border-color:rgba(52,211,153,.35);color:#a7f3d0">Already replied ${esc(when(m.sent.at(-1).at))}. Sending again sends a second email.</div>` : '';
      main.innerHTML = editing ? `${note}<div class="edit">
          <label for="eTo">To</label><input id="eTo" type="email" autocapitalize="off" autocorrect="off" spellcheck="false" value="${esc(d.to)}">
          <label for="eSub">Subject</label><input id="eSub" value="${esc(d.subject)}">
          <label for="eBody">Message</label><textarea id="eBody">${esc(d.body)}</textarea></div>
          <p class="note">Leave a blank line between paragraphs. Lines starting with "- " become a list. The footer is added automatically.</p>`
        : `${sentInfo}${m.draftError ? `<div class="errbox">${esc(m.draftError)}</div>` : ''}${note}
          <div class="email"><div class="hd"><div>To: <b>${esc(d.to)}</b></div><div>From: IPFX Capital &lt;${esc(from)}&gt;</div><div>Subject: <b>${esc(d.subject)}</b></div></div>
          <div class="bd">${bodyHtml(d.body)}</div><div class="ft">${esc(j.footer || '')}</div></div>
          <p class="note">This is exactly what ${esc(d.to)} will receive.${local ? ' You edited this draft.' : m.draft ? ` Drafted ${esc(ago(m.draft.at))} ago in ${esc(m.draft.secs)}s.` : ''}</p>
          <div class="h2">Change the draft</div>
          <div class="quick">${QUICK.map(([l], i) => `<button type="button" data-q="${i}">${esc(l)}</button>`).join('')}<button type="button" data-q="custom">Your own…</button></div>`;
      if (editing) {
        const ta = $('eBody'); const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.max(320, ta.scrollHeight + 4) + 'px'; }; ta.addEventListener('input', grow); grow();
        setBar('<button class="btn primary" type="button" id="done">Done editing</button>');
        $('done').onclick = () => { local = { to: $('eTo').value.trim(), subject: $('eSub').value.trim(), body: $('eBody').value }; editing = false; render(); scrollTo(0, 0); };
      } else {
        main.querySelectorAll('[data-q]').forEach((b) => b.addEventListener('click', () => b.dataset.q === 'custom' ? custom() : askRedraft(QUICK[b.dataset.q][1])));
        setBar('<button class="btn small" type="button" id="edit">Edit</button><button class="btn green" type="button" id="send">Send reply</button>');
        $('edit').onclick = () => { local = { ...d }; editing = true; render(); };
        $('send').onclick = () => confirmSend(d, from, !!m.sent?.length);
      }
    }
    async function confirmSend(d, from, again) {
      if (!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(d.to || '')) return toast('Check the To address', true);
      const ok = await sheet(`<h3>Send this reply?</h3><p>To <b>${esc(d.to)}</b><br>From ${esc(from)}<br>“${esc(d.subject)}”</p><div class="btns"><button class="btn green" type="button" id="yes">Send now</button><button class="btn" type="button" data-close>Not yet</button></div>`,
        (s, close) => { s.querySelector('#yes').onclick = () => close(true); });
      if (!ok) return;
      const btn = $('send'); if (btn) { btn.disabled = true; btn.textContent = 'Sending…'; }
      try {
        await hub('/inbox/send/' + id, { method: 'POST', body: JSON.stringify({ ...d, again }), timeout: 30000 });
        cache.open = cache.done = null; msgCache.delete(id);
        toast('Sent to ' + d.to); location.hash = 'inbox';
      } catch (x) {
        toast(x.code === 'already_sent' ? 'This email was already answered' : x.message, true);
        if (btn) { btn.disabled = false; btn.textContent = 'Send reply'; }
      }
    }
    function poll() {
      clearInterval(timer);
      timer = setInterval(async () => {
        try { const k = await hub('/inbox/msg/' + encodeURIComponent(id)); j = k; msgCache.set(id, k); if (k.msg.status !== 'drafting') { clearInterval(timer); render(); if (k.msg.draft && !k.msg.draftError) toast('Draft ready'); } }
        catch { /* keep waiting */ }
      }, 3000);
    }
    render();
    if (m0.status === 'drafting') poll();
    else if (!m0.draft && !m0.sent?.length && !m0.draftError) askRedraft('');
  }

  // ---------- Today ----------
  async function Today(_, g) {
    header({ title: 'Today', right: refreshBtn });
    const load = async () => {
      const [o, fb, ib, bt] = await Promise.all([
        edge('admin-console', { action: 'overview' }),
        edge('admin-console', { action: 'feedback_list', status: 'new', page_size: 20 }).catch(() => null),
        hub('/inbox/list?box=open').catch(() => null),
        hub('/backtests/list?box=open').catch(() => null),
      ]);
      if (!live(g)) return;
      if (o.is_admin === false) { main.innerHTML = '<div class="errbox">This account does not have team access.</div>'; return; }
      const f = o.firm || {}, traders = o.traders || [], payouts = o.payouts || [];
      const inProfit = traders.filter((t) => Number(t.realized_pnl) > 0).length;
      const noGo = traders.filter((t) => t.detector?.state === 'RISK_NO_GO').length;
      const requested = payouts.filter((p) => p.status === 'requested').length;
      const newFb = fb?.counts?.new ?? 0, halted = !!o.platform?.trading_halted;
      const waiting = ib?.counts?.open || 0; if (ib) badge(waiting);
      const att = [];
      if (halted) att.push(['Trading is paused for everyone', o.platform.halted_reason || 'Platform halt is on', '/admin.html', 'bad', 'pause', 'red']);
      if (waiting) att.push([`${waiting} email${waiting === 1 ? '' : 's'} to answer`, 'Drafts are ready in the Inbox', '#inbox', '', 'mail', 'blue']);
      const tests = bt ? testBadge(bt.items) : 0;
      if (tests) att.push([`${tests} backtest${tests === 1 ? '' : 's'} to check`, 'Reports waiting for your approval', '#backtests', '', 'test', 'blue']);
      if (requested) att.push([`${requested} payout request${requested === 1 ? '' : 's'} waiting`, 'Approve or void each request', '/admin.html', '', 'money', 'green']);
      if (noGo) att.push([`${noGo} trader${noGo === 1 ? '' : 's'} flagged risk no-go`, 'Review before any book change', '/admin.html', '', 'warn', 'red']);
      if (newFb) att.push([`${newFb} new feedback message${newFb === 1 ? '' : 's'}`, 'From the website', '/team-feedback.html', '', 'chat', 'violet']);
      const hr = Number(ukFmt({ hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
      const greet = hr < 5 ? 'Late night' : hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
      main.innerHTML = `<div class="hero-card"><div class="hc-k">${greet}</div><div class="hc-v">${att.length ? `${att.length} thing${att.length === 1 ? '' : 's'} need${att.length === 1 ? 's' : ''} you` : 'All clear'}</div>
          <div class="hc-s"><span class="pulse ${halted ? 'off' : ''}"></span>Trading ${halted ? 'paused' : 'running'} · ${num(f.active ?? 0)} active traders${ib ? ` · ${num(waiting)} email${waiting === 1 ? '' : 's'} waiting` : ''}</div></div>
        <div class="grid">
          <div class="stat c-blue"><div class="k">Traders</div><div class="v">${num(f.accounts_total ?? traders.length)}</div><div class="s">${num(f.active ?? 0)} active · ${num(inProfit)} in profit</div></div>
          <div class="stat ${Number(f.net_trader_pnl) < 0 ? 'c-red' : 'c-green'}"><div class="k">Net trader P&amp;L</div><div class="v ${Number(f.net_trader_pnl) < 0 ? 'bad' : 'good'}">${usd(f.net_trader_pnl || 0)}</div><div class="s">${Number(f.net_trader_pnl) < 0 ? 'Traders behind the firm' : 'Traders ahead of the firm'}</div></div>
          <div class="stat c-amber"><div class="k">Owed to traders</div><div class="v">${usd(f.payout_liability || 0)}</div><div class="s">${usd(f.total_paid || 0)} paid to date</div></div>
          <div class="stat c-violet"><div class="k">Emails to answer</div><div class="v">${ib ? num(waiting) : '—'}</div><div class="s">${ib ? 'in the Inbox' : 'Inbox not reachable'}</div></div>
        </div>
        <div class="h2">Needs you</div>
        <div class="list">${att.length ? att.map(([t, s, href, cls, icon, col]) => `<a class="row2 ico" href="${href}">${ic(icon, col)}<span class="grow"><span class="${cls}" style="font-weight:600">${esc(t)}</span><br><span class="note" style="margin:0">${esc(s)}</span></span></a>`).join('') : '<div class="row2"><span class="good" style="font-weight:600">Nothing needs you right now</span></div>'}</div>
        <div class="h2">Safety switches</div>
        <div class="list"><div class="row2 ico">${ic(halted ? 'pause' : 'check', halted ? 'red' : 'green')}<span class="grow">Trading</span><span class="pill ${halted ? 'red' : 'green'}">${halted ? 'Paused' : 'Running'}</span></div></div>
        <p class="note">Updated ${esc(ukFmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()))} UK time.</p>`;
    };
    $('refresh').onclick = () => load().catch((x) => toast(x.message, true));
    await load();
    timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 60000);
  }

  // ---------- Results: what each TikTok post brought in (hub /team/videos/impact, hub/video-impact.mjs) ----------
  async function Results(_, g) {
    header({ title: 'Results', right: refreshBtn });
    const sign = (v) => v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(Math.round(v * 10) / 10);
    const tone = (v) => v == null ? '' : v > 0.05 ? 'good' : v < -0.05 ? 'bad' : '';
    const when = (s) => ukFmt({ weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(s * 1000);
    const titles = (d) => d.videos.map((v) => esc(v.title || 'Video')).join(' + ');
    const metric = (label, m, col) => `<div class="m ${col}"><div class="k">${label}</div>${!m ? '<div class="v dim">—</div><div class="s">not counted yet</div>'
      : m.base == null ? `<div class="v">${num(m.after)}</div><div class="s">too new to compare</div>`
      : `<div class="v ${tone(m.lift)}">${sign(m.lift)}</div><div class="s">${num(m.after)} vs usual ${m.base}</div>`}</div>`;
    const load = async () => {
      const r = await hub('/team/videos/impact');
      if (!live(g)) return;
      if (!r.drops.length) {
        main.innerHTML = `<div class="hero"><div class="hero-k">No posts tracked yet</div><p>After you post a video on TikTok, open <b>Videos</b> (in More), tap <b>⋯</b> on it, then <b>Mark posted</b> and give the time.</p><p>From then on, every post shows here: how many people signed up, started a challenge and placed their first trade in the 24 hours after it, against a normal day. Your best posts light up.</p></div>
          <a class="btn primary block" href="/workspace/videos.html">Open Videos</a>`;
        return;
      }
      const best = r.drops.filter((d) => r.best.includes(d.start)).sort((a, b) => b.score - a.score);
      const q = (d) => d.quality.after.n ? `<div class="q">${num(d.quality.after.n)} new ${d.quality.after.n === 1 ? 'person' : 'people'} · <b>${d.quality.after.tradedPct}%</b> traded${d.quality.base.n ? ` <span>(usual ${d.quality.base.tradedPct}%)</span>` : ''} · <b>${d.quality.after.returnedPct}%</b> came back${d.quality.base.n ? ` <span>(usual ${d.quality.base.returnedPct}%)</span>` : ''}</div>` : '';
      const post = (d, star) => `<div class="post${star ? ' star' : ''}">
          <div class="ph"><span class="pt">${esc(when(d.start))}</span>${d.counting ? `<span class="chip blue">live · ${d.hours} h</span>` : d.spike ? '<span class="chip green">spike</span>' : ''}${star ? '<span class="chip gold">★ top</span>' : ''}</div>
          <div class="pv">${titles(d)}</div>${d.videos.length > 1 ? `<div class="s">${d.videos.length} videos posted together share these numbers</div>` : ''}
          <div class="mg">${metric('Sign-ups', d.signups, 'blue')}${metric('First trades', d.firstTrades, 'green')}${metric('TikTok visits', d.fromTikTok, 'pink')}${metric('Challenges', d.challenges, 'amber')}</div>${q(d)}</div>`;
      main.innerHTML = (best.length ? `<div class="h2" style="margin-top:6px">Best posts</div>${best.map((d, i) => `<div class="best"><div class="bk">${i === 0 ? '★ Best post so far' : '★ Also worked'}</div><div class="bt">${titles(d)}</div>
            <div class="bn"><span class="${tone(d.signups.lift)}">${sign(d.signups.lift)}</span><small>sign-ups</small></div>
            <div class="bs">${num(d.signups.after)} vs usual ${d.signups.base} · <span class="${tone(d.firstTrades.lift)}">${sign(d.firstTrades.lift)} first trades</span>${d.fromTikTok?.lift != null ? ` · <span class="${tone(d.fromTikTok.lift)}">${sign(d.fromTikTok.lift)} TikTok visits</span>` : ''}</div>
            <div class="bs dim">${esc(when(d.start))}${d.spike ? ' · a clear spike' : ''}</div></div>`).join('')}`
          : `<div class="hero"><div class="hero-k">No clear winner yet</div><p>No post has clearly beaten a normal day so far${r.drops.some((d) => !d.enoughBase) ? '. Some are too new to compare' : ''}.</p></div>`)
        + `<div class="h2">Every post</div>${r.drops.map((d) => post(d, r.best.includes(d.start))).join('')}
        <p class="note">Each post is compared over the next 24 hours with the same hours on up to 7 earlier days without a post. Green is more than usual. "First trades" counts anyone placing their first challenge trade. "Came back" means trading on 2+ days in the first week. Videos posted within 2 hours of each other share one result. Post about 2 hours apart to tell them apart. TikTok views are not available here; website visits are counted without cookies from 19 Dec.</p>`;
    };
    $('refresh').onclick = () => load().then(() => toast('Updated')).catch((x) => toast(x.message, true));
    await load();
    timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 300000);
  }

  // ---------- Stages ----------
  async function Stages(_, g) {
    header({ title: 'Stages', right: refreshBtn });
    let list = 'passed';
    const progName = (p, v) => p === 'traditional' ? 'Traditional' : 'Infinity' + (v ? ' ' + String(v).replace('infinity_', '') : '');
    const stageName = (s) => s === 'funded' ? 'Funded' : s ? 'Stage ' + s : '—';
    const pct = (v) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + Number(v).toFixed(1) + '%';
    let d = null;
    const render = () => {
      if (!live(g) || !d) return;
      const st = d.stages || [], sum = (k) => st.reduce((a, r) => a + (Number(r[k]) || 0), 0), n = d.now || {}, w = d.waiting || {};
      const people = (d[list] || []).slice(0, 40);
      main.innerHTML = `<div class="h2" style="margin-top:6px">${esc(new Date(d.month + '-01T00:00:00Z').toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }))}</div>
        <div class="grid">
          <div class="stat c-blue"><div class="k">Joined</div><div class="v">${num(d.joined.length)}</div><div class="s">new sign-ups</div></div>
          <div class="stat c-cyan"><div class="k">Active now</div><div class="v">${num(sum('active'))}</div><div class="s">${num(sum('noTrades'))} not traded yet</div></div>
          <div class="stat c-green"><div class="k">Passed</div><div class="v good">${num(d.passed.length)}</div><div class="s">a stage passed</div></div>
          <div class="stat c-red"><div class="k">Failed</div><div class="v bad">${num(d.failed.length)}</div><div class="s">loss limits hit</div></div>
        </div>
        <div class="h2">Right now</div>
        <div class="list">
          <div class="row2"><span>Sign-ups today (UTC)</span><span class="r">${num(n.today)}</span></div>
          <div class="row2"><span>Sign-ups last 7 days</span><span class="r">${num(n.last7d)}</span></div>
          <div class="row2"><span>Traders today</span><span class="r">${num(n.tradersToday)} · ${num(n.tradesToday)} trades</span></div>
          <div class="row2"><span>Traders last 7 days</span><span class="r">${num(n.tradersLast7d)}</span></div>
          <div class="row2"><span>Waiting for you</span><span class="r ${(w.idPendingPassed || w.payoutsPending) ? 'bad' : ''}">${num(w.idPendingPassed)} ID · ${num(w.payoutsPending)} payouts</span></div>
        </div>
        <div class="h2">Each stage</div>
        <div class="list">${st.map((r) => { const done = (r.passedAll || 0) + (r.failedAll || 0); return `<div class="row2"><span><b>${esc(progName(r.prog, r.version))} · ${esc(stageName(r.stage))}</b><br><span class="note" style="margin:0">${num(r.active)} active · ${num(r.passed)} passed · ${num(r.failed)} failed</span></span><span class="r">${done ? (100 * r.passedAll / done).toFixed(1) + '% pass' : '—'}<br><span class="${Number(r.medianRet) >= 0 ? 'good' : 'bad'}">${pct(r.medianRet)} median</span></span></div>`; }).join('') || '<div class="row2"><span>No accounts</span></div>'}</div>
        <div class="h2">People this month</div>
        <div class="seg" role="tablist">${['passed', 'failed', 'joined'].map((k) => `<button type="button" role="tab" data-list="${k}" aria-selected="${k === list}">${k[0].toUpperCase() + k.slice(1)} (${num(d[k].length)})</button>`).join('')}</div>
        <div class="list">${people.length ? people.map((r) => `<div class="row2"><span><b>${esc(r.name || r.email)}</b><br><span class="note" style="margin:0">${esc(r.email)}</span></span><span class="r">${list === 'joined' ? esc(ago(r.at)) : `${esc(stageName(r.stage))}<br>${esc(ago(r.at))}`}</span></div>`).join('') : '<div class="row2"><span class="note" style="margin:0">Nobody yet this month.</span></div>'}</div>
        ${(d[list] || []).length > 40 ? `<p class="note">Showing 40 of ${num(d[list].length)}. The full list is on the Stages page in More.</p>` : ''}`;
      main.querySelectorAll('[data-list]').forEach((b) => b.addEventListener('click', () => { list = b.dataset.list; render(); }));
    };
    const load = async () => { d = await hub('/team/stages', {}); render(); };
    $('refresh').onclick = () => load().then(() => toast('Updated')).catch((x) => toast(x.message, true));
    await load();
    timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 120000);
  }

  // ---------- More ----------
  async function More() {
    header({ title: 'More' });
    const pages = [['Traders', '/workspace/traders.html', 'people', 'blue'], ['Queues (ID checks, payouts)', '/workspace/queues.html', 'queue', 'amber'], ['Stages (full tables)', '/workspace/stages.html', 'stages', 'green'],
      ['Videos', '/workspace/videos.html', 'play', 'pink'], ['Books', '/workspace/books.html', 'book', 'indigo'], ['Treasury', '/workspace/treasury.html', 'money', 'teal'], ['Costs', '/workspace/costs.html', 'receipt', 'red'],
      ['Flip test', '/workspace/flip.html', 'flip', 'violet'], ['Settings', '/workspace/settings.html', 'gear', 'grey'], ['Admin', '/admin.html', 'shield', 'slate']];
    main.innerHTML = `<div class="h2" style="margin-top:6px">Notifications</div><div class="list" id="notif"><div class="row2"><span>Checking…</span></div></div>
      <div class="h2">Full workspace</div>
      <div class="list">${pages.map(([l, h, i, c]) => `<a class="row2 ico" href="${h}">${ic(i, c)}<span class="grow">${esc(l)}</span></a>`).join('')}</div>
      <p class="note">These open the full desktop pages. Tap the blue IPFX Team button at the bottom to come back.</p>
      <div class="h2">Inbox server</div><div class="list" id="health"><div class="row2"><span>Checking…</span></div></div>
      <div class="h2">Account</div><div class="list"><div class="row2 ico">${ic('user', 'blue')}<span class="grow" id="who">${esc(session?.user?.email || '')}</span></div><button class="row2 cell ico" type="button" id="signout" style="color:var(--red)">${ic('out', 'red')}<span class="grow">Sign out</span></button></div>
      ${!standalone ? '<div class="h2">Install</div><div class="install">In Safari tap <b>•••</b> (bottom right), then <b>Share</b>, then <b>Add to Home Screen</b> (under <b>View More</b> if needed), then <b>Add</b>. On older iPhones tap the Share button <span aria-hidden="true">⬆︎</span> first. IPFX Team then opens full screen with its own icon.</div>' : ''}`;
    $('signout').onclick = async () => { if (!confirm('Sign out of IPFX Team?')) return; await sb.auth.signOut(); location.replace('/'); };
    Notifications().catch((e) => { const b = $('notif'); if (b) b.innerHTML = `<div class="row2"><span class="bad">${esc(e.message || 'Notifications could not be set up')}</span></div>`; });
    hub('/inbox/health').then((h) => {
      $('health').innerHTML = `<div class="row2 ico">${ic('inbox', 'blue')}<span class="grow">Receiving email</span><span class="pill green">On</span></div>
        <div class="row2 ico">${ic('chat', 'violet')}<span class="grow">Claude drafts</span><span class="pill ${h.claude ? 'green' : 'red'}">${h.claude ? 'On' : 'Key not added'}</span></div>
        <div class="row2 ico">${ic('mail', 'teal')}<span class="grow">Sending (Amazon SES)</span><span class="pill ${h.ses ? 'green' : 'red'}">${h.ses ? 'On' : 'Off'}</span></div>
        <div class="row2 ico">${ic('server', 'grey')}<span class="grow">Emails stored</span><span class="r">${num(h.total)}</span></div>
        <button class="row2 cell" type="button" id="keyBtn"><span style="color:#5b8cff;font-weight:650">${h.claude ? 'Replace Claude API key' : 'Add Claude API key'}</span></button>
        <div id="keyForm" hidden style="padding:12px 14px;display:flex;flex-direction:column;gap:8px">
          <label class="note" for="keyIn" style="margin:0">Paste the key from console.anthropic.com (API Keys). It starts with sk-ant-. It is checked with Anthropic, saved on the server for the inbox and backtests only, and never shown again.</label>
          <input id="keyIn" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="sk-ant-…" style="font:inherit;font-size:16px;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(0,0,0,.35);color:inherit">
          <div style="display:flex;gap:8px;justify-content:flex-end"><button type="button" class="btn" id="keyCancel">Cancel</button><button type="button" class="btn primary" id="keySave">Save key</button></div>
          <div class="note" id="keyMsg" style="margin:0"></div>
        </div>`;
      $('keyBtn').onclick = () => { $('keyForm').hidden = false; $('keyBtn').hidden = true; $('keyIn').focus(); };
      $('keyCancel').onclick = () => { $('keyIn').value = ''; $('keyForm').hidden = true; $('keyBtn').hidden = false; };
      $('keySave').onclick = async () => {
        const key = $('keyIn').value.trim();
        if (!/^sk-ant-/.test(key)) { $('keyMsg').textContent = 'That does not look like a Claude API key (it starts with sk-ant-).'; return; }
        $('keySave').disabled = true; $('keyMsg').textContent = 'Checking the key with Anthropic…';
        try {
          const r = await hub('/inbox/claude-key', { method: 'POST', body: JSON.stringify({ key }) });
          $('keyIn').value = '';
          $('keyMsg').textContent = 'Saved. Claude drafts are on' + (r.drafting ? `; drafting ${r.drafting} waiting email${r.drafting === 1 ? '' : 's'} now.` : '.');
          setTimeout(() => More(), 2500);
        } catch (e) { $('keyMsg').textContent = e.message || 'Not saved'; }
        finally { $('keySave').disabled = false; }
      };
    }).catch(() => { $('health').innerHTML = '<div class="row2"><span class="bad">Inbox server not reachable</span></div>'; });
  }

  // ---------- phone notifications (Oracle hub /team/push/*, hub/webpush.mjs; shown by team-app/sw.js) ----------
  async function Notifications() {
    const box = $('notif'); if (!box) return;
    const row = (t, cls = '') => `<div class="row2"><span class="${cls}">${t}</span></div>`;
    const ios = /iPhone|iPad/.test(navigator.userAgent);
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      box.innerHTML = ios && !standalone ? row('First add IPFX Team to your Home Screen (in Safari: Share, then <b>Add to Home Screen</b>), then open it from there and come back here.')
        : row('This browser cannot show notifications. On iPhone you need iOS 16.4 or later and IPFX Team on your Home Screen.');
      return;
    }
    const reg = await navigator.serviceWorker.register('/team-app/sw.js', { scope: '/team-app/' });
    await navigator.serviceWorker.ready;
    const { publicKey } = await hub('/team/push/key');
    const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    let sub = await reg.pushManager.getSubscription();
    const label = ios ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'Computer';
    const draw = (msg = '') => {
      const perm = Notification.permission, on = !!sub && perm === 'granted';
      box.innerHTML = `<div class="row2 ico">${ic('bell', 'red')}<span class="grow">Notifications on this ${label === 'Computer' ? 'computer' : 'phone'}</span><span class="r ${on ? 'good' : perm === 'denied' ? 'bad' : ''}">${on ? 'On' : perm === 'denied' ? 'Blocked' : 'Off'}</span></div>`
        + (perm === 'denied' ? row(`Notifications are blocked for IPFX Team. Turn them on in ${ios ? 'Settings, Notifications, IPFX Team' : 'your browser or phone settings'}, then come back.`)
          : on ? `<button class="row2 cell ico" type="button" id="nTest">${ic('send', 'blue')}<span class="grow">Send a test notification</span></button><button class="row2 cell ico" type="button" id="nOff">${ic('bell', 'grey')}<span class="grow" style="color:var(--red)">Turn off on this ${label === 'Computer' ? 'computer' : 'phone'}</span></button>`
            : `<button class="row2 cell ico" type="button" id="nOn">${ic('bell', 'blue')}<span class="grow" style="color:#5b8cff;font-weight:650">Turn on notifications</span></button>`)
        + row('Passes, funded accounts, payouts, new and adapted videos, problems with the system, and the 07:00 summary. Tapping one opens the right page.', 'note')
        + (msg ? row(esc(msg), 'note') : '');
      if ($('nOn')) $('nOn').onclick = async () => {
        // the permission question has to come straight from the tap (iPhone), so nothing is awaited before it
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') return draw();
        try {
          sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
          await hub('/team/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON(), label }) });
          const t = await hub('/team/push/test', { method: 'POST', body: '{}' });
          draw(t.sent ? 'Done. A test notification is on its way.' : 'Turned on, but the test did not arrive at the push service. Tap Send a test notification.');
        } catch (e) { draw('Could not turn on: ' + (e.message || e)); }
      };
      if ($('nTest')) $('nTest').onclick = async () => {
        try { await hub('/team/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON(), label }) });
          const t = await hub('/team/push/test', { method: 'POST', body: '{}' });
          draw(t.sent ? 'Sent. It should appear in a few seconds.' : 'The push service did not accept it. Turn notifications off and on again.');
        } catch (e) { draw('Not sent: ' + (e.message || e)); }
      };
      if ($('nOff')) $('nOff').onclick = async () => {
        try { await hub('/team/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }); } catch { /* removed on this phone anyway */ }
        try { await sub.unsubscribe(); } catch { /* already gone */ }
        sub = null; draw('Turned off on this ' + (label === 'Computer' ? 'computer.' : 'phone.'));
      };
    };
    // keep the server's list in step with this phone (it may have been renewed by the system)
    if (sub && Notification.permission === 'granted') hub('/team/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON(), label }) }).catch(() => {});
    draw();
  }

  // ---------- local layout check only (http://127.0.0.1 with ?demo): sample data, no network ----------
  if (/^(127\.0\.0\.1|localhost)$/.test(location.hostname) && /[?&]demo\b/.test(location.search)) {
    const t = (min) => new Date(Date.now() - min * 60000).toISOString();
    const body = 'Hi Mohammed,\n\nThank you for your message, and sorry for the delay in replying.\n\nThe Stage 1 target is $4,000 of counted profit, not $4,000 on your balance. Your position today:\n\n- Balance: $53,998.09\n- Counted profit: $319.14 of $4,000\n- Winning days: 1 of 5\n\nYour progress panel on the dashboard shows both live. When both are met, your account moves to Stage 2 automatically.\n\nBest regards,\nIPFX Capital';
    const msg = { id: '20261219-aaaaaaaaaaaa', receivedAt: t(42), alias: 'enquiries', from: { name: 'Mohammed Nabiulai', address: 'mohammed.example@gmail.com' }, replyTo: null, subject: 'My challenge issues — profit target reached but not moved to Stage 2', status: 'draft', automated: false,
      text: 'Hello IPFX team,\n\nI made the profit target you are asking for, the 4k, so why am I still in stage 1? Please check my account.\n\nThanks\nMohammed\n\nOn Fri, 12 Dec 2026 at 00:09, IPFX Capital <enquiries@ipfxcapital.com> wrote:\n> Hi Mohammed,\n> Thanks for your message.', attachments: [{ n: 0, filename: 'screenshot.png', type: 'image/png', size: 182000 }],
      draft: { category: 'account problem', summary: 'Thinks Stage 1 passed: balance +$3,998 but counted $319 of $4,000, 1 of 5 days', needs_owner_decision: false, owner_note: 'Balance is $53,998.09; counted profit $319.14 of $4,000; 1 of 5 winning days. Rule shown on the challenge page.', subject: 'Re: My challenge issues', body, at: t(41), secs: 23.4 },
      trader: { found: true, name: 'Mohammed Nabiulai', joined: t(60 * 24 * 20), id_check: 'pending', account: { type: 'infinity', stage: 1, status: 'active', start: 50000, balance: 53998.09, counted: 319.14, target: 4000, days: 1, min_days: 5, trades: 37 }, accounts: 2 }, sent: [] };
    const items = [
      { ...msg, summary: msg.draft.summary, category: 'account problem', needsOwner: false, attachments: 1 },
      { id: '20261219-bbbbbbbbbbbb', receivedAt: t(180), alias: 'enquiries', from: { name: 'Kenya Trader', address: 'k@example.com' }, subject: 'Payout after Stage 3?', status: 'draft', summary: 'Asks for a payout exception after failing Stage 2', category: 'payout', needsOwner: true, attachments: 0 },
      { id: '20261219-cccccccccccc', receivedAt: t(400), alias: 'partners', from: { name: 'A Payments Ltd', address: 'sales@example.com' }, subject: 'Re: Your enquiry about card payments', status: 'drafting', summary: 'Payment provider replying to our enquiry', category: null, needsOwner: false, attachments: 0 },
      { id: '20261219-dddddddddddd', receivedAt: t(3000), alias: 'enquiries', from: { name: '', address: 'noreply@example.com' }, subject: 'Your weekly report', status: 'new', automated: true, summary: 'Automatic newsletter', attachments: 0 },
    ];
    const png = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"><rect width="200" height="400" fill="#1f2937"/><text x="20" y="200" fill="#9ca3af" font-size="16">screenshot</text></svg>');
    const tests = [
      { id: 'a', status: 'ready', strategy: 'EMA Crossover H1', name: 'Sample Trader', email: 'trader@example.com', submittedAt: Date.now() - 3600e3, autoSendAt: Date.now() + 23 * 3600e3, verdict: 'Weak: could be luck' },
      { id: 'b', status: 'ready', strategy: 'London breakout', name: 'Another Trader', email: 'other@example.com', submittedAt: Date.now() - 40 * 864e5, autoSendAt: null, holdReason: 'Asked before this service started: check it is still wanted', verdict: 'No edge after costs' },
    ];
    session = { user: { email: 'owner@example.com' } };
    auth = async () => 'demo';
    hub = async (path, o = {}) => {
      await new Promise((r) => setTimeout(r, 150));
      if (o.blob) return fetch(png).then((r) => r.blob());
      if (path.startsWith('/backtests/list')) return { ok: true, claude: true, items: /done/.test(path) ? [] : tests };
      if (path.startsWith('/backtests/job/')) return { ok: true, job: { ...tests[0], kind: 'report', request: { instruments: 'GBPJPY, EURUSD', timeframe: 'H1', format: 'plain_english', description: 'Buy when EMA 20 crosses above EMA 50. Stop 2 ATR, target 2R.' }, summary: 'EMA 20/50 crossover on H1, both directions.', assumptions: ['ATR length 14.'], omitted: [], note: 'Sample analyst note.', html: '<body style="background:#0a0a0c;color:#fff;font:14px sans-serif;padding:20px">Sample report email</body>' } };
      if (path.startsWith('/backtests/')) return { ok: true };
      if (path.startsWith('/inbox/list')) return { ok: true, items: /done/.test(path) ? [] : items, counts: { open: 3, waiting: 2 }, claude: true };
      if (path.startsWith('/inbox/msg/')) return { ok: true, msg, thread: [{ id: 'x', receivedAt: t(9000), subject: 'My challenge issues', text: 'Why is my target not reached?', sent: [{ at: t(8900), body: '...' }] }], footer: 'IPFX Capital - ipfxcapital.com - Simulated environment: all trading is on virtual capital.' };
      if (path.startsWith('/inbox/send')) return { ok: true };
      if (path.startsWith('/inbox/draft')) { msg.status = 'draft'; return { ok: true }; }
      if (path.startsWith('/team/stages')) return { ok: true, month: new Date().toISOString().slice(0, 7), joined: Array(212).fill({ email: 'new@example.com', name: 'New Trader', at: t(90) }), passed: [{ email: 'thejoy@example.com', name: 'Hemant D', stage: 1, at: t(4000) }], failed: Array(41).fill({ email: 'f@example.com', name: 'Failed Trader', stage: 1, at: t(700) }),
        stages: [{ prog: 'infinity', version: 'infinity_v3', stage: 1, active: 1840, started: 300, passed: 1, failed: 41, passedAll: 3, failedAll: 160, medianRet: -1.42, noTrades: 920 }, { prog: 'infinity', version: 'infinity_v3', stage: 2, active: 2, started: 1, passed: 0, failed: 0, passedAll: 0, failedAll: 0, medianRet: 0.3, noTrades: 0 }],
        now: { today: 31, last7d: 233, tradersToday: 118, tradesToday: 1460, tradersLast7d: 402 }, waiting: { idPendingPassed: 1, payoutsPending: 0 } };
      if (path.startsWith('/team/videos/impact')) return /[?&]empty\b/.test(location.search) ? { ok: true, drops: [], best: [], videos: [] } : {"ok":true,"drops":[{"start":1797623256,"hours":5,"counting":true,"cutByNext":false,"baseDays":7,"enoughBase":true,"videos":[{"id":"d","title":"Why most traders fail","postedAt":1797623256}],"signups":{"after":2,"base":3.6,"lift":-1.6,"x":0.6},"challenges":{"after":2,"base":2.4,"lift":-0.4,"x":0.8},"firstTrades":{"after":0,"base":2,"lift":-2,"x":0},"visits":{"after":120,"base":146.8,"lift":-26.8,"x":0.8},"fromTikTok":{"after":24,"base":25,"lift":-1,"x":1},"first6":{"signups":2,"base":3.6},"spike":false,"score":-5.6,"quality":{"after":{"n":2,"challengePct":100,"tradedPct":0,"returnedPct":0},"base":{"n":25,"challengePct":68,"tradedPct":60,"returnedPct":28}}},{"start":1797457656,"hours":24,"counting":false,"cutByNext":false,"baseDays":7,"enoughBase":true,"videos":[{"id":"c","title":"Gold in 30 seconds","postedAt":1797457656}],"signups":{"after":20,"base":15.6,"lift":4.4,"x":1.3},"challenges":{"after":10,"base":9.3,"lift":0.7,"x":1.1},"firstTrades":{"after":9,"base":7,"lift":2,"x":1.3},"visits":{"after":609,"base":609.3,"lift":-0.3,"x":1},"fromTikTok":{"after":106,"base":109.5,"lift":-3.5,"x":1},"first6":{"signups":7,"base":4},"spike":false,"score":8.4,"quality":{"after":{"n":20,"challengePct":50,"tradedPct":45,"returnedPct":25},"base":{"n":109,"challengePct":60,"tradedPct":46,"returnedPct":34}}},{"start":1797284856,"hours":24,"counting":false,"cutByNext":false,"baseDays":7,"enoughBase":true,"videos":[{"id":"a","title":"Know the rules","postedAt":1797284856},{"id":"b","title":"Stage 2 explained","postedAt":1797286656}],"signups":{"after":31,"base":15.7,"lift":15.3,"x":2},"challenges":{"after":24,"base":9,"lift":15,"x":2.7},"firstTrades":{"after":24,"base":7.3,"lift":16.7,"x":3.3},"visits":{"after":613,"base":609,"lift":4,"x":1},"fromTikTok":{"after":106,"base":110.4,"lift":-4.4,"x":1},"first6":{"signups":12,"base":3.4},"spike":true,"score":48.7,"quality":{"after":{"n":31,"challengePct":77,"tradedPct":74,"returnedPct":71},"base":{"n":110,"challengePct":57,"tradedPct":47,"returnedPct":32}}}],"best":[1797284856,1797457656],"videos":[{"id":"d","title":"Why most traders fail","postedAt":1797623256,"drop":1797623256,"shared":1,"best":false,"spike":false},{"id":"c","title":"Gold in 30 seconds","postedAt":1797457656,"drop":1797457656,"shared":1,"best":true,"spike":false},{"id":"b","title":"Stage 2 explained","postedAt":1797286656,"drop":1797284856,"shared":2,"best":true,"spike":true},{"id":"a","title":"Know the rules","postedAt":1797284856,"drop":1797284856,"shared":2,"best":true,"spike":true}],"generatedAt":1797641256};
      if (path.startsWith('/inbox/health')) return { ok: true, total: 4, claude: true, ses: true };
      if (path.startsWith('/team/push/key')) return { ok: true, publicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U', devices: 0 };
      return { ok: true };
    };
    edge = async () => ({ ok: true, firm: { accounts_total: 2492, active: 1842, net_trader_pnl: -183420.5, payout_liability: 0, total_paid: 0 }, traders: [], payouts: [], platform: { trading_halted: false }, counts: { new: 2 } });
  }

  document.addEventListener('visibilitychange', () => { if (!document.hidden && (location.hash || '#inbox').startsWith('#inbox')) route(); });
  auth().then(route).then(() => hub('/backtests/list?box=open')).then((j) => testBadge(j.items)).catch(() => {});
})();
