/* Queues: everything waiting on a decision, in one inbox — applications, identity checks, payouts,
   feedback and trade flags. Same admin-console actions as the Operations page; identity documents and
   full personal details are still opened one at a time, owner + MFA, and every view is logged server-side. */
(() => {
  'use strict';
  const T = window.TeamOS, { esc, usd, ukTime } = T;
  const $ = (id) => document.getElementById(id);
  const TABS = [
    { id: 'applications', label: 'Applications' }, { id: 'kyc', label: 'Identity checks' }, { id: 'payouts', label: 'Payouts' },
    { id: 'feedback', label: 'Feedback' }, { id: 'flags', label: 'Trade flags' },
  ];
  const DOC = { id_front: 'ID front', id_back: 'ID back', proof_of_address: 'Proof of address', selfie: 'Selfie', passport: 'Passport' };
  const FB = { bug: 'Bug', complaint: 'Complaint', suggestion: 'Suggestion', question: 'Question', praise: 'Praise', other: 'Other' };
  const FLAG = { REQUIRED_STOP_MISSING: 'Stop-loss missing', ACCOUNT_STOP_RISK_LIMIT: 'Risk over the account limit', DRAWDOWN_SWING: 'Large drawdown swing', CAP_HUGGING: 'Trading right at the limit' };
  let tab = 'applications', appStatus = 'pending', appPage = 0, fbStatus = 'new', flagStatus = 'open';
  const counts = {}; let data = {}, overview = null, busy = false;

  const tabFromHash = () => { const h = location.hash.slice(1); if (TABS.some((t) => t.id === h)) tab = h; };
  const name = (row) => {
    const i = row.identity || {};
    return esc([i.legal_first_name, i.legal_last_name].filter(Boolean).join(' ') || row.full_name || row.email || 'Unknown');
  };
  const who = (i) => i ? `Age ${esc(i.age ?? '—')} · ${esc([i.city, i.country_code].filter(Boolean).join(', ') || '—')} · ${esc(i.phone_hint || 'no phone')}` : 'Profile incomplete';
  const docs = (list) => (list || []).map((d) => `<button class="btn sm" type="button" data-act="doc" data-id="${esc(d.id)}">${esc(DOC[d.doc_type] || d.doc_type)}</button>`).join('');
  const traderName = (userId) => { const t = (overview?.traders || []).find((x) => x.user_id === userId); return esc(t?.full_name || t?.email || String(userId).slice(0, 8)); };

  async function act(fn, ok) {
    if (busy) return; busy = true;
    try { await fn(); if (ok) T.toast(ok); await load(); }
    catch (e) { T.toast(e.message, true); }
    finally { busy = false; }
  }

  // ---- Approve all: only applications with BOTH ID photos (front and back) on file ----
  // Skipped on purpose: an identity check that was rejected, and applicants who say they are politically exposed (PEP),
  // who need a person to look at them. Everything else goes through the same application_decide action as the Approve button.
  const hasBothIds = (a) => { const t = new Set((a.documents || []).map((d) => d.doc_type)); return t.has('id_front') && t.has('id_back'); };
  const isPep = (a) => (a.application_details || {}).pep === true;
  const canBulkApprove = (a) => hasBothIds(a) && ['pending', 'verified'].includes((a.kyc || {}).status || '') && !isPep(a);
  async function approveRun(list, decide, progress) {
    const out = { approved: 0, failed: 0, firstError: null };
    for (let i = 0; i < list.length; i++) {
      if (progress) progress(i + 1, list.length);
      try { await decide(list[i]); out.approved++; } catch (e) { out.failed++; out.firstError = out.firstError || (e && e.message) || String(e); }
    }
    return out;
  }
  async function approveAll() {
    if (busy) return; busy = true;
    let all = [];
    try {
      T.status('Checking every pending application…');
      let page = 0, more = true;
      while (more && page < 40) { const r = await T.admin('application_queue', { status: 'pending', page }); all = all.concat(r.applications || []); more = !!r.has_more; page++; }
    } catch (e) { T.toast(e.message, true); return; } finally { busy = false; }
    const ok = all.filter(canBulkApprove);
    const noPhotos = all.filter((a) => !hasBothIds(a)).length;
    const pep = all.filter((a) => hasBothIds(a) && isPep(a)).length;
    const other = all.length - ok.length - noPhotos - pep;
    if (!ok.length) { T.toast('No pending application has both the front and back ID photo.', true); return; }
    const skipped = [noPhotos ? `${noPhotos} without both ID photos` : '', pep ? `${pep} flagged PEP (check these by hand)` : '', other ? `${other} with a rejected identity check` : ''].filter(Boolean);
    const done = await T.sheet({
      title: `Approve ${ok.length} application${ok.length === 1 ? '' : 's'}?`,
      text: `Every trader below gets their Infinity account and an approval email now. Only applications with <b>both the front and back ID photo</b> on file are included.${skipped.length ? ' Left for you to review: ' + skipped.join(', ') + '.' : ''}`,
      confirm: `Approve ${ok.length}`,
      onSubmit: async () => {
        busy = true;
        try {
          const res = await approveRun(ok, (a) => T.admin('application_decide', { application_id: a.id, status: 'approved' }), (i, n) => T.status(`Approving ${i} of ${n}…`));
          if (!res.approved) throw new Error(res.firstError || 'Nothing was approved');
          return res;
        } finally { busy = false; }
      },
    });
    if (done) { T.toast(`Approved ${done.approved}${done.failed ? `, ${done.failed} failed (${done.firstError})` : ''}.`, done.failed > 0); data.applications = null; load(); }
  }

  // ---- identity checks: reject (list and review screen share this) ----
  const rejectKyc = (userId) => T.sheet({
    title: 'Reject identity check?',
    text: 'The trader is emailed this reason so they can fix it. If they have an active challenge account it is stopped until you verify them. Open trades are not closed.',
    fields: [{ id: 'note', label: 'Reason shown to the trader', placeholder: 'e.g. The photo is blurry' }], confirm: 'Reject', danger: true,
    onSubmit: async (v) => { const note = String(v.note || '').trim(); if (!note) throw new Error('Write the reason the trader will see.'); return T.admin('set_kyc_status', { user_id: userId, status: 'rejected', note }); },
  });
  const rejectedText = (r) => 'Rejected — trader emailed. ' + (r?.accounts_stopped ? `${r.accounts_stopped} account${r.accounts_stopped === 1 ? '' : 's'} stopped.` : 'They had no active account to stop.');

  // ---- Review one by one: one trader's typed details and documents on screen, then Verify, Reject or Skip ----
  // Uses the same owner-only, logged and rate-limited actions as the list. Nothing is decided without a button press,
  // nothing is loaded ahead for traders who are not on screen, and Verify stays off until the details and ID are showing.
  const DOC_ORDER = ['id_front', 'id_back', 'passport', 'proof_of_address', 'selfie'];
  const docRank = (t) => { const i = DOC_ORDER.indexOf(t); return i < 0 ? DOC_ORDER.length : i; };
  const latestDocs = (list) => { const m = new Map(); for (const d of list || []) if (!m.has(d.doc_type)) m.set(d.doc_type, d); return [...m.values()].sort((x, y) => docRank(x.doc_type) - docRank(y.doc_type)); };
  const docKind = (url) => { const p = String(url).split('?')[0].toLowerCase(); return /\.(jpe?g|png|webp|gif)$/.test(p) ? 'image' : p.endsWith('.pdf') ? 'pdf' : 'file'; };
  const ageFrom = (dob, now = new Date()) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dob || '')); if (!m) return null; let a = now.getUTCFullYear() - +m[1]; if (now.getUTCMonth() + 1 < +m[2] || (now.getUTCMonth() + 1 === +m[2] && now.getUTCDate() < +m[3])) a--; return a; };
  const isIdDoc = (d) => d.type === 'id_front' || d.type === 'passport';
  const canVerify = (cur) => !!cur && !!cur.details && !cur.docs.some((d) => d.state === 'loading') && cur.docs.some((d) => isIdDoc(d) && d.state === 'shown');
  const whyNot = (cur) => !cur ? '' : cur.detailsError ? 'Verify is off because the typed details could not be shown.' : !cur.docs.some(isIdDoc) ? 'Verify is off: there is no photo of the front of an ID.' : !cur.details || cur.docs.some((d) => d.state === 'loading') ? 'Loading… Verify turns on once the details and ID are on screen.' : canVerify(cur) ? '' : 'Verify is off until the front of the ID is on screen (open the file if it cannot be shown here).';
  let rv = null;

  const rvStyles = () => {
    if ($('kycRvCss')) return;
    const c = document.createElement('style'); c.id = 'kycRvCss';
    c.textContent = '.kyc-rv{position:fixed;inset:0;z-index:35;background:var(--pane);color:var(--ink);display:flex;flex-direction:column}'
      + '.kyc-rv header,.kyc-rv footer{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:14px 22px;border-bottom:.5px solid var(--hair)}'
      + '.kyc-rv footer{border-bottom:0;border-top:.5px solid var(--hair);justify-content:flex-end}.kyc-rv footer .why{margin-right:auto;font-size:12.5px;color:var(--ink2)}'
      + '.kyc-rv .rv-body{flex:1;overflow:auto;padding:18px 22px}.kyc-rv .rv-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin:12px 0 18px}'
      + '.kyc-rv .rv-facts div{border:.5px solid var(--hair);border-radius:10px;padding:10px 12px;overflow-wrap:anywhere}.kyc-rv .rv-facts small{display:block;color:var(--ink2);margin-bottom:3px}'
      + '.kyc-rv .rv-docs{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;align-items:start}'
      + '.kyc-rv figure{margin:0;border:.5px solid var(--hair);border-radius:12px;padding:10px}.kyc-rv figure.big{grid-column:1/-1}'
      + '.kyc-rv figcaption{font-weight:600;font-size:12.5px;margin-bottom:8px;display:flex;justify-content:space-between;gap:8px}'
      + '.kyc-rv img{display:block;width:100%;height:340px;object-fit:contain;cursor:zoom-in}.kyc-rv figure.big img{height:auto;max-height:none;cursor:zoom-out}'
      + '.kyc-rv iframe{width:100%;height:420px;border:0;background:#fff}.kyc-rv .rv-note{padding:40px 8px;text-align:center;color:var(--ink2)}';
    document.head.appendChild(c);
  };

  function rvOpen() {
    if (rv || !data.kyc?.length) return;
    rvStyles();
    const el = document.createElement('div'); el.className = 'kyc-rv'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Review identity checks');
    el.addEventListener('click', rvClick); document.body.appendChild(el); document.body.style.overflow = 'hidden'; document.addEventListener('keydown', rvKey);
    rv = { el, list: data.kyc.slice(), i: 0, seq: 0, verified: 0, rejected: 0, busy: false, cur: null };
    rvShow();
  }
  function rvClose() { if (!rv) return; rv.el.remove(); document.body.style.overflow = ''; document.removeEventListener('keydown', rvKey); rv = null; load(); }
  function rvKey(e) { if (e.key === 'Escape' && !document.querySelector('.os-scrim')) rvClose(); }

  function rvButtons() {
    if (!rv) return; const f = rv.el.querySelector('footer'); if (!f || !rv.cur) return;
    f.querySelector('.why').textContent = whyNot(rv.cur);
    f.querySelector('[data-rv="prev"]').disabled = rv.busy || rv.i === 0;
    f.querySelector('[data-rv="skip"]').disabled = rv.busy;
    f.querySelector('[data-rv="reject"]').disabled = rv.busy;
    f.querySelector('[data-rv="verify"]').disabled = rv.busy || !canVerify(rv.cur);
  }
  function rvDetails() {
    const box = rv.el.querySelector('.rv-facts'), cur = rv.cur, f = cur.details;
    if (cur.detailsError) { box.innerHTML = `<div class="bad">${esc(cur.detailsError)}</div>`; return; }
    if (!f) { box.innerHTML = '<div>Loading details…</div>'; return; }
    const age = ageFrom(f.date_of_birth);
    const fact = (label, value, bad) => `<div><small>${esc(label)}</small><b${bad ? ' class="bad"' : ''}>${esc(value || '—')}</b></div>`;
    box.innerHTML = fact('Full legal name', [f.legal_first_name, f.legal_middle_names, f.legal_last_name].filter(Boolean).join(' '))
      + fact('Date of birth', f.date_of_birth ? `${f.date_of_birth}${age == null ? '' : ' · age ' + age}` : '', age != null && age < 18)
      + fact('Address', [f.address_line_1, f.address_line_2, f.city, f.region, f.postal_code, f.country_code].filter(Boolean).join(', '))
      + fact('Nationality', f.nationality_code) + fact('Phone', f.phone_e164);
  }
  function rvFill(cur, d) {
    if (!rv || rv.cur !== cur) return;
    const fig = rv.el.querySelector(`figure[data-doc="${d.id}"]`); if (!fig) return;
    const body = fig.querySelector('.rv-slot');
    const openBtn = `<button class="btn sm" type="button" data-rv="open" data-id="${esc(d.id)}">Open in new tab</button>`;
    if (d.state === 'error') body.innerHTML = `<div class="rv-note">${esc(d.error || 'Could not load this document.')}<br><br><button class="btn sm" type="button" data-rv="retry" data-id="${esc(d.id)}">Try again</button></div>`;
    else if (d.state === 'waiting') body.innerHTML = '<div class="rv-note">Not loaded.</div>';
    else if (!d.url) body.innerHTML = '<div class="rv-note">Loading…</div>';
    else if (d.kind === 'file') body.innerHTML = `<div class="rv-note">This file type cannot be shown here.<br><br>${openBtn}</div>`;
    else {
      const node = document.createElement(d.kind === 'pdf' ? 'iframe' : 'img');
      node.referrerPolicy = 'no-referrer'; if (d.kind === 'pdf') node.title = DOC[d.type] || d.type; else node.alt = DOC[d.type] || d.type;
      node.addEventListener('load', () => { d.state = 'shown'; rvButtons(); });
      node.addEventListener('error', () => { d.state = 'error'; d.error = 'The file did not load.'; rvFill(cur, d); rvButtons(); });
      node.src = d.url; body.replaceChildren(node);
      if (d.kind === 'pdf') body.insertAdjacentHTML('beforeend', openBtn);
    }
  }
  async function rvDoc(cur, d) {
    d.state = 'loading'; d.url = ''; d.error = ''; rvFill(cur, d); rvButtons();
    try {
      const r = await T.admin('kyc_document_url', { document_id: d.id });
      if (!rv || rv.cur !== cur) return;
      d.url = r.url; d.kind = docKind(r.url); if (d.kind === 'file') d.state = 'file';
    } catch (e) { if (!rv || rv.cur !== cur) return; d.state = 'error'; d.error = e.message; }
    rvFill(cur, d); rvButtons();
  }
  async function rvShow() {
    if (!rv) return;
    const k = rv.list[rv.i], tally = `${rv.verified} verified · ${rv.rejected} rejected this session`;
    if (!k) {
      rv.cur = null;
      rv.el.innerHTML = `<div class="rv-body"><div class="empty">${rv.list.length ? 'You have reached the end of the list. Skipped traders are still waiting.' : 'Nobody else is waiting.'}<br>${tally}<br><br><button class="btn primary" type="button" data-rv="close">Back to the queue</button></div></div>`;
      return;
    }
    const cur = rv.cur = { k, details: null, detailsError: '', docs: latestDocs(k.documents).map((d) => ({ id: d.id, type: d.doc_type, state: 'loading', url: '', kind: '', error: '' })) };
    rv.el.innerHTML = `<header><b>Trader ${rv.i + 1} of ${rv.list.length}</b><span class="muted">${tally}</span><span style="margin-left:auto"></span><button class="btn sm" type="button" data-rv="close">Close</button></header>
      <div class="rv-body"><h2 style="margin:0">${name(k)}</h2><div class="muted">${esc(k.email || '')} · submitted ${ukTime(k.submitted_at)}</div>
        ${k.already_trading ? '<div style="color:#f5b84a;font-weight:700;margin-top:4px">Already trading (approved automatically)</div>' : ''}
        <div class="rv-facts"></div>
        <div class="rv-docs">${cur.docs.map((d) => `<figure data-doc="${esc(d.id)}"><figcaption>${esc(DOC[d.type] || d.type)}</figcaption><div class="rv-slot"></div></figure>`).join('') || '<div class="rv-note">No documents were uploaded.</div>'}</div></div>
      <footer><span class="why"></span><button class="btn" type="button" data-rv="prev">Previous</button><button class="btn" type="button" data-rv="skip">Skip</button><button class="btn danger" type="button" data-rv="reject">Reject…</button><button class="btn primary" type="button" data-rv="verify">Verify and next</button></footer>`;
    rvDetails(); cur.docs.forEach((d) => rvFill(cur, d)); rvButtons();
    // Details first: if the viewing limit is reached, no document views are spent.
    let limited = false;
    try { const r = await T.admin('kyc_identity_reveal', { user_id: k.user_id }); if (!rv || rv.cur !== cur) return; cur.details = r.identity; }
    catch (e) { if (!rv || rv.cur !== cur) return; cur.detailsError = e.message; limited = /limit/i.test(e.message); }
    rvDetails();
    if (limited) { cur.docs.forEach((d) => { d.state = 'waiting'; rvFill(cur, d); }); rvButtons(); return; }
    await Promise.all(cur.docs.map((d) => rvDoc(cur, d)));
    rvButtons();
  }
  function rvDecided(userId) {
    data.kyc = (data.kyc || []).filter((x) => x.user_id !== userId); counts.kyc = data.kyc.length; render();
    if (!rv) return;
    rv.list = rv.list.filter((x) => x.user_id !== userId); rv.i = Math.min(rv.i, rv.list.length); rv.busy = false; rvShow();
  }
  async function rvClick(e) {
    if (e.target.tagName === 'IMG') { e.target.closest('figure').classList.toggle('big'); return; }
    const b = e.target.closest('[data-rv]'); if (!b || b.disabled || !rv) return;
    const act = b.dataset.rv, cur = rv.cur;
    if (act === 'close') return rvClose();
    if (act === 'open' || act === 'retry') {
      const d = cur?.docs.find((x) => x.id === b.dataset.id); if (!d) return;
      if (act === 'retry') return rvDoc(cur, d);
      // A file that cannot be shown here only counts as seen once it has really opened (not when the pop-up was blocked).
      if (await openDoc(d.id) && d.kind === 'file' && rv && rv.cur === cur) { d.state = 'shown'; rvButtons(); }
      return;
    }
    if (rv.busy) return;
    if (act === 'prev') { rv.i = Math.max(0, rv.i - 1); return rvShow(); }
    if (act === 'skip') { rv.i++; return rvShow(); }
    const userId = cur.k.user_id;
    if (act === 'verify') {
      if (!canVerify(cur)) return;
      rv.busy = true; rvButtons();
      try { await T.admin('set_kyc_status', { user_id: userId, status: 'verified', note: null }); }
      catch (x) { T.toast(x.message, true); if (rv) { rv.busy = false; rvButtons(); } return; }
      if (rv) rv.verified++; T.toast('Identity verified — trader emailed.'); return rvDecided(userId);
    }
    if (act === 'reject') {
      const done = await rejectKyc(userId); if (!done) return;
      if (rv) rv.rejected++; T.toast(rejectedText(done)); rvDecided(userId);
    }
  }

  // ---- renderers ----
  function applications() {
    const r = data.applications; if (!r) return '<div class="empty">Loading…</div>';
    const bulkN = (r.applications || []).filter(canBulkApprove).length;
    const seg = `<div class="row" style="margin-bottom:12px"><div class="seg">${['pending', 'approved', 'denied'].map((s) => `<button type="button" data-app-status="${s}" aria-pressed="${s === appStatus}">${s[0].toUpperCase() + s.slice(1)}</button>`).join('')}</div>
      <span class="muted" style="font-size:12.5px">${r.total == null ? '' : esc(r.total) + ' ' + esc(appStatus)}</span>
      <span style="margin-left:auto" class="row">${appStatus === 'pending' && (bulkN > 0 || r.has_more) ? `<button class="btn sm primary" type="button" data-act="appAll" title="Approve every pending application that has both the front and back ID photo">Approve all${bulkN > 0 && !r.has_more ? ' (' + bulkN + ')' : ''}</button>` : ''}<button class="btn sm" type="button" data-act="appPrev"${appPage ? '' : ' disabled'}>Previous</button><button class="btn sm" type="button" data-act="appNext"${r.has_more ? '' : ' disabled'}>Next</button></span></div>`;
    if (!r.applications.length) return seg + `<div class="group"><div class="empty">No ${esc(appStatus)} applications.</div></div>`;
    return seg + `<div class="group">${r.applications.map((a) => {
      const det = a.application_details || {}, kyc = a.kyc?.status || 'unverified';
      return `<div class="item" style="align-items:flex-start"><div class="body">
          <b>${name(a)}</b><span>${esc(a.email || '')}</span>
          <span>${esc(a.preset?.label || a.challenge_type)} · submitted ${ukTime(a.created_at)}</span>
          <span>${who(a.identity)}${det.purpose ? ' · ' + esc(String(det.purpose).replace(/_/g, ' ')) : ''}${det.pep === true ? ' · <b class="bad">PEP</b>' : ''}</span>
          <div class="row" style="margin-top:8px">${docs(a.documents)}<button class="btn sm link" type="button" data-act="reveal" data-user="${esc(a.user_id)}">Show full details</button></div>
          ${a.decision_note ? `<span style="margin-top:6px">Note: ${esc(a.decision_note)}</span>` : ''}
        </div>
        <div class="trail" style="flex-direction:column;align-items:flex-end;gap:8px">
          <span class="cap ${kyc === 'verified' ? 'green' : kyc === 'rejected' ? 'red' : 'orange'}">ID ${esc(kyc)}</span>
          ${appStatus === 'pending' ? `<div class="row"><button class="btn sm primary" type="button" data-act="appYes" data-id="${esc(a.id)}">Approve</button><button class="btn sm" type="button" data-act="appNo" data-id="${esc(a.id)}">Deny</button></div>` : `<span class="cap ${a.status === 'approved' ? 'green' : 'red'}">${esc(a.status)}</span>`}
        </div></div>`;
    }).join('')}</div>`;
  }

  function kyc() {
    const q = data.kyc; if (!q) return '<div class="empty">Loading…</div>';
    if (!q.length) return '<div class="group"><div class="empty">Nobody is waiting for an identity check.</div></div>';
    return `<div class="row" style="margin-bottom:12px"><span class="muted" style="font-size:12.5px">${q.length} waiting · ${q.filter((k) => k.already_trading).length} already trading</span><button class="btn sm primary" style="margin-left:auto" type="button" data-act="kycReview">Review one by one</button></div>
    <div class="group">${q.map((k) => `<div class="item" style="align-items:flex-start"><div class="body">
        <b>${name(k)}</b>${k.already_trading ? '<span style="color:#f5b84a;font-weight:700">Already trading (approved automatically). Check these first.</span>' : ''}<span>${esc(k.email || '')} · submitted ${ukTime(k.submitted_at)}</span><span>${who(k.identity)}</span>
        <div class="row" style="margin-top:8px">${docs(k.documents) || '<span class="muted">No documents</span>'}<button class="btn sm link" type="button" data-act="reveal" data-user="${esc(k.user_id)}">Show full details</button></div></div>
      <div class="trail"><button class="btn sm primary" type="button" data-act="kycYes" data-user="${esc(k.user_id)}">Verify</button><button class="btn sm" type="button" data-act="kycNo" data-user="${esc(k.user_id)}">Reject</button></div></div>`).join('')}</div>
      <p class="foot">Infinity applications are approved automatically, so traders marked "Already trading" have an account before anyone has seen their documents. Verify them, or Reject to stop the account. A payout always needs a verified identity. Each document link lasts 60 seconds and every view is logged. To protect personal data, full details can be shown for 60 traders an hour and 300 a day, and 450 documents a day.</p>`;
  }

  function payouts() {
    const rows = (overview?.payouts || []).filter((p) => p.status === 'requested' || p.status === 'approved');
    if (!overview) return '<div class="empty">Loading…</div>';
    if (!rows.length) return '<div class="group"><div class="empty">No payouts waiting. Requests appear here until they are paid or voided.</div></div>';
    return `<div class="group">${rows.map((p) => `<div class="item"><div class="body">
        <b>${traderName(p.user_id)} · <span class="num">${usd(p.trader_share)}</span></b>
        <span>${esc(String(p.programme_event || 'Payout').replace(/_/g, ' ').toLowerCase())} · requested ${ukTime(p.created_at)} · gross ${usd(p.gross_profit)}</span>
        ${p.note ? `<span>${esc(p.note)}</span>` : ''}</div>
      <div class="trail"><span class="cap ${p.status === 'approved' ? 'blue' : 'orange'}">${p.status === 'approved' ? 'Approved · to pay' : 'Requested'}</span>
        ${p.status === 'requested' ? `<button class="btn sm primary" type="button" data-act="payApprove" data-id="${esc(p.id)}">Approve</button>` : `<button class="btn sm primary" type="button" data-act="payPaid" data-id="${esc(p.id)}">Mark paid</button>`}
        <button class="btn sm" type="button" data-act="payVoid" data-id="${esc(p.id)}">Void</button></div></div>`).join('')}</div>
      <p class="foot">Approving never sends money. Pay manually, then mark it paid with the transfer reference.</p>`;
  }

  function feedback() {
    const r = data.feedback; if (!r) return '<div class="empty">Loading…</div>';
    const seg = `<div class="row" style="margin-bottom:12px"><div class="seg">${[['new', 'New'], ['in_progress', 'In progress'], ['resolved', 'Resolved'], ['dismissed', 'Dismissed']].map(([s, l]) => `<button type="button" data-fb-status="${s}" aria-pressed="${s === fbStatus}">${l}${r.counts?.[s] ? ' · ' + r.counts[s] : ''}</button>`).join('')}</div></div>`;
    if (!r.entries.length) return seg + '<div class="group"><div class="empty">Nothing here.</div></div>';
    return seg + `<div class="group">${r.entries.map((f) => `<div class="item" style="align-items:flex-start"><div class="body">
        <b>${esc(FB[f.category] || f.category)}</b><span style="color:var(--ink);white-space:pre-wrap">${esc(f.message)}</span>
        <span>${esc(f.name || '—')} · ${esc(f.email)} · ${esc(f.page || '—')} · ${ukTime(f.created_at)}</span>${f.admin_note ? `<span>Note: ${esc(f.admin_note)}</span>` : ''}</div>
      <div class="trail">${f.status !== 'in_progress' ? `<button class="btn sm" type="button" data-act="fb" data-st="in_progress" data-id="${esc(f.id)}">In progress</button>` : ''}${f.status !== 'resolved' ? `<button class="btn sm primary" type="button" data-act="fb" data-st="resolved" data-id="${esc(f.id)}">Resolve</button>` : ''}${f.status !== 'dismissed' ? `<button class="btn sm" type="button" data-act="fb" data-st="dismissed" data-id="${esc(f.id)}">Dismiss</button>` : ''}</div></div>`).join('')}</div>`;
  }

  function flags() {
    const r = data.flags; if (!r) return '<div class="empty">Loading…</div>';
    const seg = `<div class="row" style="margin-bottom:12px"><div class="seg">${[['open', 'Open'], ['reviewed', 'Reviewed'], ['dismissed', 'Dismissed']].map(([s, l]) => `<button type="button" data-flag-status="${s}" aria-pressed="${s === flagStatus}">${l}</button>`).join('')}</div></div>`;
    if (!r.flags.length) return seg + `<div class="group"><div class="empty">No ${esc(flagStatus)} trade flags.</div></div>`;
    return seg + `<div class="group">${r.flags.map((f) => {
      const ev = f.evidence || {}, detail = [ev.symbol, ev.volume != null ? ev.volume + ' lots' : null, ev.risk_usd != null ? usd(ev.risk_usd) + ' risk' : null].filter(Boolean).join(' · ');
      return `<div class="item"><div class="leadicon ic-red"><svg viewBox="0 0 24 24"><path d="M12 8v5M12 16.5v.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M10.3 4l-7 12a2 2 0 0 0 1.7 3h14a2 2 0 0 0 1.7-3l-7-12a2 2 0 0 0-3.4 0z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg></div>
        <div class="body"><b>${esc(FLAG[f.reason] || String(f.reason).replace(/_/g, ' ').toLowerCase())}</b><span>${esc(f.full_name || '—')}${detail ? ' · ' + esc(detail) : ''} · ${ukTime(f.created_at)}</span></div>
        <div class="trail">${f.status !== 'reviewed' ? `<button class="btn sm primary" type="button" data-act="flag" data-st="reviewed" data-id="${esc(f.id)}">Reviewed</button>` : ''}${f.status !== 'dismissed' ? `<button class="btn sm" type="button" data-act="flag" data-st="dismissed" data-id="${esc(f.id)}">Dismiss</button>` : ''}</div></div>`;
    }).join('')}</div>`;
  }

  function render() {
    const total = (counts.applications || 0) + (counts.kyc || 0) + (counts.payouts || 0) + (counts.feedback || 0) + (counts.flags || 0);
    T.badge('queues', total);
    $('tabs').innerHTML = TABS.map((t) => `<button type="button" role="tab" data-tab="${t.id}" aria-selected="${t.id === tab}">${t.label}${counts[t.id] ? `<span class="count">${counts[t.id]}</span>` : ''}</button>`).join('');
    $('panel').innerHTML = { applications, kyc, payouts, feedback, flags }[tab]();
  }

  // ---- data ----
  async function loadTab(which) {
    if (which === 'applications') { data.applications = await T.admin('application_queue', { status: appStatus, page: appPage }); if (appStatus === 'pending') counts.applications = data.applications.total ?? data.applications.applications.length; }
    if (which === 'kyc') { data.kyc = (await T.admin('kyc_queue')).queue || []; counts.kyc = data.kyc.length; kycAt = Date.now(); }
    if (which === 'feedback') { data.feedback = await T.admin('feedback_list', { status: fbStatus, page_size: 100 }); counts.feedback = data.feedback.counts?.new ?? 0; }
    if (which === 'flags') { data.flags = await T.admin('trade_safety_review', { status: flagStatus, page_size: 100 }); if (flagStatus === 'open') counts.flags = data.flags.flags.length; }
  }
  // Building the identity list takes several lookups and a log entry for every waiting trader, so the automatic refresh
  // rebuilds it at most every 5 minutes. Refresh, or deciding on a trader, rebuilds it at once.
  let kycAt = 0;
  async function load(auto) {
    try {
      // Cheap counts first (no personal data); the open tab loads its full list.
      const [ov, fb, fl] = await Promise.all([
        T.admin('overview'),
        tab === 'feedback' ? null : T.admin('feedback_list', { status: 'new', page_size: 20 }).catch(() => null),
        tab === 'flags' ? null : T.admin('trade_safety_review', { status: 'open', page_size: 100 }).catch(() => null),
      ]);
      overview = ov;
      counts.payouts = (ov.payouts || []).filter((p) => p.status === 'requested' || p.status === 'approved').length;
      if (ov.queue_counts && tab !== 'kyc') counts.kyc = ov.queue_counts.kyc_pending ?? counts.kyc;   // Identity checks shows its number without being opened
      if (fb) counts.feedback = fb.counts?.new ?? 0;
      if (fl) counts.flags = fl.flags.length;
      if (tab !== 'payouts' && !(auto === true && tab === 'kyc' && data.kyc && Date.now() - kycAt < 300000)) await loadTab(tab);
      render();
      T.status('Updated ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    } catch (e) { T.status(e.message); $('panel').innerHTML = `<div class="banner red">${esc(e.message)}<button class="btn sm" type="button" data-act="retry">Try again</button></div>`; }
  }

  // ---- actions ----
  async function openDoc(id) {
    const w = window.open('about:blank', '_blank');
    if (!w) { T.toast('Allow pop-ups for this site to open documents.', true); return false; }
    try { w.document.title = 'Secure document'; w.document.body.textContent = 'Opening secure document…'; } catch (_) { /* cross-origin later */ }
    try { const r = await T.admin('kyc_document_url', { document_id: id }); try { w.opener = null; } catch (_) {} w.location.replace(r.url); return true; }
    catch (e) { try { w.close(); } catch (_) {} T.toast(e.message, true); return false; }
  }
  async function reveal(userId) {
    try {
      const f = (await T.admin('kyc_identity_reveal', { user_id: userId })).identity;
      await T.sheet({ title: 'Full details', text: `<b>${esc([f.legal_first_name, f.legal_middle_names, f.legal_last_name].filter(Boolean).join(' '))}</b><br>Born ${esc(f.date_of_birth)} · ${esc(f.phone_e164)}<br>${esc([f.address_line_1, f.address_line_2, f.city, f.region, f.postal_code, f.country_code].filter(Boolean).join(', '))}<br>Nationality ${esc(f.nationality_code || '—')}<br><br><small>This view was logged. Close when done.</small>`, confirm: 'Done', info: true });
    } catch (e) { T.toast(e.message, true); }
  }

  document.addEventListener('click', async (e) => {
    const tb = e.target.closest('[data-tab]');
    if (tb) { tab = tb.dataset.tab; history.replaceState(null, '', '#' + tab); render(); if (tab !== 'payouts' && !data[tab]) { try { await loadTab(tab); render(); } catch (x) { T.toast(x.message, true); } } return; }
    const as = e.target.closest('[data-app-status]'); if (as) { appStatus = as.dataset.appStatus; appPage = 0; data.applications = null; render(); await loadTab('applications').catch((x) => T.toast(x.message, true)); render(); return; }
    const fs = e.target.closest('[data-fb-status]'); if (fs) { fbStatus = fs.dataset.fbStatus; data.feedback = null; render(); await loadTab('feedback').catch((x) => T.toast(x.message, true)); render(); return; }
    const flS = e.target.closest('[data-flag-status]'); if (flS) { flagStatus = flS.dataset.flagStatus; data.flags = null; render(); await loadTab('flags').catch((x) => T.toast(x.message, true)); render(); return; }
    const b = e.target.closest('[data-act]'); if (!b || b.disabled) return;
    const id = b.dataset.id, user = b.dataset.user;
    switch (b.dataset.act) {
      case 'retry': load(); break;
      case 'doc': openDoc(id); break;
      case 'reveal': reveal(user); break;
      case 'appAll': approveAll(); break;
      case 'appPrev': appPage = Math.max(0, appPage - 1); data.applications = null; render(); await loadTab('applications').catch((x) => T.toast(x.message, true)); render(); break;
      case 'appNext': appPage++; data.applications = null; render(); await loadTab('applications').catch((x) => T.toast(x.message, true)); render(); break;
      case 'appYes': if (await T.sheet({ title: 'Approve this application?', text: 'The trader gets their Infinity account and can start trading.', confirm: 'Approve', onSubmit: () => T.admin('application_decide', { application_id: id, status: 'approved' }) })) { T.toast('Approved.'); data.applications = null; load(); } break;
      case 'appNo': if (await T.sheet({ title: 'Deny this application?', fields: [{ id: 'note', label: 'Reason (optional, kept on record)', optional: true }], confirm: 'Deny', danger: true, onSubmit: (v) => T.admin('application_decide', { application_id: id, status: 'denied', note: v.note || null }) })) { T.toast('Denied.'); data.applications = null; load(); } break;
      case 'kycYes': act(() => T.admin('set_kyc_status', { user_id: user, status: 'verified', note: null }), 'Identity verified.'); break;
      case 'kycNo': { const done = await rejectKyc(user); if (done) { T.toast(rejectedText(done)); data.kyc = null; load(); } break; }
      case 'kycReview': rvOpen(); break;
      case 'payApprove': if (await T.sheet({ title: 'Approve this payout?', text: 'This does not send money. Check the trader, amount and identity first.', confirm: 'Approve', onSubmit: () => T.admin('payout_approve', { payout_id: id }) })) { T.toast('Approved for manual payment.'); load(); } break;
      case 'payPaid': if (await T.sheet({ title: 'Mark as paid', text: 'Only after the transfer has gone out.', fields: [{ id: 'ref', label: 'Transfer reference', placeholder: 'At least 4 characters' }], confirm: 'Mark paid', onSubmit: (v) => T.admin('payout_mark_paid', { payout_id: id, external_reference: String(v.ref).trim() }) })) { T.toast('Marked paid.'); load(); } break;
      case 'payVoid': if (await T.sheet({ title: 'Void this payout?', fields: [{ id: 'reason', label: 'Reason' }], confirm: 'Void', danger: true, onSubmit: (v) => T.admin('payout_void', { payout_id: id, reason: String(v.reason).trim() }) })) { T.toast('Payout voided.'); load(); } break;
      case 'fb': {
        const st = b.dataset.st; let note;
        if (st === 'resolved' || st === 'dismissed') { const v = await T.sheet({ title: st === 'resolved' ? 'Resolve feedback' : 'Dismiss feedback', fields: [{ id: 'note', label: 'Private note (optional)', optional: true }], confirm: st === 'resolved' ? 'Resolve' : 'Dismiss' }); if (!v) return; note = v.note || undefined; }
        data.feedback = null; act(() => T.admin('feedback_update', { id, status: st, note }), 'Feedback updated.'); break;
      }
      case 'flag': data.flags = null; act(() => T.admin('trade_safety_mark', { flag_id: id, status: b.dataset.st }), b.dataset.st === 'reviewed' ? 'Marked reviewed.' : 'Dismissed.'); break;
    }
  });

  T.mount({ page: 'queues', title: 'Queues' });
  tabFromHash();
  $('refreshBtn').addEventListener('click', () => { data = {}; load(); });
  load();
  const tick = () => { if (!busy && !document.hidden && !document.querySelector('.os-scrim, .kyc-rv')) load(true); };
  setInterval(tick, 15000);
  // Coming back to this tab (or window) shows current data at once instead of waiting for the next timer tick.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
  window.addEventListener('focus', tick);
})();
