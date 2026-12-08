import type { Stroke } from './drawStore';
import { getTools, type InkTool } from './tools';
import { HL_ALPHA, SEG_REACH, inkPathRange, strokeShape } from './render';
import { inkColor } from '../theme';

/** Something that can receive a stroke drawn in client (viewport) coordinates. */
export type InkTarget = {
  scale(): number;
  onMove?(clientX: number, clientY: number): void;
  commit(points: number[], meta: Omit<Stroke, 'p'>): void | Promise<void>;
  erase?(clientX: number, clientY: number, first: boolean): void;
  eraseEnd?(): void;
  /** Ink is kept inside these client edges (e.g. a drawing block's box; it may grow downwards). */
  bounds?(): { left: number; right: number; top: number };
};

// tip: the latest sample when it was too close to store; drawn live so the line always reaches the pen
type Live = { points: number[]; meta: Omit<Stroke, 'p'>; scale: number; tip?: number[]; chunks: Path2D[]; frozenTo: number };

// ---- full-viewport overlay that shows the stroke while it's being drawn ----
let overlay: HTMLCanvasElement | null = null;
let octx: CanvasRenderingContext2D | null = null;
let live: Live | null = null;
const pending = new Set<Live>(); // strokes waiting for an async commit (e.g. new block being created)
let raf = 0;

function ensureOverlay() {
  if (overlay) return;
  overlay = document.createElement('canvas');
  overlay.className = 'ink-overlay';
  document.body.appendChild(overlay);
  octx = overlay.getContext('2d');
  const resize = () => {
    const dpr = window.devicePixelRatio || 1;
    overlay!.width = Math.round(window.innerWidth * dpr);
    overlay!.height = Math.round(window.innerHeight * dpr);
    overlay!.style.width = `${window.innerWidth}px`;
    overlay!.style.height = `${window.innerHeight}px`;
    paint();
  };
  window.addEventListener('resize', resize);
  resize();
}

// Finished pieces of a live stroke are built once and kept; each frame only rebuilds the tail.
// Without this a long fast scribble rebuilt its whole outline every frame and the page stalled.
const CHUNK = 48; // segments per frozen piece
function paintOne(l: Live) {
  const ctx = octx!;
  ctx.fillStyle = inkColor(l.meta.c);
  ctx.globalAlpha = l.meta.k === 'hl' ? HL_ALPHA : 1;
  const size = l.meta.s * l.scale, pr = l.meta.k === 'pen' && !!l.meta.pr;
  const count = l.points.length / 3;
  // segments whose shape can no longer change (far enough from the end, tip included)
  while (count - 1 - SEG_REACH - 1 - l.frozenTo >= CHUNK) {
    l.chunks.push(inkPathRange(l.points, 3, size, pr, l.frozenTo, l.frozenTo + CHUNK));
    l.frozenTo += CHUNK;
  }
  const pts = l.tip ? l.points.concat(l.tip) : l.points;
  const tail = l.frozenTo ? inkPathRange(pts, 3, size, pr, l.frozenTo, Infinity) : strokeShape(pts, 3, l.meta.k, size, !!l.meta.pr);
  if (!l.chunks.length) { ctx.fill(tail); return; }
  const all = new Path2D(); // one fill, so overlapping highlighter pieces don't darken
  for (const c of l.chunks) all.addPath(c);
  all.addPath(tail);
  ctx.fill(all);
}

function paint() {
  raf = 0;
  if (!overlay || !octx) return;
  const dpr = window.devicePixelRatio || 1;
  octx.setTransform(1, 0, 0, 1, 0, 0);
  octx.clearRect(0, 0, overlay.width, overlay.height);
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  pending.forEach(paintOne);
  if (live) paintOne(live);
  octx.globalAlpha = 1;
}
const schedulePaint = () => { if (!raf) raf = requestAnimationFrame(paint); };

const MIN_DIST = 1; // screen px between stored points
const P_SMOOTH = 0.35; // weight of each new pressure sample

let activePointer: number | null = null;
export const isInking = () => activePointer !== null;

// ---- no scrolling during a pen/eraser/lasso gesture ----
// Live ink is drawn in screen coordinates and placed on the page at release, so a page scrolling
// underneath (mouse wheel, trackpad, or trackpad momentum from just before) would make the stroke
// float and then land somewhere else. Wheel events are cancelled and any scroll that still happens
// (keyboard, momentum the browser won't cancel) is undone.
let holds = 0;
const frozen = new Map<Element, number>(); // scroller -> scrollTop when the gesture started
const blockWheel = (e: WheelEvent) => { if (holds) e.preventDefault(); };
const undoScroll = (e: Event) => {
  if (!holds) return;
  const el = e.target instanceof Element ? e.target : document.scrollingElement;
  if (!el) return;
  if (!frozen.has(el)) return; // only scrollers that were frozen at the start
  if (el.scrollTop !== frozen.get(el)) el.scrollTop = frozen.get(el)!;
};
window.addEventListener('wheel', blockWheel, { passive: false, capture: true });
window.addEventListener('scroll', undoScroll, { capture: true });
/** Hold the page still until the returned release function is called. */
export function holdScroll() {
  if (!holds++) {
    frozen.clear();
    document.querySelectorAll('.scroller').forEach((el) => frozen.set(el, el.scrollTop));
    if (document.scrollingElement) frozen.set(document.scrollingElement, document.scrollingElement.scrollTop);
  }
  let released = false;
  return () => { if (!released) { released = true; holds--; } };
}

export function startInk(e: PointerEvent, tool: InkTool, target: InkTarget) {
  if (activePointer !== null) return; // one stroke at a time (palm etc.)
  ensureOverlay();
  activePointer = e.pointerId;
  const releaseScroll = holdScroll();
  const pressure = e.pointerType === 'pen';
  const t = getTools();
  const scale = target.scale() || 1;

  let move: (ev: PointerEvent) => void;
  let up: (ev: PointerEvent) => void;
  const end = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    activePointer = null;
    releaseScroll();
  };

  if (tool === 'eraser') {
    target.erase?.(e.clientX, e.clientY, true);
    move = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointer) return;
      const evs = ev.getCoalescedEvents?.() || [ev];
      for (const c of evs.length ? evs : [ev]) target.erase?.(c.clientX, c.clientY, false);
    };
    up = (ev: PointerEvent) => { if (ev.pointerId === activePointer) { end(); target.eraseEnd?.(); } };
  } else {
    const meta: Omit<Stroke, 'p'> = tool === 'highlighter'
      ? { k: 'hl', c: t.hlColor, s: t.hlSize / scale, pr: 0 }
      : { k: 'pen', c: t.penColor, s: t.penSize / scale, pr: pressure ? 1 : 0 };
    // Ink stays inside the target's left/right edges and below its top (and below the app toolbar):
    // crossing one ends the stroke right at the edge, coming back in starts a new stroke there.
    const b = target.bounds?.();
    const barBottom = document.querySelector('.toolbar')?.getBoundingClientRect().bottom ?? -Infinity;
    const box = { left: b?.left ?? -Infinity, right: b?.right ?? Infinity, top: Math.max(b?.top ?? -Infinity, barBottom) };
    const inside = (x: number, y: number) => x >= box.left && x <= box.right && y >= box.top;
    // where the move from inside point a to outside point b leaves the box
    const exitAt = (ax: number, ay: number, bx: number, by: number) => {
      let t = 1;
      if (bx < box.left) t = Math.min(t, (box.left - ax) / (bx - ax));
      if (bx > box.right) t = Math.min(t, (box.right - ax) / (bx - ax));
      if (by < box.top) t = Math.min(t, (box.top - ay) / (by - ay));
      return [ax + (bx - ax) * t, ay + (by - ay) * t] as const;
    };
    let l: Live | null = null;
    // Positions stay raw (no averaging, so nothing lags behind the pen); samples closer than
    // MIN_DIST px are skipped (sub-pixel noise), and only pressure is averaged so width doesn't flicker.
    let p = pressure ? e.pressure || 0.5 : 0.5;
    const push = (x: number, y: number, pr: number) => {
      l!.points.push(Math.round(x * 10) / 10, Math.round(y * 10) / 10, Math.round(pr * 100) / 100);
    };
    const begin = (x: number, y: number) => {
      l = { points: [], meta, scale, chunks: [], frozenTo: 0 };
      live = l;
      push(x, y, p);
    };
    const finish = () => {
      const s = l;
      if (!s) return;
      l = null;
      live = null;
      if (s.tip) s.points.push(...s.tip); // end exactly where the line was drawn
      s.tip = undefined;
      if (s.points.length === 3) s.points.push(s.points[0] + 0.5, s.points[1] + 0.5, s.points[2]); // a dot
      pending.add(s);
      Promise.resolve(target.commit(s.points, meta)).finally(() => {
        // let the committed stroke paint in its block before removing the preview
        requestAnimationFrame(() => requestAnimationFrame(() => { pending.delete(s); schedulePaint(); }));
      });
    };
    // iPad Safari re-sends samples it already delivered in later coalesced batches. Each one is
    // a step backwards, which used to show as beads along the line.
    // They repeat an earlier position exactly, so skip any sample we've recently seen.
    const recent: number[] = [];
    let lastX = e.clientX, lastY = e.clientY;
    const add = (ev: PointerEvent) => {
      const x = Math.round(ev.clientX * 10) / 10, y = Math.round(ev.clientY * 10) / 10;
      for (let i = 0; i < recent.length; i += 2) if (recent[i] === x && recent[i + 1] === y) return;
      recent.push(x, y);
      if (recent.length > 64) recent.splice(0, 2);
      if (pressure) p += P_SMOOTH * ((ev.pressure || p) - p);
      const px = lastX, py = lastY;
      lastX = x; lastY = y;
      if (!inside(x, y)) {
        if (l) { l.tip = undefined; const [ex, ey] = exitAt(px, py, x, y); push(ex, ey, p); finish(); }
        return;
      }
      if (!l) {
        if (inside(px, py)) begin(px, py);
        else { const [ex, ey] = exitAt(x, y, px, py); begin(ex, ey); }
      }
      const pts = l!.points, n = pts.length;
      const d = Math.hypot(x - pts[n - 3], y - pts[n - 2]);
      if (d >= MIN_DIST) { push(x, y, p); l!.tip = undefined; }
      else l!.tip = d > 0 ? [x, y, Math.round(p * 100) / 100] : undefined;
    };
    if (inside(e.clientX, e.clientY)) begin(e.clientX, e.clientY);
    recent.push(Math.round(e.clientX * 10) / 10, Math.round(e.clientY * 10) / 10);
    schedulePaint();
    let moveRaf = 0, lastMoveY = 0;
    move = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointer) return;
      const evs = ev.getCoalescedEvents?.() || [];
      for (const c of evs.length ? evs : [ev]) add(c);
      // growing the drawing re-renders it: at most once a frame
      lastMoveY = ev.clientY;
      if (!moveRaf) moveRaf = requestAnimationFrame(() => { moveRaf = 0; target.onMove?.(ev.clientX, lastMoveY); });
      schedulePaint();
    };
    up = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointer) return;
      end();
      finish();
      schedulePaint();
    };
  }
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

/**
 * iPad: stop Apple Pencil from scrolling, selecting text, or triggering the magnifier
 * on ink surfaces, while a finger still scrolls normally. Also blocks pinch zoom everywhere.
 */
export function installStylusGuard() {
  const guard = (e: TouchEvent) => {
    const target = e.target as HTMLElement | null;
    if (!target?.closest?.('.ink-surface')) return;
    for (const t of Array.from(e.touches)) {
      if ((t as Touch & { touchType?: string }).touchType === 'stylus' || isInking()) {
        e.preventDefault();
        return;
      }
    }
  };
  document.addEventListener('touchstart', guard, { passive: false });
  document.addEventListener('touchmove', guard, { passive: false });

  // No page zoom: Safari ignores user-scalable=no in a browser tab, and a zoomed page
  // makes the live stroke draw offset and at the wrong width until it's committed.
  const noZoom = (e: Event) => e.preventDefault();
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(type, noZoom, { passive: false });
  }
  document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
}
