// Accounts for the notes server: email + password, Google sign-in, cookie sessions, API tokens.
// Zero dependencies. Everything is stored as JSON in DATA_DIR:
//   users.json    [{ id, email, name, password?, googleSub?, createdAt }]   (password = scrypt hash)
//   sessions.json { sha256(sessionToken): { userId, expiresAt } }
//   tokens.json   [{ id, userId, name, hash: sha256(token), hint, createdAt, lastUsedAt }]
// Only hashes of session and API tokens are stored, so a copy of the data folder can't be used to log in.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mailConfigured, sendMail } from './mail.mjs';

const SESSION_MS = 30 * 864e5; // 30 days, renewed while in use
const MIN_PASSWORD = 8;
const CODE_MS = 15 * 60e3; // a sign-up code is good for 15 minutes...
const CODE_TRIES = 5; // ...and this many wrong guesses
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const normEmail = (e) => String(e ?? '').trim().toLowerCase();
const validEmail = (e) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

function scrypt(password, salt) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, key) => (e ? reject(e) : resolve(key))));
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scrypt(password, salt)).toString('base64')}`;
}
const DUMMY_HASH = hashPassword('not a real password'); // compared against for unknown emails, so timing doesn't leak which exist
async function checkPassword(password, stored) {
  const [alg, salt, hash] = String(stored || (await DUMMY_HASH)).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const key = await scrypt(String(password), Buffer.from(salt, 'base64'));
  const want = Buffer.from(hash, 'base64');
  return want.length === key.length && crypto.timingSafeEqual(key, want) && !!stored;
}

export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* bad cookie */ }
  }
  return out;
}

// Came in over https? Behind the Cloudflare Tunnel the server itself only sees http.
const isHttps = (req) => String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https'
  || /"scheme":"https"/.test(String(req.headers['cf-visitor'] || ''));

function cookie(req, name, value, maxAgeSec, cookiePath = '/') {
  return `${name}=${encodeURIComponent(value)}; Path=${cookiePath}; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax${isHttps(req) ? '; Secure' : ''}`;
}

const clientIp = (req) => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?');

/**
 * @param {{ dataDir: string, writeAtomic: (file: string, data: string) => Promise<void>,
 *   send: Function, readBody: Function, onFirstUser?: (userId: string) => Promise<void> }} deps
 */
export function createAuth({ dataDir, writeAtomic, send, readBody, onFirstUser }) {
  const USERS = path.join(dataDir, 'users.json');
  const SESSIONS = path.join(dataDir, 'sessions.json');
  const TOKENS = path.join(dataDir, 'tokens.json');
  const load = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

  /** @type {{id:string,email:string,name:string,password?:string,googleSub?:string,createdAt:number}[]} */
  const users = load(USERS, []);
  /** @type {Record<string, {userId:string, expiresAt:number}>} */
  const sessions = load(SESSIONS, {});
  /** @type {{id:string,userId:string,name:string,hash:string,hint:string,createdAt:number,lastUsedAt:number|null}[]} */
  const tokens = load(TOKENS, []);

  const saveUsers = () => writeAtomic(USERS, JSON.stringify(users, null, 1));
  const saveSessions = () => writeAtomic(SESSIONS, JSON.stringify(sessions));
  const saveTokens = () => writeAtomic(TOKENS, JSON.stringify(tokens, null, 1));

  const now0 = Date.now();
  for (const [k, s] of Object.entries(sessions)) if (s.expiresAt < now0) delete sessions[k];

  const byId = (id) => users.find((u) => u.id === id);
  const byEmail = (email) => users.find((u) => u.email === email);
  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, hasPassword: !!u.password, google: !!u.googleSub });

  // Who may create an account: ALLOWED_EMAILS="me@x.com, friend@y.com" (or "*" for anyone). Existing accounts can always log in.
  const allowedToSignUp = (email) => {
    const list = String(process.env.ALLOWED_EMAILS || '').split(/[\s,;]+/).map(normEmail).filter(Boolean);
    return list.includes('*') || list.includes(email);
  };

  const google = () => {
    const id = process.env.GOOGLE_CLIENT_ID, secret = process.env.GOOGLE_CLIENT_SECRET;
    return id && secret ? { id, secret } : null;
  };
  const publicOrigin = (req) => (process.env.PUBLIC_URL || `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`).replace(/\/+$/, '');

  // ---- rate limiting (in memory, per key, fixed window)
  const hits = new Map();
  const limited = (key, max, windowMs) => {
    const t = Date.now();
    let h = hits.get(key);
    if (!h || h.until < t) { h = { n: 0, until: t + windowMs }; hits.set(key, h); }
    h.n += 1;
    return h.n > max;
  };
  setInterval(() => { const t = Date.now(); for (const [k, h] of hits) if (h.until < t) hits.delete(k); }, 10 * 60e3).unref();
  const tooMany = (res) => send(res, 429, { error: 'Too many attempts. Try again in a few minutes.' }, { 'retry-after': '900' });

  async function createUser({ email, name, password, passwordHash, googleSub }) {
    const user = { id: rand(12), email, name: String(name || '').trim().slice(0, 100) || email.split('@')[0], createdAt: Date.now() };
    if (passwordHash) user.password = passwordHash;
    else if (password) user.password = await hashPassword(password);
    if (googleSub) user.googleSub = googleSub;
    const first = users.length === 0;
    users.push(user);
    await saveUsers();
    if (first && onFirstUser) await onFirstUser(user.id);
    return user;
  }

  async function newToken(userId, name) {
    const token = `nt_${rand(32)}`;
    const t = {
      id: rand(9), userId, name: String(name || '').trim().slice(0, 60) || 'API token',
      hash: sha256(token), hint: token.slice(-4), createdAt: Date.now(), lastUsedAt: null,
    };
    tokens.push(t);
    await saveTokens();
    return { t, token };
  }

  async function startSession(req, res, user, headers = {}) {
    const token = rand(32);
    sessions[sha256(token)] = { userId: user.id, expiresAt: Date.now() + SESSION_MS };
    await saveSessions();
    return { ...headers, 'set-cookie': [cookie(req, 'sid', token, SESSION_MS / 1000)] };
  }

  /** The signed-in user for a request: Bearer API token, else session cookie. Renews the session while in use. */
  function userFor(req, res) {
    const auth = String(req.headers.authorization || '');
    if (/^bearer /i.test(auth)) {
      const hash = sha256(auth.slice(7).trim());
      const tok = tokens.find((t) => t.hash === hash);
      const user = tok && byId(tok.userId);
      if (!user) return null;
      if (!tok.lastUsedAt || Date.now() - tok.lastUsedAt > 60e3) { tok.lastUsedAt = Date.now(); saveTokens(); }
      return { user, via: 'token' };
    }
    const sid = parseCookies(req).sid;
    if (!sid) return null;
    const key = sha256(sid);
    const s = sessions[key];
    if (!s) return null;
    const t = Date.now();
    if (s.expiresAt < t) { delete sessions[key]; saveSessions(); return null; }
    const user = byId(s.userId);
    if (!user) return null;
    if (s.expiresAt - t < SESSION_MS - 864e5) { // renew at most once a day
      s.expiresAt = t + SESSION_MS;
      saveSessions();
      if (res && !res.headersSent) res.setHeader('set-cookie', cookie(req, 'sid', sid, SESSION_MS / 1000));
    }
    return { user, via: 'session', sessionKey: key };
  }

  const json = async (req, limit = 64 * 1024) => {
    try { return JSON.parse((await readBody(req, limit)).toString('utf8')) || {}; } catch { return {}; }
  };
  const redirect = (res, to, headers = {}) => { res.writeHead(302, { location: to, 'cache-control': 'no-store', ...headers }); res.end(); };

  // ---- Email sign-up waits for a code sent to the address. Kept in memory: a restart just means asking for a new code.
  /** @type {Map<string, {codeHash:string, passwordHash:string, name:string, until:number, tries:number}>} */
  const pendingSignups = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, p] of pendingSignups) if (p.until < t) pendingSignups.delete(k); }, 10 * 60e3).unref();

  // ---- Google OAuth 2.0 (authorization code + PKCE). state -> { verifier, until }
  const pendingGoogle = new Map();

  async function googleCallback(req, res, url) {
    const fail = (code) => redirect(res, `/?auth_error=${code}`, { 'set-cookie': cookie(req, 'g_state', '', 0, '/api/auth/google') });
    const g = google();
    const state = url.searchParams.get('state') || '';
    const pending = pendingGoogle.get(state);
    pendingGoogle.delete(state);
    if (!g) return fail('google_off');
    if (url.searchParams.get('error')) return fail('google_cancelled');
    if (!pending || pending.until < Date.now() || parseCookies(req).g_state !== state) return fail('google_state');

    let claims;
    try {
      const r = await fetch(GOOGLE_TOKEN, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: url.searchParams.get('code') || '', client_id: g.id, client_secret: g.secret,
          redirect_uri: `${publicOrigin(req)}/api/auth/google/callback`, grant_type: 'authorization_code', code_verifier: pending.verifier,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const body = await r.json();
      if (!r.ok || !body.id_token) throw new Error(body.error_description || body.error || `token ${r.status}`);
      // The id_token came straight from Google over TLS, so its claims can be read without checking the signature.
      claims = JSON.parse(Buffer.from(String(body.id_token).split('.')[1], 'base64url').toString('utf8'));
    } catch (e) {
      console.error('google sign-in failed:', e?.message || e);
      return fail('google_failed');
    }
    const okIss = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
    if (!okIss || claims.aud !== g.id || !(claims.exp * 1000 > Date.now()) || !claims.sub) return fail('google_failed');
    const email = normEmail(claims.email);
    if (!email || claims.email_verified !== true) return fail('google_unverified');

    let user = users.find((u) => u.googleSub === claims.sub);
    if (!user && (user = byEmail(email))) { user.googleSub = claims.sub; await saveUsers(); } // link to the password account
    if (!user) {
      if (!allowedToSignUp(email)) return fail('not_allowed');
      user = await createUser({ email, name: claims.name, googleSub: claims.sub });
    }
    const headers = await startSession(req, res, user);
    headers['set-cookie'].push(cookie(req, 'g_state', '', 0, '/api/auth/google'));
    return redirect(res, '/', headers);
  }

  /** Handles /api/auth/* and /api/tokens*. Returns true if it answered. */
  async function route(req, res, parts, url) {
    const [kind, action, extra] = parts;

    if (kind === 'auth') {
      const m = req.method;
      if (action === 'config' && m === 'GET') return send(res, 200, { google: !!google() }), true;

      if (action === 'me' && m === 'GET') {
        const who = userFor(req, res);
        return send(res, who ? 200 : 401, who ? { user: publicUser(who.user) } : { error: 'not logged in' }), true;
      }

      if (action === 'signup' && !extra && m === 'POST') {
        if (limited(`signup:${clientIp(req)}`, 10, 60 * 60e3)) return tooMany(res), true;
        const b = await json(req);
        const email = normEmail(b.email);
        const password = String(b.password ?? '');
        if (!validEmail(email)) return send(res, 400, { error: 'Enter a valid email address.' }), true;
        if (password.length < MIN_PASSWORD) return send(res, 400, { error: `Use at least ${MIN_PASSWORD} characters for the password.` }), true;
        if (password.length > 1024) return send(res, 400, { error: 'That password is too long.' }), true;
        if (!allowedToSignUp(email)) return send(res, 403, { error: 'Sign-ups are invite-only, and this email isn’t on the list.' }), true;
        const existing = byEmail(email);
        if (existing && existing.password) return send(res, 409, { error: 'An account with this email already exists. Log in instead.' }), true;
        if (existing) return send(res, 409, { error: 'This email signs in with Google. Use “Continue with Google”.' }), true;
        // The account is only created once the code mailed to this address comes back (/signup/verify).
        if (!mailConfigured()) return send(res, 503, { error: 'This server can’t send email yet, so sign-up is off. Use “Continue with Google” if it’s shown.' }), true;
        if (limited(`signup-mail:${email}`, 5, 60 * 60e3)) return tooMany(res), true;
        const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
        pendingSignups.set(email, {
          codeHash: sha256(`${email}:${code}`), passwordHash: await hashPassword(password),
          name: String(b.name || ''), until: Date.now() + CODE_MS, tries: 0,
        });
        try {
          await sendMail({
            to: email,
            subject: `${code} is your Notes sign-up code`,
            text: `Your code to finish creating your Notes account:\n\n    ${code}\n\nIt works for ${CODE_MS / 60e3} minutes. If you didn't try to sign up, ignore this email: no account is made without the code.\n`,
          });
        } catch (e) {
          console.error('sign-up email failed:', e?.message || e);
          pendingSignups.delete(email);
          return send(res, 502, { error: 'Couldn’t send the code email. Try again in a minute.' }), true;
        }
        return send(res, 200, { verify: true, email }), true;
      }

      if (action === 'signup' && extra === 'verify' && m === 'POST') {
        if (limited(`verify:${clientIp(req)}`, 30, 15 * 60e3)) return tooMany(res), true;
        const b = await json(req);
        const email = normEmail(b.email);
        const p = pendingSignups.get(email);
        if (!p || p.until < Date.now()) {
          pendingSignups.delete(email);
          return send(res, 400, { error: 'That code has expired. Send a new one.' }), true;
        }
        const got = Buffer.from(sha256(`${email}:${String(b.code ?? '').replace(/\D/g, '')}`));
        if (!crypto.timingSafeEqual(got, Buffer.from(p.codeHash))) {
          if (++p.tries >= CODE_TRIES) {
            pendingSignups.delete(email);
            return send(res, 400, { error: 'Too many wrong codes. Send a new one.' }), true;
          }
          return send(res, 400, { error: 'That code isn’t right. Check the email and try again.' }), true;
        }
        pendingSignups.delete(email);
        if (byEmail(email)) return send(res, 409, { error: 'An account with this email already exists. Log in instead.' }), true;
        if (!allowedToSignUp(email)) return send(res, 403, { error: 'Sign-ups are invite-only, and this email isn’t on the list.' }), true;
        const user = await createUser({ email, name: p.name, passwordHash: p.passwordHash });
        return send(res, 200, { user: publicUser(user) }, await startSession(req, res, user)), true;
      }

      // Apps (browser extension, phone) log in with email + password and get an API token back.
      // They keep only the token, never the password. DELETE with that token logs the app out.
      if ((action === 'login' || action === 'token') && m === 'POST') {
        const b = await json(req);
        const email = normEmail(b.email);
        if (limited(`login-ip:${clientIp(req)}`, 30, 15 * 60e3) || limited(`login:${email}`, 10, 15 * 60e3)) return tooMany(res), true;
        const user = byEmail(email);
        const ok = await checkPassword(String(b.password ?? ''), user?.password);
        if (!user || !ok) {
          const msg = user && !user.password ? 'This account signs in with Google.' : 'Wrong email or password.';
          return send(res, 401, { error: msg }), true;
        }
        hits.delete(`login:${email}`);
        if (action === 'token') {
          const { t, token } = await newToken(user.id, b.name || 'App');
          return send(res, 200, { token, tokenId: t.id, user: publicUser(user) }), true;
        }
        return send(res, 200, { user: publicUser(user) }, await startSession(req, res, user)), true;
      }

      if (action === 'token' && m === 'DELETE') {
        const auth = String(req.headers.authorization || '');
        const hash = /^bearer /i.test(auth) ? sha256(auth.slice(7).trim()) : '';
        const i = hash ? tokens.findIndex((t) => t.hash === hash) : -1;
        if (i < 0) return send(res, 401, { error: 'unknown token' }), true;
        tokens.splice(i, 1);
        await saveTokens();
        return send(res, 200, { ok: true }), true;
      }

      if (action === 'logout' && m === 'POST') {
        const sid = parseCookies(req).sid;
        if (sid && sessions[sha256(sid)]) { delete sessions[sha256(sid)]; await saveSessions(); }
        return send(res, 200, { ok: true }, { 'set-cookie': cookie(req, 'sid', '', 0) }), true;
      }

      if (action === 'google' && !extra && m === 'GET') {
        const g = google();
        if (!g) return redirect(res, '/?auth_error=google_off'), true;
        const state = rand(16), verifier = rand(32);
        pendingGoogle.set(state, { verifier, until: Date.now() + 10 * 60e3 });
        for (const [k, p] of pendingGoogle) if (p.until < Date.now()) pendingGoogle.delete(k);
        const q = new URLSearchParams({
          client_id: g.id, redirect_uri: `${publicOrigin(req)}/api/auth/google/callback`, response_type: 'code',
          scope: 'openid email profile', state, prompt: 'select_account',
          code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
        });
        return redirect(res, `${GOOGLE_AUTH}?${q}`, { 'set-cookie': cookie(req, 'g_state', state, 600, '/api/auth/google') }), true;
      }
      if (action === 'google' && extra === 'callback' && m === 'GET') return await googleCallback(req, res, url), true;

      return send(res, 404, { error: 'unknown route' }), true;
    }

    if (kind === 'tokens') {
      // Managing tokens needs a real login (a token can't mint more tokens).
      const who = userFor(req, res);
      if (!who || who.via !== 'session') return send(res, 401, { error: 'login required' }), true;
      const uid = who.user.id;
      if (!action && req.method === 'GET') {
        const mine = tokens.filter((t) => t.userId === uid)
          .map(({ id, name, hint, createdAt, lastUsedAt }) => ({ id, name, hint, createdAt, lastUsedAt }));
        return send(res, 200, mine), true;
      }
      if (!action && req.method === 'POST') {
        const b = await json(req);
        const { t, token } = await newToken(uid, b.name);
        return send(res, 200, { id: t.id, name: t.name, hint: t.hint, createdAt: t.createdAt, lastUsedAt: null, token }), true;
      }
      if (action && req.method === 'DELETE') {
        const i = tokens.findIndex((t) => t.id === action && t.userId === uid);
        if (i < 0) return send(res, 404, { error: 'not found' }), true;
        tokens.splice(i, 1);
        await saveTokens();
        return send(res, 200, { ok: true }), true;
      }
      return send(res, 404, { error: 'unknown route' }), true;
    }
    return false;
  }

  return { route, userFor };
}
