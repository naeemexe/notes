// Notes server: serves the built app + a tiny JSON-file API, behind its own login (auth.mjs).
// Zero dependencies. Data lives in <repo>/data: accounts at the top, each user's notebook in data/users/<id>/.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createAuth } from './auth.mjs';
import { classify, sorterEnabled } from './sorter.mjs';

// The repo root (one level up from server/): .env and data/ live there, the built app in web/dist.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Settings can live in a .env file in the repo root (KEY=value lines). Real environment variables win.
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i.exec(line);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch { /* no .env */ }

const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const DIST = path.join(ROOT, 'web', 'dist');
const PORT = Number(process.env.PORT || 5180);

fs.mkdirSync(path.join(DATA, 'users'), { recursive: true });

// Serialize writes per file so concurrent saves never interleave.
const queues = new Map();
function writeAtomic(file, data) {
  const prev = queues.get(file) || Promise.resolve();
  const next = prev.then(async () => {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
  }).catch((e) => console.error('write failed', file, e));
  queues.set(file, next);
  return next;
}

// ---- One notebook per user: data/users/<userId>/{index.json, pages/, drawings/, files/, collector.json}
/** @typedef {{ dir: string, indexFile: string, collectChain: Promise<unknown>, collector?: Collector, sortTimer?: any, sorting?: boolean,
 *   index: Record<string, {id:string,title:string,parentId:string|null,order:number,icon?:string,rev:number,updatedAt:number}> }} Store */
/** @type {Map<string, Store>} */
const stores = new Map();
function storeFor(userId) {
  let s = stores.get(userId);
  if (s) return s;
  const dir = path.join(DATA, 'users', userId);
  for (const d of ['pages', 'drawings', 'files']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const indexFile = path.join(dir, 'index.json');
  let index = {};
  try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch { index = {}; }
  s = { dir, indexFile, index, collectChain: Promise.resolve() };
  stores.set(userId, s);
  return s;
}
const saveIndex = (s) => writeAtomic(s.indexFile, JSON.stringify(s.index));

// Make sure every notebook with captures still waiting to be sorted gets sorted after a restart.
if (sorterEnabled()) {
  for (const userId of fs.readdirSync(path.join(DATA, 'users'))) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(DATA, 'users', userId, 'collector.json'), 'utf8'));
      if (c.pending?.length) setTimeout(() => scheduleSort(storeFor(userId), 0), 3000);
    } catch { /* no collector */ }
  }
}

// Before accounts existed the one notebook lived directly in data/. The first account to sign up gets it.
const LEGACY = ['index.json', 'pages', 'drawings', 'files', 'collector.json'];
async function adoptLegacyData(userId) {
  if (!fs.existsSync(path.join(DATA, 'index.json'))) return;
  const dir = path.join(DATA, 'users', userId);
  await fsp.mkdir(dir, { recursive: true });
  for (const name of LEGACY) {
    const from = path.join(DATA, name);
    if (fs.existsSync(from)) await fsp.rename(from, path.join(dir, name));
  }
  stores.delete(userId);
  console.log(`Moved the existing notebook into the first account (${dir}).`);
}

const safeId = (id) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const payload = isBuf || typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': isBuf ? 'application/octet-stream' : typeof body === 'string' ? 'text/plain' : 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

async function readBody(req, limit = 50 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.pdf': 'application/pdf',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

// Text files (the app's JS/CSS/HTML) go out compressed: the JS bundle is ~1.2 MB raw, ~0.37 MB gzipped.
// Compressed copies are cached in memory per file + mtime (the built app is small and fixed).
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest']);
const zcache = new Map(); // file -> { mtime, br, gz }
async function compressed(file, st, accept) {
  const enc = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : null;
  if (!enc || !COMPRESSIBLE.has(path.extname(file).toLowerCase()) || st.size < 1024) return null;
  let c = zcache.get(file);
  if (!c || c.mtime !== st.mtimeMs) { c = { mtime: st.mtimeMs }; zcache.set(file, c); }
  const key = enc === 'br' ? 'br' : 'gz';
  if (!c[key]) {
    const raw = await fsp.readFile(file);
    c[key] = enc === 'br'
      ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } })
      : zlib.gzipSync(raw, { level: 9 });
  }
  return { enc, body: c[key] };
}

async function serveFile(res, file, cache, req) {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) return false;
    const headers = {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': cache ? 'private, max-age=31536000, immutable' : 'no-cache',
      vary: 'accept-encoding',
    };
    const z = req ? await compressed(file, st, String(req.headers['accept-encoding'] || '')) : null;
    if (z) {
      res.writeHead(200, { ...headers, 'content-encoding': z.enc, 'content-length': z.body.length });
      res.end(req.method === 'HEAD' ? undefined : z.body);
      return true;
    }
    res.writeHead(200, { ...headers, 'content-length': st.size });
    fs.createReadStream(file).pipe(res);
    return true;
  } catch { return false; }
}

// ---- Collector: the browser extension POSTs captures to /api/collect; each lands at the top of one page.
const COLLECT_KINDS = new Set(['text', 'link', 'image', 'page', 'note']);
const MAX_IMAGE = 20 * 1024 * 1024;
const IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/svg+xml': '.svg', 'image/avif': '.avif' };

const httpUrl = (u) => { try { const x = new URL(String(u)); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
const clip = (s, n) => String(s ?? '').trim().slice(0, n);
const txt = (text, styles = {}) => ({ type: 'text', text, styles });
const lnk = (href, text) => ({ type: 'link', href, content: [txt(text)] });
const blk = (type, content, children = [], props = {}) => ({
  id: crypto.randomUUID(), type,
  props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', ...props },
  ...(content ? { content } : {}), children,
});

// collector.json: { pageId, pending: [captures still waiting for the sorter] }
/** @typedef {{ pageId?: string, pending: Array<{blockId:string, tries?:number, kind:string, text?:string, url?:string, pageUrl?:string, pageTitle?:string, chat?:string}> }} Collector */
async function loadCollector(s) {
  if (s.collector) return s.collector;
  let c = {};
  try { c = JSON.parse(await fsp.readFile(path.join(s.dir, 'collector.json'), 'utf8')); } catch { /* first capture */ }
  s.collector = { pageId: c.pageId, pending: Array.isArray(c.pending) ? c.pending : [] };
  return s.collector;
}
const saveCollector = (s) => writeAtomic(path.join(s.dir, 'collector.json'), JSON.stringify(s.collector));

async function collectorPageId(s) {
  const c = await loadCollector(s);
  if (c.pageId && s.index[c.pageId]) return c.pageId;
  const id = crypto.randomBytes(12).toString('base64url');
  s.index[id] = { id, title: 'Collector', parentId: null, order: Date.now(), icon: '📥', rev: 1, updatedAt: Date.now() };
  await writeAtomic(path.join(s.dir, 'pages', `${id}.json`), '[]');
  await saveIndex(s);
  c.pageId = id;
  c.pending = [];
  await saveCollector(s);
  return id;
}

async function readBlocks(s, pageId) {
  const file = path.join(s.dir, 'pages', `${pageId}.json`);
  await queues.get(file); // let any pending save of this page land first
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return []; }
}
async function writeBlocks(s, pageId, blocks) {
  await writeAtomic(path.join(s.dir, 'pages', `${pageId}.json`), JSON.stringify(blocks));
  s.index[pageId].rev += 1;
  s.index[pageId].updatedAt = Date.now();
}

// Copy an image into data/files so the capture survives the original disappearing. Falls back to the original URL.
async function keepImage(s, src) {
  try {
    let buf, type;
    const m = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/i.exec(src);
    if (m) { type = m[1].toLowerCase(); buf = Buffer.from(m[2], 'base64'); }
    else {
      if (!httpUrl(src)) return null;
      const r = await fetch(src, { signal: AbortSignal.timeout(15000) });
      type = String(r.headers.get('content-type') || '').split(';')[0].toLowerCase();
      if (!r.ok || !IMAGE_EXT[type] || Number(r.headers.get('content-length') || 0) > MAX_IMAGE) return httpUrl(src);
      buf = Buffer.from(await r.arrayBuffer());
    }
    if (!IMAGE_EXT[type] || buf.length > MAX_IMAGE) return httpUrl(src);
    const name = `${crypto.randomBytes(10).toString('hex')}${IMAGE_EXT[type]}`;
    await fsp.writeFile(path.join(s.dir, 'files', name), buf);
    return `/files/${name}`;
  } catch { return httpUrl(src); }
}

async function captureBlock(s, item) {
  const pageUrl = httpUrl(item.pageUrl);
  const pageTitle = clip(item.pageTitle, 300) || pageUrl || '';
  const when = new Date(Number(item.at) || Date.now())
    .toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  // Gray line under each capture: which chat (Android app), where it came from, and when.
  const gray = { textColor: 'gray' };
  const chat = clip(String(item.chat ?? '').replace(/^#+/, '').replace(/\s+/g, ' '), 40);
  const tag = chat ? `#${chat} · ` : '';
  const metaContent = item.kind !== 'page' && item.kind !== 'note' && pageUrl
    ? [txt(`${tag}from `, gray), lnk(pageUrl, pageTitle), txt(` · ${when}`, gray)]
    : [txt(`${tag}${when}`, gray)];
  const meta = blk('paragraph', metaContent);

  let content = [];
  const children = [];
  if (item.kind === 'text' || item.kind === 'note') content = [txt(clip(item.text, 20000))];
  else if (item.kind === 'page') content = pageUrl ? [lnk(pageUrl, pageTitle)] : [txt(pageTitle)];
  else if (item.kind === 'link') {
    const href = httpUrl(item.url);
    const label = clip(item.text, 300) || href || clip(item.url, 300);
    content = href ? [lnk(href, label)] : [txt(label)];
  } else if (item.kind === 'image') {
    const url = await keepImage(s, String(item.url || ''));
    content = [txt(clip(item.text, 300) || 'Image')];
    if (url) children.push(blk('image', null, [], { url, name: '', caption: '', showPreview: true, previewWidth: 320 }));
  }
  if (!content.length || (content[0].type === 'text' && !content[0].text)) content = [txt('(empty)')];
  children.push(meta);
  return blk('bulletListItem', content, children);
}

// One capture at a time per notebook, so two quick captures never read the same old page.
function collect(s, item) {
  const run = s.collectChain.then(async () => {
    const id = await collectorPageId(s);
    const block = await captureBlock(s, item);
    const blocks = await readBlocks(s, id);
    await writeBlocks(s, id, [block, ...blocks]); // newest first
    await saveIndex(s);
    if (sorterEnabled()) {
      // Remember what the capture was (not just the block) so the sorter can read its link later.
      const keep = (v, n) => (v ? clip(v, n) : undefined);
      s.collector.pending.push({
        blockId: block.id, kind: item.kind, text: keep(item.text, 2000), url: keep(String(item.url ?? '').startsWith('data:') ? '' : item.url, 2000),
        pageUrl: keep(item.pageUrl, 2000), pageTitle: keep(item.pageTitle, 300),
        chat: keep(String(item.chat ?? '').replace(/^#+/, ''), 40),
      });
      await saveCollector(s);
      scheduleSort(s);
    }
    return s.index[id];
  });
  s.collectChain = run.catch(() => {});
  return run;
}

// ---- Sorter: captures wait a few seconds (so a burst goes out as one request), then move to a category page
// under Collector. Category pages are simply Collector's child pages, so renaming or adding one by hand
// steers the sorter. Anything the sorter can't place stays on Collector.
const SORT_DELAY = 5000;      // ms to wait for more captures before sorting
const SORT_BATCH = 25;        // captures per request
const SORT_RETRY = 10 * 60e3; // ms before retrying after a failed request
const SORT_TRIES = 3;         // failed requests before a capture is left on Collector for good

function scheduleSort(s, delay = SORT_DELAY) {
  clearTimeout(s.sortTimer);
  s.sortTimer = setTimeout(() => runSort(s).catch((e) => console.error(e)), delay);
}

async function runSort(s) {
  if (s.sorting) return scheduleSort(s);
  s.sorting = true;
  try {
    const c = await loadCollector(s);
    while (c.pending.length && c.pageId && s.index[c.pageId]) {
      const batch = c.pending.slice(0, SORT_BATCH);
      const cats = Object.values(s.index).filter((p) => p.parentId === c.pageId);
      let picks;
      try { picks = await classify(batch, cats.map((p) => ({ title: p.title, icon: p.icon }))); }
      catch (e) {
        console.error(String(e?.message || e));
        for (const p of batch) p.tries = (p.tries || 0) + 1;
        c.pending = c.pending.filter((p) => p.tries < SORT_TRIES);
        await saveCollector(s);
        if (c.pending.length) scheduleSort(s, SORT_RETRY);
        return;
      }
      // Moves happen in the capture queue so they never race a new capture onto the same page.
      await (s.collectChain = s.collectChain.then(() => moveSorted(s, batch, picks)).catch((e) => console.error(e)));
    }
  } finally { s.sorting = false; }
}

async function moveSorted(s, batch, picks) {
  const c = s.collector;
  const inbox = await readBlocks(s, c.pageId);
  const byId = new Map(inbox.map((b) => [b.id, b]));
  const moving = new Map(); // category page id -> blocks, in Collector order (newest first)
  const moved = new Set();
  for (const b of inbox) {
    const k = batch.findIndex((p) => p.blockId === b.id);
    const pick = k >= 0 ? picks[k] : null;
    if (!pick) continue;
    const key = pick.category.toLowerCase();
    let cat = Object.values(s.index).find((p) => p.parentId === c.pageId && p.title.trim().toLowerCase() === key);
    if (!cat) {
      const id = crypto.randomBytes(12).toString('base64url');
      cat = s.index[id] = { id, title: pick.category, parentId: c.pageId, order: Date.now(), icon: pick.icon || '', rev: 0, updatedAt: Date.now() };
      await writeAtomic(path.join(s.dir, 'pages', `${id}.json`), '[]');
    }
    if (!moving.has(cat.id)) moving.set(cat.id, []);
    moving.get(cat.id).push(b);
    moved.add(b.id);
  }
  for (const [catId, blocks] of moving) await writeBlocks(s, catId, [...blocks, ...await readBlocks(s, catId)]);
  if (moved.size) await writeBlocks(s, c.pageId, inbox.filter((b) => !moved.has(b.id)));
  // Done with the batch: moved, skipped by the model, or deleted/moved by hand in the meantime.
  const done = new Set(batch.filter((p, k) => moved.has(p.blockId) || !byId.has(p.blockId) || picks[k]).map((p) => p.blockId));
  for (const p of batch) if (!done.has(p.blockId)) p.tries = (p.tries || 0) + 1;
  c.pending = c.pending.filter((p) => !done.has(p.blockId) && (p.tries || 0) < SORT_TRIES);
  await saveIndex(s);
  await saveCollector(s);
}

/** @param {Store} s the signed-in user's notebook */
async function api(req, res, parts, s) {
  const [kind, id] = parts;
  const { index } = s;

  if (kind === 'pages' && !id) {
    if (req.method === 'GET') return send(res, 200, Object.values(index));
  }

  if (kind === 'pages' && id) {
    if (!safeId(id)) return send(res, 400, { error: 'bad id' });
    const file = path.join(s.dir, 'pages', `${id}.json`);
    if (req.method === 'GET') {
      const meta = index[id];
      if (!meta) return send(res, 404, { error: 'not found' });
      let blocks = [];
      try { blocks = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { /* empty page */ }
      return send(res, 200, { ...meta, blocks });
    }
    if (req.method === 'PUT') {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const prev = index[id];
      const meta = {
        id,
        title: typeof body.title === 'string' ? body.title : prev?.title ?? '',
        parentId: body.parentId !== undefined ? body.parentId : prev?.parentId ?? null,
        order: typeof body.order === 'number' ? body.order : prev?.order ?? Date.now(),
        icon: body.icon !== undefined ? body.icon : prev?.icon ?? '',
        rev: (prev?.rev || 0) + 1,
        updatedAt: Date.now(),
      };
      index[id] = meta;
      if (Array.isArray(body.blocks)) await writeAtomic(file, JSON.stringify(body.blocks));
      else if (!prev) await writeAtomic(file, '[]');
      await saveIndex(s);
      return send(res, 200, meta);
    }
    if (req.method === 'DELETE') {
      // delete page and all descendants
      const doomed = new Set([id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const p of Object.values(index)) if (p.parentId && doomed.has(p.parentId) && !doomed.has(p.id)) { doomed.add(p.id); grew = true; }
      }
      for (const d of doomed) {
        delete index[d];
        await fsp.rm(path.join(s.dir, 'pages', `${d}.json`), { force: true });
      }
      await saveIndex(s);
      return send(res, 200, { deleted: [...doomed] });
    }
  }

  if (kind === 'drawings' && id) {
    if (!safeId(id)) return send(res, 400, { error: 'bad id' });
    const file = path.join(s.dir, 'drawings', `${id}.json`);
    if (req.method === 'GET') {
      try { return send(res, 200, await fsp.readFile(file, 'utf8'), { 'content-type': 'application/json' }); }
      catch { return send(res, 404, { error: 'not found' }); }
    }
    if (req.method === 'PUT') {
      const raw = (await readBody(req)).toString('utf8');
      const parsed = JSON.parse(raw); // validate
      await writeAtomic(file, raw);
      // bump the owning page's rev so other devices know to refresh
      if (parsed.pageId && index[parsed.pageId]) {
        index[parsed.pageId].rev += 1;
        index[parsed.pageId].updatedAt = Date.now();
        await saveIndex(s);
      }
      return send(res, 200, { ok: true, rev: parsed.pageId ? index[parsed.pageId]?.rev : undefined });
    }
  }

  if (kind === 'collect' && req.method === 'POST') {
    const item = JSON.parse((await readBody(req, 1024 * 1024)).toString('utf8'));
    if (!item || !COLLECT_KINDS.has(item.kind)) return send(res, 400, { error: 'bad kind' });
    const meta = await collect(s, item);
    return send(res, 200, { ok: true, pageId: meta.id, rev: meta.rev });
  }

  if (kind === 'files' && req.method === 'POST') {
    const buf = await readBody(req);
    const orig = decodeURIComponent(String(req.headers['x-filename'] || 'file'));
    const ext = path.extname(orig).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 10);
    const name = `${crypto.randomBytes(10).toString('hex')}${ext}`;
    await fsp.writeFile(path.join(s.dir, 'files', name), buf);
    return send(res, 200, { url: `/files/${name}` });
  }

  return send(res, 404, { error: 'unknown route' });
}

const auth = createAuth({ dataDir: DATA, writeAtomic, send, readBody, onFirstUser: adoptLegacyData });

// Cookie-authenticated writes must come from this site (SameSite=Lax already blocks most cross-site requests).
function crossSite(req) {
  const origin = req.headers.origin;
  if (!origin || req.method === 'GET' || req.method === 'HEAD') return false;
  try { return new URL(origin).host !== req.headers.host; } catch { return true; }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    if (p.startsWith('/api/') || p.startsWith('/files/')) {
      const parts = p.slice(5).split('/').filter(Boolean);
      if (p.startsWith('/api/') && (parts[0] === 'auth' || parts[0] === 'tokens')) {
        // /api/auth/token is for apps (other origins) and never uses cookies, so it needs no same-site check.
        const appRoute = parts[0] === 'auth' && parts[1] === 'token';
        if (!appRoute && crossSite(req)) return send(res, 403, { error: 'cross-site request' });
        await auth.route(req, res, parts, url);
        return;
      }
      const who = auth.userFor(req, res);
      if (!who) return send(res, 401, { error: 'login required' });
      if (who.via === 'session' && crossSite(req)) return send(res, 403, { error: 'cross-site request' });
      const store = storeFor(who.user.id);
      if (p.startsWith('/api/')) return await api(req, res, parts, store);
      // /files/<name>: the user's own uploads
      if (await serveFile(res, path.join(store.dir, 'files', path.basename(p)), true)) return;
      return send(res, 404, 'not found');
    }
    // static app
    const rel = path.normalize(p).replace(/^(\.\.[/\\])+/, '');
    if (rel !== '/' && await serveFile(res, path.join(DIST, rel), p.startsWith('/assets/'), req)) return;
    if (await serveFile(res, path.join(DIST, 'index.html'), false, req)) return;
    send(res, 503, 'App not built yet. Run: npm run build');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: String(e?.message || e) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`\n  Notes running`);
  console.log(`  Mac:   http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  iPad:  http://${ip}:${PORT}`);
  console.log(`  Data:  ${DATA}\n`);
});
