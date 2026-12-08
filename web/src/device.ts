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
  ? { prefetchPages: 8, cachedPages: 25, inkPoints: 150_000, tilePixels: 24_000_000 }
  : { prefetchPages: 20, cachedPages: 60, inkPoints: 500_000, tilePixels: 64_000_000 };
// inkPoints: stroke points kept across all loaded drawings (a dense full page is ~30k).
// tilePixels: canvas pixels of painted drawing tiles (4 bytes each), nearest to the screen first;
// on-screen tiles are always painted. 24M px is ~96 MB, 64M px ~256 MB.

/** Fetch pages the user hasn't opened yet? Not on data-saver or a very slow connection. */
export const mayPrefetch = () => !nav.connection?.saveData && !/2g/.test(nav.connection?.effectiveType || '');
