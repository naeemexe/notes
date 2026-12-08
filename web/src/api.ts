import { budget } from './device';
export type PageMeta = {
  id: string;
  title: string;
  parentId: string | null;
  order: number;
  icon?: string;
  rev: number;
  updatedAt: number;
};

export type PageFull = PageMeta & { blocks: unknown[] };

// crypto.randomUUID needs a secure context (not available over LAN http on iPad)
export function newId(len = 16) {
  const abc = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = '';
  for (const b of bytes) s += abc[b % abc.length];
  return s;
}

export type User = { id: string; email: string; name: string; hasPassword: boolean; google: boolean };
export type ApiToken = { id: string; name: string; hint: string; createdAt: number; lastUsedAt: number | null; token?: string };

/** Fired when the server says the session is gone; the app then shows the login page. */
export const LOGGED_OUT = 'notes:logged-out';

async function json<T>(r: Response): Promise<T> {
  if (r.status === 401) window.dispatchEvent(new Event(LOGGED_OUT));
  if (!r.ok) {
    const text = await r.text();
    let msg = text;
    try { msg = JSON.parse(text).error || text; } catch { /* not json */ }
    throw new Error(msg || `${r.status}`);
  }
  return r.json();
}

const post = (url: string, body?: unknown, method = 'POST') => fetch(url, {
  method,
  headers: { 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

export const auth = {
  config: () => fetch('/api/auth/config').then((r) => r.json() as Promise<{ google: boolean }>),
  /** The signed-in user, or null. Throws if the server can't be reached. */
  me: async () => {
    const r = await fetch('/api/auth/me');
    if (r.status === 401) return null;
    if (!r.ok) throw new Error(`${r.status}`);
    return ((await r.json()) as { user: User }).user;
  },
  login: (email: string, password: string) => post('/api/auth/login', { email, password }).then((r) => authJson(r)),
  /** Starts sign-up: the server emails a 6-digit code to `email`. Finish with `verifySignup`. */
  signup: async (email: string, password: string, name: string) => {
    const r = await post('/api/auth/signup', { email, password, name });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `Something went wrong (${r.status}).`);
  },
  verifySignup: (email: string, code: string) => post('/api/auth/signup/verify', { email, code }).then((r) => authJson(r)),
  logout: () => post('/api/auth/logout'),
  listTokens: () => fetch('/api/tokens').then((r) => json<ApiToken[]>(r)),
  createToken: (name: string) => post('/api/tokens', { name }).then((r) => json<ApiToken>(r)),
  revokeToken: (id: string) => post(`/api/tokens/${id}`, undefined, 'DELETE').then((r) => json<{ ok: true }>(r)),
};

// Login/sign-up answers: a 401 here is a wrong password, not a lost session.
async function authJson(r: Response) {
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `Something went wrong (${r.status}).`);
  return (body as { user: User }).user;
}

/** Highest rev this device has seen/written per page; used to detect edits from other devices. */
export const knownRev = new Map<string, number>();
const bumpRev = (id: string, rev?: number) => {
  if (rev && rev > (knownRev.get(id) || 0)) knownRev.set(id, rev);
};

// Pages fetched this session (opened or prefetched in the background). A copy is only used while
// it's the newest rev we know of: our own saves and other devices' edits make it stale.
const pageCache = new Map<string, PageFull>();
// `listRev`: the rev in the latest page list (newer if another device edited it).
// Map order = least recently used first; beyond budget.cachedPages the oldest go.
export function cachedPage(id: string, listRev = 0) {
  const p = pageCache.get(id);
  if (!p || p.rev < Math.max(knownRev.get(id) || 0, listRev)) return undefined;
  pageCache.delete(id); pageCache.set(id, p); // most recently used
  return p;
}
function keepPage(p: PageFull) {
  pageCache.delete(p.id);
  pageCache.set(p.id, p);
  while (pageCache.size > budget.cachedPages) pageCache.delete(pageCache.keys().next().value!);
}

export const api = {
  listPages: () => fetch('/api/pages').then((r) => json<PageMeta[]>(r)),
  getPage: async (id: string) => {
    const p = await fetch(`/api/pages/${id}`).then((r) => json<PageFull>(r));
    bumpRev(id, p.rev);
    keepPage(p);
    return p;
  },
  savePage: async (id: string, body: Partial<Omit<PageFull, 'id' | 'rev' | 'updatedAt'>>, keepalive = false) => {
    pageCache.delete(id); // before the request: going back to the page mid-save must not show the old copy
    const meta = await fetch(`/api/pages/${id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      keepalive,
    }).then((r) => json<PageMeta>(r));
    bumpRev(id, meta.rev);
    return meta;
  },
  deletePage: (id: string) => fetch(`/api/pages/${id}`, { method: 'DELETE' }).then((r) => json<{ deleted: string[] }>(r)),
  getDrawing: async (id: string) => {
    const r = await fetch(`/api/drawings/${id}`);
    if (r.status === 404) return null;
    return json<unknown>(r);
  },
  saveDrawing: async (id: string, body: string, pageId: string, keepalive = false) => {
    pageCache.delete(pageId);
    const res = await fetch(`/api/drawings/${id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive,
    }).then((r) => json<{ rev?: number }>(r));
    bumpRev(pageId, res.rev);
  },
  upload: async (file: File) => {
    const r = await fetch('/api/files', {
      method: 'POST',
      headers: { 'x-filename': encodeURIComponent(file.name), 'content-type': 'application/octet-stream' },
      body: file,
    }).then((res) => json<{ url: string }>(res));
    return r.url;
  },
};
