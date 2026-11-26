const { randomBytes } = require('node:crypto');
const { getAuth } = require('firebase-admin/auth');
const { initializeApp } = require('firebase-admin/app');

const COOKIE = 'sporty_session';
const SESSION_LIMIT = 32;
const LOGIN_LIMIT = 60;
const LOCAL_ORIGINS = [5173, 4173].flatMap(port => [`http://localhost:${port}`, `http://127.0.0.1:${port}`]);
const SIGN_IN_PROVIDERS = new Set(['google.com', 'password']);

function createDashboardAuth({ env = process.env, verifyToken, recordSignIn = () => {}, trustVerifiedIdentity = false, authorizeSocket = () => true } = {}) {
  const webConfig = {
    projectId: env.FIREBASE_PROJECT_ID,
    apiKey: env.FIREBASE_API_KEY,
    authDomain: env.FIREBASE_AUTH_DOMAIN,
    appId: env.FIREBASE_APP_ID
  };
  const allowedEmails = new Set((env.FIREBASE_ALLOWED_EMAILS || '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean));
  const adminUids = new Set((env.DASHBOARD_ADMIN_UIDS || '').split(',').map(uid => uid.trim()).filter(Boolean));
  const allowVerifiedSignup = env.FIREBASE_ALLOW_PUBLIC_SIGNUP === 'true';
  const desktop = env.SPORTY_DESKTOP === 'true';
  const allowedOrigins = new Set([...LOCAL_ORIGINS, ...(env.DASHBOARD_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean)]);
  const configured = Object.values(webConfig).every(Boolean) && (trustVerifiedIdentity || allowVerifiedSignup || allowedEmails.size > 0) && !env.FIREBASE_AUTH_EMULATOR_HOST;
  const firebaseAuth = configured && !verifyToken ? getAuth(initializeApp({ projectId: webConfig.projectId }, 'sporty-dashboard')) : null;
  const sessions = new Map();
  const isAllowedOrigin = origin => {
    if (allowedOrigins.has(origin)) return true;
    if (!desktop || typeof origin !== 'string') return false;
    try {
      const parsed = new URL(origin);
      return parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname);
    } catch {
      return false;
    }
  };
  const sameRequestOrigin = req => isAllowedOrigin(req.headers.origin);
  let attempts = 0;
  let windowEnds = 0;

  function revoke(session) {
    sessions.delete(session.id);
    clearTimeout(session.timer);
    for (const close of session.connections) close();
    session.connections.clear();
  }

  function readSession(req) {
    const cookie = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`));
    const session = cookie && sessions.get(cookie.slice(COOKIE.length + 1));
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      revoke(session);
      return null;
    }
    return session;
  }

  function track(session, close) {
    session.connections.add(close);
    return () => session.connections.delete(close);
  }

  const cookieOptions = req => ({
    httpOnly: true, sameSite: 'strict', secure: req.headers.origin?.startsWith('https:') === true, path: '/'
  });

  function mount(app) {
    app.get('/api/auth/config', (_req, res) => res.json({ configured, firebase: configured ? webConfig : null }));

    app.post('/api/auth/session', async (req, res) => {
      if (!configured) return res.status(503).json({ error: 'Firebase sign-in is being configured.' });
      if (!sameRequestOrigin(req)) return res.status(403).json({ error: 'This dashboard origin is unavailable.' });
      const token = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9._-]{1,8192})$/)?.[1];
      if (!token) return res.status(401).json({ error: 'Sign in to continue.' });
      const previousSession = readSession(req);
      const started = Date.now();
      if (started >= windowEnds) {
        attempts = 0;
        windowEnds = started + 60_000;
      }
      if (++attempts > LOGIN_LIMIT) return res.status(429).json({ error: 'Too many sign-in attempts. Try again in a minute.' });

      let identity;
      try {
        identity = await (verifyToken ? verifyToken(token) : firebaseAuth.verifyIdToken(token));
      } catch {
        return res.status(401).json({ error: 'Your sign-in could not be verified. Sign in again.' });
      }
      const email = typeof identity.email === 'string' ? identity.email.toLowerCase() : '';
      if (!email || typeof identity.uid !== 'string' || !identity.uid || identity.email_verified !== true ||
        !SIGN_IN_PROVIDERS.has(identity.firebase?.sign_in_provider) || (!trustVerifiedIdentity && !allowVerifiedSignup && !allowedEmails.has(email))) {
        if (previousSession) revoke(previousSession);
        return res.status(403).json({ error: allowVerifiedSignup ? 'Verify your email to access SportyBot.' : 'This account does not have access to SportyBot. Use an approved, verified email address.' });
      }
      if (previousSession && !sessions.has(previousSession.id)) return res.status(401).json({ error: 'Your dashboard session has ended.' });

      const now = Date.now();
      const expiresAt = Math.min(identity.exp * 1000, now + 60 * 60_000);
      if (!Number.isFinite(expiresAt) || expiresAt <= now) return res.status(401).json({ error: 'Your sign-in has expired.' });
      try {
        const name = typeof identity.name === 'string' ? identity.name.trim().slice(0, 120) : '';
        const signedInAt = Number.isFinite(identity.auth_time) ? Math.min(now, identity.auth_time * 1000) : now;
        recordSignIn({ uid: identity.uid, email, name, signedInAt });
      } catch (error) {
        console.warn('Dashboard sign-in record failed:', error.code);
        return res.status(503).json({ error: 'Sign-in is temporarily unavailable. Try again.' });
      }
      let session = readSession(req);
      if (session && session.uid !== identity.uid) {
        revoke(session);
        session = null;
      }
      if (!session) {
        if (sessions.size >= SESSION_LIMIT) revoke(sessions.values().next().value);
        session = { id: randomBytes(32).toString('hex'), uid: identity.uid, connections: new Set() };
        sessions.set(session.id, session);
      }
      clearTimeout(session.timer);
      session.expiresAt = expiresAt;
      session.timer = setTimeout(() => revoke(session), expiresAt - now);
      session.timer.unref();
      res.cookie(COOKIE, session.id, { ...cookieOptions(req), maxAge: expiresAt - now });
      res.json({ email, expiresAt, isAdmin: adminUids.has(identity.uid) });
    });

    app.delete('/api/auth/session', (req, res) => {
      if (!sameRequestOrigin(req)) return res.status(403).json({ error: 'This dashboard origin is unavailable.' });
      const session = readSession(req);
      if (session) revoke(session);
      res.clearCookie(COOKIE, cookieOptions(req));
      res.status(204).end();
    });
  }

  function requireSession(req, res, next) {
    if (!configured) return res.status(503).json({ error: 'Firebase sign-in is being configured.' });
    const session = readSession(req);
    if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
    if (req.method !== 'GET' && req.method !== 'HEAD' && !sameRequestOrigin(req)) {
      return res.status(403).json({ error: 'This dashboard origin is unavailable.' });
    }
    req.dashboardSession = session;
    next();
  }

  function requireAdmin(req, res, next) {
    if (!req.dashboardSession || !adminUids.has(req.dashboardSession.uid) || (req.headers.origin && !sameRequestOrigin(req))) {
      return res.status(403).json({ error: 'An approved admin account is required.' });
    }
    next();
  }

  async function listFirebaseUsers(limit, cursor) {
    if (!firebaseAuth) throw new Error('Firebase user listing is unavailable in desktop mode.');
    return firebaseAuth.listUsers(limit, cursor);
  }

  function mountWebSockets(server, wss) {
    server.on('upgrade', (req, socket, head) => {
      let pathname = '';
      try {
        pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      } catch {
        socket.destroy();
        return;
      }
      const session = pathname === '/ws' && authorizeSocket(req) && configured && sameRequestOrigin(req) && readSession(req);
      if (!session) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, ws => {
        const untrack = track(session, () => ws.terminate());
        ws.once('close', untrack);
        wss.emit('connection', ws, session);
      });
    });
  }

  return { mount, requireSession, requireAdmin, listFirebaseUsers, mountWebSockets, isAllowedOrigin, track };
}

module.exports = { createDashboardAuth };
