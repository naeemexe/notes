// How much this device should keep in memory and fetch ahead. iPads/phones and machines with
// little RAM get smaller limits (iOS Safari reloads a tab that uses too much memory); data-saver
// or a 2G connection turns background fetching off.

type Nav = Navigator & {
  deviceMemory?: number; // GB, Chromium only
  connection?: { saveData?: boolean; effectiveType?: string };
};
const nav = navigator as Nav;

const touchApple = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS reports as a Mac
export const lowMemory = touchApple || (nav.deviceMemory !== undefined && nav.deviceMemory <= 4);

export const budget = lowMemory
  ? { prefetchPages: 8, cachedPages: 25, inkPoints: 150_000, keepPx: 1500 }
  : { prefetchPages: 20, cachedPages: 60, inkPoints: 500_000, keepPx: 2500 };
// inkPoints: stroke points kept across all loaded drawings (a dense full page is ~30k).
// keepPx: drawing tiles within this distance of the screen are painted ahead and kept.

/** Fetch pages the user hasn't opened yet? Not on data-saver or a very slow connection. */
export const mayPrefetch = () => !nav.connection?.saveData && !/2g/.test(nav.connection?.effectiveType || '');
