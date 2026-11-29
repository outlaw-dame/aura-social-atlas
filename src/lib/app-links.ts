/**
 * Places the /app phone app opens at from a link: the web app manifest's shortcuts (the Dock and File menus of a Mac
 * web app, Safari 17.4+; a long press on Android) and a tapped notification (public/sw.js, push relay). Only these
 * names are understood; anything else opens the app as usual.
 */
export const APP_OPEN = {
  compose: { label: 'New Post' },
  feeds: { label: 'Feeds', tab: 'tab-feeds' },
  discover: { label: 'Discover', tab: 'tab-discover' },
  groups: { label: 'Groups', tab: 'tab-groups' },
  activity: { label: 'Activity', tab: 'tab-activity' },
} as const satisfies Record<string, { label: string; tab?: string }>;
export type AppOpen = keyof typeof APP_OPEN;

export const appLink = (open: AppOpen) => `/app?open=${open}`;

/** Where a /app address asks to open (its ?open=), or null. */
export function appOpenTarget(search: string): AppOpen | null {
  const v = new URLSearchParams(search).get('open');
  return v && Object.prototype.hasOwnProperty.call(APP_OPEN, v) ? (v as AppOpen) : null;
}

/** The same address without ?open=, so a reload or a shared link doesn't open it again. */
export function withoutOpen(href: string): string {
  const u = new URL(href);
  u.searchParams.delete('open');
  return u.pathname + u.search + u.hash;
}
