/* When a full Team page is opened from the IPFX Team home-screen app, iPhone shows no browser Back button.
   This adds one floating button that returns to the app. Does nothing in a normal browser tab. */
(() => {
  const standalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  if (!standalone || location.pathname.startsWith('/team-app/')) return;
  const add = () => {
    if (document.getElementById('ipfxTeamBack')) return;
    const a = document.createElement('a');
    a.id = 'ipfxTeamBack'; a.href = '/team-app/#more'; a.textContent = '‹ IPFX Team';
    a.style.cssText = 'position:fixed;left:12px;bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:2147483000;background:linear-gradient(135deg,#0a5cff,#00b8ff);color:#fff;padding:11px 16px;border-radius:999px;font:600 14px/1 ui-monospace,"SF Mono",Menlo,monospace;letter-spacing:.06em;text-decoration:none;box-shadow:0 0 20px rgba(0,160,255,.55),inset 0 0 0 1px rgba(255,255,255,.2)';
    document.body.appendChild(a);
  };
  if (document.body) add(); else document.addEventListener('DOMContentLoaded', add);
})();
