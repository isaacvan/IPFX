/* IPFX Team app: shows the notifications the Oracle hub sends (hub/webpush.mjs) and opens the right page when one is tapped.
   It does not cache or intercept anything else. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'IPFX Team', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'IPFX Team', {
    body: d.body || '', icon: '/team-app/icon-192.png', badge: '/team-app/icon-192.png', tag: d.tag || undefined, data: { url: d.url || '/team-app/' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/team-app/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (!('focus' in w)) continue;
      await w.focus();
      if ('navigate' in w) { try { await w.navigate(url); } catch { /* other page: opened below */ } }
      return;
    }
    await self.clients.openWindow(url);
  })());
});
