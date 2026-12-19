/* When a full Team page is opened from the IPFX Team home-screen app, iPhone shows no browser Back button.
   This adds one floating button that returns to the app. Does nothing in a normal browser tab. */
(() => {
  const standalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  if (!standalone || location.pathname.startsWith('/team-app/')) return;
  const add = () => {
    if (document.getElementById('ipfxTeamBack')) return;
    const a = document.createElement('a');
    a.id = 'ipfxTeamBack'; a.href = '/team-app/#more'; a.textContent = '‹ IPFX Team';
    a.style.cssText = 'position:fixed;left:12px;bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:2147483000;background:#2563eb;color:#fff;padding:11px 16px;border-radius:10px;font:600 14px/1 Inter,-apple-system,BlinkMacSystemFont,sans-serif;text-decoration:none;box-shadow:0 6px 20px rgba(0,0,0,.5)';
    document.body.appendChild(a);
  };
  if (document.body) add(); else document.addEventListener('DOMContentLoaded', add);
})();
