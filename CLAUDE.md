# Notes

Block notes (Notion-style) + handwriting (OneNote-style). Typing on Mac, Apple Pencil on iPad.
Hosted on a Windows laptop at https://notes.naeemislam.com (Cloudflare Tunnel, see README); also runs on the Mac.
The app has its own accounts (email+password, Google); each user has a separate notebook.

## Run
- `npm start` — build + serve app and API on :5180 (iPad uses http://<mac-ip>:5180). Settings in `.env` (see `.env.example`):
  `ALLOWED_EMAILS` (who may sign up), `PUBLIC_URL`, `GOOGLE_CLIENT_ID/SECRET`, `SMTP_USER/PASS` (+ optional `SMTP_HOST/PORT`, `MAIL_FROM`) for sign-up codes.
- Local test server: `ALLOWED_EMAILS='*' DATA_DIR=<tmp> PORT=5199 node server/server.mjs`.
- Dev: `npm run server` (API :5180) + `npm run dev` (Vite :5173, proxies /api and /files)
- `npx tsc -b` to typecheck. No tests yet.

## Stack
React 19 + TypeScript + Vite · BlockNote 0.56 (TipTap/ProseMirror) + @blocknote/xl-multi-column ·
Canvas ink (own renderer, no library) · `server/server.mjs`: zero-dependency Node http server · JSON files in `data/` (gitignored).

## Layout
Two halves in one repo, joined only by HTTP (`/api/*`, `/files/*`): `server/` (backend, plain Node, no build) and
`web/` (frontend, Vite root, builds to `web/dist`). The web app never imports from `server/`. One `package.json` at the
root; `.env`, `data/` and `scripts/` stay at the root too. Other clients (extension, Android app) use the same API.
- `server/server.mjs` — REST API + static `web/dist/`. Atomic, per-file queued writes. Every `/api/*` and `/files/*` request needs a
  user (except `/api/auth/*`); `storeFor(userId)` gives that user's notebook (`index` + dir), passed to `api()`.
  Cookie-authed writes with a foreign `Origin` are refused. The first account to sign up adopts the old single-notebook
  files from the top of `data/` (`adoptLegacyData`).
- `server/auth.mjs` — accounts: scrypt passwords, sessions (random token in an HttpOnly SameSite=Lax `sid` cookie, Secure when the
  request came over https, 30 days, renewed daily), Google OAuth code flow + PKCE with plain fetch, per-user API tokens
  (`Authorization: Bearer nt_…`, can't manage tokens), in-memory rate limits on login/sign-up. Email sign-up is two steps:
  `POST /api/auth/signup` mails a 6-digit code (pending sign-ups live in memory, 15 min, 5 tries), `POST /api/auth/signup/verify`
  creates the account. No SMTP settings → email sign-up is refused (503).
- `server/mail.mjs` — `sendMail()`: minimal SMTP client over node:tls (port 465 = implicit TLS, otherwise STARTTLS), AUTH LOGIN. Routes: `/api/auth/{config,me,
  signup,login,logout,google,google/callback}`, `/api/tokens` (GET/POST, DELETE `/:id`). Only sha256 of tokens is stored.
  Apps log in with `POST /api/auth/token {email,password,name}` → `{token}` (exempt from the same-site check, no cookies)
  and log out with `DELETE /api/auth/token` + Bearer.
- `web/src/Auth.tsx` — `Root` (checks `/api/auth/me`, shows login page or app; `api.ts` fires `LOGGED_OUT` on any 401),
  login/sign-up page, `AccountDialog` (API tokens, log out; opened from the email at the bottom of the sidebar).
  `POST /api/collect` is for the Collector browser extension (`~/Projects/extensions/garbage`): adds a bullet at the
  top of the "Collector" page (created on first use; its id is in `data/collector.json`), copies images to `files/`.
  Body `{kind: text|link|image|page|note, text?, url?, pageUrl?, pageTitle?, at?, chat?}`; `chat` (Android Collector app,
  `~/Projects/apps/collector`; trimmed, leading `#` dropped, 40 chars) prefixes the gray line as `#chat · …`.
- `web/src/api.ts` — all fetch calls (incl. `auth.*`), `knownRev` per page (sync), `newId()` (no crypto.randomUUID: iPad over http isn't a secure context).
- `web/src/App.tsx` — shell: sidebar page tree, toolbar, 4s polling of `/api/pages`, keyboard shortcuts.
- `web/src/PageEditor.tsx` — one page: title, BlockNote editor, debounced save, applies remote edits, the **tail zone**.
- `web/src/ink/` — ink engine, independent of the editor:
  - `tools.ts` — tool state; `inkToolFor(pointerType)` decides if a pointer inks (Pencil always; mouse in ink mode; finger only if fingerDraw).
  - `session.ts` — one live stroke on a fixed full-screen overlay canvas, then `target.commit(clientPoints)`. `installStylusGuard` stops Pencil scrolling on `.ink-surface`.
  - `DrawingBlock.tsx` — BlockNote block (`drawingId` prop only). Converts client→base coords, auto-grows, eraser hit-test, renders in 1024-unit canvas tiles (IntersectionObserver frees off-screen tiles).
  - `selection.ts` — lasso selection (stroke refs, so undo/refresh clears it), point-in-lasso, move/resize as one undo step. Selected strokes render on their own layer in `DrawingBlock`, stretched by CSS while dragging.
  - `drawStore.ts` — drawing cache, ink undo stack, debounced saves, `controllers` registry of mounted drawings.
  - `render.ts` — points → chain of pressure-sized round dots joined by tangents → cached Path2D. Depends only on earlier points, so live ink never moves. Highlighter drawn under pen.

## Key design decisions
- Strokes are stored separately from the document (`data/drawings/<id>.json`); the doc only holds a `drawing` block with `drawingId`. Drawing never creates editor transactions.
- Stroke coords are base units relative to the drawing's `w`; rendered at `scale = actualWidth / w`.
- Strokes are captured in client coords and converted at commit, so they land where drawn even if a block was just inserted.
- Tail zone: pen below the last block extends the last drawing, or inserts a new one (replacing a trailing empty paragraph).
- Sync: every save bumps the page `rev` (drawing saves bump their page's rev). Clients reload the open page when the server rev is higher and they have no pending edits. Last write wins.

## Data (`data/`)
Top level: `users.json` ({id, email, name, password?: scrypt hash, googleSub?}), `sessions.json` (sha256(token) → {userId,
expiresAt}), `tokens.json` (API tokens). Each notebook is `users/<userId>/` holding:
`index.json` (page metas: id, title, parentId, order, rev, updatedAt) · `pages/<id>.json` (BlockNote blocks) ·
`drawings/<id>.json` ({id, pageId, w, h, strokes:[{k:'pen'|'hl', c, s, pr, p:[x,y,pressure,...]}]}; a few strokes have `v:2` and [x,y,...] without pressure) · `files/` (uploads).

## Conventions
- Keep the server dependency-free. Images and uploads are `/files/<name>` URLs resolved in the signed-in user's own folder. Colors/sizes are CSS variables in `web/src/index.css`.
- Ideas and bugs go in `BACKLOG.md`. One backlog item per session; commit after each working change.
- Commit messages teach the codebase. After the subject line, the body has:
  - `What:` the behavior change, in plain words.
  - `Files:` one line per touched file — what changed there and why that file.
  - `Knobs:` constants/CSS variables worth tweaking, with their file (omit if none).
- Known: `@blocknote/xl-multi-column` is GPL-3.0 (needs a commercial license or replacing before a closed-source launch).
