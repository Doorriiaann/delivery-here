// Service worker for delivery here.
// Every push shows a visible notification (iOS drops the subscription after silent pushes)
// and stores the item locally, so the app can show it even when a notification tap
// does not reach notificationclick (known WebKit issue for already-running web apps).

const DB_NAME = 'delivery-here';
const STORE = 'kv';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  const item = parsePayload(event.data);
  const title = item.title || 'delivery here';
  const options = {
    body: item.body || 'Your daily good news is ready.',
    icon: 'icons/icon-192.png',
    tag: item.tag || 'delivery-here-' + new Date().toISOString().slice(0, 10),
    data: { url: safeUrl(item.url) },
  };
  event.waitUntil((async () => {
    try { await saveLatest({ ...item, url: options.data.url, receivedAt: Date.now() }); } catch (e) { /* storage is best effort */ }
    try {
      await self.registration.showNotification(title, options);
    } catch (e) {
      await self.registration.showNotification('delivery here', { body: 'Your daily good news is ready.' });
    }
    try { await broadcast({ type: 'latest' }); } catch (e) { /* no open clients */ }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = safeUrl(event.notification.data && event.notification.data.url);
  event.waitUntil(self.clients.openWindow(url));
});

function parsePayload(data) {
  if (!data) return {};
  let parsed;
  try { parsed = data.json(); } catch (e) { try { return { body: data.text() }; } catch (e2) { return {}; } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
  return { title: str(parsed.title, 200), body: str(parsed.body, 1000), url: str(parsed.url, 2048), outlet: str(parsed.outlet, 100), tag: str(parsed.tag, 64) };
}

// Only https links may be opened; anything else falls back to the app itself.
function safeUrl(u) {
  try { const x = new URL(u); if (x.protocol === 'https:') return x.href; } catch (e) { /* fall through */ }
  return self.registration.scope;
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveLatest(item) {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(item, 'latest');
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function broadcast(msg) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const c of clients) c.postMessage(msg);
}
