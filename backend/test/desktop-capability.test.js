const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDesktopCapability } = require('../desktop-capability');

const secret = 'a'.repeat(64);

test('desktop capability fails closed for HTTP and WebSocket access', () => {
  const capability = createDesktopCapability({ SPORTY_DESKTOP: 'true', SPORTY_DESKTOP_CAPABILITY: secret });
  const response = { statusCode: 0, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
  let passed = false;
  capability.middleware({ headers: {} }, response, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(response.statusCode, 401);
  capability.middleware({ headers: { 'x-sporty-desktop': secret } }, response, () => { passed = true; });
  assert.equal(passed, true);
  assert.equal(capability.authorizeSocket({ url: `/ws?cap=${secret}` }), true);
  assert.equal(capability.authorizeSocket({ url: '/ws?cap=wrong' }), false);
  assert.equal(capability.authorizeSocket({ url: 'http://[invalid' }), false);
});

test('desktop mode requires a 256-bit hexadecimal capability', () => {
  assert.throws(() => createDesktopCapability({ SPORTY_DESKTOP: 'true', SPORTY_DESKTOP_CAPABILITY: 'weak' }), /strong desktop capability/);
  const normalServer = createDesktopCapability({});
  assert.equal(normalServer.authorizeSocket({ url: '/ws' }), true);
});
