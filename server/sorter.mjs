// Collector sorter: reads what a capture links to, then asks Claude which category page it belongs on.
// Zero dependencies: plain fetch to the Messages API. Off unless ANTHROPIC_API_KEY is set.
// Kept cheap on purpose: one request per batch of captures, a small excerpt per link, no thinking, low effort.

const MODEL = () => process.env.SORTER_MODEL || 'claude-haiku-5-5';
const EXCERPT = 1000;            // characters of page text sent per link
const MAX_HTML = 400 * 1024;     // bytes of a page we read at most
const FETCH_TIMEOUT = 8000;

export const sorterEnabled = () => Boolean(process.env.ANTHROPIC_API_KEY);

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// Don't let a capture make the server fetch its own network (localhost, LAN, cloud metadata).
function publicHttpUrl(u) {
  let x;
  try { x = new URL(String(u)); } catch { return null; }
  if (!/^https?:$/.test(x.protocol)) return null;
  const h = x.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') && !h.includes(':')) return null;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return null;
  if (h === '::1' || /^(fc|fd|fe80)/.test(h)) return null;
  return x.href;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|[a-z]+|#39);/gi, (m, e) => {
  if (ENTITIES[e.toLowerCase()]) return ENTITIES[e.toLowerCase()];
  if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
  return m;
});
const meta = (html, name) => {
  const re = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*>`, 'i');
  const tag = re.exec(html)?.[0];
  return tag ? decode(/content=["']([^"']*)["']/i.exec(tag)?.[1] || '') : '';
};

const linkCache = new Map(); // url -> info; small, so repeated links cost nothing

/** What a link is about: title, description and the start of its text. Never throws. */
export async function readLink(url) {
  const href = publicHttpUrl(url);
  if (!href) return null;
  if (linkCache.has(href)) return linkCache.get(href);
  let info = null;
  try {
    const r = await fetch(href, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT), redirect: 'follow',
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; NotesSorter/1.0)', accept: 'text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.5' },
    });
    const type = String(r.headers.get('content-type') || '').split(';')[0].toLowerCase();
    if (!r.ok) info = { error: `HTTP ${r.status}` };
    else if (!/html|text\/plain|xml/.test(type)) info = { type };
    else {
      // Read at most MAX_HTML bytes; the title and meta tags are near the top anyway.
      const reader = r.body.getReader();
      const chunks = []; let size = 0;
      while (size < MAX_HTML) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); size += value.length; }
      reader.cancel().catch(() => {});
      const html = Buffer.concat(chunks).toString('utf8');
      const title = clip(meta(html, 'og:title') || decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || ''), 200);
      const description = clip(meta(html, 'og:description') || meta(html, 'description'), 400);
      const site = clip(meta(html, 'og:site_name'), 60);
      const body = /<body[\s\S]*$/i.exec(html)?.[0] || html;
      const text = clip(decode(body
        .replace(/<(script|style|noscript|svg|nav|header|footer|form|template)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')), EXCERPT);
      info = { title, description, site, text };
    }
  } catch (e) { info = { error: e?.name === 'TimeoutError' ? 'timed out' : 'unreachable' }; }
  if (linkCache.size > 500) linkCache.delete(linkCache.keys().next().value);
  linkCache.set(href, info);
  return info;
}

/** The URL worth opening for a capture: the link itself, a saved page, or the first URL in a note. */
export function linkOf(item) {
  if (item.kind === 'link') return item.url;
  if (item.kind === 'page') return item.pageUrl;
  if (item.kind === 'text' || item.kind === 'note') return /https?:\/\/[^\s<>"')\]]+/.exec(item.text || '')?.[0]?.replace(/[.,;:!?]+$/, '') || null;
  return null; // images: the caption and source page title are enough
}

const SYSTEM = `You file items a person saved (links, quotes, notes, images) into category pages in their notes app.

For each item, choose the category it belongs in.
- Reuse an existing category whenever one reasonably fits. Prefer fewer, broader categories.
- Invent a new category only when no existing one fits. Name it in 1-3 words, Title Case, broad enough to hold similar future items (for example "Recipes", "AI Tools", "Job Search"), never named after the single item.
- Judge by what the item is about, using the linked page's title, description and text when given. The page the item was captured from is weaker evidence than the item itself.
- A "#chat" tag is the name of the chat the person shared it from; treat it as a strong hint.
- icon: one emoji for the category (reuse the existing icon for an existing category).`;

const SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: { i: { type: 'integer' }, category: { type: 'string' }, icon: { type: 'string' } },
        required: ['i', 'category', 'icon'], additionalProperties: false,
      },
    },
  },
  required: ['results'], additionalProperties: false,
};

function describe(item, link, i) {
  const lines = [`[${i}] ${item.kind}`];
  if (item.chat) lines.push(`chat: #${item.chat}`);
  if (item.text) lines.push(`text: ${clip(item.text, 600)}`);
  if (item.url && item.kind !== 'image') lines.push(`url: ${item.url}`);
  if (item.pageTitle || item.pageUrl) lines.push(`captured from: ${clip(item.pageTitle, 150)} ${item.pageUrl || ''}`.trim());
  if (link) {
    if (link.error) lines.push(`link: could not open (${link.error})`);
    else if (link.type) lines.push(`link: a ${link.type} file`);
    else {
      if (link.site) lines.push(`link site: ${link.site}`);
      if (link.title) lines.push(`link title: ${link.title}`);
      if (link.description) lines.push(`link description: ${link.description}`);
      if (link.text) lines.push(`link text: ${link.text}`);
    }
  }
  return lines.join('\n');
}

/**
 * Sort captures into categories in one request.
 * @param {Array<object>} items pending captures ({kind, text?, url?, pageUrl?, pageTitle?, chat?})
 * @param {Array<{title:string, icon?:string}>} categories existing category pages
 * @returns {Promise<Array<{category:string, icon:string}|null>>} one entry per item (null = model skipped it)
 */
export async function classify(items, categories) {
  const links = await Promise.all(items.map((it) => { const u = linkOf(it); return u ? readLink(u) : null; }));
  const existing = categories.length
    ? categories.map((c) => `- ${c.icon ? c.icon + ' ' : ''}${c.title}`).join('\n')
    : '(none yet)';
  const prompt = `Existing categories:\n${existing}\n\nItems:\n\n${items.map((it, i) => describe(it, links[i], i)).join('\n\n')}`;

  const r = await fetch(`${process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'}/v1/messages`, {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2026-10-21',
    },
    body: JSON.stringify({
      model: MODEL(),
      max_tokens: 4096,
      thinking: { type: 'disabled' }, // picking a label needs no reasoning tokens
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  const res = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`sorter: API ${r.status} ${res?.error?.message || ''}`.trim());
  if (res.stop_reason === 'refusal') throw new Error(`sorter: refused (${res.stop_details?.category || 'no category'})`);
  if (res.stop_reason === 'max_tokens') throw new Error('sorter: answer cut off');
  const text = (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const out = items.map(() => null);
  for (const x of JSON.parse(text).results || []) {
    const category = clip(x.category, 60);
    if (Number.isInteger(x.i) && x.i >= 0 && x.i < items.length && category) out[x.i] = { category, icon: clip(x.icon, 8) };
  }
  const u = res.usage || {};
  console.log(`sorter: ${items.length} item(s), ${u.input_tokens ?? '?'} in / ${u.output_tokens ?? '?'} out tokens`);
  return out;
}
