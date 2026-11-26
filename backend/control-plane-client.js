const { PlanError } = require('./plans/errors');

const REQUEST_TIMEOUT_MS = 12_000;

function cleanBaseUrl(value) {
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) {
    throw new Error('CONTROL_PLANE_URL must use HTTPS outside local development.');
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/$/, '');
}

function createControlPlaneClient(baseUrl, appVersion = '0.0.0') {
  const origin = cleanBaseUrl(baseUrl);
  if (!origin) return null;
  const sessions = new Map();

  async function request(path, { method = 'GET', token, body } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(origin + path, {
        method,
        headers: {
          Accept: 'application/json',
          'X-SportyBot-Version': appVersion,
          ...(token && { Authorization: `Bearer ${token}` }),
          ...(body && { 'Content-Type': 'application/json' })
        },
        body: body && JSON.stringify(body),
        signal: controller.signal
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) {
        const message = typeof data?.error === 'string' ? data.error : 'SportyBot access could not be checked. Try again.';
        throw new PlanError(response.status || 503, message);
      }
      return data;
    } catch (error) {
      if (error instanceof PlanError) throw error;
      throw new PlanError(503, error.name === 'AbortError'
        ? 'SportyBot access took too long to check. Try again.'
        : 'SportyBot access is temporarily unavailable. Check your connection and try again.');
    } finally {
      clearTimeout(timer);
    }
  }

  async function verifyToken(firebaseToken) {
    const data = await request('/api/desktop/session', { method: 'POST', token: firebaseToken });
    const { identity, sessionToken, sessionExpiresAt } = data;
    if (!identity || typeof identity.uid !== 'string' || typeof identity.email !== 'string' ||
      typeof sessionToken !== 'string' || !Number.isFinite(sessionExpiresAt)) {
      throw new PlanError(503, 'SportyBot access returned an invalid session. Try again.');
    }
    sessions.set(identity.uid, { token: sessionToken, expiresAt: sessionExpiresAt });
    return identity;
  }

  function sessionFor(uid) {
    const session = sessions.get(uid);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.delete(uid);
      throw new PlanError(401, 'Your SportyBot session has expired. Sign in again.');
    }
    return session.token;
  }

  const planRequest = (uid, path, options) => request(path, { ...options, token: sessionFor(uid) });

  return {
    verifyToken,
    async getMembership(uid) {
      return (await planRequest(uid, '/api/desktop/plans')).membership;
    },
    async startTrial(uid) {
      return (await planRequest(uid, '/api/desktop/plans/trial', { method: 'POST' })).membership;
    },
    async redeem(uid, accessCode) {
      const result = await planRequest(uid, '/api/desktop/plans/redeem', { method: 'POST', body: { token: accessCode } });
      return { membership: result.membership, replayed: result.replayed === true };
    }
  };
}

module.exports = { createControlPlaneClient, cleanBaseUrl };
