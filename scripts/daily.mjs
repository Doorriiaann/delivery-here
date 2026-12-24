// Daily job: fetch the configured feeds, pick one item, send it to everyone, remember it.
// Usage: node scripts/daily.mjs [--force] [--dry-run] [--feed <url>]
//   --force    run even outside 08:00 Europe/Berlin and even if today's item was already sent
//   --dry-run  fetch and pick, but send nothing and store nothing
//   --feed     use this one feed URL instead of feeds.json (handy for testing)
// Needs env: WORKER_URL, WORKER_ADMIN_TOKEN, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (not for --dry-run without a Worker).
// Optional: DEEPSEEK_API_KEY enables per-reader matching; without it everyone gets the default pick.
import { readFile } from 'node:fs/promises';
import Parser from 'rss-parser';
import { loadConfig, listSubscriptions, sendItem, pruneGone, getState, putState, withDeadline } from './lib/push.mjs';
import { matchItems } from './lib/match.mjs';

const TIMEZONE = 'Europe/Berlin';
const SEND_HOUR = 8;
const STATE_NAME = 'daily';
const RECENT_KEEP = 200;         // remembered URLs, so an item is never sent twice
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
    const entries = feed.kind === 'wikipedia-dyk' ? await fetchWikipediaDyk(feed) : (await withDeadline(parser.parseURL(feed.url), FEED_TIMEOUT_MS + 5000, 'feed deadline')).items || [];
    let used = 0;
    for (const entry of entries) {
      const item = toCandidate(entry, feed);
      if (item) { candidates.push(item); used++; }
    }
    console.log(`feed ${feed.name}: ${entries.length} entries, ${used} usable`);
  } catch (err) {
    console.log(`feed ${feed.name}: FAILED (${err && err.message ? err.message : err})`);
  }
}

const fresh = candidates
  .filter((c) => !recent.has(c.url))
  .filter((c) => !c.published || (now - c.published) / 86_400_000 <= MAX_ITEM_AGE_DAYS)
  .sort((a, b) => (a.priority - b.priority) || ((b.published || 0) - (a.published || 0)));
console.log(`candidates ${candidates.length}, fresh ${fresh.length}`);
if (!fresh.length) { console.error('No usable item today.'); process.exit(1); }

// Default pick: the newest item from the highest-priority feed. Used for readers without a match and when the AI step is off or fails.
const defaultPick = fresh[0];
console.log(`default pick: "${defaultPick.title}" (${defaultPick.outlet}) ${defaultPick.url}`);
console.log(`teaser: ${defaultPick.teaser}`);

const subscriptions = dryRun && !cfg ? [] : await listSubscriptions(cfg);
console.log(`Subscriptions: ${subscriptions.length}`);

// Per-reader matching. The model sees only the fetched candidates and picks indexes; interests are never logged.
const MAX_CANDIDATES = 120;
const pool = fresh.slice(0, MAX_CANDIDATES);
const picks = new Map(); // subscription index -> candidate
let generalIdx = null;
if (process.env.DEEPSEEK_API_KEY && subscriptions.length) {
  try {
    const readers = subscriptions.map((s) => ({ interests: (s.interests || '').slice(0, 500) }));
    const result = await matchItems({ apiKey: process.env.DEEPSEEK_API_KEY, candidates: pool, readers });
    generalIdx = result.general;
    for (const [i, p] of result.picks) picks.set(i, p);
    console.log(`matched ${picks.size} of ${subscriptions.length} readers; general pick ${generalIdx === null ? 'none' : '"' + pool[generalIdx].title + '"'}`);
  } catch (err) {
    console.log(`matching skipped: ${err && err.message ? err.message : err}`);
  }
} else {
  console.log(process.env.DEEPSEEK_API_KEY ? 'no subscriptions' : 'no DEEPSEEK_API_KEY: everyone gets the default pick');
}
const general = generalIdx === null ? defaultPick : pool[generalIdx];

// Group readers by chosen item.
const groups = new Map(); // url -> { item, records }
subscriptions.forEach((rec, i) => {
  const chosen = picks.has(i) ? pool[picks.get(i).index] : general;
  if (!groups.has(chosen.url)) groups.set(chosen.url, { item: chosen, records: [] });
  groups.get(chosen.url).records.push(rec);
});
for (const { item: c, records } of groups.values()) console.log(`-> ${records.length} reader(s): "${c.title}" (${c.outlet})`);

if (dryRun) { console.log('Dry run: nothing sent.'); process.exit(0); }

let sent = 0, failed = 0;
const gone = [];
for (const { item: c, records } of groups.values()) {
  const item = { title: c.title, body: c.teaser || `From ${c.outlet}. Tap to read.`, url: c.url, outlet: c.outlet, tag: 'delivery-here-' + today };
  const r = await sendItem(records, item);
  sent += r.sent; failed += r.failed; gone.push(...r.gone);
}
const pruned = await pruneGone(cfg, gone);

const sentUrls = [...groups.keys()];
const recentUrls = [...sentUrls, ...[...recent].filter((u) => !sentUrls.includes(u))].slice(0, RECENT_KEEP);
await putState(cfg, STATE_NAME, { lastDate: today, lastTitle: general.title, lastUrl: general.url, lastOutlet: general.outlet, recentUrls });
console.log(`Done. sent=${sent} gone=${gone.length} failed=${failed}`);
if (failed > 0 || !pruned || (subscriptions.length > 0 && sent === 0)) process.exitCode = 1;

function toCandidate(entry, feed) {
  const title = clean(entry.title);
  const url = httpsOnly(entry.link);
  if (!title || !url) return null;
  if (feed.skipTitles && new RegExp(feed.skipTitles, 'i').test(title)) return null;
  let raw = clean(entry.contentSnippet || entry.summary || entry.content || entry.description || '');
  if (feed.stripTeaser) raw = raw.replace(new RegExp(feed.stripTeaser, 'i'), '').trim();
  const teaser = truncate(raw, TEASER_MAX);
  const published = entry.isoDate ? new Date(entry.isoDate) : (entry.pubDate ? new Date(entry.pubDate) : null);
  const author = feed.withAuthor && entry.creator ? clean(entry.creator) : '';
  const outlet = author ? `${feed.name}, by ${truncate(author, 40)}` : feed.name;
  return { title: truncate(title, 120), teaser, url, outlet, priority: feed.priority || 99, published: published && !Number.isNaN(published.getTime()) ? published : null };
}

// Wikipedia's featured-content API for today (Europe/Berlin date); "Did you know" facts with their article links.
async function fetchWikipediaDyk(feed) {
  const res = await withDeadline(fetch(feed.url + today.replace(/-/g, '/'), { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } }), FEED_TIMEOUT_MS, 'feed deadline');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return (data.dyk || []).map((d) => {
    // The bolded link is the article the fact is about; fall back to the first article link.
    const html = String(d.html || '');
    const href = '((?:https:\\/\\/en\\.wikipedia\\.org)?\\/wiki\\/[^"#?]+)';
    const m = html.match(new RegExp('<b[^>]*>.*?<a[^>]+href="' + href + '"', 'i')) || html.match(new RegExp('<a[^>]+href="' + href + '"', 'i'));
    const link = m ? (m[1].startsWith('http') ? m[1] : 'https://en.wikipedia.org' + m[1]) : null;
    const text = clean(d.text || '').replace(/^\.\.\.\s*/, '');
    return { title: text ? 'Did you know ' + text : '', link, contentSnippet: '', isoDate: now.toISOString() };
  });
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
