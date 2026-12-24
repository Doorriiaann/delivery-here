const VERSION = '0.2.0';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// Always show a visible notification for every push. iOS may revoke the
// subscription if a push arrives and nothing is shown.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { body: event.data && event.data.text() }; }
  const title = data.title || 'delivery here';
  const options = {
    body: data.body || 'Your daily good news is ready.',
    icon: 'icons/icon-192.png',
    data: { url: data.url || self.registration.scope },
    tag: data.tag || 'daily-good-news',
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

// Tapping the notification opens the source link.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || self.registration.scope;
  event.waitUntil(self.clients.openWindow(url));
});
