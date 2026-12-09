/* "Stage 2 just got simpler" (Terms 2.11, 9 Dec 2026): a one-time pop-up in IPFX Markets for every Infinity v3 trader
   on Stage 1 or 2. The one trader whose open Stage 2 was moved to the new rules (matched by a one-way hash of the
   account id, so no id is in this public code) gets their own wording.
   Shown once per browser; closed with Got it, the x, Esc or a click outside. */
(() => {
  'use strict';
  const KEY = 'ipfx-news-stage2-simple-2026-12';
  const TARGETS = new Set(['7c41e61a10e4e17355a3f05af060bd169cae077e7dea47101722d9e6d518e25f']);
  const hash = async (id) => { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ipfx-s2-switch:' + id)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''); };
  const seen = () => { try { return localStorage.getItem(KEY) === '1'; } catch (_) { return false; } };
  const markSeen = () => { try { localStorage.setItem(KEY, '1'); } catch (_) {} };
  const account = () => (typeof engineState === 'undefined' ? null : engineState?.account);

  const css = `
#ipfxS2News{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(3,5,10,.72);backdrop-filter:blur(3px);font:14px/1.5 Inter,system-ui,-apple-system,Segoe UI,sans-serif;color:#e7ecf5}
#ipfxS2News .s2n{position:relative;width:100%;max-width:460px;max-height:calc(100vh - 32px);overflow:auto;background:#0d1117;border:1px solid #243049;border-radius:18px;box-shadow:0 24px 70px rgba(0,0,0,.6)}
#ipfxS2News .s2n-top{padding:22px 22px 16px;background:linear-gradient(180deg,#10214a 0%,#0d1117 100%);border-radius:18px 18px 0 0}
#ipfxS2News .s2n-tag{display:inline-block;background:#2563eb;color:#fff;font-size:11px;font-weight:700;letter-spacing:.08em;border-radius:20px;padding:4px 10px}
#ipfxS2News h2{margin:12px 0 4px;font-size:22px;line-height:1.25;color:#fff}
#ipfxS2News .s2n-sub{margin:0;color:#b8c3d9}
#ipfxS2News .s2n-x{position:absolute;top:12px;right:12px;width:32px;height:32px;border:0;border-radius:8px;background:rgba(255,255,255,.08);color:#e7ecf5;font-size:20px;line-height:1;cursor:pointer}
#ipfxS2News .s2n-x:hover{background:rgba(255,255,255,.16)}
#ipfxS2News .s2n-chips{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;padding:0 22px;margin-top:4px}
#ipfxS2News .s2n-chip{background:#131c2e;border:1px solid #243049;border-radius:12px;padding:10px 8px;text-align:center}
#ipfxS2News .s2n-chip b{display:block;font-size:17px;color:#fff}
#ipfxS2News .s2n-chip span{font-size:11.5px;color:#9aa7bf}
#ipfxS2News .s2n-body{padding:16px 22px 4px}
#ipfxS2News .s2n-h{font-size:11.5px;font-weight:700;letter-spacing:.08em;color:#60a5fa;margin:0 0 8px}
#ipfxS2News ul{list-style:none;margin:0 0 14px;padding:0}
#ipfxS2News li{display:flex;gap:10px;padding:6px 0;border-bottom:1px solid #1a2233}
#ipfxS2News li:last-child{border-bottom:0}
#ipfxS2News li i{flex:0 0 20px;height:20px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-style:normal;font-size:12px;font-weight:700;background:rgba(37,99,235,.18);color:#60a5fa}
#ipfxS2News .s2n-gone{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 14px}
#ipfxS2News .s2n-gone span{background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.35);color:#6ee7b7;border-radius:20px;padding:3px 10px;font-size:12.5px}
#ipfxS2News .s2n-note{font-size:12.5px;color:#9aa7bf;margin:0 0 6px}
#ipfxS2News .s2n-foot{display:flex;gap:10px;align-items:center;padding:12px 22px 20px}
#ipfxS2News .s2n-ok{flex:1;border:0;border-radius:12px;background:#2563eb;color:#fff;font-weight:700;font-size:15px;padding:12px;cursor:pointer}
#ipfxS2News .s2n-ok:hover{background:#1d4ed8}
#ipfxS2News .s2n-link{color:#93c5fd;text-decoration:none;font-weight:600;white-space:nowrap}
#ipfxS2News .s2n-link:hover{text-decoration:underline}
@media (max-width:420px){#ipfxS2News h2{font-size:19px}#ipfxS2News .s2n-chip b{font-size:15px}}`;

  const TEXT = {
    upcoming: { title: 'Stage 2 just got simpler', sub: "When you pass Stage 1, your Stage 2 works just like Stage 1, on a much bigger account.",
      note: 'Stage 3 no longer needs a lifetime score, and your 85% profit share and payouts are unchanged. Run started before 9 December 14:30 UTC and prefer the earlier $5,000 Stage 2? Email enquiries@ipfxcapital.com before you pass Stage 1.' },
    switched: { title: 'Your Stage 2 just got simpler', sub: "We've moved your account to the new Stage 2. It works just like Stage 1, on a much bigger account.",
      note: 'You start fresh: your earlier Stage 2 trades no longer count. Stage 3 no longer needs a lifetime score, and your 85% profit share and payouts are unchanged.' },
    current: { title: 'Your Stage 2 is the new, simpler Stage 2', sub: 'It works just like Stage 1, on a much bigger account.',
      note: 'Stage 3 no longer needs a lifetime score, and your 85% profit share and payouts are unchanged.' },
  };

  function show(a, kind = 'upcoming') {
    if (document.getElementById('ipfxS2News')) return;
    const t = TEXT[kind] || TEXT.upcoming;
    const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style);
    const box = document.createElement('div');
    box.id = 'ipfxS2News';
    box.innerHTML = `
<div class="s2n" role="dialog" aria-modal="true" aria-labelledby="s2nTitle">
  <button type="button" class="s2n-x" aria-label="Close">&times;</button>
  <div class="s2n-top">
    <span class="s2n-tag">RULES UPDATE</span>
    <h2 id="s2nTitle">${t.title}</h2>
    <p class="s2n-sub">${t.sub}</p>
  </div>
  <div class="s2n-chips">
    <div class="s2n-chip"><b>$100K</b><span>account</span></div>
    <div class="s2n-chip"><b>10%</b><span>target</span></div>
    <div class="s2n-chip"><b>No stop</b><span>loss needed</span></div>
  </div>
  <div class="s2n-body">
    <p class="s2n-h">HOW TO PASS</p>
    <ul>
      <li><i>1</i><span>Make <b>$10,000</b>. Up to <b>$1,000 a day</b> counts.</span></li>
      <li><i>2</i><span>Have at least <b>10 winning days</b> of $500 or more.</span></li>
      <li><i>3</i><span>Your <b>3 best trades</b> can be at most half of your profit.</span></li>
    </ul>
    <p class="s2n-h">LIMITS</p>
    <ul>
      <li><i>!</i><span>Lose no more than <b>$2,000 a day</b> and stay above <b>$94,000</b>.</span></li>
      <li><i>!</i><span>No weekend holding: trades close <b>Friday 20:45 UTC</b>.</span></li>
    </ul>
    <p class="s2n-h">GONE</p>
    <div class="s2n-gone"><span>&#10003; Stop-loss rule</span><span>&#10003; Risk limit</span><span>&#10003; Minimum trades</span><span>&#10003; Consistency score</span></div>
    <p class="s2n-note">${t.note}</p>
  </div>
  <div class="s2n-foot">
    <button type="button" class="s2n-ok">Got it</button>
    <a class="s2n-link" href="/infinity.html" target="_blank" rel="noopener">Full rules &rarr;</a>
  </div>
</div>`;
    const before = document.activeElement;
    const close = () => { markSeen(); box.remove(); document.removeEventListener('keydown', onKey, true); try { before?.focus?.(); } catch (_) {} };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    box.querySelector('.s2n-x').onclick = close;
    box.querySelector('.s2n-ok').onclick = close;
    box.addEventListener('click', (e) => { if (e.target === box) close(); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(box);
    box.querySelector('.s2n-ok').focus();
  }

  // Which wording an account gets, or null: every active Infinity v3 Stage 1 or 2 account, once it has loaded.
  const kindFor = async (a) => {
    if (!(a && a.id && a.challenge_type === 'infinity' && a.rules_version === 'infinity_v3' && a.status === 'active')) return null;
    if (a.stage === 1) return 'upcoming';
    if (a.stage === 2) return TARGETS.has(await hash(a.id)) ? 'switched' : 'current';
    return null;
  };
  const due = async (a) => (await kindFor(a)) !== null;
  // Keeps watching (the trader may open IPFX Demo first and switch to the challenge later) until it has been shown.
  let checked = '';
  const timer = setInterval(async () => {
    if (seen()) return clearInterval(timer);
    const a = account();
    if (!a || a.id === checked) return;
    checked = a.id;
    const kind = await kindFor(a);
    if (kind) { clearInterval(timer); show(a, kind); }
  }, 2000);
  window.IPFXStage2News = { show, due, kindFor, KEY };
})();
