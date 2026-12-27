/* IPFX Team workspace shell: one sidebar, one sign-in, one way to call the owner functions.
   Pages call TeamOS.mount(...) then use TeamOS.admin / ladder / book / population.
   No broker requests happen in the browser; every action goes through the existing server functions. */
(() => {
  'use strict';
  const SB_URL = 'https://agulweemteoeagscmppy.supabase.co';
  const SB_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFndWx3ZWVtdGVvZWFnc2NtcHB5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjU4MzU0ODIsImV4cCI6MjA4MTQxMTQ4Mn0.I70jN5DCuCn8OtISqvTRzuzGFaYd2pV8vviEED6gFlQ';
  const sb = window.supabase.createClient(SB_URL, SB_ANON);

  // "Get the IPFX Team app": the workspace pages share the Team app's manifest, so Chrome / Edge / Android can install it
  // (it opens /team-app/). iPhone has no install button for websites, so the button shows the Add to Home Screen steps.
  let installPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; });
  window.addEventListener('appinstalled', () => { installPrompt = null; document.querySelectorAll('[data-get-app-wrap]').forEach((x) => x.remove()); });
  const standalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  if (!document.querySelector('link[rel="manifest"]')) {
    const m = document.createElement('link'); m.rel = 'manifest'; m.href = '/team-app/manifest.webmanifest'; document.head.appendChild(m);
    const t = document.createElement('link'); t.rel = 'apple-touch-icon'; t.href = '/team-app/icon-180.png'; document.head.appendChild(t);
  }
  {
    const st = document.createElement('style');
    st.textContent = `.os-get{display:flex;align-items:center;gap:8px;width:100%;margin-bottom:6px;padding:9px 10px;border-radius:10px;border:0;background:#2563eb;color:#fff;font:inherit;font-size:12.5px;font-weight:650;cursor:pointer;text-align:left}
.os-get:hover{background:#1d4fd8}
.os-get svg{width:16px;height:16px;flex:none}
.os-getbar{display:none}
@media (max-width:840px){.os-getbar{display:flex;align-items:center;gap:10px;margin:0 0 14px;padding:10px 12px;border-radius:12px;background:rgba(37,99,235,.16);border:.5px solid rgba(37,99,235,.45);font-size:13px}
.os-getbar span{flex:1}.os-getbar .os-get{width:auto;margin:0;padding:8px 12px}.os-getbar .x{background:none;border:0;color:inherit;font-size:18px;opacity:.7;cursor:pointer;padding:0 4px}}
.os-steps{margin:6px 0 0;padding-left:20px;line-height:1.6;font-size:14px}.os-steps b{white-space:nowrap}`;
    document.head.appendChild(st);
  }
  const ICON_GET = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M5 20h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  async function getApp() {
    if (standalone()) { toast('IPFX Team is already installed on this device'); return; }
    if (installPrompt) {
      const p = installPrompt; installPrompt = null;
      try { await p.prompt(); const c = await p.userChoice; toast(c?.outcome === 'accepted' ? 'Installing IPFX Team…' : 'Not installed'); } catch { toast('Could not open the install box', true); }
      return;
    }
    const ua = navigator.userAgent, ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const notSafari = ios && /CriOS|FxiOS|EdgiOS|GSA\//.test(ua), android = /Android/.test(ua);
    const onApp = location.pathname.startsWith('/team-app/');
    const steps = ios
      ? (notSafari ? '<p>On iPhone, apps can only be added from <b>Safari</b>. Open <b>ipfxcapital.com/team-app</b> in Safari, then follow the steps there.</p>'
        : `<ol class="os-steps">${onApp ? '' : '<li>Tap <b>Open the app page</b> below.</li>'}<li>In Safari tap <b>•••</b> (bottom right), then <b>Share</b>. On older iPhones tap the Share button (square with an arrow) instead.</li><li>Tap <b>Add to Home Screen</b> (under <b>View More</b> if you can't see it), then <b>Add</b>.</li><li>Open <b>IPFX Team</b> from your Home Screen and sign in.</li></ol>`)
      : android ? '<ol class="os-steps"><li>Tap <b>⋮</b> at the top right of Chrome.</li><li>Tap <b>Install app</b> (or <b>Add to Home screen</b>), then <b>Install</b>.</li><li>Open <b>IPFX Team</b> from your Home screen.</li></ol>'
        : '<ol class="os-steps"><li>In Chrome or Edge, click the <b>install icon</b> at the right of the address bar, or <b>⋮</b> → <b>Install IPFX Team</b> (in Chrome: <b>Cast, save and share</b> → <b>Install page as app</b>).</li><li>For your phone: open <b>ipfxcapital.com/team-app</b> there and tap <b>Get the IPFX Team app</b>.</li></ol>';
    const scrim = document.createElement('div'); scrim.className = 'os-scrim';
    scrim.innerHTML = `<div class="os-sheet" role="dialog" aria-modal="true" aria-labelledby="osGetT"><h2 id="osGetT">Get the IPFX Team app</h2>
      <p>IPFX Team opens full screen from its own icon, with your inbox, today's numbers, stages, videos and notifications.</p>${steps}
      <div class="os-actions" style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">${!onApp && !notSafari ? '<a class="btn" href="/team-app/" style="text-decoration:none">Open the app page</a>' : ''}<button type="button" class="btn" data-close>Close</button></div></div>`;
    scrim.addEventListener('click', (e) => { if (e.target === scrim || e.target.closest('[data-close]')) scrim.remove(); });
    document.body.appendChild(scrim);
  }
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-get-app]')) { e.preventDefault(); getApp(); }
    const x = e.target.closest('[data-get-close]'); if (x) { try { localStorage.setItem('ipfxGetAppHidden', '1'); } catch { /* private mode */ } x.closest('.os-getbar')?.remove(); }
  });

  // Destinations. "classic" = not yet rebuilt; opens the current page.
  const PAGES = [
    { id: 'overview', label: 'Overview', href: '/workspace/', icon: '<path d="M4 13h7V4H4zM13 20h7v-9h-7zM4 20h7v-4H4zM13 4v5h7V4z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' },
    { id: 'traders', label: 'Traders', href: '/workspace/traders.html', icon: '<circle cx="9" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.5 19c0-3 2.5-5 5.5-5s5.5 2 5.5 5M16 5.2a2.8 2.8 0 0 1 0 5.6M18 14.4c1.9.5 2.9 2.2 2.9 4.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' },
    { id: 'stages', label: 'Stages', href: '/workspace/stages.html', icon: '<path d="M4 19h4v-5H4zM10 19h4V9h-4zM16 19h4V4h-4z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' },
    { id: 'backtests', label: 'Backtests', href: '/workspace/backtests.html', icon: '<path d="M9 3h6M10 3v6L4.5 19a1.5 1.5 0 0 0 1.3 2h12.4a1.5 1.5 0 0 0 1.3-2L14 9V3M7.5 15h9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' },
    { id: 'videos', label: 'Videos', href: '/workspace/videos.html', icon: '<rect x="6" y="3" width="12" height="18" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10.5 9.5v5l4-2.5z" fill="currentColor"/>' },
    { id: 'books', label: 'Books', href: '/workspace/books.html', icon: '<rect x="4" y="5" width="7" height="14" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="13" y="5" width="7" height="14" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.6"/>' },
    { id: 'queues', label: 'Queues', href: '/workspace/queues.html', icon: '<path d="M4 7h16M4 12h16M4 17h10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' },
    { id: 'treasury', label: 'Treasury', href: '/workspace/treasury.html', icon: '<path d="M12 3l9 5.5H3zM5 9v8M9.5 9v8M14.5 9v8M19 9v8M3 20h18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>' },
    { id: 'costs', label: 'Costs & E8', href: '/workspace/costs.html', icon: '<path d="M4 18l5-5.5 3.5 2.5L20 7M15 7h5v5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' },
    { id: 'flip', label: 'Flip test', href: '/workspace/flip.html', icon: '<path d="M4 8h13l-3.5-3.5M20 16H7l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' },
    { id: 'settings', label: 'Settings', href: '/workspace/settings.html', icon: '<circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.2 5.2l2.1 2.1M16.7 16.7l2.1 2.1M5.2 18.8l2.1-2.1M16.7 7.3l2.1-2.1" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' },
  ];

  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const usd = (v) => (Number(v) < 0 ? '−$' : '$') + Math.abs(Number(v) || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const ukTime = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', dateStyle: 'short', timeStyle: 'short' }).format(t) : '—'; };

  async function token() {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) { location.replace('/team-login.html?next=' + encodeURIComponent(location.pathname)); throw new Error('Sign in to Team again.'); }
    return session.access_token;
  }
  async function post(fn, body, timeout = 25000) {
    const r = await fetch(SB_URL + '/functions/v1/' + fn, {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(timeout),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await token() },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => null);
    if (r.status === 401) { location.replace('/team-login.html?next=' + encodeURIComponent(location.pathname)); throw new Error('Session expired.'); }
    if (!r.ok || !j || j.ok === false) throw new Error((j && (j.error || j.reason)) || 'Request could not be confirmed. Refresh before retrying.');
    return j;
  }
  const admin = (action, body = {}) => post('admin-console', { action, ...body });
  const ladder = (action, body = {}, timeout) => post('ladder-admin', { action, ...body }, timeout);
  const brain = (action, body = {}, timeout) => post('brain-monitor', { action, ...body }, timeout);
  const e8 = (action, body = {}) => post('e8-monitor-admin', { action, ...body });
  const book = (action, body = {}, mode = 'b') => post('team-book-connect', { action, book: mode, ...body });
  async function population() {
    const r = await fetch(SB_URL + '/functions/v1/team-population', { headers: { Authorization: 'Bearer ' + await token() }, cache: 'no-store' });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.ok) throw new Error(j?.error || 'Trader list unavailable');
    return j;
  }

  function toast(text, bad = false) {
    const el = document.createElement('div');
    el.className = 'os-toast' + (bad ? ' bad' : ''); el.setAttribute('role', 'status'); el.textContent = text;
    document.body.appendChild(el); setTimeout(() => el.remove(), bad ? 4200 : 2200);
  }

  // A modal sheet. fields: [{id,label,type,value,min,max,step,options,hint}]. onSubmit(values) may throw to show an error.
  function sheet({ title, text = '', fields = [], confirm = 'Confirm', danger = false, info = false, onSubmit }) {
    return new Promise((resolve) => {
      const scrim = document.createElement('div'); scrim.className = 'os-scrim';
      scrim.innerHTML = `<form class="os-sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}"><h3>${esc(title)}</h3>${text ? `<p>${text}</p>` : ''}
        ${fields.map((f) => `<label class="field"><span>${esc(f.label)}</span>${f.options
          ? `<select class="input" name="${f.id}">${f.options.map((o) => `<option value="${esc(o.value)}"${String(o.value) === String(f.value) ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`
          : `<input class="input num" name="${f.id}" type="${f.type || 'text'}" value="${esc(f.value ?? '')}"${f.min != null ? ` min="${f.min}"` : ''}${f.max != null ? ` max="${f.max}"` : ''}${f.step != null ? ` step="${f.step}"` : ''}${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ''}${f.type === 'password' ? ' autocomplete="new-password"' : ' autocomplete="off"'}${f.optional ? '' : ' required'}>`}
          ${f.hint ? `<small class="muted">${esc(f.hint)}</small>` : ''}</label>`).join('')}
        <div class="err" aria-live="polite"></div>
        <div class="actions">${info ? '' : '<button type="button" class="btn" data-cancel>Cancel</button>'}<button type="submit" class="btn ${danger ? 'danger' : 'primary'}">${esc(confirm)}</button></div></form>`;
      const form = scrim.querySelector('form'), err = scrim.querySelector('.err');
      const close = (v) => { scrim.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
      const onKey = (e) => { if (e.key === 'Escape') close(null); };
      document.addEventListener('keydown', onKey);
      scrim.addEventListener('click', (e) => { if (e.target === scrim || e.target.closest('[data-cancel]')) close(null); });
      form.addEventListener('submit', async (e) => {
        e.preventDefault(); if (form.dataset.busy) return; form.dataset.busy = '1';
        const values = Object.fromEntries(new FormData(form).entries());
        const btns = [...form.querySelectorAll('button')]; btns.forEach((b) => b.disabled = true); err.textContent = '';
        try { const out = onSubmit ? await onSubmit(values) : values; close(out ?? values); }
        catch (x) { err.textContent = x.message || String(x); btns.forEach((b) => b.disabled = false); delete form.dataset.busy; }
      });
      document.body.appendChild(scrim);
      (form.querySelector('input,select') || form.querySelector('[type=submit]')).focus();
    });
  }

  function mount({ page, title }) {
    document.title = title + ' · IPFX Team';
    const side = document.getElementById('osSide');
    side.innerHTML = `<div class="os-brand"><div class="os-logo">IP</div><div><b>IPFX Team</b><small id="osWho">Signing in…</small></div></div>
      <div class="os-label">Workspace</div>
      ${PAGES.map((p) => `<a class="os-nav" href="${p.href}"${p.id === page ? ' aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true">${p.icon}</svg>${p.label}${p.classic ? '<span class="classic">current view</span>' : ''}<span class="badge" data-badge="${p.id}" hidden></span></a>`).join('')}
      <div class="os-foot">${standalone() ? '' : `<button type="button" class="os-get" data-get-app data-get-app-wrap>${ICON_GET}Get the IPFX Team app</button>`}<button type="button" id="osSignOut">Sign out</button></div>`;
    // phones hide the sidebar footer, so they get a small bar at the top of the page instead (can be closed)
    let hidden = false; try { hidden = localStorage.getItem('ipfxGetAppHidden') === '1'; } catch { /* private mode */ }
    const content = document.querySelector('.os-content');
    if (content && !standalone() && !hidden) content.insertAdjacentHTML('afterbegin', `<div class="os-getbar" data-get-app-wrap><span>Put <b>IPFX Team</b> on your Home Screen</span><button type="button" class="os-get" data-get-app>${ICON_GET}Get the app</button><button type="button" class="x" data-get-close aria-label="Hide">×</button></div>`);
    document.getElementById('osTitle').textContent = title;
    document.getElementById('osSignOut').addEventListener('click', async () => { await sb.auth.signOut(); location.replace('/team-login.html'); });
    sb.auth.getSession().then(({ data: { session } }) => {
      if (!session) { location.replace('/team-login.html?next=' + encodeURIComponent(location.pathname)); return; }
      document.getElementById('osWho').textContent = session.user?.email || 'Signed in';
    });
  }
  function badge(id, n) {
    const el = document.querySelector(`[data-badge="${id}"]`);
    if (el) { el.textContent = n; el.hidden = !(n > 0); }
  }
  function status(text) { const el = document.getElementById('osStatus'); if (el) el.textContent = text; }

  { const s = document.createElement('script'); s.src = '/team-app/back.js?v=3'; s.defer = true; document.head.appendChild(s); }

  window.TeamOS = { sb, admin, ladder, book, brain, e8, population, mount, badge, status, toast, sheet, esc, usd, ukTime };
})();
