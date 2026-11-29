/**
 * The app icon's badge (Badging API: navigator.setAppBadge / clearAppBadge). Safari shows it on Home Screen web apps
 * (iOS and iPadOS 16.4+) and on Mac web apps (macOS Sonoma); Chromium shows it on installed apps. It is the unread
 * Activity count, the same number as the Activity tab's badge.
 *
 * While the app is closed, public/sw.js adds one per push it shows; this module hands it the exact count whenever
 * the app knows it, so the next push counts on from there.
 */
type BadgeNavigator = Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };

export const badgeSupported = () => typeof navigator !== 'undefined' && typeof (navigator as BadgeNavigator).setAppBadge === 'function';

/** What the badge shows for a count: nothing at 0 or less (or a count that isn't a number), otherwise the count. */
export function badgeCount(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 99_999) : 0;
}

export async function setAppBadge(n: number): Promise<void> {
  const nav = typeof navigator !== 'undefined' ? (navigator as BadgeNavigator) : null;
  const count = badgeCount(n);
  try {
    if (nav?.setAppBadge && count > 0) await nav.setAppBadge(count);
    else if (nav?.clearAppBadge) await nav.clearAppBadge();
  } catch { /* not allowed here (not installed, or notification permission not granted): nothing to show */ }
  // The service worker keeps counting from here while the app is closed.
  try { navigator.serviceWorker?.controller?.postMessage({ type: 'atlas-badge', count }); } catch { /* no worker */ }
}
