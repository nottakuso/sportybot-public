const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { test } = require('node:test');
const { createControlPlaneClient, cleanBaseUrl } = require('../control-plane-client');

async function service(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('control-plane URLs require encrypted transport outside loopback', () => {
  assert.equal(cleanBaseUrl('https://access.example.test/path?secret=x#part'), 'https://access.example.test/path');
  assert.throws(() => cleanBaseUrl('http://access.example.test'), /must use HTTPS/);
  assert.equal(cleanBaseUrl('http://localhost:8080/'), 'http://localhost:8080');
});

test('exchanges a Firebase token and authenticates plan operations with the short-lived session', async t => {
  const requests = [];
  const origin = await service(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, method: req.method, authorization: req.headers.authorization, version: req.headers['x-sportybot-version'], body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/desktop/session') return res.end(JSON.stringify({
      identity: { uid: 'user-1', email: 'user@example.test' },
      sessionToken: 'desktop-session', sessionExpiresAt: Date.now() + 60_000
    }));
    if (req.url === '/api/desktop/plans/trial') return res.end(JSON.stringify({ membership: { planId: 'trial' } }));
    if (req.url === '/api/desktop/plans/redeem') return res.end(JSON.stringify({ membership: { planId: 'pro' }, replayed: false }));
    res.end(JSON.stringify({ membership: { planId: 'starter' } }));
  });
  const client = createControlPlaneClient(origin, '1.2.3');
  assert.equal((await client.verifyToken('firebase-token')).uid, 'user-1');
  assert.equal((await client.getMembership('user-1')).planId, 'starter');
  assert.equal((await client.startTrial('user-1')).planId, 'trial');
  assert.deepEqual(await client.redeem('user-1', 'SB-code'), { membership: { planId: 'pro' }, replayed: false });
  assert.deepEqual(requests.map(request => [request.url, request.authorization]), [
    ['/api/desktop/session', 'Bearer firebase-token'],
    ['/api/desktop/plans', 'Bearer desktop-session'],
    ['/api/desktop/plans/trial', 'Bearer desktop-session'],
    ['/api/desktop/plans/redeem', 'Bearer desktop-session']
  ]);
  assert.equal(requests[0].version, '1.2.3');
  assert.equal(requests[3].body, JSON.stringify({ token: 'SB-code' }));
});

test('fails closed on invalid sessions and control-plane errors', async t => {
  const origin = await service(t, (req, res) => {
    res.statusCode = req.url === '/api/desktop/session' ? 200 : 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(req.url === '/api/desktop/session' ? '{"identity":{"uid":"user-1","email":"user@example.test"}}' : '{"error":"Maintenance"}');
  });
  const client = createControlPlaneClient(origin);
  await assert.rejects(client.verifyToken('token'), error => error.status === 503 && /invalid session/.test(error.message));
  await assert.rejects(client.getMembership('user-1'), error => error.status === 401 && /expired/.test(error.message));
});
