// Which drawing tiles are painted, and in what order.
//
// Every mounted tile registers here. On load, scroll and resize the planner sorts tiles by distance
// from the screen and marks the nearest ones "wanted" until budget.tilePixels of canvas memory is
// used (on-screen tiles always count as wanted). Wanted tiles are painted in the background,
// nearest first, a few ms per frame; tiles beyond the budget are freed. So after a page opens,
// the ink below the fold gets painted before the user scrolls to it, and memory stays bounded.
import { budget } from '../device';

export type TileHandle = {
  el: HTMLElement;
  /** canvas pixels this tile needs when painted */
  pixels(): number;
  /** told on every plan: paint (with priority = distance from screen, 0 = on screen) or free */
  plan(wanted: boolean, distance: number): void;
};

const tiles = new Set<TileHandle>();
let planRaf = 0;
const schedulePlan = () => { if (!planRaf) planRaf = requestAnimationFrame(plan); };

export function registerTile(t: TileHandle) {
  tiles.add(t);
  watchContent(t.el);
  schedulePlan();
  return () => { tiles.delete(t); schedulePlan(); };
}
/** A tile's size or position changed (drawing resized, content above it moved). */
export const replanTiles = schedulePlan;

window.addEventListener('scroll', schedulePlan, { capture: true, passive: true }); // any scroller
window.addEventListener('resize', schedulePlan);
// content above a drawing grew or shrank (typing, images loading, a toggle opened): tiles moved.
// The page scrolls inside .scroller, so watch what's inside it (the body never changes size).
const contentObserver = new ResizeObserver(schedulePlan);
const watched = new Set<Element>();
function watchContent(el: HTMLElement) {
  for (const w of watched) if (!w.isConnected) { contentObserver.unobserve(w); watched.delete(w); } // left pages
  const content = el.closest('.scroller')?.firstElementChild;
  if (content && !watched.has(content)) { watched.add(content); contentObserver.observe(content); }
}

function plan() {
  planRaf = 0;
  const vh = window.innerHeight;
  const list = [...tiles].map((t) => {
    const r = t.el.getBoundingClientRect();
    const distance = r.bottom < 0 ? -r.bottom : r.top > vh ? r.top - vh : 0;
    return { t, distance, hidden: r.width === 0 && r.height === 0 }; // e.g. inside a collapsed toggle
  }).sort((a, b) => a.distance - b.distance);
  let used = 0;
  for (const { t, distance, hidden } of list) {
    const px = t.pixels();
    const wanted = !hidden && (distance === 0 || used + px <= budget.tilePixels);
    if (wanted) used += px;
    t.plan(wanted, distance);
  }
}

// ---- background painting: jobs run nearest-first, within a per-frame time budget ----
export type PaintJob = { priority: number; step(): boolean }; // step: a small piece of work; true when done
const jobs = new Set<PaintJob>();
let paintRaf = 0;
const ON_SCREEN_MS = 10; // per frame while something on screen still needs ink
const AHEAD_MS = 5; // per frame for tiles off screen (keeps scrolling smooth)

function runJobs() {
  paintRaf = 0;
  const start = performance.now();
  while (jobs.size) {
    let next: PaintJob | null = null;
    for (const j of jobs) if (!next || j.priority < next.priority) next = j;
    if (performance.now() - start > (next!.priority === 0 ? ON_SCREEN_MS : AHEAD_MS)) break;
    if (next!.step()) jobs.delete(next!);
  }
  if (jobs.size) paintRaf = requestAnimationFrame(runJobs);
}

/** Queue a paint job; returns a cancel function. Its priority may be changed while queued. */
export function paintLater(job: PaintJob) {
  jobs.add(job);
  if (!paintRaf) paintRaf = requestAnimationFrame(runJobs);
  return () => { jobs.delete(job); };
}
