// LLM-style reveal of a drawing on a fresh load: a front moves down the block, paper and ink
// together. Above it everything is crisp, at it a thin band is blurred and fades out, below it
// nothing shows yet. The front never passes ink that isn't completely painted: tiles paint
// strokes strictly top to bottom and report how far down they are complete.
// The look (band height, blur, fade) is in index.css: .ink-surface[data-reveal].

const SPEED = 1400; // px per second the front moves when the ink ahead is ready
const BAND = 64; // px: once the front is this far past the bottom of the screen, the reveal ends

export class Reveal {
  /** the block is hidden and will be revealed (decided when it mounts) */
  active = false;
  private stop: (() => void) | null = null;
  private progress = new Map<number, { to: number; done: boolean }>();

  /** Start moving the front (once; later calls do nothing). */
  start(surface: HTMLElement, geometry: () => { h: number; scale: number }, tile: number) {
    if (!this.active || this.stop) return;
    this.stop = runReveal(surface, this, geometry, tile);
  }
  /** The block went away. */
  dispose() { this.stop?.(); }

  /** A tile is painted down to base y `to` (everything above it is complete). */
  report(index: number, to: number, done: boolean) { this.progress.set(index, { to, done }); }

  /** Base y down to which the whole drawing is completely painted. */
  ready(h: number, tile: number) {
    for (let i = 0; i * tile < h; i++) {
      const p = this.progress.get(i);
      if (!p) return i * tile;
      if (!p.done) return p.to;
    }
    return h;
  }
}

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** At mount: hide a freshly loaded block that's on screen, to reveal it when its ink arrives. */
export function beginReveal(surface: HTMLElement, rv: Reveal) {
  if (reducedMotion()) return;
  const r = surface.getBoundingClientRect();
  if (r.bottom <= 0 || r.top >= window.innerHeight) return; // off screen: its tiles fade in instead
  rv.active = true;
  surface.dataset.reveal = '';
}

/** Move the front down until it passes the bottom of the screen; returns a stop function. */
export function runReveal(surface: HTMLElement, rv: Reveal, geometry: () => { h: number; scale: number }, tile: number) {
  let front = 0, last = performance.now(), raf = 0;
  const stop = () => {
    cancelAnimationFrame(raf);
    rv.active = false;
    delete surface.dataset.reveal;
    surface.style.removeProperty('--front');
  };
  const tick = (now: number) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const { h, scale } = geometry();
    front = Math.max(front, Math.min(front + SPEED * dt, rv.ready(h, tile) * scale));
    surface.style.setProperty('--front', `${front}px`);
    const r = surface.getBoundingClientRect();
    if (front >= Math.min(r.height, window.innerHeight - r.top + BAND)) { stop(); return; }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return stop;
}
