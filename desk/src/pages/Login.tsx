// Sign in with the owner token. In dev mode the box answers {ok, dev:true} and
// sets no cookie; we just go on.
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, errorText } from '../api/client';
import { Logo } from '../components/Logo';

export function Login() {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.login(token.trim());
      navigate(next, { replace: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form className="panel login-panel" onSubmit={e => { e.preventDefault(); submit(); }}>
        <div className="login-mark"><Logo size={56} /></div>
        <h1>LTSG</h1>
        <p className="muted">Let that shit go. The team's got it.</p>
        <label className="field">
          <span>Owner token</span>
          <input
            type="password"
            autoComplete="current-password"
            value={token}
            onChange={e => setToken(e.target.value)}
            autoFocus
            placeholder="HQ_OWNER_TOKEN"
          />
        </label>
        {error && <p className="error-line" role="alert">{error}</p>}
        <button className="btn btn-primary btn-wide" disabled={busy} aria-busy={busy || undefined}>{busy ? 'Signing in' : 'Sign in'}</button>
        <p className="muted small">On a box with no token set (dev mode), just press Sign in.</p>
      </form>
    </div>
  );
}

// Only same-origin paths; never an absolute or protocol-relative URL.
function safeNext(n: string | null): string {
  if (!n || !n.startsWith('/') || n.startsWith('//') || n.startsWith('/\\') || /[\t\n\r\\]/.test(n)) return '/';
  if (n.startsWith('/login')) return '/';
  return n;
}
