/* Atlas service worker — offline shell for the /app phone app.
 *
 * Registered only by /app (scope "/app"), only in production, only over a secure
 * connection and only as a top-level page (src/lib/register-sw.ts).
 *
 * - Navigations: network first (with navigation preload), but the /app shell kept from last time is shown when
 *   the network takes over NAV_TIMEOUT_MS or answers with an error. While Atlas's server restarts (a deploy, a
 *   crash), Cloudflare Tunnel answers 502 at once, so a navigation that gets 502/503/504 or no connection is asked
 *   again after 1 s and 2 s (RETRY_DELAYS_MS, as src/lib/restart-retry.ts does for reads); the fresh shell is still
 *   saved for next time. Offline falls back to the cached shell as before.
 * - Hashed build assets (/assets/*): cache first — their names change whenever their content does.
 * - Icons and the manifest: stale-while-revalidate.
 * - API, auth and server-function requests, and anything that isn't GET: never touched.
 *   Where the browser supports Service Worker static routing (Safari 27, Chromium), those
 *   requests skip this worker entirely instead of waking it up just to pass them through.
 */
const VERSION = 'v1';
const SHELL_CACHE = `atlas-shell-${VERSION}`;
const ASSET_CACHE = `atlas-assets-${VERSION}`;
const ASSET_LIMIT = 120;
// The app icon's badge count while the app is closed (see the push handler below).
const BADGE_CACHE = 'atlas-state';
const BADGE_KEY = '/__atlas/badge';
const SHELL_URL = '/app';
const PRECACHE = [SHELL_URL, '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/favicon.png'];

// Requests that must always go to the network (sign-in, API, server functions, OAuth callbacks).
const NETWORK_ONLY_PATHS = ['/api/', '/auth', '/fedizen/callback', '/_serverFn/', '/_server'];
const isNetworkOnly = (url) => NETWORK_ONLY_PATHS.some((p) => url.pathname.startsWith(p));

// Only same-origin hashed build assets are ever precached.
const MAX_PRECACHE_ASSETS = 100;
function buildAssetUrls(urls) {
  const out = new Set();
  for (const raw of urls) {
    try {
      const url = new URL(raw, self.location.origin);
      if (url.origin === self.location.origin && url.pathname.startsWith('/assets/')) out.add(url.pathname);
    } catch { /* not a URL */ }
    if (out.size >= MAX_PRECACHE_ASSETS) break;
  }
  return [...out];
}
async function precacheAssets(urls) {
  const cache = await caches.open(ASSET_CACHE);
  await Promise.allSettled(buildAssetUrls(urls).map(async (path) => {
    if (!(await cache.match(path))) await cache.add(path);
  }));
}

self.addEventListener('install', (event) => {
  // Static routing: let the browser bypass this worker for network-only traffic.
  if (typeof event.addRoutes === 'function') {
    const rules = [
      ...NETWORK_ONLY_PATHS.map((p) => ({ condition: { urlPattern: `${p}*` }, source: 'network' })),
      { condition: { requestMethod: 'POST' }, source: 'network' },
    ];
    // One rule per call: a condition this browser doesn't support must not drop the others.
    event.waitUntil(Promise.allSettled(rules.map((rule) => event.addRoutes(rule))));
  }
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // addAll is all-or-nothing; one missing file must not abort the install.
    await Promise.allSettled(PRECACHE.map((url) => cache.add(new Request(url, { cache: 'reload' }))));
    // The page's own requests happened before this worker controlled it, so cache the scripts and
    // styles the shell HTML references now; otherwise an offline reload could not render it.
    const shell = await cache.match(SHELL_URL);
    if (shell) {
      const html = await shell.clone().text();
      await precacheAssets(html.match(/\/assets\/[^"'\s<>)]+/g) || []);
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE, ASSET_CACHE, BADGE_CACHE]);
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith('atlas-') && !keep.has(n)).map((n) => caches.delete(n)));
    if (self.registration.navigationPreload) {
      try { await self.registration.navigationPreload.enable(); } catch { /* unsupported */ }
    }
    await self.clients.claim();
  })());
});

// Lazily loaded chunks (the Framework7 app itself) aren't in the HTML: the page reports what it loaded.
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'atlas-precache' || !Array.isArray(data.urls)) return;
  event.waitUntil(precacheAssets(data.urls.filter((u) => typeof u === 'string')));
});

async function trim(cacheName, max) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}

const NAV_TIMEOUT_MS = 2000;
const RESTARTING_STATUSES = [502, 503, 504];
const RETRY_DELAYS_MS = [1000, 2000];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The navigation's answer, asked again (fresh, without the preload) while the server is restarting.
async function navigationResponse(event) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= RETRY_DELAYS_MS.length;
    try {
      const response = (attempt === 0 && (await event.preloadResponse)) || (await fetch(event.request));
      if (last || !RESTARTING_STATUSES.includes(response.status)) return response;
    } catch (error) {
      if (last) throw error;
    }
    await pause(RETRY_DELAYS_MS[attempt]);
  }
}

async function navigation(event) {
  const isShell = new URL(event.request.url).pathname === SHELL_URL;
  const cache = await caches.open(SHELL_CACHE);
  const network = navigationResponse(event).then((response) => {
    if (response.ok && isShell) return cache.put(SHELL_URL, response.clone()).then(() => response, () => response);
    return response;
  });
  event.waitUntil(network.catch(() => undefined));
  const kept = isShell ? await cache.match(SHELL_URL) : undefined;
  if (!kept) {
    try { return await network; } catch { return (await cache.match(SHELL_URL)) || Response.error(); }
  }
  const late = new Promise((resolve) => setTimeout(() => resolve(null), NAV_TIMEOUT_MS));
  try {
    const first = await Promise.race([network, late]);
    return first && first.ok ? first : kept;
  } catch {
    return kept;
  }
}

async function cacheFirst(event) {
  const cache = await caches.open(ASSET_CACHE);
  const hit = await cache.match(event.request);
  if (hit) return hit;
  const response = await fetch(event.request);
  if (response.ok) {
    const copy = response.clone();
    event.waitUntil(cache.put(event.request, copy).then(() => trim(ASSET_CACHE, ASSET_LIMIT)));
  }
  return response;
}

async function staleWhileRevalidate(event) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(event.request);
  const network = fetch(event.request).then((response) => {
    if (response.ok) return cache.put(event.request, response.clone()).then(() => response);
    return response;
  }).catch(() => undefined);
  if (hit) { event.waitUntil(network); return hit; }
  return (await network) || Response.error();
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || isNetworkOnly(url)) return;
  if (request.mode === 'navigate') { event.respondWith(navigation(event)); return; }
  if (url.pathname.startsWith('/assets/')) { event.respondWith(cacheFirst(event)); return; }
  if (PRECACHE.includes(url.pathname)) { event.respondWith(staleWhileRevalidate(event)); }
});

// Push notifications from Atlas's relay (src/lib/push/relay.server.ts), already stripped of anything Fedizen sent that
// a notification doesn't need. The relay sends a Declarative Web Push message ({web_push: 8030, notification: {…}}),
// which Safari (iOS and iPadOS 18.4+, macOS 15.5+) can show by itself, with {title, body, kind} beside it; workers
// from before read only those. Here both are read, and where the browser already parsed the declarative message
// (event.notification, with no event.data) that is read instead. One notification per kind is replaced rather than
// stacked (tag), each one adds to the app icon's badge, and tapping one opens Activity in Atlas.
async function readBadge() {
  try {
    const hit = await (await caches.open(BADGE_CACHE)).match(BADGE_KEY);
    const n = hit ? Number(await hit.text()) : 0;
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 99999) : 0;
  } catch { return 0; }
}
async function setBadge(n) {
  try { await (await caches.open(BADGE_CACHE)).put(BADGE_KEY, new Response(String(n))); } catch { /* storage full */ }
  const nav = self.navigator;
  try {
    if (n > 0 && nav.setAppBadge) await nav.setAppBadge(n);
    else if (nav.clearAppBadge) await nav.clearAppBadge();
  } catch { /* badging not allowed here */ }
}
// Pushes can arrive together: each badge change waits for the one before it.
let badgeQueue = Promise.resolve();
const changeBadge = (next) => (badgeQueue = badgeQueue.then(async () => setBadge(await next(await readBadge()))).catch(() => undefined));

const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
function pushNotice(event) {
  let data = null;
  try { data = event.data ? event.data.json() : null; } catch { data = null; }
  const declared = data && data.web_push === 8030 && data.notification && typeof data.notification === 'object' ? data.notification : null;
  const proposed = !data && event.notification ? event.notification : null;
  const from = declared || proposed || data || {};
  const extra = from.data && typeof from.data === 'object' ? from.data : {};
  const kindRaw = typeof extra.kind === 'string' ? extra.kind : data && typeof data.kind === 'string' ? data.kind : 'other';
  return {
    title: text(from.title, 120) || 'Atlas',
    body: text(from.body, 240),
    kind: kindRaw.replace(/[^a-z_]/g, '').slice(0, 30) || 'other',
  };
}

self.addEventListener('push', (event) => {
  const { title, body, kind } = pushNotice(event);
  event.waitUntil(Promise.all([
    self.registration.showNotification(title, {
      body, tag: `atlas-${kind}`, renotify: kind === 'mention', icon: '/icon-192.png', badge: '/icon-192.png', data: { kind },
    }),
    changeBadge((n) => n + 1),
  ]));
});

// The open app knows the exact unread count (src/lib/app-badge.ts): pushes count on from it.
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'atlas-badge' || typeof data.count !== 'number') return;
  event.waitUntil(changeBadge(() => Math.max(0, Math.min(Math.floor(data.count) || 0, 99999))));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = all.find((c) => new URL(c.url).pathname.startsWith('/app')) || all.find((c) => new URL(c.url).origin === self.location.origin);
    if (app) {
      await app.focus();
      app.postMessage({ type: 'atlas-open-activity' });
      return;
    }
    await self.clients.openWindow('/app?open=activity');
  })());
});

// The browser replaced this subscription (keys rotated or expired): tell any open Atlas page to register again.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((all) => all.forEach((c) => c.postMessage({ type: 'atlas-push-renew' }))));
});
