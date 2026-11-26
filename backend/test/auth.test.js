const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { test } = require('node:test');
const express = require('express');
const { WebSocket, WebSocketServer } = require('ws');
const { createDashboardAuth } = require('../auth');

const origin = 'http://localhost:5173';
const env = {
  FIREBASE_PROJECT_ID: 'fixture-project',
  FIREBASE_API_KEY: 'fixture-key',
  FIREBASE_AUTH_DOMAIN: 'fixture-project.firebaseapp.com',
  FIREBASE_APP_ID: 'fixture-id',
  FIREBASE_ALLOWED_EMAILS: 'owner@example.test'
};

async function fixture(t, options) {
  const app = express();
  const auth = createDashboardAuth(options);
  auth.mount(app);
  app.use('/api', auth.requireSession);
  app.get('/api/admin/overview', auth.requireAdmin, (_req, res) => res.json({ available: true }));
  app.get('/api/status', (_req, res) => res.json({ available: true }));
  app.post('/api/interact/acc_1', (_req, res) => res.json({ success: true }));
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  auth.mountWebSockets(server, wss);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('dashboard operations are locked without a Firebase configuration', async t => {
  const base = await fixture(t, { env: {} });
  assert.deepEqual(await (await fetch(base + '/api/auth/config')).json(), { configured: false, firebase: null });
  assert.equal((await fetch(base + '/api/status')).status, 503);
});

test('only verified, allowlisted Google or password identities can use HTTP and live streams', async t => {
  const base = await fixture(t, {
    env,
    verifyToken: async token => {
      if (token === 'tampered') throw new Error('Bad signature');
      return {
        uid: 'owner', exp: Math.floor(Date.now() / 1000) + 300,
        email: token.includes('outsider') ? 'outsider@example.test' : 'owner@example.test',
        email_verified: !token.includes('unverified'),
        firebase: { sign_in_provider: token === 'anonymous' ? 'anonymous' : token.includes('password') ? 'password' : 'google.com' }
      };
    }
  });
  const cookieRequest = (endpoint, options) => fetch(base + endpoint, options);
  const signIn = token => cookieRequest('/api/auth/session', { method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${token}` } });
  assert.equal((await cookieRequest('/api/status')).status, 401);
  assert.equal((await signIn('tampered')).status, 401);
  for (const token of ['outsider', 'unverified', 'outsider-password', 'unverified-password', 'anonymous']) assert.equal((await signIn(token)).status, 403);
  const passwordLogin = await signIn('password');
  assert.equal(passwordLogin.status, 200);
  assert.equal((await cookieRequest('/api/status', { headers: { Cookie: passwordLogin.headers.get('set-cookie').split(';')[0] } })).status, 200);
  const login = await signIn('verified');
  assert.equal(login.status, 200);
  const header = login.headers.get('set-cookie');
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Strict/);
  const cookie = header.split(';')[0];
  assert.equal((await login.json()).isAdmin, false);
  assert.equal((await cookieRequest('/api/status', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await cookieRequest('/api/admin/overview', { headers: { Cookie: cookie, 'X-Admin': 'true' } })).status, 403);
  assert.equal((await cookieRequest('/api/interact/acc_1', { method: 'POST', headers: { Cookie: cookie, Origin: 'https://untrusted.example' } })).status, 403);
  assert.equal((await cookieRequest('/api/interact/acc_1', { method: 'POST', headers: { Cookie: cookie, Origin: origin } })).status, 200);

  const url = base.replace(/^http/, 'ws') + '/ws';
  for (const headers of [{ Origin: origin }, { Origin: 'https://untrusted.example', Cookie: cookie }]) {
    const rejected = new WebSocket(url, { headers });
    const [, response] = await once(rejected, 'unexpected-response');
    assert.equal(response.statusCode, 401);
    response.resume();
  }
  const socket = new WebSocket(url, { headers: { Cookie: cookie, Origin: origin } });
  await once(socket, 'open');
  const closed = once(socket, 'close');
  assert.equal((await cookieRequest('/api/auth/session', { method: 'DELETE', headers: { Cookie: cookie, Origin: origin } })).status, 204);
  await closed;
  assert.equal((await cookieRequest('/api/status', { headers: { Cookie: cookie } })).status, 401);
});
