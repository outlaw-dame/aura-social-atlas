import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { APP_OPEN, appOpenTarget, withoutOpen } from '../src/lib/app-links';
import { badgeCount } from '../src/lib/app-badge';

describe('Opening the app at a place', () => {
  test('only known places open', () => {
    expect(appOpenTarget('?open=activity')).toBe('activity');
    expect(appOpenTarget('?open=compose&x=1')).toBe('compose');
    expect(appOpenTarget('?open=toString')).toBeNull();
    expect(appOpenTarget('?open=__proto__')).toBeNull();
    expect(appOpenTarget('?open=settings')).toBeNull();
    expect(appOpenTarget('')).toBeNull();
  });
  test('the address loses ?open= and keeps the rest', () => {
    expect(withoutOpen('https://a.example/app?open=feeds&mode=dim#x')).toBe('/app?mode=dim#x');
    expect(withoutOpen('https://a.example/app?open=feeds')).toBe('/app');
  });
  test("every manifest shortcut opens a place the app knows, inside the app's scope", () => {
    const m = JSON.parse(readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
    expect(m.categories).toEqual(['social', 'news']);
    expect(m.shortcuts.length).toBeGreaterThan(0);
    for (const s of m.shortcuts) {
      const u = new URL(s.url, 'https://a.example');
      expect(u.pathname).toBe('/app');
      const place = appOpenTarget(u.search);
      expect(place).not.toBeNull();
      expect(s.name).toBe(APP_OPEN[place!].label);
    }
    // PWA icons stay PNG (AGENTS.md).
    for (const i of m.icons) expect(i.type).toBe('image/png');
  });
});

describe('App icon badge', () => {
  test('counts, never negative or fractional', () => {
    expect(badgeCount(0)).toBe(0);
    expect(badgeCount(-3)).toBe(0);
    expect(badgeCount(Number.NaN)).toBe(0);
    expect(badgeCount(4.7)).toBe(4);
    expect(badgeCount(1e9)).toBe(99_999);
  });
});

/* public/sw.js, run with stand-ins for the service worker globals. */
async function worker() {
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const store = new Map<string, string>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const badges: (number | null)[] = [];
  const self = {
    addEventListener: (t: string, f: (e: unknown) => void) => { (listeners[t] ??= []).push(f); },
    location: { origin: 'https://a.example' },
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => { shown.push({ title, options }); } },
    navigator: { setAppBadge: async (n: number) => { badges.push(n); }, clearAppBadge: async () => { badges.push(null); } },
    clients: { matchAll: async () => [], openWindow: async () => null },
  };
  const caches = { open: async () => ({ match: async (k: string) => (store.has(k) ? new Response(store.get(k)) : undefined), put: async (k: string, r: Response) => { store.set(k, await r.text()); } }), keys: async () => [] };
  new Function('self', 'caches', readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'))(self, caches);
  const fire = async (type: string, event: Record<string, unknown>) => {
    const waits: Promise<unknown>[] = [];
    for (const f of listeners[type] ?? []) f({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  const push = (json: unknown) => fire('push', { data: json === undefined ? null : { json: () => json } });
  return { fire, push, shown, badges };
}

describe('Service worker push', () => {
  test('reads the declarative message', async () => {
    const w = await worker();
    await w.push({ web_push: 8030, mutable: true, notification: { title: 'Ann mentioned you', body: 'hi', navigate: '/app?open=activity', data: { kind: 'mention' } }, title: 'x', body: 'y', kind: 'follow' });
    expect(w.shown[0].title).toBe('Ann mentioned you');
    expect(w.shown[0].options).toMatchObject({ body: 'hi', tag: 'atlas-mention', renotify: true });
  });
  test('reads the older format', async () => {
    const w = await worker();
    await w.push({ title: 'Ben followed you', body: '', kind: 'follow' });
    expect(w.shown[0]).toMatchObject({ title: 'Ben followed you', options: { tag: 'atlas-follow', renotify: false } });
  });
  test("reads a notification the browser already parsed (no data)", async () => {
    const w = await worker();
    await w.fire('push', { data: null, notification: { title: 'Cat liked your post', body: 'Nice', data: { kind: 'favourite' } } });
    expect(w.shown[0]).toMatchObject({ title: 'Cat liked your post', options: { body: 'Nice', tag: 'atlas-favourite' } });
  });
  test('each push adds one to the badge, counting on from what the app last said', async () => {
    const w = await worker();
    await w.fire('message', { data: { type: 'atlas-badge', count: 3 } });
    await w.push({ title: 'a', body: '', kind: 'mention' });
    await Promise.all([w.push({ title: 'b', body: '', kind: 'reblog' }), w.push({ title: 'c', body: '', kind: 'follow' })]);
    expect(w.badges).toEqual([3, 4, 5, 6]);
    await w.fire('message', { data: { type: 'atlas-badge', count: 0 } });
    expect(w.badges.at(-1)).toBeNull();
  });
});

describe('Telling the service worker the count', () => {
  test('waits for the worker to be ready and sends the newest count, even with no controller yet', async () => {
    const sent: unknown[] = [];
    let ready!: (r: unknown) => void;
    const nav = globalThis.navigator as unknown as Record<string, unknown>;
    const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { ...nav, serviceWorker: { controller: null, ready: new Promise(r => { ready = r; }) } } });
    try {
      const { setAppBadge } = await import('../src/lib/app-badge');
      await setAppBadge(7);
      await setAppBadge(9);
      expect(sent).toEqual([]);
      ready({ active: { postMessage: (m: unknown) => sent.push(m) } });
      await new Promise(r => setTimeout(r, 0));
      expect(sent).toEqual([{ type: 'atlas-badge', count: 9 }]);
      await setAppBadge(0);
      await new Promise(r => setTimeout(r, 0));
      expect(sent.at(-1)).toEqual({ type: 'atlas-badge', count: 0 });
    } finally {
      if (before) Object.defineProperty(globalThis, 'navigator', before);
    }
  });
});
