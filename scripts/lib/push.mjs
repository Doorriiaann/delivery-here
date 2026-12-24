// Shared sender helpers for the daily job and the hand-triggered test.
// Logs only hosts and status codes: Actions logs of a public repo are public.
import { setVapidDetails, sendNotification } from 'web-push';

export const PUSH_HOST_SUFFIXES = ['.push.apple.com'];
const SEND_TIMEOUT_MS = 10_000;   // idle-socket timeout inside web-push
const SEND_DEADLINE_MS = 20_000;  // hard cap per request
const SITE_URL = 'https://doorriiaann.github.io/delivery-here/';

export function loadConfig(env = process.env) {
  const { WORKER_URL, WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } = env;
  for (const [k, v] of Object.entries({ WORKER_URL, WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY })) {
    if (!v) throw new Error(`Missing env ${k}`);
  }
  if (!WORKER_URL.startsWith('https://')) throw new Error('WORKER_URL must be https');
  // VAPID subject identifies the sender to the push service; the site URL avoids exposing an email.
  setVapidDetails(SITE_URL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  return { workerUrl: WORKER_URL.replace(/\/+$/, ''), adminToken: WORKER_ADMIN_TOKEN };
}

export const withDeadline = (p, ms, label = 'deadline') =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(label)), ms).unref())]);

export function adminFetch(cfg, path, init = {}) {
  return withDeadline(fetch(cfg.workerUrl + path, {
    ...init,
    headers: { Authorization: `Bearer ${cfg.adminToken}`, ...(init.headers || {}) },
  }), SEND_DEADLINE_MS, 'worker deadline');
}

// Describes a failed Worker response without echoing its body (logs are public).
async function describeFailure(label, res) {
  const mitigated = res.headers.get('cf-mitigated');
  const server = res.headers.get('server');
  const type = (res.headers.get('content-type') || '').split(';')[0];
  const text = type.startsWith('text/plain') ? (await res.text()).slice(0, 60) : '';
  return `${label}: ${res.status}${mitigated ? ` cf-mitigated=${mitigated}` : ''}${server ? ` server=${server}` : ''}${type ? ` type=${type}` : ''}${text ? ` "${text}"` : ''}`;
}

export async function listSubscriptions(cfg) {
  const res = await adminFetch(cfg, '/admin/subscriptions');
  if (!res.ok) throw new Error(await describeFailure('Admin list failed', res));
  return (await res.json()).subscriptions;
}

export async function getState(cfg, name) {
  const res = await adminFetch(cfg, `/admin/state/${name}`);
  if (!res.ok) throw new Error(await describeFailure('State read failed', res));
  return res.json();
}

export async function putState(cfg, name, value) {
  const res = await adminFetch(cfg, `/admin/state/${name}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  if (!res.ok) throw new Error(await describeFailure('State write failed', res));
}

export function allowedEndpoint(ep) {
  try { const u = new URL(ep); return u.protocol === 'https:' && PUSH_HOST_SUFFIXES.some((s) => u.hostname.endsWith(s)); } catch { return false; }
}

// Sends one item (title, body, url, outlet, tag) to a list of records. Returns counts and expired endpoints.
export async function sendItem(records, item, { ttl = 12 * 3600 } = {}) {
  const payload = JSON.stringify(item);
  const gone = [];
  let sent = 0, failed = 0;
  for (const rec of records) {
    const ep = rec.subscription && rec.subscription.endpoint;
    if (!allowedEndpoint(ep)) { console.log('skipped: endpoint not on an allowed push host'); failed++; continue; }
    const host = new URL(ep).host;
    try {
      await withDeadline(sendNotification(rec.subscription, payload, { TTL: ttl, urgency: 'normal', timeout: SEND_TIMEOUT_MS }), SEND_DEADLINE_MS);
      sent++;
      console.log(`sent -> ${host}`);
    } catch (err) {
      const code = Number(err && err.statusCode) || 0;
      console.log(`failed -> ${host}: ${code || (err && err.message === 'deadline' ? 'deadline' : 'network or validation error')}`);
      if (code === 404 || code === 410) gone.push(ep); else failed++;
    }
  }
  return { sent, failed, gone };
}

export async function pruneGone(cfg, gone) {
  if (!gone.length) return true;
  const res = await adminFetch(cfg, '/admin/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoints: gone }) });
  console.log(`removed ${gone.length} expired subscription(s): ${res.ok ? 'ok' : 'FAILED ' + res.status}`);
  return res.ok;
}
