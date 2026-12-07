import { useEffect, useState, type FormEvent } from 'react';
import { auth, LOGGED_OUT, type ApiToken, type User } from './api';
import App from './App';

const AUTH_ERRORS: Record<string, string> = {
  not_allowed: 'Sign-ups are invite-only, and that Google account’s email isn’t on the list.',
  google_off: 'Google sign-in isn’t set up on this server yet.',
  google_cancelled: 'Google sign-in was cancelled.',
  google_state: 'Google sign-in expired. Please try again.',
  google_failed: 'Google sign-in didn’t work. Please try again.',
  google_unverified: 'That Google account’s email isn’t verified.',
};

/** Shows the login page until there's a session, then the app. */
export default function Root() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [down, setDown] = useState(false);

  useEffect(() => {
    const check = () => auth.me().then((u) => { setUser(u); setDown(false); }).catch(() => setDown(true));
    check();
    const onLoggedOut = () => setUser(null);
    window.addEventListener(LOGGED_OUT, onLoggedOut);
    return () => window.removeEventListener(LOGGED_OUT, onLoggedOut);
  }, []);

  if (user) return <App user={user} onLogout={() => setUser(null)} />;
  if (user === null) return <LoginPage onLogin={setUser} />;
  return <div className="page-msg">{down ? 'Can’t reach the notes server.' : 'Loading…'}</div>;
}

function LoginPage({ onLogin }: { onLogin: (u: User) => void }) {
  const [mode, setMode] = useState<'login' | 'signup' | 'verify'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState('');
  const [busy, setBusy] = useState(false);
  const [google, setGoogle] = useState(false);
  const [error, setError] = useState(() => {
    const code = new URLSearchParams(location.search).get('auth_error');
    return code ? AUTH_ERRORS[code] || 'Sign-in didn’t work. Please try again.' : '';
  });

  useEffect(() => {
    if (location.search) history.replaceState(null, '', location.pathname + location.hash);
    auth.config().then((c) => setGoogle(c.google)).catch(() => {});
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (mode === 'login') return onLogin(await auth.login(email, password));
      if (mode === 'verify') return onLogin(await auth.verifySignup(email, code));
      await auth.signup(email, password, name);
      setMode('verify');
      setCode('');
      setSent(email);
      setBusy(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const resend = async () => {
    setBusy(true);
    setError('');
    try {
      await auth.signup(email, password, name);
      setCode('');
      setSent(email);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    setBusy(false);
  };

  if (mode === 'verify') {
    return (
      <div className="auth-page">
        <form className="auth-card" onSubmit={submit}>
          <div className="auth-brand">✏️ Notes</div>
          <h1>Check your email</h1>
          <div className="auth-hint">We sent a 6-digit code to <b>{sent}</b>. It works for 15 minutes.</div>
          <label>
            Code
            <input
              value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" required autoFocus
            />
          </label>
          {error && <div className="auth-error" role="alert">{error}</div>}
          <button className="auth-submit" disabled={busy || code.length !== 6}>{busy ? '…' : 'Create account'}</button>
          <div className="auth-switch">
            <button type="button" onClick={resend} disabled={busy}>Send a new code</button>
            {' · '}
            <button type="button" onClick={() => { setMode('signup'); setError(''); }}>Change email</button>
          </div>
        </form>
      </div>
    );
  }

  const signup = mode === 'signup';
  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-brand">✏️ Notes</div>
        <h1>{signup ? 'Create your account' : 'Log in'}</h1>
        {google && (
          <>
            <a className="auth-google" href="/api/auth/google">
              <svg viewBox="0 0 48 48" aria-hidden="true">
                <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.7 13.2l7.9 6.1C12.5 13.6 17.8 9.5 24 9.5z" />
                <path fill="#4285F4" d="M46.1 24.6c0-1.6-.1-3.1-.4-4.6H24v9h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.4 5.7c4.3-4 6.9-9.9 6.9-17z" />
                <path fill="#FBBC05" d="M10.5 28.7c-.5-1.4-.8-3-.8-4.7s.3-3.2.8-4.7l-7.9-6.1C1 16.5 0 20.1 0 24s1 7.5 2.7 10.8l7.8-6.1z" />
                <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.5 2.3-6.2 0-11.5-4.1-13.4-9.8l-7.9 6.1C6.6 42.6 14.6 48 24 48z" />
              </svg>
              Continue with Google
            </a>
            <div className="auth-or"><span>or</span></div>
          </>
        )}
        {signup && (
          <label>Name<input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" /></label>
        )}
        <label>Email<input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" autoFocus /></label>
        <label>
          Password
          <input
            type="password" required minLength={signup ? 8 : undefined} value={password}
            onChange={(e) => setPassword(e.target.value)} autoComplete={signup ? 'new-password' : 'current-password'}
          />
        </label>
        {signup && <div className="auth-hint">At least 8 characters.</div>}
        {error && <div className="auth-error" role="alert">{error}</div>}
        <button className="auth-submit" disabled={busy}>{busy ? '…' : signup ? 'Sign up' : 'Log in'}</button>
        <div className="auth-switch">
          {signup ? 'Already have an account? ' : 'New here? '}
          <button type="button" onClick={() => { setMode(signup ? 'login' : 'signup'); setError(''); }}>
            {signup ? 'Log in' : 'Create an account'}
          </button>
        </div>
      </form>
    </div>
  );
}

const when = (t: number | null) => (t ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : 'never');

/** Account screen: who you are, API tokens for the browser extension / phone app, log out. */
export function AccountDialog({ user, onClose, onLogout }: { user: User; onClose: () => void; onLogout: () => void }) {
  const [tokens, setTokens] = useState<ApiToken[] | null>(null);
  const [name, setName] = useState('');
  const [fresh, setFresh] = useState<ApiToken | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    auth.listTokens().then(setTokens).catch((e) => setError(String(e.message || e)));
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const t = await auth.createToken(name.trim() || 'API token');
      setFresh(t);
      setCopied(false);
      setTokens((ts) => [...(ts || []), t]);
      setName('');
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };
  const revoke = async (t: ApiToken) => {
    if (!confirm(`Revoke “${t.name}”? Anything using it stops working.`)) return;
    await auth.revokeToken(t.id);
    setTokens((ts) => (ts || []).filter((x) => x.id !== t.id));
    if (fresh?.id === t.id) setFresh(null);
  };
  const copy = async () => {
    if (!fresh?.token) return;
    try { await navigator.clipboard.writeText(fresh.token); setCopied(true); } catch { /* not a secure context: select it by hand */ }
  };
  const logout = async () => {
    await auth.logout().catch(() => {});
    onLogout();
  };

  return (
    <div className="modal-scrim" onClick={onClose}>
      <div className="modal account" role="dialog" aria-label="Account" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Account</h2>
          <button className="icon-btn" onClick={onClose} title="Close">✕</button>
        </div>
        <div className="account-who">
          <div className="account-name">{user.name}</div>
          <div className="account-email">{user.email}{user.google ? ' · Google' : ''}</div>
        </div>

        <h3>API tokens</h3>
        <p className="account-help">
          For the Collector browser extension or a phone app. Paste a token into its settings; it can read and add notes
          as you. You can see a token only once, right after creating it.
        </p>
        {fresh?.token && (
          <div className="token-fresh">
            <code onClick={(e) => getSelection()?.selectAllChildren(e.currentTarget)}>{fresh.token}</code>
            <button onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
          </div>
        )}
        <ul className="token-list">
          {tokens?.map((t) => (
            <li key={t.id}>
              <div>
                <div className="token-name">{t.name} <span className="token-hint">…{t.hint}</span></div>
                <div className="token-meta">Created {when(t.createdAt)} · last used {when(t.lastUsedAt)}</div>
              </div>
              <button className="danger" onClick={() => revoke(t)}>Revoke</button>
            </li>
          ))}
          {tokens && !tokens.length && <li className="token-empty">No tokens yet.</li>}
        </ul>
        <form className="token-new" onSubmit={create}>
          <input placeholder="Name, e.g. Edge extension" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          <button>Create token</button>
        </form>
        {error && <div className="auth-error">{error}</div>}

        <div className="modal-foot">
          <button className="logout" onClick={logout}>Log out</button>
        </div>
      </div>
    </div>
  );
}
