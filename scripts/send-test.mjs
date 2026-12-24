// Hand-triggered test push. Usage:
//   node scripts/send-test.mjs --all [--url https://example.org/article]
// Needs env: WORKER_URL (https), WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY.
// Logs only hosts and status codes: Actions logs of a public repo are public.
import { setVapidDetails, sendNotification } from 'web-push';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] || true) : undefined; };
if (!flag('--all')) { console.error('Refusing to run without --all (this sends to every subscriber).'); process.exit(2); }

const { WORKER_URL, WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } = process.env;
for (const [k, v] of Object.entries({ WORKER_URL, WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY })) {
  if (!v) { console.error(`Missing env ${k}`); process.exit(1); }
}
if (!WORKER_URL.startsWith('https://')) { console.error('WORKER_URL must be https'); process.exit(1); }

const PUSH_HOST_SUFFIXES = ['.push.apple.com'];
const SEND_TIMEOUT_MS = 10_000;   // idle-socket timeout inside web-push
const SEND_DEADLINE_MS = 20_000;  // hard cap per send
const RUN_DEADLINE_MS = 5 * 60_000;

// VAPID subject identifies the sender to the push service; the site URL avoids exposing an email.
setVapidDetails('https://doorriiaann.github.io/delivery-here/', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

const today = new Date().toISOString().slice(0, 10);
const url = typeof flag('--url') === 'string' ? flag('--url') : 'https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/';
const item = {
  title: 'Test: delivery here is working',
  body: 'Hand-sent test. Tap to open a real external page.',
  url,
  outlet: 'WebKit blog',
  tag: 'delivery-here-test-' + today,
};

const allowedEndpoint = (ep) => { try { const u = new URL(ep); return u.protocol === 'https:' && PUSH_HOST_SUFFIXES.some((s) => u.hostname.endsWith(s)); } catch { return false; } };
const withDeadline = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('deadline')), ms).unref())]);
const adminFetch = (path, init = {}) => withDeadline(fetch(`${WORKER_URL}${path}`, { ...init, headers: { Authorization: `Bearer ${WORKER_ADMIN_TOKEN}`, ...(init.headers || {}) } }), SEND_DEADLINE_MS);

const runTimer = setTimeout(() => { console.error('Run deadline reached'); process.exit(1); }, RUN_DEADLINE_MS).unref();

const res = await adminFetch('/admin/subscriptions');
if (!res.ok) { console.error('Admin list failed:', res.status); process.exit(1); }
const { subscriptions } = await res.json();
console.log(`Subscriptions: ${subscriptions.length}`);

const gone = [];
let sent = 0, failed = 0;
for (const rec of subscriptions) {
  const ep = rec.subscription && rec.subscription.endpoint;
  if (!allowedEndpoint(ep)) { console.log('skipped: endpoint not on an allowed push host'); failed++; continue; }
  const host = new URL(ep).host;
  try {
    await withDeadline(sendNotification(rec.subscription, JSON.stringify(item), { TTL: 3600, urgency: 'normal', timeout: SEND_TIMEOUT_MS }), SEND_DEADLINE_MS);
    sent++;
    console.log(`sent -> ${host}`);
  } catch (err) {
    const code = Number(err && err.statusCode) || 0;
    console.log(`failed -> ${host}: ${code || (err && err.message === 'deadline' ? 'deadline' : 'network or validation error')}`);
    if (code === 404 || code === 410) gone.push(ep); else failed++;
  }
}
if (gone.length) {
  const del = await adminFetch('/admin/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoints: gone }) });
  console.log(`removed ${gone.length} expired subscription(s): ${del.ok ? 'ok' : 'FAILED ' + del.status}`);
  if (!del.ok) failed++;
}
clearTimeout(runTimer);
console.log(`Done. sent=${sent} gone=${gone.length} failed=${failed}`);
if (failed > 0 || (subscriptions.length > 0 && sent === 0)) process.exitCode = 1;
