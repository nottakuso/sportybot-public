import { useEffect, useState } from 'react';
import { getApps, initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword, getAuth, GoogleAuthProvider, onIdTokenChanged,
  reload, sendEmailVerification, sendPasswordResetEmail, signInWithEmailAndPassword, signInWithPopup, signOut
} from 'firebase/auth';
import { API_BASE, dashboardFetch } from './api';

function sessionRequest(method, token) {
  return dashboardFetch(`${API_BASE}/auth/session`, {
    method,
    credentials: 'include',
    headers: token ? { Authorization: `Bearer ${token}` } : undefined
  });
}

const AUTH_ERRORS = {
  'auth/configuration-not-found': 'Firebase Authentication has not been set up for this project.',
  'auth/email-already-in-use': 'An account already exists for this email. Sign in instead.',
  'auth/invalid-credential': 'Check your email and password and try again.',
  'auth/invalid-email': 'Enter a valid email address.',
  'auth/network-request-failed': 'Check your connection and try again.',
  'auth/operation-not-allowed': 'This sign-in method is unavailable for this Firebase project.',
  'auth/popup-closed-by-user': 'The sign-in window was closed.',
  'auth/popup-blocked': 'Allow pop-ups for this site and try again.',
  'auth/too-many-requests': 'Too many attempts. Wait a moment and try again.',
  'auth/user-not-found': 'Check your email and password and try again.',
  'auth/wrong-password': 'Check your email and password and try again.',
  'auth/weak-password': 'Choose a stronger password with at least 6 characters.'
};

export default function AuthGate({ children }) {
  const [auth, setAuth] = useState(null);
  const [session, setSession] = useState(null);
  const [state, setState] = useState('loading');
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [resettingPassword, setResettingPassword] = useState(false);
  const signingUp = window.location.pathname === '/signup';

  useEffect(() => {
    const controller = new AbortController();
    async function configure() {
      try {
        const response = await dashboardFetch(`${API_BASE}/auth/config`, { signal: controller.signal });
        if (!response.ok) throw new Error('The dashboard backend could not provide its sign-in configuration.');
        const { configured, firebase } = await response.json();
        if (controller.signal.aborted) return;
        if (!configured) {
          setState('unavailable');
          setMessage('Firebase sign-in is being configured.');
          return;
        }
        const app = getApps().find(item => item.name === 'sporty-dashboard') ?? initializeApp(firebase, 'sporty-dashboard');
        setAuth(getAuth(app));
      } catch (error) {
        if (controller.signal.aborted) return;
        setState('unavailable');
        setMessage(error.message);
      }
    }
    void configure();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!auth) return;
    let closed = false;
    let exchanging = false;
    let renewal;

    const exchange = async user => {
      if (!user) {
        clearTimeout(renewal);
        if (!closed) {
          if (window.location.pathname === '/') window.history.replaceState(null, '', `/login${window.location.hash}`);
          setState('signed-out');
        }
        return;
      }
      if (!user.emailVerified) {
        clearTimeout(renewal);
        if (!closed) setState('verification');
        return;
      }
      if (exchanging) return;
      exchanging = true;
      try {
        const current = await user.getIdTokenResult();
        const token = current.claims.email_verified === true ? current.token : await user.getIdToken(true);
        const response = await sessionRequest('POST', token);
        const result = await response.json();
        if (closed || auth.currentUser?.uid !== user.uid) return;
        if (!response.ok) throw new Error(result.error || 'Sign-in could not be completed.');
        if (['/login', '/signup'].includes(window.location.pathname)) window.history.replaceState(null, '', `/${window.location.hash}`);
        setSession({ expiresAt: result.expiresAt });
        setState('signed-in');
        setMessage('');
        setNotice('');
        clearTimeout(renewal);
        renewal = setTimeout(() => {
          void user.getIdToken(true).catch(() => {
            if (closed) return;
            setMessage('Your sign-in could not be renewed. Sign in again.');
            setState('signed-out');
          });
        }, Math.max(1000, result.expiresAt - Date.now() - 5 * 60_000));
      } catch (error) {
        if (closed || auth.currentUser?.uid !== user.uid) return;
        setMessage(error.message);
        setNotice('');
        setState('signed-out');
        await signOut(auth).catch(() => setMessage('Could not clear your sign-in. Reload the page and try again.'));
      } finally {
        exchanging = false;
      }
    };

    const unsubscribe = onIdTokenChanged(auth, user => { void exchange(user); });
    const refresh = () => { void exchange(auth.currentUser); };
    window.addEventListener('sporty-session-expired', refresh);
    return () => {
      closed = true;
      clearTimeout(renewal);
      unsubscribe();
      window.removeEventListener('sporty-session-expired', refresh);
    };
  }, [auth]);

  const runAuthAction = async (operation, fallback) => {
    setBusy(true);
    setMessage('');
    setNotice('');
    try {
      await operation();
    } catch (error) {
      setMessage(AUTH_ERRORS[error.code] ?? fallback);
    } finally {
      setBusy(false);
    }
  };

  const sendVerification = async user => {
    await sendEmailVerification(user);
    setNotice('Verification email sent. Open its link, then return here.');
  };

  function resetPassword(event) {
    event.preventDefault();
    const email = new FormData(event.currentTarget).get('email').trim();
    void runAuthAction(async () => {
      try {
        await sendPasswordResetEmail(auth, email);
      } catch (error) {
        if (error.code !== 'auth/user-not-found') throw error;
      }
      setNotice('If this email has a password sign-in, a reset link is on its way.');
      setResettingPassword(false);
    }, 'The reset email could not be requested. Try again.');
  }

  const submit = event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const email = fields.get('email').trim();
    const password = fields.get('password');
    if (signingUp) {
      void runAuthAction(async () => {
        const { user } = await createUserWithEmailAndPassword(auth, email, password);
        try {
          await sendVerification(user);
        } catch {
          setMessage('Your account was created. Use Resend email to get a verification link.');
        }
      }, 'Could not create your account. Try again.');
    } else {
      void runAuthAction(() => signInWithEmailAndPassword(auth, email, password), 'Could not sign in. Try again.');
    }
  };

  const checkVerification = () => runAuthAction(async () => {
    const user = auth.currentUser;
    await reload(user);
    if (!user.emailVerified) setNotice('Your email is still unverified. Open the link in your inbox and try again.');
  }, 'Could not check your email verification. Try again.');

  const logout = async () => {
    try {
      const response = await sessionRequest('DELETE');
      if (!response.ok) throw new Error('The dashboard session could not be closed.');
      await signOut(auth);
      setMessage('');
      setNotice('');
    } catch {
      setMessage('Could not sign out. Try again.');
    }
  };

  if (state === 'signed-in') return children(logout, message, auth.currentUser, session);

  return (
    <main className="sign-in-page">
      <section className="sign-in-card" aria-labelledby="sign-in-title">
        <span className="auth-brand">SB Investors-Takosss Bot</span>
        <h1 id="sign-in-title">{state === 'verification' ? 'Verify your email' : resettingPassword ? 'Reset password' : signingUp ? 'Create an account' : 'Sign in'}</h1>
        {state === 'loading' && <p role="status">Checking sign-in…</p>}
        {message && <p role="alert">{message}</p>}
        {notice && <p role="status">{notice}</p>}
        {state === 'signed-out' && resettingPassword && (
          <form className="auth-form" onSubmit={resetPassword}>
            <label className="setting-field">Email<input className="input-field" name="email" type="email" autoComplete="email" required /></label>
            <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Sending…' : 'Send reset link'}</button>
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => { setResettingPassword(false); setMessage(''); }}>Back to sign in</button>
          </form>
        )}
        {state === 'signed-out' && !resettingPassword && (
          <>
            <form className="auth-form" onSubmit={submit}>
              <label className="setting-field">Email<input className="input-field" name="email" type="email" autoComplete="email" required /></label>
              <label className="setting-field">Password<input className="input-field" name="password" type="password" autoComplete={signingUp ? 'new-password' : 'current-password'} minLength={signingUp ? 6 : undefined} required /></label>
              <button type="submit" className="btn btn-primary" disabled={busy}>{signingUp ? 'Create account' : 'Sign in'}</button>
            </form>
            {!signingUp && (
              <>
                <button type="button" className="btn btn-secondary auth-google" onClick={() => runAuthAction(() => signInWithPopup(auth, new GoogleAuthProvider()), 'Google sign-in failed. Try again.')} disabled={busy}>
                  Sign in with Google
                </button>
                <button type="button" className="btn btn-secondary auth-google" onClick={() => { setResettingPassword(true); setMessage(''); setNotice(''); }} disabled={busy}>
                  Forgot password?
                </button>
              </>
            )}
            <p className="auth-switch">{signingUp ? 'Already have an account?' : 'Need an account?'} <a href={signingUp ? '/login' : '/signup'}>{signingUp ? 'Sign in' : 'Create an account'}</a></p>
          </>
        )}
        {state === 'verification' && (
          <div className="auth-form">
            {!notice && <p>Open the verification email sent to {auth.currentUser?.email}.</p>}
            <button type="button" className="btn btn-primary" onClick={checkVerification} disabled={busy}>I’ve verified my email</button>
            <button type="button" className="btn btn-secondary" onClick={() => runAuthAction(() => sendVerification(auth.currentUser), 'Could not send a verification email. Try again.')} disabled={busy}>Resend email</button>
            <button type="button" className="btn btn-secondary" onClick={logout} disabled={busy}>Use a different account</button>
          </div>
        )}
      </section>
    </main>
  );
}
