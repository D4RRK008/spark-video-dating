// QuickFlirt service worker: makes the site installable and shows notifications.
// It deliberately caches nothing, so updates to the site show up straight away.
const OFFLINE = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>QuickFlirt</title><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
background:#120d16;color:#f3eef6;font:16px system-ui;text-align:center;padding:24px">
<div><h2 style="color:#ff4f7b">You're offline</h2><p>QuickFlirt needs an internet connection.</p>
<button onclick="location.reload()" style="padding:10px 18px;border:0;border-radius:10px;background:#ff4f7b;color:#fff;font-weight:700">Try again</button></div>`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { headers: { 'Content-Type': 'text/html' } })));
});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.title || 'QuickFlirt', {
    body: d.body || '',
    tag: d.tag,
    renotify: !!d.tag,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-96.png',
    data: { url: d.url || '/' },
  }));
});

// Tapping a notification focuses QuickFlirt if it's open, or opens it.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin) {
        await w.focus();
        w.postMessage({ type: 'open', url });
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
