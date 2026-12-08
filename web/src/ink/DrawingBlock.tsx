import { forwardRef, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createReactBlockSpec } from '@blocknote/react';
import {
  bbox, controllers, DEFAULT_H, getDrawing, loadDrawing, pageCtx, stride, subscribe, updateDrawing,
  type Stroke,
} from './drawStore';
import { drawStrokes } from './render';
import { budget } from '../device';
import { useTheme } from '../theme';
import { startInk } from './session';
import { inkToolFor, useTools } from './tools';
import {
  clearSelection, deleteSelection, getSelection, selectedStrokes, setSelection, strokesInLasso,
  transformSelection, unionBox, useSelection,
} from './selection';

/** Height of one canvas tile in base units. Tiling keeps us under iPad canvas size limits for very long drawings. */
const TILE = 1024;

// First paints of drawing tiles share the frame: each job draws for up to PAINT_BUDGET_MS per frame,
// oldest (top-most) first, so a big notebook fills in downwards instead of freezing the page.
const PAINT_BUDGET_MS = 8;
// Tiles within this many px of the screen are painted (ahead of scrolling) and kept; further ones
// are freed to save memory. Smaller on iPads/phones (device.ts).
const KEEP_PX = budget.keepPx;
const paintJobs: (() => boolean)[] = [];
let paintRaf = 0;
function runPaintJobs() {
  paintRaf = 0;
  const end = performance.now() + PAINT_BUDGET_MS;
  while (paintJobs.length && performance.now() < end) if (paintJobs[0]()) paintJobs.shift();
  if (paintJobs.length) paintRaf = requestAnimationFrame(runPaintJobs);
}
/** Run job once a frame until it returns true; returns a cancel function. */
function paintLater(job: () => boolean, urgent = false) {
  if (urgent) paintJobs.unshift(job); else paintJobs.push(job);
  if (!paintRaf) paintRaf = requestAnimationFrame(runPaintJobs);
  return () => { const k = paintJobs.indexOf(job); if (k >= 0) paintJobs.splice(k, 1); };
}
/** Spacing of the paper dots in screen px (background-size of .ink-surface in index.css). */
const DOT = 24;
/** Dot rows kept free below the lowest ink: the drawing grows and shrinks to keep exactly this much room. */
const ROOM_ROWS = 5;
const HANDLE = 22; // screen px: grab radius of a selection corner

export const DrawingBlock = createReactBlockSpec(
  {
    type: 'drawing',
    propSchema: { drawingId: { default: '' } },
    content: 'none',
  },
  {
    render: (props) => (
      <DrawingView
        id={props.block.props.drawingId || props.block.id}
        onDelete={() => props.editor.removeBlocks([props.block.id])}
      />
    ),
  },
);

/** Lowest stroke point (pen center, base units); 0 when empty. */
function inkBottom(strokes: Stroke[]) {
  let maxY = 0;
  for (const s of strokes) maxY = Math.max(maxY, bbox(s)[3] - s.s);
  return maxY;
}

/**
 * Height (base units) that leaves ROOM_ROWS dot rows below `bottom`, ending on a dot cell edge.
 * Dots sit in the middle of each DOT-sized cell, so heights move in whole rows.
 */
function fitHeight(bottom: number, scale: number) {
  const firstRowBelow = Math.floor((bottom * scale - DOT / 2) / DOT) + 1;
  return Math.ceil(((firstRowBelow + ROOM_ROWS) * DOT) / scale * 10) / 10;
}

/**
 * The reverse of auto-grow, once the ink's lowest point moved up: back to ROOM_ROWS rows of room
 * (or the default height when empty). Never grows; space from the resize bar survives erasing
 * anything that isn't the bottom ink.
 */
function shrunkHeight(h: number, oldBottom: number, strokes: Stroke[], scale: number) {
  if (!strokes.length) return Math.min(h, DEFAULT_H);
  const bottom = inkBottom(strokes);
  return bottom < oldBottom ? Math.min(h, fitHeight(bottom, scale)) : h;
}

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx - px, y = ay + t * dy - py;
  return Math.sqrt(x * x + y * y);
}

function hits(s: Stroke, x: number, y: number, r: number) {
  const [x0, y0, x1, y1] = bbox(s);
  if (x < x0 - r || x > x1 + r || y < y0 - r || y > y1 + r) return false;
  const rr = r + s.s / 2;
  const p = s.p;
  const n = stride(s);
  if (p.length <= n) return Math.hypot(p[0] - x, p[1] - y) < rr;
  for (let i = n; i < p.length; i += n) {
    if (distToSeg(x, y, p[i - n], p[i - n + 1], p[i], p[i + 1]) < rr) return true;
  }
  return false;
}

function DrawingView({ id, onDelete }: { id: string; onDelete: () => void }) {
  const blockRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const d = useSyncExternalStore((cb) => subscribe(id, cb), () => getDrawing(id));
  const [width, setWidth] = useState(0);
  const [menu, setMenu] = useState(false);
  const [resizing, setResizing] = useState(false);
  const tools = useTools();
  const sel = useSelection();
  const lassoRef = useRef<SVGPathElement>(null);
  const selBoxRef = useRef<HTMLDivElement>(null);

  // The sweep-in animation is for ink arriving on a fresh load; a drawing that was already
  // loaded (opened before, or prefetched in the background) just appears.
  const [animate] = useState(() => !getDrawing(id));
  useEffect(() => { if (!getDrawing(id)) loadDrawing(id, pageCtx.pageId); }, [id]);
  useEffect(() => { if (tools.tool !== 'lasso') clearSelection(id); }, [tools.tool, id]);
  useEffect(() => () => clearSelection(id), [id]);

  useLayoutEffect(() => {
    const el = wrapRef.current!;
    setWidth(el.getBoundingClientRect().width);
    const ro = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // pin the base width the first time we know it
  useEffect(() => {
    if (d && !d.w && width) updateDrawing(id, { w: width }, { save: false });
  }, [d, width, id]);

  const baseW = d?.w || width || 1;
  const scale = width ? width / baseW : 1;
  const h = d?.h ?? DEFAULT_H;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  useEffect(() => {
    const el = wrapRef.current!;
    const toBase = (cx: number, cy: number) => {
      const r = el.getBoundingClientRect();
      const s = scaleRef.current;
      return [(cx - r.left) / s, (cy - r.top) / s] as const;
    };
    const commitClient = (points: number[], meta: Omit<Stroke, 'p'>) => {
      const cur = getDrawing(id);
      if (!cur) return;
      const r = el.getBoundingClientRect();
      const s = scaleRef.current;
      const p = new Array<number>(points.length);
      let maxY = 0;
      for (let i = 0; i < points.length; i += 3) {
        p[i] = Math.round(((points[i] - r.left) / s) * 10) / 10;
        p[i + 1] = Math.round(((points[i + 1] - r.top) / s) * 10) / 10;
        p[i + 2] = points[i + 2];
        if (p[i + 1] > maxY) maxY = p[i + 1];
      }
      const nh = Math.max(cur.h, fitHeight(maxY, s));
      updateDrawing(id, { strokes: [...cur.strokes, { ...meta, p }], h: nh, w: cur.w || r.width }, { undoable: true });
    };
    controllers.set(id, { el, scale: () => scaleRef.current, commitClient });

    // Lasso tool: drag inside the selection to move it, a corner to resize it, elsewhere to lasso.
    const startLasso = (e: PointerEvent) => {
      const cur = getDrawing(id);
      if (!cur) return;
      const pid = e.pointerId;
      const s = scaleRef.current;
      const [sx, sy] = toBase(e.clientX, e.clientY);
      const picked = selectedStrokes(cur.strokes, getSelection(), id);
      const box = picked.length ? unionBox(picked) : null;
      let mode: 'lasso' | 'move' | 'scale' = 'lasso';
      let ax = 0, ay = 0, gx = 0, gy = 0; // fixed corner, grabbed corner
      if (box) {
        const corners = [[box[0], box[1]], [box[2], box[1]], [box[0], box[3]], [box[2], box[3]]];
        const k = corners.findIndex(([x, y]) => Math.hypot(x - sx, y - sy) < HANDLE / s);
        if (k >= 0) { mode = 'scale'; [gx, gy] = corners[k]; [ax, ay] = corners[3 - k]; }
        else if (sx >= box[0] && sx <= box[2] && sy >= box[1] && sy <= box[3]) mode = 'move';
      }
      const poly = [sx, sy];
      let f = 1, ox = 0, oy = 0;
      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== pid) return;
        const [x, y] = toBase(ev.clientX, ev.clientY);
        if (mode === 'lasso') {
          poly.push(x, y);
          let dPath = '';
          for (let i = 0; i < poly.length; i += 2) dPath += `${i ? 'L' : 'M'}${poly[i] * s} ${poly[i + 1] * s}`;
          lassoRef.current?.setAttribute('d', dPath + 'Z');
          return;
        }
        if (mode === 'move') {
          // keep it on the drawing: not past the left/right edges or above the top
          ox = Math.min(Math.max(x - sx, -box![0]), (getDrawing(id)?.w || Infinity) - box![2]);
          oy = Math.max(y - sy, -box![1]);
        } else {
          const dx = gx - ax, dy = gy - ay;
          f = Math.max(0.1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy));
          ox = ax * (1 - f); oy = ay * (1 - f);
        }
        // preview by moving/stretching the selection layer; strokes change on release
        const st = selBoxRef.current?.style;
        if (st) {
          st.left = `${(box![0] * f + ox) * s}px`; st.top = `${(box![1] * f + oy) * s}px`;
          st.width = `${(box![2] - box![0]) * f * s}px`; st.height = `${(box![3] - box![1]) * f * s}px`;
        }
        const nh = fitHeight(oy + box![3] * f, s);
        if (nh > (getDrawing(id)?.h ?? cur.h)) updateDrawing(id, { h: nh }, { save: false });
      };
      const up = (ev: PointerEvent) => {
        if (ev.pointerId !== pid) return;
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        if (mode === 'lasso') {
          lassoRef.current?.setAttribute('d', '');
          const d = getDrawing(id);
          setSelection(d && ev.type === 'pointerup' ? { drawingId: id, strokes: strokesInLasso(d.strokes, poly) } : null);
          return;
        }
        const st = selBoxRef.current?.style;
        if (st && box) {
          st.left = `${box[0] * s}px`; st.top = `${box[1] * s}px`;
          st.width = `${(box[2] - box[0]) * s}px`; st.height = `${(box[3] - box[1]) * s}px`;
        }
        if (f !== 1 || ox || oy) transformSelection(id, f, ox, oy);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    };

    let erasedThisGesture = false;
    let bottomBeforeErase = 0;
    const onDown = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest('.ink-chrome')) return;
      const tool = inkToolFor(e.pointerType);
      if (!tool) return;
      e.preventDefault();
      e.stopPropagation();
      if (tool === 'lasso') { startLasso(e); return; }
      startInk(e, tool, {
        scale: () => scaleRef.current,
        bounds: () => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top }; },
        onMove: (_cx, cy) => {
          const cur = getDrawing(id);
          if (!cur) return;
          const [, by] = toBase(0, cy);
          const nh = fitHeight(by, scaleRef.current);
          if (nh > cur.h) updateDrawing(id, { h: nh }, { save: false });
        },
        commit: commitClient,
        erase: (cx, cy, first) => {
          const cur = getDrawing(id);
          if (!cur) return;
          if (first) { erasedThisGesture = false; bottomBeforeErase = inkBottom(cur.strokes); }
          const [x, y] = toBase(cx, cy);
          const r = 10 / scaleRef.current;
          const keep = cur.strokes.filter((s) => !hits(s, x, y, r));
          if (keep.length !== cur.strokes.length) {
            updateDrawing(id, { strokes: keep }, { undoable: !erasedThisGesture });
            erasedThisGesture = true;
          }
        },
        // shrink once the eraser lifts, so the page doesn't slide under it mid-gesture
        eraseEnd: () => {
          const cur = getDrawing(id);
          if (!cur || !erasedThisGesture) return;
          const nh = shrunkHeight(cur.h, bottomBeforeErase, cur.strokes, scaleRef.current);
          if (nh !== cur.h) updateDrawing(id, { h: nh });
        },
      });
    };
    // A tap or click on a drawing is not an edit: don't let ProseMirror node-select it (blue)
    // or focus the editor (iPad keyboard). ProseMirror skips events that are defaultPrevented,
    // and this native listener runs before its handler on the editor root.
    const block = blockRef.current!;
    const onMouseDown = (e: MouseEvent) => {
      e.preventDefault();
      const active = document.activeElement as HTMLElement | null;
      if (active?.isContentEditable) active.blur();
    };
    block.addEventListener('mousedown', onMouseDown);
    el.addEventListener('pointerdown', onDown);
    return () => {
      block.removeEventListener('mousedown', onMouseDown);
      el.removeEventListener('pointerdown', onDown);
      if (controllers.get(id)?.el === el) controllers.delete(id);
    };
  }, [id]);

  // manual resize handle (drag the bar under the drawing)
  const onResizeDown = (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startH = getDrawing(id)?.h ?? DEFAULT_H;
    setResizing(true); // follow the finger, no easing
    const move = (ev: PointerEvent) => {
      updateDrawing(id, { h: Math.max(80, Math.round(startH + (ev.clientY - startY) / scaleRef.current)) }, { save: false });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setResizing(false);
      const cur = getDrawing(id);
      if (cur) updateDrawing(id, { h: cur.h });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const trim = () => {
    const cur = getDrawing(id);
    if (!cur) return;
    updateDrawing(id, { h: Math.max(80, Math.ceil(inkBottom(cur.strokes) + 24)) }, { undoable: true });
    setMenu(false);
  };

  const clear = () => {
    const cur = getDrawing(id);
    if (!cur) return;
    updateDrawing(id, { strokes: [], h: shrunkHeight(cur.h, inkBottom(cur.strokes), [], scale) }, { undoable: true });
    setMenu(false);
  };

  const tiles = Math.max(1, Math.ceil(h / TILE));
  const inking = tools.tool !== 'type';
  const picked = useMemo(() => (d ? selectedStrokes(d.strokes, sel, id) : []), [d, sel, id]);
  // selected strokes are drawn on their own layer (so moving them doesn't redraw the tiles)
  const unpicked = useMemo(() => (d && picked.length ? d.strokes.filter((s) => !sel!.strokes.has(s)) : d?.strokes), [d, sel, picked]);

  return (
    <div ref={blockRef} className={`ink-block ${inking ? 'inking' : ''}`} contentEditable={false}>
      <div
        ref={wrapRef}
        className={`ink-surface ${resizing ? 'resizing' : ''} ${inking ? (tools.tool === 'eraser' ? 'cur-eraser' : tools.tool === 'lasso' ? 'cur-lasso' : 'cur-pen') : ''}`}
        style={{ height: h * scale }}
      >
        {width > 0 && d && Array.from({ length: tiles }, (_, i) => (
          <Tile key={i} index={i} animate={animate} strokes={unpicked!} scale={scale} width={width} tileH={Math.min(TILE, h - i * TILE)} />
        ))}
        {width > 0 && picked.length > 0 && <SelectionLayer ref={selBoxRef} strokes={picked} scale={scale} />}
        <svg className="ink-lasso"><path ref={lassoRef} /></svg>
        {!d && <div className="ink-loading">Loading ink…</div>}
        {d && d.strokes.length === 0 && (
          <div className="ink-hint">{inking ? 'Draw here' : 'Pick the pen (or use Apple Pencil) to draw'}</div>
        )}
      </div>
      <div className="ink-chrome ink-menu-btn" onClick={() => setMenu((m) => !m)} title="Drawing options">⋯</div>
      {menu && (
        <div className="ink-chrome ink-menu" onMouseLeave={() => setMenu(false)}>
          <button onClick={trim}>Trim empty space</button>
          <button onClick={clear}>Clear ink</button>
          <button className="danger" onClick={onDelete}>Delete drawing</button>
        </div>
      )}
      <div className="ink-chrome ink-resize" onPointerDown={onResizeDown} title="Drag to resize"><span /></div>
    </div>
  );
}

const Tile = memo(function Tile({ index, animate, strokes, scale, width, tileH }: {
  index: number; animate: boolean; strokes: Stroke[]; scale: number; width: number; tileH: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const theme = useTheme(); // ink colors depend on it

  useEffect(() => {
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { rootMargin: `${KEEP_PX}px 0px` });
    io.observe(ref.current!);
    return () => io.disconnect();
  }, []);

  // what's on the canvas now, so a newly added stroke is drawn on top instead of repainting the tile
  const drawn = useRef<{ strokes: Stroke[]; key: string } | null>(null);
  const revealed = useRef(false);

  useEffect(() => {
    const c = ref.current!;
    if (!visible) { c.width = 0; c.height = 0; drawn.current = null; return; } // free GPU memory off-screen
    const dpr = window.devicePixelRatio || 1;
    const top = index * TILE;
    const inTile = (s: Stroke) => { const b = bbox(s); return b[3] >= top && b[1] <= top + tileH; };
    const key = `${dpr}|${scale}|${width}|${tileH}|${theme}`;
    const prev = drawn.current;
    // only appended strokes? (not when the new ones include highlighter: it must stay under the pen)
    if (prev && prev.key === key && strokes.length > prev.strokes.length &&
      prev.strokes.every((s, i) => strokes[i] === s) &&
      (strokes.slice(prev.strokes.length).every((s) => s.k === 'pen') || !prev.strokes.some((s) => s.k === 'pen'))) {
      drawStrokes(c.getContext('2d')!, strokes.slice(prev.strokes.length).filter(inTile));
      drawn.current = { strokes, key };
      return;
    }
    c.width = Math.round(width * dpr);
    c.height = Math.max(1, Math.round(tileH * scale * dpr));
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, -top * dpr * scale);
    const list = strokes.filter(inTile);
    if (prev) { drawStrokes(ctx, list); drawn.current = { strokes, key }; return; } // a repaint (theme, resize, edit): at once
    // First paint: top to bottom in small batches across frames (the page stays responsive),
    // while the canvas sweeps in from the top and un-blurs. Highlighters go first so pen stays on top.
    const order = list.map((s) => ({ s, y: bbox(s)[1] }))
      .sort((a, b) => (a.s.k === b.s.k ? a.y - b.y : a.s.k === 'hl' ? -1 : 1)).map((o) => o.s);
    if (animate && !revealed.current) { // sweep only on a fresh load, once
      revealed.current = true;
      c.classList.add('ink-reveal');
    }
    const r = c.getBoundingClientRect();
    const onScreen = r.bottom > 0 && r.top < window.innerHeight;
    let i = 0;
    // drawn stays null until the last batch, so an edit mid-way repaints the tile from scratch
    return paintLater(() => {
      const end = performance.now() + PAINT_BUDGET_MS;
      while (i < order.length && performance.now() < end) drawStrokes(ctx, order.slice(i, (i += 20)));
      if (i < order.length) return false;
      drawn.current = { strokes, key };
      return true;
    }, onScreen); // on-screen tiles first, the ones ahead of the scroll in the background
  }, [visible, animate, strokes, scale, width, tileH, index, theme]);

  return (
    <canvas
      ref={ref}
      className="ink-tile"
      style={{ top: index * TILE * scale, height: tileH * scale }}
    />
  );
});

/** The selected strokes on a canvas of their own, with a dashed frame, corner handles and Delete. */
const SelectionLayer = forwardRef<HTMLDivElement, { strokes: Stroke[]; scale: number }>(function SelectionLayer(
  { strokes, scale }, ref,
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const theme = useTheme();
  const [x0, y0, x1, y1] = unionBox(strokes);
  const w = (x1 - x0) * scale, h = (y1 - y0) * scale;

  useEffect(() => {
    const c = canvasRef.current!;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(w * dpr));
    c.height = Math.max(1, Math.round(h * dpr));
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, -x0 * dpr * scale, -y0 * dpr * scale);
    drawStrokes(ctx, strokes);
  }, [strokes, scale, x0, y0, w, h, theme]);

  return (
    <div ref={ref} className="ink-sel" style={{ left: x0 * scale, top: y0 * scale, width: w, height: h }}>
      <canvas ref={canvasRef} />
      {['nw', 'ne', 'sw', 'se'].map((k) => <span key={k} className={`ink-handle ${k}`} />)}
      <button
        className={`ink-chrome ink-sel-del ${y0 * scale < 40 ? 'below' : ''}`}
        onClick={() => deleteSelection()}
      >Delete</button>
    </div>
  );
});
