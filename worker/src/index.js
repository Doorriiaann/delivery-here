// delivery-here subscription store (Cloudflare Worker + KV).
//
// Public (browser, Origin must equal ALLOWED_ORIGIN):
//   POST /subscribe    { subscription, inviteCode?, previousEndpoint?, interests? } -> { ok, interests }
//                      A new endpoint needs the invite code, or a previousEndpoint that is on record (the phone replaced its subscription).
//   POST /unsubscribe  { endpoint }                   -> { ok }
// Admin (Authorization: Bearer ADMIN_TOKEN):
//   GET  /admin/subscriptions                          -> { count, subscriptions: [{ id, subscription, interests, createdAt, updatedAt }] }
//   POST /admin/delete { endpoints: [] }               -> { ok, deleted }
//   GET  /admin/state/<name>                           -> stored JSON or null   (daily job run state, keys "state:<name>")
//   PUT  /admin/state/<name>  <JSON object>            -> { ok }
//
// Records live under keys "sub:<sha256(endpoint) hex>", so other record kinds can share the namespace later.

const KEY_PREFIX = 'sub:';
const MAX_BODY_BYTES = 8 * 1024;
const MAX_STATE_BYTES = 64 * 1024;
const STATE_PREFIX = 'state:';
const STATE_NAME_RE = /^[a-z0-9-]{1,40}$/;
const MAX_INTERESTS = 500;
const MAX_ENDPOINT = 2048;
// Push services we deliver to. Audience is iPhone only for now; extend here if that changes.
const PUSH_HOST_SUFFIXES = ['.push.apple.com'];
const P256DH_RE = /^[A-Za-z0-9_-]{87}=?$/;      // 65-byte uncompressed P-256 point, base64url
const AUTH_RE = /^[A-Za-z0-9_-]{22}(==)?$/;      // 16-byte auth secret, base64url
const BULK_GET_MAX = 100;
const MAX_INVITE = 64;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const isPublicWrite = request.method === 'POST' && (url.pathname === '/subscribe' || url.pathname === '/unsubscribe');
    const cors = origin === env.ALLOWED_ORIGIN ? corsHeaders(env.ALLOWED_ORIGIN) : null;

    try {
      if (url.protocol !== 'https:') throw new HttpError(403, 'HTTPS only');

      if (request.method === 'OPTIONS') {
        if (!cors) throw new HttpError(403, 'Forbidden origin');
        return new Response(null, { status: 204, headers: cors });
      }
      if (url.pathname === '/' && request.method === 'GET') return text('delivery-here worker', 200);

      if (isPublicWrite) {
        if (!cors) throw new HttpError(403, 'Forbidden origin');
        await enforceRateLimit(request, env, url.pathname);
        const body = await readJSON(request);
        if (url.pathname === '/subscribe') return json(await subscribe(body, env), 200, cors);
        return json(await unsubscribe(body, env), 200, cors);
      }

      if (url.pathname.startsWith('/admin/')) {
        if (!isAdmin(request, env)) throw new HttpError(401, 'Unauthorized');
        if (url.pathname === '/admin/subscriptions' && request.method === 'GET') return json(await listAll(env), 200);
        if (url.pathname === '/admin/delete' && request.method === 'POST') return json(await adminDelete(await readJSON(request), env), 200);
        if (url.pathname.startsWith('/admin/state/')) {
          const name = url.pathname.slice('/admin/state/'.length);
          if (!STATE_NAME_RE.test(name)) throw new HttpError(400, 'Invalid state name');
          if (request.method === 'GET') return json(await env.SUBS.get(STATE_PREFIX + name, 'json'), 200);
          if (request.method === 'PUT') {
            await env.SUBS.put(STATE_PREFIX + name, JSON.stringify(await readJSON(request, MAX_STATE_BYTES)));
            return json({ ok: true }, 200);
          }
        }
      }
      throw new HttpError(404, 'Not found');
    } catch (err) {
      if (err instanceof HttpError) return text(err.message, err.status, cors);
      if (err instanceof SyntaxError) return text('Invalid JSON', 400, cors);
      console.error('Unhandled error', request.method, url.pathname, err && err.stack ? err.stack : String(err));
      return text('Server error', 500, cors);
    }
  },
};

// Two approximate, per-location limiters: one for the route as a whole (protects the KV
// write quota), one per client address (slows a single abuser). Skipped if the bindings are absent.
async function enforceRateLimit(request, env, pathname) {
  const checks = [];
  if (env.WRITE_LIMIT) checks.push(env.WRITE_LIMIT.limit({ key: 'route:' + pathname }));
  if (env.WRITE_IP_LIMIT) checks.push(env.WRITE_IP_LIMIT.limit({ key: 'ip:' + (request.headers.get('cf-connecting-ip') || 'unknown') }));
  const results = await Promise.all(checks);
  if (results.some((r) => !r.success)) throw new HttpError(429, 'Too many requests, try again in a minute');
}

function normalizeInvite(v) {
  return typeof v === 'string' ? v.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, MAX_INVITE) : '';
}

function corsHeaders(allowed) {
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function text(body, status, extra) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...(extra || {}) } });
}

function json(body, status, extra) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...(extra || {}) } });
}

// Reads at most MAX_BODY_BYTES; rejects larger bodies even without a Content-Length header.
async function readJSON(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > maxBytes) throw new HttpError(413, 'Body too large');
  if (!request.body) throw new HttpError(400, 'Missing body');
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); throw new HttpError(413, 'Body too large'); }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  const parsed = JSON.parse(new TextDecoder().decode(buf));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'Body must be a JSON object');
  return parsed;
}

function isAdmin(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return !!env.ADMIN_TOKEN && timingSafeEqual(token, env.ADMIN_TOKEN);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function keyFor(endpoint) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return KEY_PREFIX + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function validEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT) return false;
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  return PUSH_HOST_SUFFIXES.some((s) => u.hostname.endsWith(s));
}

function validSubscription(sub) {
  return !!sub && typeof sub === 'object'
    && validEndpoint(sub.endpoint)
    && !!sub.keys && typeof sub.keys === 'object'
    && typeof sub.keys.p256dh === 'string' && P256DH_RE.test(sub.keys.p256dh)
    && typeof sub.keys.auth === 'string' && AUTH_RE.test(sub.keys.auth);
}

async function subscribe(body, env) {
  const sub = body.subscription;
  if (!validSubscription(sub)) throw new HttpError(400, 'Invalid subscription');

  const key = await keyFor(sub.endpoint);
  const existing = await env.SUBS.get(key, 'json');

  // A replaced subscription: the phone names its previous endpoint, which is unguessable, so it counts as proof of membership.
  let previous = null, previousKey = null;
  if (body.previousEndpoint !== undefined && body.previousEndpoint !== sub.endpoint) {
    if (!validEndpoint(body.previousEndpoint)) throw new HttpError(400, 'Invalid previousEndpoint');
    previousKey = await keyFor(body.previousEndpoint);
    previous = await env.SUBS.get(previousKey, 'json');
  }

  // New records need the invite code or a known previous endpoint; updates to a known endpoint need neither.
  if (!existing && !previous) {
    const given = normalizeInvite(body.inviteCode);
    const expected = normalizeInvite(env.INVITE_CODE);
    if (!expected || !given || !timingSafeEqual(given, expected)) throw new HttpError(403, 'Invalid invite code');
  }

  // Absent field keeps the stored interests (carried over from the previous record); an explicit string (even empty) replaces them.
  const inherited = existing || previous;
  let interests = inherited ? inherited.interests || '' : '';
  if (typeof body.interests === 'string') interests = body.interests.trim().slice(0, MAX_INTERESTS);
  else if (body.interests !== undefined) throw new HttpError(400, 'Invalid interests');

  const subscription = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
  const unchanged = existing
    && existing.subscription && existing.subscription.keys
    && existing.subscription.keys.p256dh === subscription.keys.p256dh
    && existing.subscription.keys.auth === subscription.keys.auth
    && (existing.interests || '') === interests;
  if (unchanged && !previous) return { ok: true, interests, unchanged: true };

  const now = new Date().toISOString();
  if (!unchanged) {
    await env.SUBS.put(key, JSON.stringify({
      subscription,
      interests,
      createdAt: inherited && inherited.createdAt ? inherited.createdAt : now,
      updatedAt: now,
    }));
  }
  if (previous) await env.SUBS.delete(previousKey);
  return { ok: true, interests, replaced: !!previous };
}

async function unsubscribe(body, env) {
  if (!validEndpoint(body.endpoint)) throw new HttpError(400, 'Invalid endpoint');
  const key = await keyFor(body.endpoint);
  // Read first: reads are plentiful, deletes are limited to 1,000 a day on the free plan.
  if (await env.SUBS.get(key)) await env.SUBS.delete(key);
  return { ok: true };
}

async function listAll(env) {
  const names = [];
  let cursor;
  do {
    const page = await env.SUBS.list({ prefix: KEY_PREFIX, cursor });
    for (const k of page.keys) names.push(k.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const subscriptions = [];
  for (let i = 0; i < names.length; i += BULK_GET_MAX) {
    const chunk = names.slice(i, i + BULK_GET_MAX);
    const values = await env.SUBS.get(chunk, 'json');
    for (const name of chunk) {
      const rec = values.get(name);
      if (rec) subscriptions.push({ id: name.slice(KEY_PREFIX.length), ...rec });
    }
  }
  return { count: subscriptions.length, subscriptions };
}

async function adminDelete(body, env) {
  const endpoints = Array.isArray(body.endpoints) ? body.endpoints : [];
  let deleted = 0;
  for (const ep of endpoints) {
    if (!validEndpoint(ep)) continue;
    await env.SUBS.delete(await keyFor(ep));
    deleted++;
  }
  return { ok: true, deleted };
}
