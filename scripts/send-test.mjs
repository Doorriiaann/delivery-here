// Hand-triggered test push. Usage:
//   node scripts/send-test.mjs --all [--url https://example.org/article]
// Needs env: WORKER_URL (https), WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY.
import { loadConfig, listSubscriptions, sendItem, pruneGone } from './lib/push.mjs';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] || true) : undefined; };
if (!flag('--all')) { console.error('Refusing to run without --all (this sends to every subscriber).'); process.exit(2); }

const cfg = loadConfig();
const today = new Date().toISOString().slice(0, 10);
const item = {
  title: 'Test: delivery here is working',
  body: 'Hand-sent test. Tap to open a real external page.',
  url: typeof flag('--url') === 'string' ? flag('--url') : 'https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/',
  outlet: 'WebKit blog',
  tag: 'delivery-here-test-' + today,
};

const subscriptions = await listSubscriptions(cfg);
console.log(`Subscriptions: ${subscriptions.length}`);
const { sent, failed, gone } = await sendItem(subscriptions, item, { ttl: 3600 });
const pruned = await pruneGone(cfg, gone);
console.log(`Done. sent=${sent} gone=${gone.length} failed=${failed}`);
if (failed > 0 || !pruned || (subscriptions.length > 0 && sent === 0)) process.exitCode = 1;
