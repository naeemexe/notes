# Notes

Notion-style block notes + OneNote-style handwriting. Built for Mac (typing) and iPad + Apple Pencil (writing).

## Run it

```bash
cp .env.example .env   # then put your email in ALLOWED_EMAILS
npm start
```

This builds the app and starts the notes server. It prints two URLs:

- **Mac:** http://localhost:5180
- **iPad:** http://<your-mac-ip>:5180 (iPad must be on the same Wi-Fi). Or use `http://Naeems-MacBook-Air.local:5180`.

On iPad: open the URL in Safari → Share → **Add to Home Screen**. It opens full-screen like an app.

The first time, click **Create an account** with an email from `ALLOWED_EMAILS`. Each account has its own notebook.
Your notes are saved as JSON files in `./data` on the Mac. Back up that folder.
The Mac has to be awake with the server running for the iPad to sync.

## Host it on the Windows laptop (https://notes.naeemislam.com)

1. Copy `notes-data.zip` (a zip of the Mac's `data/` folder) to the laptop's Downloads.
2. In PowerShell (not admin):
   ```powershell
   irm https://raw.githubusercontent.com/naeemexe/notes/main/scripts/setup-windows.ps1 -OutFile setup-notes.ps1
   powershell -ExecutionPolicy Bypass -File setup-notes.ps1 -DataZip "$HOME\Downloads\notes-data.zip"
   ```
   It installs Node, Git and cloudflared, clones to `~\notes`, imports the data, builds, runs the server and the
   Cloudflare Tunnel under pm2, starts both at login, and stops the laptop sleeping on power. A browser opens once
   to authorize Cloudflare: pick `naeemislam.com`. Windows may ask to allow Node on the network: allow it.
3. Edit `~\notes\.env` (the script creates it from `.env.example`): your email in `ALLOWED_EMAILS`, and the
   Google keys if you want Google sign-in (see below). Then `pm2 restart notes`.
4. Open https://notes.naeemislam.com → **Create an account**. The first account gets all the existing notes.
5. iPad: open the site → log in → Share → Add to Home Screen.

## Accounts

The app has its own login: email + password, or **Continue with Google**. Email sign-up sends a 6-digit code to the
address first, so it needs `SMTP_USER` / `SMTP_PASS` in `.env` (for Gmail: your address and an app password from
Google Account → Security → 2-Step Verification → App passwords). Without them, only Google sign-up works. Sessions last 30 days and renew while you
use the app. Only emails in `ALLOWED_EMAILS` can sign up (`*` lets anyone); add a friend's email there and
`pm2 restart notes`, and they get their own empty notebook.

**Collector extension / phone app:** log in inside the app with the same email and password. It gets an API token
(sent as `Authorization: Bearer <token>`) and never stores your password. The tokens are listed under your email at
the bottom of the sidebar → API tokens, where you can revoke one if a device is lost, or create one by hand to paste
into an app (needed for accounts that sign in only with Google).

**Google sign-in setup** (once):
1. https://console.cloud.google.com → create a project (e.g. "Notes").
2. APIs & Services → **OAuth consent screen** (Google Auth Platform): External, app name "Notes", your email as
   support and developer contact. Under Audience, either add yourself and friends as test users or press Publish
   (the `openid email profile` scopes need no review).
3. APIs & Services → **Credentials** → Create credentials → OAuth client ID → Web application.
   Authorized redirect URIs: `https://notes.naeemislam.com/api/auth/google/callback`
   (add `http://localhost:5180/api/auth/google/callback` too to test on the Mac).
4. Copy the client ID and secret into `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` in `~\notes\.env` on the laptop,
   keep `PUBLIC_URL=https://notes.naeemislam.com`, then `pm2 restart notes`. The Google button appears on the login page.

If an account already exists with the same email, Google sign-in links to it.

### Turning off Cloudflare Access (if you set it up before the app had a login)
1. Deploy this version (re-run the setup script), fill in `.env`, `pm2 restart notes`.
2. While Access is still on, open the site, create your account (it receives the existing notes) and check you can
   log out and back in.
3. dash.cloudflare.com → Zero Trust → Access → Applications → `notes.naeemislam.com` → Delete.
   Keep the Tunnel (Networks → Tunnels → notes): it is what makes the site reachable.
4. Reload the Collector extension (edge://extensions) and log in on its Settings page with your Notes email and password.

Re-run the script to update after pulling new code. Check on it with `pm2 status` and `pm2 logs notes`.
Use one server at a time: once Windows hosts it, stop the Mac server so the two copies don't diverge.

## How it works

- **Typing:** works like Notion. Type `/` for headings, lists, to-dos, code, images, **Two/Three Columns**, **Drawing**.
  You can also drag a block (⋮⋮ handle) to the left or right edge of another block to put them side by side.
- **Writing:** Apple Pencil always draws, whatever tool is selected. Your finger scrolls (toggle ☝️ to let your finger draw).
  On the Mac pick the Pen (P), Highlighter (H) or Eraser (E). Press Esc or T to go back to typing.
- **Automatic drawing space:** put the pen anywhere in the empty area below your notes and a drawing starts there.
  Keep writing and it keeps growing, with no height limit. Click below it in Type mode to start a new text line.
- Drawing menu (⋯ on a drawing): trim empty space, clear, delete. Drag the bar under a drawing to resize it.
- ↶ undoes ink. Cmd+Z undoes text.
- Two devices: changes show up on the other device within ~4 seconds. If you edit the *same page* on both at
  the same moment, the last save wins.

## Dev

```bash
npm run server   # API on :5180
npm run dev      # Vite with hot reload on :5173 (proxies the API)
```

## Repo layout

```
server/   backend: server.mjs (API + serves the built app), auth.mjs, mail.mjs. Plain Node, no build step.
web/      frontend: React + Vite (index.html, src/, public/). `npm run build` puts the app in web/dist.
scripts/  deployment (setup-windows.ps1)
data/     your notes (not in git)     .env  server settings (not in git)
```

The two halves only talk over HTTP (`/api/*`, `/files/*`), the same API the Collector extension and Android app use.

## Later: sharing with friends

Deploy `server/` + `web/dist/` to any Node host with a persistent disk (Fly.io, Railway, a VPS) and set
`DATA_DIR`. It must be served over https (the session cookie is marked Secure when the request came in over https).
