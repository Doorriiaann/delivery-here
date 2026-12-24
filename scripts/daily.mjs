// Daily job: fetch the configured feeds, pick one item, send it to everyone, remember it.
// Usage: node scripts/daily.mjs [--force] [--dry-run] [--feed <url>]
//   --force    run even outside 08:00 Europe/Berlin and even if today's item was already sent
//   --dry-run  fetch and pick, but send nothing and store nothing
//   --feed     use this one feed URL instead of feeds.json (handy for testing)
// Needs env: WORKER_URL, WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (not for --dry-run without a Worker).
import { readFile } from 'node:fs/promises';
import Parser from 'rss-parser';
import { loadConfig, listSubscriptions, sendItem, pruneGone, getState, putState, withDeadline } from './lib/push.mjs';

const TIMEZONE = 'Europe/Berlin';
const SEND_HOUR = 8;
const STATE_NAME = 'daily';
const RECENT_KEEP = 90;          // remembered URLs, so an item is never sent twice
const MAX_ITEM_AGE_DAYS = 7;
const TEASER_MAX = 160;
const FEED_TIMEOUT_MS = 15_000;
const USER_AGENT = 'delivery-here/0.5 (+https://github.com/Doorriiaann/delivery-here)';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const force = has('--force');
const dryRun = has('--dry-run');

const now = new Date();
const berlin = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }).formatToParts(now);
const part = (t) => berlin.find((p) => p.type === t).value;
const today = `${part('year')}-${part('month')}-${part('day')}`;
const hour = Number(part('hour')) % 24;
console.log(`Berlin date ${today}, hour ${hour}${force ? ' (forced)' : ''}${dryRun ? ' (dry run)' : ''}`);
if (!force && hour !== SEND_HOUR) { console.log(`Not ${SEND_HOUR}:00 in ${TIMEZONE}; nothing to do.`); process.exit(0); }

let cfg = null;
try { cfg = loadConfig(); } catch (err) { if (!dryRun) throw err; console.log(`No Worker config (${err.message}); dry run continues without state.`); }

const state = cfg ? (await getState(cfg, STATE_NAME)) || {} : {};
const recent = new Set(Array.isArray(state.recentUrls) ? state.recentUrls : []);
if (!force && state.lastDate === today) { console.log(`Already sent today (${state.lastTitle || 'untitled'}); nothing to do.`); process.exit(0); }

const feeds = opt('--feed') ? [{ name: new URL(opt('--feed')).hostname, url: opt('--feed') }] : JSON.parse(await readFile(new URL('../feeds.json', import.meta.url), 'utf8')).feeds;
if (!feeds.length) { console.log('feeds.json has no feeds configured yet; nothing to do.'); process.exit(0); }

const parser = new Parser({ timeout: FEED_TIMEOUT_MS, headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8' } });
const candidates = [];
for (const feed of feeds) {
  try {
    const parsed = await withDeadline(parser.parseURL(feed.url), FEED_TIMEOUT_MS + 5000, 'feed deadline');
    let used = 0;
    for (const entry of parsed.items || []) {
      const item = toCandidate(entry, feed);
      if (item) { candidates.push(item); used++; }
    }
    console.log(`feed ${feed.name}: ${parsed.items ? parsed.items.length : 0} entries, ${used} usable`);
  } catch (err) {
    console.log(`feed ${feed.name}: FAILED (${err && err.message ? err.message : err})`);
  }
}

const fresh = candidates
  .filter((c) => !recent.has(c.url))
  .filter((c) => !c.published || (now - c.published) / 86_400_000 <= MAX_ITEM_AGE_DAYS)
  .sort((a, b) => (b.published || 0) - (a.published || 0));
console.log(`candidates ${candidates.length}, fresh ${fresh.length}`);
if (!fresh.length) { console.error('No usable item today.'); process.exit(1); }

// Milestone 4: same item for everyone, the newest. Interest matching replaces this line later.
const pick = fresh[0];
console.log(`pick: "${pick.title}" (${pick.outlet}) ${pick.url}`);

if (dryRun) { console.log('Dry run: nothing sent.'); process.exit(0); }

const subscriptions = await listSubscriptions(cfg);
console.log(`Subscriptions: ${subscriptions.length}`);
const item = { title: pick.title, body: pick.teaser || `From ${pick.outlet}. Tap to read.`, url: pick.url, outlet: pick.outlet, tag: 'delivery-here-' + today };
const { sent, failed, gone } = await sendItem(subscriptions, item);
const pruned = await pruneGone(cfg, gone);

const recentUrls = [pick.url, ...[...recent].filter((u) => u !== pick.url)].slice(0, RECENT_KEEP);
await putState(cfg, STATE_NAME, { lastDate: today, lastTitle: pick.title, lastUrl: pick.url, lastOutlet: pick.outlet, recentUrls });
console.log(`Done. sent=${sent} gone=${gone.length} failed=${failed}`);
if (failed > 0 || !pruned || (subscriptions.length > 0 && sent === 0)) process.exitCode = 1;

function toCandidate(entry, feed) {
  const title = clean(entry.title);
  const url = httpsOnly(entry.link);
  if (!title || !url) return null;
  const raw = entry.contentSnippet || entry.summary || entry.content || entry.description || '';
  const teaser = truncate(clean(raw), TEASER_MAX);
  const published = entry.isoDate ? new Date(entry.isoDate) : (entry.pubDate ? new Date(entry.pubDate) : null);
  return { title: truncate(title, 120), teaser, url, outlet: feed.name, published: published && !Number.isNaN(published.getTime()) ? published : null };
}

function clean(s) {
  return String(s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}

function truncate(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  return cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 30)).trim() + '…';
}

function httpsOnly(u) {
  try { const x = new URL(String(u || '').trim()); return x.protocol === 'https:' ? x.href : null; } catch { return null; }
}
