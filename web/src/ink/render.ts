import { stride, type Stroke } from './drawStore';
import { inkColor } from '../theme';

export const HL_ALPHA = 0.38;
const THINNING = 0.55; // how much pressure changes pen width
const NUDGE = 0.4; // max smoothing shift in px (iPad reports positions in 0.5 px steps)
const WINDOW = 4;
// Curve subdivision: a sample every max(STEP_MIN, size * STEP_K) base px. Shorter steps only add work.
const STEP_MIN = 1.2, STEP_K = 0.5;
// Joins turning less than this skip their round dot: the gap it fills is under ~0.15 of the radius.
const SMOOTH_JOIN = Math.cos((8 * Math.PI) / 180); // neighbours each side used for smoothing
const STRAIGHT = Math.cos((50 * Math.PI) / 180); // turns sharper than 50° are left exactly as drawn

/**
 * Smooth and densify a stroke without moving it. iPad Safari rounds pen positions to 0.5 px, so a
 * slanted line arrives as a tiny staircase. Each point becomes a weighted average of up to WINDOW
 * neighbours each side, moved by at most NUDGE px; the window shrinks near sharp turns so peaks stay
 * put. Then a centripetal Catmull-Rom curve through the points replaces the straight segments.
 * Only the last few points depend on samples still to come, so while drawing just the newest
 * bit of line adjusts, by under half a pixel.
 */
export function densify(x: number[], y: number[], r: number[], size: number,
  // x/y/r may be a window of a longer stroke: `off` = its first point's index, `total` = stroke length,
  // and only segments [segFrom, segTo) (window indices) are emitted
  off = 0, total = x.length, segFrom = 0, segTo = x.length - 1) {
  const n = x.length;
  const sx = x.slice(), sy = y.slice();
  const max = NUDGE;
  const turnOk = (i: number, k: number) => {
    const ax = x[i] - x[i - k], ay = y[i] - y[i - k], bx = x[i + k] - x[i], by = y[i + k] - y[i];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    return la > 0 && lb > 0 && (ax * bx + ay * by) / (la * lb) >= STRAIGHT;
  };
  for (let i = Math.max(1, segFrom - 1); i < Math.min(n - 1, segTo + 2); i++) {
    const g = off + i; // index in the whole stroke: the window shrinks at its real ends only
    let k = Math.min(WINDOW, g, total - 1 - g);
    while (k > 0 && !turnOk(i, k)) k--;
    if (!k) continue;
    let wx = 0, wy = 0, ws = 0;
    for (let j = -k; j <= k; j++) {
      const w = Math.exp(-(j * j) / (k * 1.2));
      wx += x[i + j] * w; wy += y[i + j] * w; ws += w;
    }
    let dx = wx / ws - x[i], dy = wy / ws - y[i];
    const d = Math.hypot(dx, dy);
    if (d > max) { dx *= max / d; dy *= max / d; }
    sx[i] += dx; sy[i] += dy;
  }
  const ox: number[] = [], oy: number[] = [], or: number[] = [];
  const step = Math.max(STEP_MIN, size * STEP_K);
  for (let i = segFrom; i < segTo; i++) {
    const i0 = Math.max(0, i - 1), i3 = Math.min(n - 1, i + 2);
    const len = Math.hypot(sx[i + 1] - sx[i], sy[i + 1] - sy[i]);
    const k = Math.max(1, Math.ceil(len / step));
    for (let s = 0; s < k; s++) {
      const t = s / k;
      const [px, py] = catmullRom(sx[i0], sy[i0], sx[i], sy[i], sx[i + 1], sy[i + 1], sx[i3], sy[i3], t);
      ox.push(px); oy.push(py); or.push(r[i] + (r[i + 1] - r[i]) * t);
    }
  }
  ox.push(sx[segTo]); oy.push(sy[segTo]); or.push(r[segTo]);
  return [ox, oy, or] as const;
}

/** Centripetal Catmull-Rom between p1 and p2 (no overshoot or loops at sharp turns). */
function catmullRom(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number, t: number) {
  const d = (ax: number, ay: number, bx: number, by: number) => Math.max(1e-4, Math.sqrt(Math.hypot(bx - ax, by - ay)));
  const t1 = d(x0, y0, x1, y1), t2 = t1 + d(x1, y1, x2, y2), t3 = t2 + d(x2, y2, x3, y3);
  const u = t1 + (t2 - t1) * t;
  const lerp = (a: number, b: number, ta: number, tb: number) => (ta === tb ? a : a + ((b - a) * (u - ta)) / (tb - ta));
  const ax1 = lerp(x0, x1, 0, t1), ay1 = lerp(y0, y1, 0, t1);
  const ax2 = lerp(x1, x2, t1, t2), ay2 = lerp(y1, y2, t1, t2);
  const ax3 = lerp(x2, x3, t2, t3), ay3 = lerp(y2, y3, t2, t3);
  const bx1 = lerp(ax1, ax2, 0, t2), by1 = lerp(ay1, ay2, 0, t2);
  const bx2 = lerp(ax2, ax3, t1, t3), by2 = lerp(ay2, ay3, t1, t3);
  return [lerp(bx1, bx2, t1, t2), lerp(by1, by2, t1, t2)];
}

/**
 * A stroke is a chain of round dots (radius from pressure) joined by their outer tangents, all in
 * one path filled with the nonzero rule. Nothing depends on far-later points, so ink doesn't move
 * after it appears: the live stroke is the final stroke, and peaks stay where the pen turned.
 */
export function inkPath(p: number[], n: number, size: number, pressure: boolean) {
  return inkPathRange(p, n, size, pressure, 0, Infinity);
}

/** Points a segment's shape depends on, on each side (smoothing window + Catmull-Rom neighbours). */
export const SEG_REACH = WINDOW + 2;

/**
 * Path for segments [from, to) of the stroke (segment i joins point i to i+1), identical to that
 * part of the whole stroke's path. Only reads points within SEG_REACH of the range, so a live
 * stroke can freeze finished pieces and rebuild just its tail each frame.
 */
export function inkPathRange(p: number[], n: number, size: number, pressure: boolean, from: number, to: number) {
  const path = new Path2D();
  const total = Math.floor((p.length + n - 2) / n); // points (last may lack pressure)
  if (!total) return path;
  to = Math.min(to, total - 1);
  const lo = Math.max(0, from - SEG_REACH), hi = Math.min(total - 1, to + SEG_REACH);
  const xs: number[] = [], ys: number[] = [], rs: number[] = [];
  for (let k = lo; k <= hi; k++) {
    const i = k * n;
    xs.push(p[i]); ys.push(p[i + 1]);
    rs.push(pressure ? Math.max(0.3, size * (0.5 - THINNING * (0.5 - p[i + 2]))) : size / 2);
  }
  if (total === 1) {
    path.moveTo(xs[0] + rs[0], ys[0]);
    path.arc(xs[0], ys[0], rs[0], 0, Math.PI * 2);
    return path;
  }
  const [x, y, r] = total > 2 ? densify(xs, ys, rs, size, lo, total, from - lo, to - lo) : [xs, ys, rs];
  for (let i = 0; i < x.length; i++) {
    const ri = r[i];
    // a round dot at the ends and wherever the line bends; along gentle curves the
    // tangent quads already meet and the dot only costs time
    let dot = i === 0 || i === x.length - 1;
    if (!dot) {
      const ax = x[i] - x[i - 1], ay = y[i] - y[i - 1], bx = x[i + 1] - x[i], by = y[i + 1] - y[i];
      const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
      dot = !(la > 0 && lb > 0 && (ax * bx + ay * by) / (la * lb) >= SMOOTH_JOIN);
    }
    if (dot) {
      path.moveTo(x[i] + ri, y[i]);
      path.arc(x[i], y[i], ri, 0, Math.PI * 2);
    }
    if (i + 1 >= x.length) break;
    const rj = r[i + 1];
    const dx = x[i + 1] - x[i], dy = y[i + 1] - y[i], d = Math.hypot(dx, dy);
    if (d <= Math.abs(ri - rj)) continue; // one dot covers the other
    // outer tangent lines of the two circles; same winding as the arcs so everything unions
    const ux = dx / d, uy = dy / d, a = (ri - rj) / d, b = Math.sqrt(1 - a * a);
    const lx = a * ux - b * uy, ly = a * uy + b * ux, rx = a * ux + b * uy, ry = a * uy - b * ux;
    path.moveTo(x[i] + rx * ri, y[i] + ry * ri);
    path.lineTo(x[i + 1] + rx * rj, y[i + 1] + ry * rj);
    path.lineTo(x[i + 1] + lx * rj, y[i + 1] + ly * rj);
    path.lineTo(x[i] + lx * ri, y[i] + ly * ri);
    path.closePath();
  }
  return path;
}

/** Path for points in screen or base units; highlighter is constant width. */
export function strokeShape(p: number[], n: number, k: Stroke['k'], size: number, pressure: boolean) {
  return inkPath(p, n, size, k === 'pen' && pressure);
}

const pathCache = new WeakMap<Stroke, Path2D>();
export function strokePath(s: Stroke) {
  let path = pathCache.get(s);
  if (!path) {
    const n = stride(s);
    path = strokeShape(s.p, n, s.k, s.s, n === 3 && !!s.pr);
    pathCache.set(s, path);
  }
  return path;
}

/** Draw strokes: highlighter under pen, like real paper. */
export function drawStrokes(ctx: CanvasRenderingContext2D, strokes: Stroke[]) {
  ctx.globalAlpha = HL_ALPHA;
  for (const s of strokes) if (s.k === 'hl') { ctx.fillStyle = inkColor(s.c); ctx.fill(strokePath(s)); }
  ctx.globalAlpha = 1;
  for (const s of strokes) if (s.k === 'pen') { ctx.fillStyle = inkColor(s.c); ctx.fill(strokePath(s)); }
}

/**
 * Draw one stroke so that strokes can be drawn in any order (e.g. top to bottom while a drawing
 * loads) and still look like drawStrokes: a highlighter goes underneath what's already there.
 */
export function drawStrokeAnyOrder(ctx: CanvasRenderingContext2D, s: Stroke) {
  const hl = s.k === 'hl';
  ctx.globalCompositeOperation = hl ? 'destination-over' : 'source-over';
  ctx.globalAlpha = hl ? HL_ALPHA : 1;
  ctx.fillStyle = inkColor(s.c);
  ctx.fill(strokePath(s));
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;
}
