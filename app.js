const VAPID_PUBLIC_KEY = 'BBIdwokkcALIj4H-iGFGBL2wfvOfYdObtgwaYl_dMSOFDVabxc6LPZldrm0moAAciMAi2PSpP_uWq1lJRdqvNcE';

const $ = (id) => document.getElementById(id);
const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function show(id) {
  for (const el of document.querySelectorAll('.card')) el.classList.add('hidden');
  $(id).classList.remove('hidden');
}

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function refresh(reg) {
  if (!('PushManager' in window) || !('Notification' in window)) { show('unsupported'); return; }
  if (Notification.permission === 'denied') { show('denied'); return; }
  const sub = await reg.pushManager.getSubscription();
  if (sub) {
    $('endpoint').textContent = new URL(sub.endpoint).host;
    show('subscribed');
  } else {
    show('subscribe');
  }
}

async function subscribe(reg) {
  $('subscribe-btn').disabled = true;
  $('subscribe-msg').textContent = '';
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { await refresh(reg); return; }
    await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    });
    await refresh(reg);
  } catch (err) {
    $('subscribe-msg').textContent = 'Could not subscribe: ' + (err && err.message ? err.message : err);
  } finally {
    $('subscribe-btn').disabled = false;
  }
}

async function unsubscribe(reg) {
  const sub = await reg.pushManager.getSubscription();
  if (sub) await sub.unsubscribe();
  await refresh(reg);
}

async function main() {
  if (!standalone) { show('install'); return; }
  if (!('serviceWorker' in navigator)) { show('unsupported'); return; }
  const reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
  $('subscribe-btn').addEventListener('click', () => subscribe(reg));
  $('unsubscribe-btn').addEventListener('click', () => unsubscribe(reg));
  await refresh(reg);
}

main().catch((err) => {
  show('unsupported');
  $('unsupported-msg').textContent = String(err && err.message ? err.message : err);
});
