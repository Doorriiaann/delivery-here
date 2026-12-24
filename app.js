const WORKER_URL = 'https://delivery-here.oshili-nawa.com';
const VAPID_PUBLIC_KEY = 'BBIdwokkcALIj4H-iGFGBL2wfvOfYdObtgwaYl_dMSOFDVabxc6LPZldrm0moAAciMAi2PSpP_uWq1lJRdqvNcE';
const LS_TURNED_OFF = 'dh.turnedOff';        // user tapped Turn off; do not silently resubscribe
const LS_PENDING_DELETE = 'dh.pendingDelete'; // endpoint whose server record still needs deleting
const LS_ENDPOINT = 'dh.endpoint';           // endpoint last saved on the server, to clean up after a replacement
const LS_INVITE = 'dh.invite';               // invite code, needed whenever a new endpoint is registered
const DB_NAME = 'delivery-here';
const STORE = 'kv';

const $ = (id) => document.getElementById(id);
const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function show(id) {
  for (const el of document.querySelectorAll('.card')) el.classList.add('hidden');
  const card = $(id);
  card.classList.remove('hidden');
  const heading = card.querySelector('h2');
  if (heading) heading.focus({ preventScroll: true });
}

function setMsg(id, textValue) { $(id).textContent = textValue || ''; }
function errText(err) { return err && err.message ? err.message : String(err); }

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function postJSON(path, body) {
  const res = await fetch(WORKER_URL + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('Server replied ' + res.status + ': ' + (await res.text()));
  return res.json();
}

// Tells the server about this device's subscription. Interests are left out so the
// stored list is kept; they get their own control in a later version.
async function register(sub, interests) {
  const body = { subscription: sub.toJSON() };
  if (typeof interests === 'string') body.interests = interests;
  const invite = localStorage.getItem(LS_INVITE);
  if (invite) body.inviteCode = invite;
  const previous = localStorage.getItem(LS_ENDPOINT);
  // The phone replaced its subscription: the old endpoint proves membership and the server moves the record over.
  if (previous && previous !== sub.endpoint) body.previousEndpoint = previous;
  const result = await postJSON('/subscribe', body);
  localStorage.setItem(LS_ENDPOINT, sub.endpoint);
  return result;
}

async function deleteOnServer(endpoint) {
  localStorage.setItem(LS_PENDING_DELETE, endpoint);
  await postJSON('/unsubscribe', { endpoint });
  localStorage.removeItem(LS_PENDING_DELETE);
  if (localStorage.getItem(LS_ENDPOINT) === endpoint) localStorage.removeItem(LS_ENDPOINT);
}

async function retryPendingDelete() {
  const endpoint = localStorage.getItem(LS_PENDING_DELETE);
  if (!endpoint) return;
  try { await deleteOnServer(endpoint); } catch (e) { /* try again next launch */ }
}

// Shows the "on" card and syncs with the server exactly once.
async function showSubscribed(sub) {
  $('endpoint').textContent = new URL(sub.endpoint).host;
  show('subscribed');
  setMsg('subscribed-msg', 'Saving on our server…');
  try {
    const result = await register(sub);
    setMsg('subscribed-msg', 'Saved on our server. The daily item can reach you.');
    $('subscribed-msg').classList.remove('error');
    if (result && typeof result.interests === 'string' && document.activeElement !== $('interests')) $('interests').value = result.interests;
  } catch (err) {
    $('subscribed-msg').classList.add('error');
    const hint = /invite code/i.test(errText(err)) ? ' Tap "Turn off", then turn notifications on again with your invite code.' : ' It will retry when you reopen the app.';
    setMsg('subscribed-msg', 'Not saved on our server yet: ' + errText(err) + hint);
  }
}

async function refresh(reg) {
  if (!('PushManager' in window) || !('Notification' in window)) { show('unsupported'); return; }
  const permission = Notification.permission;
  if (permission === 'denied') { show('denied'); return; }

  let sub = await reg.pushManager.getSubscription();

  if (permission === 'granted') {
    if (!sub && localStorage.getItem(LS_TURNED_OFF) !== '1') {
      // Permission exists but the subscription is gone (iOS can drop it): repair silently.
      try { sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY) }); } catch (e) { sub = null; }
    }
    if (sub) { await showSubscribed(sub); return; }
    setMsg('subscribe-msg', '');
    show('subscribe');
    return;
  }

  // permission === 'default'
  show('subscribe');
  if (sub) {
    // iOS reports 'default' after notifications are switched off in Settings while a subscription still exists.
    setMsg('subscribe-msg', 'Notifications look switched off for this app. If the button below does nothing, open Settings › Notifications › delivery here, allow them, and reopen this app.');
  } else {
    setMsg('subscribe-msg', '');
  }
}

async function subscribe(reg) {
  const invite = $('invite').value.trim();
  if (!invite) {
    $('subscribe-msg').classList.add('error');
    setMsg('subscribe-msg', 'Please enter your invite code first.');
    $('invite').focus();
    return;
  }
  localStorage.setItem(LS_INVITE, invite);
  $('subscribe-btn').disabled = true;
  try {
    const permission = await Notification.requestPermission(); // must be the first await inside the tap
    if (permission !== 'granted') {
      if (permission === 'denied') { show('denied'); return; }
      show('subscribe');
      setMsg('subscribe-msg', 'No permission prompt appeared. Open Settings › Notifications › delivery here, allow them, and reopen this app.');
      return;
    }
    localStorage.removeItem(LS_TURNED_OFF);
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    });
    await showSubscribed(sub);
  } catch (err) {
    $('subscribe-msg').classList.add('error');
    setMsg('subscribe-msg', 'Could not subscribe: ' + errText(err));
  } finally {
    $('subscribe-btn').disabled = false;
  }
}

async function saveInterests(reg) {
  $('interests-btn').disabled = true;
  $('interests-msg').classList.remove('error');
  setMsg('interests-msg', 'Saving…');
  try {
    const sub = await reg.pushManager.getSubscription();
    if (!sub) throw new Error('no subscription on this phone');
    const result = await register(sub, $('interests').value.trim());
    setMsg('interests-msg', result.interests ? 'Saved. Tomorrow\'s item will be matched to these.' : 'Saved. You will get the general item.');
  } catch (err) {
    $('interests-msg').classList.add('error');
    setMsg('interests-msg', 'Could not save: ' + errText(err));
  } finally {
    $('interests-btn').disabled = false;
  }
}

async function unsubscribe(reg) {
  $('unsubscribe-btn').disabled = true;
  try {
    const sub = await reg.pushManager.getSubscription();
    localStorage.setItem(LS_TURNED_OFF, '1');
    let serverFailed = null;
    if (sub) {
      try { await deleteOnServer(sub.endpoint); } catch (err) { serverFailed = err; }
      await sub.unsubscribe();
    }
    await refresh(reg);
    if (serverFailed) {
      $('subscribe-msg').classList.add('error');
      setMsg('subscribe-msg', 'Turned off on this phone. Deleting your data on our server failed (' + errText(serverFailed) + '); it will retry when you reopen the app.');
    } else {
      $('subscribe-msg').classList.remove('error');
      setMsg('subscribe-msg', 'Turned off. Your data has been deleted from our server.');
    }
  } catch (err) {
    $('subscribed-msg').classList.add('error');
    setMsg('subscribed-msg', 'Could not turn off: ' + errText(err));
  } finally {
    $('unsubscribe-btn').disabled = false;
  }
}

// Latest item, written by the service worker when a push arrives.
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function readLatest() {
  const db = await openDB();
  const item = await new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).get('latest');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return item;
}

async function renderLatest() {
  let item = null;
  try { item = await readLatest(); } catch (e) { return; }
  const box = $('latest');
  if (!item || !item.url) { box.classList.add('hidden'); return; }
  $('latest-title').textContent = item.title || 'Your latest item';
  $('latest-body').textContent = item.body || '';
  $('latest-outlet').textContent = item.outlet ? 'Source: ' + item.outlet : '';
  $('latest-link').href = item.url;
  $('latest-date').textContent = item.receivedAt ? new Date(item.receivedAt).toLocaleDateString() : '';
  box.classList.remove('hidden');
}

async function main() {
  if (!standalone) { show('install'); return; }
  if (!('serviceWorker' in navigator)) { show('unsupported'); return; }
  const reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
  reg.update().catch(() => {});
  await navigator.serviceWorker.ready; // subscribe() needs an active worker
  $('invite').value = localStorage.getItem(LS_INVITE) || '';
  $('subscribe-btn').addEventListener('click', () => subscribe(reg));
  $('unsubscribe-btn').addEventListener('click', () => unsubscribe(reg));
  $('interests-btn').addEventListener('click', () => saveInterests(reg));
  navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.type === 'latest') renderLatest(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') renderLatest(); });
  window.addEventListener('pageshow', renderLatest);
  renderLatest();
  await retryPendingDelete();
  await refresh(reg);
}

main().catch((err) => {
  show('unsupported');
  setMsg('unsupported-msg', errText(err));
});
