const { timingSafeEqual } = require('node:crypto');

function createDesktopCapability(env = process.env) {
  const enabled = env.SPORTY_DESKTOP === 'true';
  const secret = env.SPORTY_DESKTOP_CAPABILITY;
  if (enabled && !/^[a-f0-9]{64}$/.test(secret || '')) throw new Error('A strong desktop capability is required.');

  function matches(candidate) {
    if (!enabled) return true;
    if (typeof candidate !== 'string' || candidate.length !== secret.length) return false;
    return timingSafeEqual(Buffer.from(candidate), Buffer.from(secret));
  }

  function middleware(req, res, next) {
    if (!matches(req.headers['x-sporty-desktop'])) {
      return res.status(401).json({ error: 'This desktop session is unavailable. Restart SportyBot.' });
    }
    next();
  }

  function authorizeSocket(req) {
    if (!enabled) return true;
    try {
      return matches(new URL(req.url, 'http://127.0.0.1').searchParams.get('cap'));
    } catch {
      return false;
    }
  }

  return { middleware, authorizeSocket };
}

module.exports = { createDesktopCapability };
