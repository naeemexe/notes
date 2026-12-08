// Background prefetch, like Notion: once the page list is in, quietly fetch every page and its
// drawings, and build their stroke outlines, so opening a page later is instant (no loading, no
// fill-in). Runs one item at a time in idle moments; pages edited elsewhere are fetched again.
import { api, cachedPage, type PageMeta } from './api';
import { getDrawing, loadDrawing, type Stroke } from './ink/drawStore';
import { strokePath } from './ink/render';
import { drawingIds } from './PageEditor';
import type { Block } from '@blocknote/core';

const idle = () => new Promise<void>((r) => {
  const ric = (window as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(() => r(), { timeout: 1500 }); else setTimeout(r, 50);
});

let running: Promise<void> | null = null;
let again: PageMeta[] | null = null;

/** Prefetch these pages (call with each new page list; overlapping calls coalesce). */
export function prefetchPages(pages: PageMeta[]) {
  if (running) { again = pages; return; }
  running = run(pages).finally(() => {
    running = null;
    if (again) { const next = again; again = null; prefetchPages(next); }
  });
}

async function run(pages: PageMeta[]) {
  for (const meta of [...pages].sort((a, b) => b.updatedAt - a.updatedAt)) { // recent first
    if (cachedPage(meta.id, meta.rev)) continue;
    await idle();
    const page = await api.getPage(meta.id).catch(() => null);
    if (!page) continue;
    for (const did of drawingIds(page.blocks as Block[])) {
      if (getDrawing(did)) continue;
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
