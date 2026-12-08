// Background prefetch, like Notion: quietly fetch the pages the user is likely to open next, and
// their drawings with outlines built, so opening them is instant. Not the whole notebook: a set
// sized for this device (see device.ts), in priority order:
//   1. pages opened recently on this device (tracked in localStorage)
//   2. the open page's parent and sub-pages
//   3. pages edited most recently (on any device)
// One item at a time, in idle moments; paused while drawing or while the tab is hidden.
// Memory stays bounded by the caches' own limits (api.ts pages, drawStore.ts ink).
import { api, cachedPage, type PageMeta } from './api';
import { budget, mayPrefetch } from './device';
import { getDrawing, inkPointsHeld, loadDrawing, type Stroke } from './ink/drawStore';
import { strokePath } from './ink/render';
import { isInking } from './ink/session';
import { drawingIds } from './blocks';

// ---- which pages this device opens ----
const RECENT_KEY = 'notes:recent';
const RECENT_MAX = 20;
const readRecent = (): string[] => {
  try { const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); return Array.isArray(v) ? v : []; }
  catch { return []; }
};
/** Remember that a page was opened (most recent first). */
export function noteOpened(id: string) {
  if (!id) return;
  const list = [id, ...readRecent().filter((x) => x !== id)].slice(0, RECENT_MAX);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* storage full or blocked */ }
}

/** The pages worth having ready, most likely first, capped for this device. */
export function prefetchSet(pages: PageMeta[], current: string) {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const out: PageMeta[] = [];
  const add = (p: PageMeta | undefined) => {
    if (p && p.id !== current && !out.includes(p) && out.length < budget.prefetchPages) out.push(p);
  };
  for (const id of readRecent()) add(byId.get(id));
  const cur = byId.get(current);
  if (cur?.parentId) add(byId.get(cur.parentId));
  pages.filter((p) => p.parentId === current).sort((a, b) => a.order - b.order).forEach(add);
  [...pages].sort((a, b) => b.updatedAt - a.updatedAt).forEach(add);
  return out;
}

// ---- the background worker ----
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function idle() {
  for (;;) {
    await new Promise<void>((r) => {
      const ric = (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (ric) ric(() => r(), { timeout: 1500 }); else setTimeout(r, 50);
    });
    if (!document.hidden && !isInking()) return;
    await sleep(500); // the user is drawing, or the tab is in the background: wait
  }
}

let running: Promise<void> | null = null;
let again: { pages: PageMeta[]; current: string } | null = null;

/** Prefetch for this page list and open page (call on every change; calls coalesce). */
export function prefetchPages(pages: PageMeta[], current: string) {
  if (!mayPrefetch()) return;
  if (running) { again = { pages, current }; return; }
  running = run(prefetchSet(pages, current)).finally(() => {
    running = null;
    if (again) { const next = again; again = null; prefetchPages(next.pages, next.current); }
  });
}

async function run(want: PageMeta[]) {
  for (const meta of want) {
    // a fresh copy may already be here; its drawings may still have been dropped for memory
    let page = cachedPage(meta.id, meta.rev) ?? null;
    if (!page) {
      await idle();
      page = await api.getPage(meta.id).catch(() => null);
      if (!page) continue;
    }
    for (const did of drawingIds(page.blocks)) {
      if (getDrawing(did)) continue;
      // leave room for what the user opens: prefetched ink takes at most ~70% of the budget
      if (inkPointsHeld() > budget.inkPoints * 0.7) break;
      await idle();
      const d = await loadDrawing(did, page.id);
      if (d) await warm(d.strokes);
    }
  }
}

/** Build (and cache) stroke outlines in idle slices; painting them later is then quick. */
async function warm(strokes: Stroke[]) {
  for (let i = 0; i < strokes.length;) {
    await idle();
    const end = performance.now() + 8;
    while (i < strokes.length && performance.now() < end) strokePath(strokes[i++]);
  }
}
