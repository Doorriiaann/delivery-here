// Hand-triggered test: sends one fixed, real, sourced item to every subscription.
// Needs env: WORKER_URL, WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY.
import webpush from 'web-push';

const { WORKER_URL, WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } = process.env;
for (const [k, v] of Object.entries({ WORKER_URL, WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY })) {
  if (!v) { console.error(`Missing env ${k}`); process.exit(1); }
}

// VAPID subject identifies the sender to the push service; the site URL avoids exposing an email.
webpush.setVapidDetails('https://doorriiaann.github.io/delivery-here/', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

const item = {
  title: 'Test: delivery here is working',
  body: 'This is a hand-sent test. Tap to open the project page.',
  url: 'https://doorriiaann.github.io/delivery-here/',
  tag: 'delivery-here-test',
};

const headers = { Authorization: `Bearer ${WORKER_ADMIN_TOKEN}` };
const res = await fetch(`${WORKER_URL}/admin/subscriptions`, { headers });
if (!res.ok) { console.error('Admin list failed:', res.status, await res.text()); process.exit(1); }
const { subscriptions } = await res.json();
console.log(`Subscriptions: ${subscriptions.length}`);

const gone = [];
let sent = 0;
for (const rec of subscriptions) {
  const host = new URL(rec.subscription.endpoint).host;
  try {
    await webpush.sendNotification(rec.subscription, JSON.stringify(item), { TTL: 3600, urgency: 'normal' });
    sent++;
    console.log(`sent -> ${host}`);
  } catch (err) {
    console.log(`failed -> ${host}: ${err.statusCode || ''} ${err.body || err.message}`);
    if (err.statusCode === 404 || err.statusCode === 410) gone.push(rec.subscription.endpoint);
  }
}
if (gone.length) {
  const del = await fetch(`${WORKER_URL}/admin/delete`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoints: gone }),
  });
  console.log(`removed ${gone.length} expired subscription(s): ${del.status}`);
}
console.log(`Done. sent=${sent} gone=${gone.length}`);
