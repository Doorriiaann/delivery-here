# delivery here

One real, sourced piece of good news a day, delivered as a notification to an iPhone Home Screen web app.

## Parts

- **Web app** (this repo's root, served by GitHub Pages): `index.html`, `app.js`, `sw.js`, `manifest.webmanifest`, `icons/`. Add it to the Home Screen, open it from there, enter the invite code you were given, tap *Turn on notifications*.
- **Cloudflare Worker** (`worker/`): stores push subscriptions and interest lists in Workers KV. Public `/subscribe` and `/unsubscribe` accept requests only from the Pages origin; `/admin/*` needs a bearer token.
- **Sender** (`scripts/`): Node scripts using `web-push`. `scripts/daily.mjs` runs in GitHub Actions (`.github/workflows/daily.yml`) at 08:00 Europe/Berlin, fetches the feeds in `feeds.json`, picks one item, sends it to everyone and remembers it in the Worker's state store so nothing is sent twice. `scripts/send-test.mjs` sends a fixed test item.

## Secrets (names only, never in the repo)

`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `WORKER_ADMIN_TOKEN` as GitHub Actions secrets; `ADMIN_TOKEN` and `INVITE_CODE` as Worker secrets. New subscriptions need the invite code; public write routes are rate limited.

## Commands

```
npm ci
npm run deploy:worker
WORKER_URL=https://delivery-here.oshili-nawa.com WORKER_ADMIN_TOKEN=… VAPID_PUBLIC_KEY=… VAPID_PRIVATE_KEY=… npm run send-test -- --all
npm run daily:dry                      # fetch and pick without sending
node scripts/daily.mjs --force          # send now (needs the same env)
```

## Privacy

The server stores your push subscription and, later, the interest list you type. Tapping *Turn off and delete my data* in the app deletes both. Every item sent is a real article or fact with a link to its source; the app never generates news.
