// delivery-here subscription store.
// Public:  POST /subscribe    { subscription, interests }
//          POST /unsubscribe  { endpoint }
// Admin:   GET  /admin/subscriptions        (Bearer ADMIN_TOKEN)
//          POST /admin/delete { endpoints }  (Bearer ADMIN_TOKEN)

const MAX_INTERESTS = 500;
const MAX_ENDPOINT = 2048;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const cors = corsHeaders(origin, env.ALLOWED_ORIGIN);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    }

    try {
      if (url.pathname === '/' && request.method === 'GET') {
        return text('delivery-here worker', 200, cors);
      }
      if (url.pathname === '/subscribe' && request.method === 'POST') {
        if (!cors) return text('Forbidden origin', 403);
        return await subscribe(request, env, cors);
      }
      if (url.pathname === '/unsubscribe' && request.method === 'POST') {
        if (!cors) return text('Forbidden origin', 403);
        return await unsubscribe(request, env, cors);
      }
      if (url.pathname.startsWith('/admin/')) {
        if (!isAdmin(request, env)) return text('Unauthorized', 401);
        if (url.pathname === '/admin/subscriptions' && request.method === 'GET') {
          return await listAll(env);
        }
        if (url.pathname === '/admin/delete' && request.method === 'POST') {
          return await adminDelete(request, env);
        }
      }
      return text('Not found', 404, cors);
    } catch (err) {
      return text('Error: ' + (err && err.message ? err.message : String(err)), 400, cors);
    }
  },
};

function corsHeaders(origin, allowed) {
  if (!origin) return {}; // same-origin or server-to-server; no CORS headers needed
  if (origin !== allowed) return null;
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
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function validEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT) return false;
  try { return new URL(endpoint).protocol === 'https:'; } catch { return false; }
}

async function subscribe(request, env, cors) {
  const body = await request.json();
  const sub = body && body.subscription;
  if (!sub || !validEndpoint(sub.endpoint)) return text('Invalid subscription', 400, cors);
  if (!sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') {
    return text('Invalid subscription keys', 400, cors);
  }
  let interests = typeof body.interests === 'string' ? body.interests.trim() : '';
  if (interests.length > MAX_INTERESTS) interests = interests.slice(0, MAX_INTERESTS);

  const key = await keyFor(sub.endpoint);
  const existing = await env.SUBS.get(key, 'json');
  const now = new Date().toISOString();
  const record = {
    subscription: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
    interests,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
  };
  await env.SUBS.put(key, JSON.stringify(record));
  return json({ ok: true }, 200, cors);
}

async function unsubscribe(request, env, cors) {
  const body = await request.json();
  if (!body || !validEndpoint(body.endpoint)) return text('Invalid endpoint', 400, cors);
  await env.SUBS.delete(await keyFor(body.endpoint));
  return json({ ok: true }, 200, cors);
}

async function listAll(env) {
  const records = [];
  let cursor;
  do {
    const page = await env.SUBS.list({ cursor });
    for (const k of page.keys) {
      const rec = await env.SUBS.get(k.name, 'json');
      if (rec) records.push(rec);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return json({ count: records.length, subscriptions: records }, 200);
}

async function adminDelete(request, env) {
  const body = await request.json();
  const endpoints = Array.isArray(body && body.endpoints) ? body.endpoints : [];
  let deleted = 0;
  for (const ep of endpoints) {
    if (!validEndpoint(ep)) continue;
    await env.SUBS.delete(await keyFor(ep));
    deleted++;
  }
  return json({ ok: true, deleted }, 200);
}
