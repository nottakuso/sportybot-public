const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes, createHash } = require('node:crypto');
const { once } = require('node:events');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { WebSocket } = require('ws');

const origin = 'http://localhost:5173';
const privateFixturesAvailable = existsSync(path.join(__dirname, '..', 'admin', 'store.js')) && existsSync(path.join(__dirname, '..', 'plans', 'store.js'));
const authFixture = `
  require('firebase-admin/auth').getAuth = () => ({
    verifyIdToken: async token => {
      if (!['alice', 'bob', 'unverified'].includes(token)) throw new Error('Invalid fixture token');
      return { uid: token, exp: Math.floor(Date.now() / 1000) + 300, email: token + '@example.test',
        email_verified: token !== 'unverified', firebase: { sign_in_provider: 'password' } };
    },
    listUsers: async (count, cursor) => {
      if (count !== 25 || (cursor && cursor !== 'next-page')) throw new Error('Directory credential fixture');
      const uid = cursor ? 'unverified' : 'alice';
      return {
        users: [{ uid, email: uid + '@example.test', emailVerified: !cursor, disabled: false,
          passwordHash: 'private-fixture-value', metadata: { creationTime: 'Wed, 25 Nov 2026 10:00:00 GMT', lastSignInTime: null } }],
        pageToken: cursor ? undefined : 'next-page'
      };
    }
  });
`;
const phoneFixture = `
  const { EventEmitter } = require('node:events');
  const { basename } = require('node:path');
  const options = JSON.parse(process.env.STAGED_PHONE_OPTIONS || '{}');
  const launches = new Map();
  exports.PredefinedNetworkConditions = {};
  exports.launch = async ({ userDataDir, defaultViewport }) => {
    const browser = new EventEmitter();
    const cdp = new EventEmitter();
    let url = 'about:blank';
    let frames;
    let delayedNavigation;
    const profile = basename(userDataDir);
    const launchNumber = (launches.get(profile) || 0) + 1;
    launches.set(profile, launchNumber);
    cdp.send = async method => {
      if (method === 'Page.startScreencast') frames = setInterval(() => cdp.emit('Page.screencastFrame', {
        data: Buffer.from(JSON.stringify({ profile: userDataDir, url })).toString('base64'), sessionId: 1
      }), 20);
    };
    const page = {
      target: () => ({ createCDPSession: async () => cdp }), viewport: () => defaultViewport,
      setExtraHTTPHeaders: async () => {}, isClosed: () => !browser.connected,
      evaluate: async (_, target) => target ? options.latencies?.[basename(userDataDir)] ?? 12 : 12,
      setViewport: async () => {}, emulateNetworkConditions: async () => {},
      setUserAgent: async () => {}, evaluateOnNewDocument: async () => {}, exposeFunction: async () => {}, on() {},
      goto: async target => {
        url = target;
        const { status = 200, delay = 0 } = options.navigation?.[target] ?? {};
        if (delay) await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { delayedNavigation = null; resolve(); }, delay);
          delayedNavigation = () => { clearTimeout(timer); reject(new Error('Fixture browser closed')); };
        });
        if (launchNumber <= (options.disconnects?.[profile] || 0)) setTimeout(() => {
          if (!browser.connected) return;
          browser.connected = false;
          clearInterval(frames);
          browser.emit('disconnected');
        }, 60);
        return { status: () => status };
      }
    };
    browser.connected = true;
    browser.pages = async () => [page];
    browser.close = async () => { browser.connected = false; clearInterval(frames); delayedNavigation?.(); browser.emit('disconnected'); };
    return browser;
  };
`;

async function until(read, message) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

async function listenPort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function stageBackend(t, project = 'signup-fixture', enablePlans = false, phoneOptions = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sporty-workspace-test-'));
  for (const name of ['server.js', 'auth.js', 'betting.js', 'cashout.js', 'control-plane-client.js', 'desktop-capability.js', 'phone-preferences.js', 'stream-preferences.js']) await fs.copyFile(path.join(__dirname, '..', name), path.join(root, name));
  if (privateFixturesAvailable) await fs.cp(path.join(__dirname, '..', 'admin'), path.join(root, 'admin'), { recursive: true });
  await fs.cp(path.join(__dirname, '..', 'plans'), path.join(root, 'plans'), { recursive: true });
  const modules = path.join(root, 'node_modules');
  await fs.mkdir(path.join(modules, 'puppeteer'), { recursive: true });
  for (const name of ['express', 'cors', 'firebase-admin', 'ws']) await fs.symlink(path.join(__dirname, '..', 'node_modules', name), path.join(modules, name));
  await fs.writeFile(path.join(modules, 'puppeteer', 'index.js'), phoneFixture);
  await fs.writeFile(path.join(root, 'fixture.cjs'), authFixture);
  await fs.writeFile(path.join(root, '.env'), [
    `FIREBASE_PROJECT_ID=${project}`, 'FIREBASE_API_KEY=fixture-key', 'FIREBASE_AUTH_DOMAIN=fixture.example.test',
    'FIREBASE_APP_ID=1:48:web:fixture', 'FIREBASE_ALLOW_PUBLIC_SIGNUP=true', 'DASHBOARD_ADMIN_UIDS=alice', `FIRESTORE_PLANS_ENABLED=${enablePlans}`
  ].join('\n'));
  await fs.writeFile(path.join(root, '.env.local'), 'FIREBASE_PROJECT_ID=other-project\nFIREBASE_ALLOW_PUBLIC_SIGNUP=false\n');
  const port = await listenPort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('FIREBASE_') && !['DASHBOARD_ADMIN_UIDS', 'FIRESTORE_PLANS_ENABLED'].includes(key)));
  const start = () => {
    const child = spawn(process.execPath, ['--require', './fixture.cjs', 'server.js'], {
      cwd: root, env: { ...env, PORT: String(port), STAGED_PHONE_OPTIONS: JSON.stringify(phoneOptions) }, stdio: 'ignore'
    });
    return { child, exited: once(child, 'close') };
  };
  let worker = start();
  const stop = async (signal = 'SIGKILL') => {
    if (worker.child.exitCode === null) worker.child.kill(signal);
    await worker.exited;
  };
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  const request = (route, cookie, method = 'GET', body) => fetch(`http://127.0.0.1:${port}/api${route}`, {
    method, headers: { Origin: origin, ...(cookie && { Cookie: cookie }), 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const login = token => fetch(`http://127.0.0.1:${port}/api/auth/session`, { method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${token}` } });
  const waitForStart = async () => {
    const config = await until(() => request('/auth/config').catch(() => null), 'staged backend did not start');
    assert.equal((await config.json()).firebase.projectId, project);
  };
  await waitForStart();
  return {
    root, port, sockets, request, login,
    restart: async () => { await stop(); worker = start(); await waitForStart(); },
    shutdown: () => stop('SIGTERM')
  };
}

async function stageBrowser(root, port) {
  const frontend = path.resolve(__dirname, '../../frontend');
  const load = name => import(pathToFileURL(require.resolve(name, { paths: [frontend] })).href);
  const { createServer } = await load('vite');
  const react = (await load('@vitejs/plugin-react')).default;
  const vite = await createServer({
    root: frontend,
    configFile: false,
    cacheDir: path.join(root, 'vite-cache'),
    plugins: [{
      name: 'admin-fixture-sign-in',
      enforce: 'pre',
      transform(_source, id) {
        if (id !== path.join(frontend, 'src/AuthGate.jsx')) return;
        return `export default function AuthGate({ children }) {
          const uid = new URLSearchParams(location.search).get('user');
          return children(() => {}, '', { uid, email: uid + '@example.test' }, { isAdmin: uid === 'alice' });
        }`;
      }
    }, react()],
    optimizeDeps: { noDiscovery: true, include: ['react', 'react-dom/client', 'react/jsx-dev-runtime', 'firebase/auth'] },
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: `http://127.0.0.1:${port}`, headers: { Origin: origin } } } }
  });
  await vite.listen();
  const browser = await require('puppeteer').launch({ headless: true }).catch(async error => {
    await vite.close();
    throw error;
  });
  try {
    const ui = await browser.newPage();
    const dashboardUrl = `http://127.0.0.1:${vite.httpServer.address().port}`;
    const errors = [];
    ui.on('pageerror', error => errors.push(error.message));
    async function openAdmin(uid, cookie, route = '/admin', hash = route === '/' ? '#pricing' : '') {
      const [name, value] = cookie.split('=');
      await browser.defaultBrowserContext().setCookie({ name, value, domain: '127.0.0.1', path: '/' });
      await ui.goto(`${dashboardUrl}${route}?user=${uid}${hash}`);
    }
    const select = label => ui.$$eval('.admin-sidebar nav button', (buttons, title) => buttons.find(button => button.textContent === title).click(), label);
    return { ui, select, openAdmin, errors, close: async () => { await browser.close(); await vite.close(); } };
  } catch (error) {
    await browser.close();
    await vite.close();
    throw error;
  }
}

test('public signup isolates workspaces and exposes cross-workspace data to admins only', async t => {
  const { root, port, sockets, request, login } = await stageBackend(t);
  assert.equal((await login('unverified')).status, 403);
  const cookies = await Promise.all(['alice', 'bob'].map(async token => {
    const response = await login(token);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).isAdmin, token === 'alice');
    return response.headers.get('set-cookie').split(';')[0];
  }));
  const [alice, bob] = cookies;
  const messages = await Promise.all(cookies.map(async cookie => {
    const frames = [];
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: origin, Cookie: cookie } });
    sockets.push(socket);
    socket.on('message', (data, binary) => { if (binary) frames.push(data.subarray(8).toString()); });
    await once(socket, 'open');
    return frames;
  }));

  assert.equal((await request('/phone-settings', alice, 'PUT', { width: 500, height: 850, network: 'none', saveData: 'default' })).status, 200);
  assert.equal((await request('/live-staking', alice, 'POST', { enabled: true, targetProfit: 1200, maxBet: 15000, targetAccounts: ['acc_1'] })).status, 200);
  const aliceStatus = await (await request('/status', alice)).json();
  assert.equal(aliceStatus.staking.maxBet, 15000);
  const bobStatus = await (await request('/status', bob)).json();
  assert.equal(bobStatus.phoneSettings.width, 393);
  assert.equal(bobStatus.staking.enabled, false);
  assert.equal(bobStatus.staking.maxBet, 20000);
  assert.equal((await request('/init-account/acc_5', alice, 'POST', { headless: true })).status, 200);
  const frame = await until(async () => {
    const response = await request('/frame/acc_5', alice);
    return response.ok && await response.text();
  }, 'Alice did not get a phone frame');
  assert.equal((await request('/frame/acc_5', bob)).status, 404);
  assert.equal((await request('/stream/acc_5', bob)).status, 404);
  assert.equal((await request('/interact/acc_5', bob, 'POST', { action: 'key', key: 'Enter' })).status, 404);
  await until(() => messages[0].length, 'Alice did not get WebSocket frames');
  assert.equal(messages[1].length, 0);
  assert.equal((await request('/close-all', bob, 'POST')).status, 200);
  assert.equal(await (await request('/frame/acc_5', alice)).text(), frame);

  assert.equal((await request('/init-account/acc_5', bob, 'POST', { headless: true })).status, 200);
  await until(() => messages[1].length, 'Bob did not get his own WebSocket frames');
  assert.notEqual(messages[1][0], frame);
  assert.deepEqual([...new Set(messages[0])], [frame]);
  assert.equal(new Set(messages[1]).size, 1);
  assert.equal((await fs.readdir(path.join(root, 'profiles', 'users'))).length, 2);

  assert.equal((await request('/cashout')).status, 401);
  const receipt = { kind: 'deposit', accountId: 'acc_1', amount: '1234.56', date: '2026-11-24', reference: 'R-100' };
  for (const invalid of [{ amount: '1e3' }, { amount: '0' }, { amount: '1.001' }, { date: '2026-02-30' }, { kind: 'refund' }, { accountId: 'acc_5' }]) {
    assert.equal((await request('/cashout', alice, 'POST', { ...receipt, ...invalid })).status, 400);
  }
  const saves = await Promise.all([
    request('/cashout', alice, 'POST', receipt),
    request('/cashout', alice, 'POST', { ...receipt, reference: 'r-100' })
  ]);
  assert.deepEqual(saves.map(response => response.status).sort(), [201, 409]);
  assert.equal((await request('/cashout', alice, 'POST', { ...receipt, kind: 'winnings', amount: '89.10' })).status, 201);
  assert.equal((await request('/cashout', alice, 'POST', { ...receipt, kind: 'withdrawal', amount: '50' })).status, 201);
  assert.equal((await request('/cashout', bob, 'POST', { ...receipt, amount: '2' })).status, 201);
  for (let i = 0; i < 23; i++) {
    assert.equal((await request('/cashout', alice, 'POST', { ...receipt, kind: 'bet-cashout', amount: '1', reference: `C-${i}`, date: '2026-11-25' })).status, 201);
  }
  assert.equal((await request('/cashout?page=1&page=2', alice)).status, 400);
  const aliceCashout = await (await request('/cashout', alice)).json();
  assert.equal(aliceCashout.count, 26);
  assert.equal(aliceCashout.entries.length, 25);
  assert.equal(aliceCashout.entries[0].reference, 'C-22');
  assert.deepEqual(aliceCashout.summary, { deposit: 123456, winnings: 8910, withdrawal: 5000, 'bet-cashout': 2300 });
  const olderCashout = await (await request('/cashout?page=2', alice)).json();
  assert.equal(olderCashout.entries.length, 1);
  assert.equal(olderCashout.entries[0].amountKobo, 123456);
  const bobCashout = await (await request('/cashout', bob)).json();
  assert.equal(bobCashout.count, 1);
  assert.deepEqual(bobCashout.summary, { deposit: 200, winnings: 0, withdrawal: 0, 'bet-cashout': 0 });

  if (!privateFixturesAvailable) {
    assert.equal((await request('/admin/overview', alice)).status, 404);
    assert.equal((await (await request('/plans', bob)).json()).configured, false);
    return;
  }

  for (const resource of ['overview', 'users', 'firebase-users', 'workspaces', 'cashout']) {
    assert.equal((await request(`/admin/${resource}`)).status, 401);
    assert.equal((await request(`/admin/${resource}`, bob)).status, 403);
  }
  assert.equal((await request('/admin/cashout', alice, 'POST', receipt)).status, 404);
  const overviewResponse = await request('/admin/overview', alice);
  assert.equal(overviewResponse.headers.get('cache-control'), 'no-store');
  const { phoneMetrics, ...overview } = await overviewResponse.json();
  assert.deepEqual(phoneMetrics.providers.map(({ provider, ready, blocked }) => ({ provider, ready, blocked })), [{ provider: 'Betano', ready: 2, blocked: 0 }]);
  assert.deepEqual(overview, {
    users: 2, workspaces: 2, connectedPhones: 2, autoFillWorkspaces: 1,
    cashout: [
      { kind: 'winnings', amountKobo: '8910', count: 1 }, { kind: 'deposit', amountKobo: '123656', count: 2 },
      { kind: 'withdrawal', amountKobo: '5000', count: 1 }, { kind: 'bet-cashout', amountKobo: '2300', count: 23 }
    ]
  });
  const { entries: users } = await (await request('/admin/users', alice)).json();
  assert.deepEqual(users.map(user => user.email).sort(), ['alice@example.test', 'bob@example.test']);
  assert(users.every(user => Number.isInteger(user.firstSignIn) && user.firstSignIn === user.lastSignIn));
  const { entries: workspaces } = await (await request('/admin/workspaces', alice)).json();
  const aliceWorkspace = workspaces.find(row => row.user.uid === 'alice');
  assert.equal(aliceWorkspace.settings.width, 500);
  assert.equal(aliceWorkspace.staking.maxBet, 15000);
  assert.equal(aliceWorkspace.phones.find(phone => phone.id === 'acc_5').connected, true);
  assert.equal(Object.hasOwn(aliceWorkspace, 'profileKey'), false);
  const firstPage = await (await request('/admin/cashout', alice)).json();
  assert.equal(firstPage.entries.length, 25);
  assert.equal(firstPage.entries[0].reference, 'C-22');
  assert(firstPage.entries.some(entry => entry.email === 'bob@example.test' && entry.amountKobo === 200));
  const secondPage = await (await request(`/admin/cashout?before=${firstPage.next}`, alice)).json();
  assert.equal(secondPage.entries.length, 2);
  assert.equal(secondPage.next, null);
  assert.equal(secondPage.entries.at(-1).email, 'alice@example.test');
  assert.equal((await request('/admin/cashout-summary', alice)).status, 200);
  assert.equal((await request('/admin/cashout-user/alice', bob)).status, 403);
  assert.equal((await request('/admin/cashout-user/unknown', alice)).status, 404);
  assert.equal((await request('/admin/cashout-user/%2F', alice)).status, 400);
  const filtered = await (await request('/admin/cashout-user/bob', alice)).json();
  assert.equal(filtered.user.uid, 'bob');
  assert.equal(filtered.entries.length, 1);
  assert.deepEqual(filtered.totals.find(row => row.kind === 'deposit'), { kind: 'deposit', amountKobo: '200', count: 1 });
  const perUser = await (await request('/admin/cashout-users', alice)).json();
  assert.equal(perUser.entries.find(row => row.uid === 'alice').totals.find(row => row.kind === 'winnings').amountKobo, '8910');
  for (const query of ['before=0', 'before=9007199254740992', 'before=1&before=2', 'before=%7Bbad%7D']) {
    assert.equal((await request(`/admin/cashout?${query}`, alice)).status, 400);
  }
  const directory = await (await request('/admin/firebase-users', alice)).json();
  assert.deepEqual(directory, {
    entries: [{ uid: 'alice', name: '', email: 'alice@example.test', verified: true, disabled: false,
      createdAt: 'Wed, 25 Nov 2026 10:00:00 GMT', lastSignIn: null }], next: 'next-page'
  });
  const later = await (await request(`/admin/firebase-users?cursor=${directory.next}`, alice)).json();
  assert.equal(later.entries[0].verified, false);
  assert.equal(later.next, null);
  assert.equal((await request('/admin/firebase-users?cursor=x&cursor=y', alice)).status, 400);
  const unavailable = await request('/admin/firebase-users?cursor=unavailable', alice);
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch((await unavailable.json()).error, /fixture/);
  assert.equal((await (await request('/plans', bob)).json()).configured, false);
  assert.equal((await request('/admin/plans/codes', alice, 'POST', {})).status, 503);

});

test('the sportsbook picker switches one slot, keeps profiles separate and remembers the user choice', async t => {
  const { root, port, request, login, restart } = await stageBackend(t);
  const cookie = async uid => (await login(uid)).headers.get('set-cookie').split(';')[0];
  const [alice, bob] = await Promise.all([cookie('alice'), cookie('bob')]);
  const change = (user, provider) => request('/alternate-provider', user, 'PUT', { provider });
  const sportsbook = async user => (await (await request('/status', user)).json()).accounts.find(account => account.id === 'acc_5');
  const launch = user => request('/init-account/acc_5', user, 'POST', { headless: true });
  const readPhone = async (user, url) => until(async () => {
    const response = await request('/frame/acc_5', user);
    if (!response.ok) return null;
    const frame = JSON.parse(await response.text());
    return frame.url === url && frame;
  }, `Phone did not open ${url}`);

  assert.equal((await sportsbook(alice)).name, 'Betano');
  assert.equal((await change(null, 'bet365')).status, 401);
  for (const provider of [undefined, '__proto__', ['bet365'], 'https://example.test']) {
    const response = await change(alice, provider);
    assert.equal(response.status, 400, await response.text());
  }
  assert.equal((await launch(alice)).status, 200);
  const betano = await readPhone(alice, 'https://www.betano.ng');
  const conflict = await change(alice, 'bet365');
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /Close the Betano phone/);
  assert.equal((await sportsbook(alice)).connected, true);
  assert.equal((await request('/close-account/acc_5', alice, 'POST')).status, 200);
  assert.equal((await request('/frame/acc_5', alice)).status, 404);

  const { ui, openAdmin, errors, close } = await stageBrowser(root, port);
  try {
    await openAdmin('alice', alice, '/', '#home');
    const picker = '.sportsbook-picker select';
    await ui.waitForSelector(picker, { visible: true });
    assert.deepEqual(await ui.$eval(picker, select => [...select.options].map(option => option.text)), ['Betano', 'Bet365']);
    await ui.select(picker, 'bet365');
    await ui.waitForFunction(() => document.querySelector('.phones-viewport article')?.getAttribute('aria-label') === 'Bet365');
    await ui.click('.panel-nav a[href="#settings"]');
    await ui.select('.panel-options select', '2');
    await ui.click('.panel-nav a[href="#home"]');
    assert.deepEqual(await ui.$$eval('.phones-viewport article', tiles => tiles.filter((_, index) => index % 2 === 0).map(tile => tile.getAttribute('aria-label'))), Array(4).fill('Bet365'));
    await ui.click('.panel-nav a[href="#settings"]');
    assert.equal(await ui.$eval('.panel-options option[value="phone-betano"]', option => option.textContent), 'Phone and Bet365');
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
  assert.equal((await sportsbook(bob)).name, 'Betano');
  assert.equal((await launch(alice)).status, 200);
  const bet365 = await readPhone(alice, 'https://www.bet365.com/');
  assert.equal(path.basename(betano.profile), 'acc_5');
  assert.equal(path.basename(bet365.profile), 'acc_5_bet365');
  assert.equal(path.dirname(betano.profile), path.dirname(bet365.profile));
  if (privateFixturesAvailable) {
    const { entries } = await (await request('/admin/workspaces', alice)).json();
    assert.equal(entries.find(row => row.user.uid === 'alice').phones.find(phone => phone.id === 'acc_5').name, 'Bet365');
  }

  await restart();
  assert.equal((await sportsbook(await cookie('alice'))).name, 'Bet365');
  assert.equal((await sportsbook(await cookie('bob'))).name, 'Betano');
});

test('reports blocked phones accurately, shows latency bands, and cancels a stalled launch batch', async t => {
  const { port, sockets, request, login } = await stageBackend(t, 'phone-health-fixture', false, {
    navigation: { 'https://www.bet365.com/': { status: 403, delay: 1600 } },
    latencies: { acc_1: 79, acc_2: 80, acc_3: 160, acc_4: 300, acc_5: 650 }
  });
  const session = (await login('alice')).headers.get('set-cookie').split(';')[0];
  const post = (route, body) => request(route, session, 'POST', body);
  const read = async route => (await request(route, session)).json();
  const change = provider => request('/alternate-provider', session, 'PUT', { provider });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: origin, Cookie: session } });
  sockets.push(socket);
  await once(socket, 'open');

  assert.equal((await (await post('/init-all', { headless: true })).json()).success, true);
  const signals = (await read('/status')).accounts.map(({ status, net }) => [status, net.quality]);
  assert.deepEqual(signals, [
    ['ready', 'very-fast'], ['ready', 'fast'], ['ready', 'average'], ['ready', 'slow'], ['ready', 'very-bad']
  ]);
  assert.equal((await post('/close-all')).status, 200);
  assert.equal((await change('bet365')).status, 200);
  const blocked = await (await post('/init-account/acc_5', { headless: true })).json();
  assert.equal(blocked.success, false);
  assert.equal(blocked.result.status, 'blocked');
  assert.match(blocked.error, /HTTP 403/);
  assert.equal((await read('/status')).accounts.find(phone => phone.id === 'acc_5').status, 'blocked');
  assert.equal((await post('/close-account/acc_5')).status, 200);

  const batch = post('/init-all', { headless: true });
  await until(async () => {
    const { accounts } = await read('/status');
    return accounts.find(phone => phone.id === 'acc_1').status === 'ready' &&
      accounts.find(phone => phone.id === 'acc_5').status === 'starting';
  }, 'SportyBet waited on the stalled Bet365 launch');
  assert.equal((await post('/init-all')).status, 409);
  assert.equal((await post('/close-all')).status, 200);
  const cancelled = await (await batch).json();
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.success, false);
  assert((await read('/status')).accounts.every(phone => phone.status === 'offline'));
  if (privateFixturesAvailable) {
    const { phoneMetrics } = await read('/admin/overview');
    assert.equal(phoneMetrics.providers.find(row => row.provider === 'Bet365').blocked, 1);
    assert(Number.isFinite(phoneMetrics.firstReadyMs));
  }
});

test('automatically recovers a phone after an unexpected browser disconnect', async t => {
  const { request, login } = await stageBackend(t, 'phone-recovery-fixture', false, { disconnects: { acc_1: 1 } });
  const session = (await login('alice')).headers.get('set-cookie').split(';')[0];
  const readPhone = async () => (await (await request('/status', session)).json()).accounts.find(phone => phone.id === 'acc_1');
  assert.equal((await request('/init-account/acc_1', session, 'POST', { headless: true })).status, 200);
  const recovering = await until(async () => {
    const phone = await readPhone();
    return phone.issue?.includes('Recovering phone') && phone;
  }, 'unexpected disconnect did not start automatic recovery');
  assert.equal(recovering.status, 'starting');
  const recovered = await until(async () => {
    const phone = await readPhone();
    return phone.status === 'ready' && phone;
  }, 'phone did not recover after its browser disconnected');
  assert.equal(recovered.connected, true);
});

test('graceful shutdown closes active phone workers before the backend exits', async t => {
  const { request, login, shutdown } = await stageBackend(t, 'graceful-shutdown-fixture');
  const session = (await login('alice')).headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/init-account/acc_1', session, 'POST', { headless: true })).status, 200);
  await until(async () => (await request('/status', session)).ok, 'phone backend did not become ready');
  const startedAt = Date.now();
  await shutdown();
  assert(Date.now() - startedAt < 5000);
});

test('saves phone setups and keeps filtered exports, corrections, and settled losses attributable', async t => {
  const { root, port, request, login, restart } = await stageBackend(t);
  const cookie = async uid => (await login(uid)).headers.get('set-cookie').split(';')[0];
  let [alice, bob] = await Promise.all([cookie('alice'), cookie('bob')]);
  const call = (route, body, method = 'POST', user = alice) => request(route, user, method, body);
  const read = async (route, user = alice) => (await request(route, user)).json();
  const setup = {
    name: 'Two phone view', phoneSettings: { width: 420, height: 852, network: 'none', saveData: 'default' },
    columns: 2, zoom: 'fit', selectedAccounts: ['acc_1', 'acc_2']
  };
  assert.equal((await call('/phone-setups', { ...setup, selectedAccounts: ['acc_5'] })).status, 400);
  assert.equal((await call('/phone-name/acc_1', { name: 'Primary' }, 'PUT')).status, 200);
  const saved = await (await call('/phone-setups', setup)).json();
  const id = saved.setups[0].id;
  assert.equal((await call(`/phone-setups/${id}`, undefined, 'DELETE', bob)).status, 404);
  assert.deepEqual((await read('/phone-setups', bob)).setups, []);
  for (const url of ['http://youtube.com/watch?v=abcdef12345', 'https://127.0.0.1/live.mp4', 'https://[::ffff:127.0.0.1]/live.mp4', 'https://example.test/watch']) {
    assert.equal((await call('/stream-sources', { title: 'Unsafe', url })).status, 400);
  }
  const stream = await (await call('/stream-sources', { title: 'Match one', url: 'https://www.youtube.com/watch?v=abcdef12345' })).json();
  assert.equal(stream.sources[0].kind, 'website');
  assert.deepEqual((await read('/stream-sources', bob)).sources, []);
  assert.equal((await call(`/stream-sources/${stream.sources[0].id}`, undefined, 'DELETE', bob)).status, 404);
  const direct = await (await call('/stream-sources', { title: 'Direct feed', url: 'https://media.example.test/live/match.mp4?session=user-owned' })).json();
  assert.equal(direct.sources[0].kind, 'video');
  await restart();
  [alice, bob] = await Promise.all([cookie('alice'), cookie('bob')]);
  assert.deepEqual((await read('/phone-setups')).setups[0], { ...setup, id });
  assert.equal((await read('/status')).accounts[0].name, 'Primary');
  assert.equal((await read('/status', bob)).accounts[0].name, 'Account 1');
  assert.deepEqual((await read('/stream-sources')).sources.map(source => source.title), ['Direct feed', 'Match one']);

  const receipt = { kind: 'deposit', accountId: 'acc_1', amount: '100', date: '2026-11-24', reference: 'RECEIPT-1' };
  assert.equal((await call('/cashout', receipt)).status, 201);
  assert.equal((await call('/cashout', { ...receipt, accountId: 'acc_2', reference: 'RECEIPT-2' })).status, 201);
  assert.equal((await call('/cashout?from=wrong', undefined, 'GET')).status, 400);
  const report = '/cashout?accountId=acc_1&from=2026-11-24&to=2026-11-24';
  const { entries } = await read(report);
  assert.equal(entries.length, 1);
  const correction = { ...receipt, amount: '110.15', revision: entries[0].revision, reason: 'Corrected transfer amount' };
  const entryPath = `/cashout/${entries[0].id}`;
  assert.equal((await call(entryPath, correction, 'PATCH', bob)).status, 404);
  const updates = await Promise.all([call(entryPath, correction, 'PATCH'), call(entryPath, correction, 'PATCH')]);
  assert.deepEqual(updates.map(res => res.status).sort(), [200, 409]);
  const { entries: history } = await read(`${entryPath}/corrections`);
  assert.equal(history.length, 1);
  assert.equal(history[0].previous.amountKobo, 10000);
  assert.equal(history[0].corrected.amountKobo, 11015);
  assert.equal(history[0].actor, undefined);

  const bet = { stake: '20.00', payout: '0', date: '2026-11-24', reference: 'BET-1', accountId: 'acc_1' };
  assert.equal((await call('/cashout/settlements', bet)).status, 201);
  assert.equal((await call('/cashout/settlements', { ...bet, reference: 'BET-2', payout: '29.99' })).status, 201);
  assert.deepEqual((await read('/cashout/settlements')).pnl, { count: 2, stakes: 4000, payouts: 2999, net: -1001 });
  assert.equal((await read(report)).summary.deposit, 11015);
  const csv = await request('/cashout/export?accountId=acc_1', alice);
  assert.match(csv.headers.get('content-disposition'), /attachment.*cashout\.csv/);
  const lines = (await csv.text()).trim().split(/\r?\n/);
  assert.equal(lines.length, 4);
  assert(lines.some(line => line.includes('"BET-1","","20.00","0.00"')));
  assert(lines.some(line => line.includes('"RECEIPT-1","110.15"')));
  if (privateFixturesAvailable) {
    assert.equal((await read('/admin/cashout-users?accountId=acc_1')).entries.find(user => user.uid === 'alice').pnl.net, -1001);
    const adminCsv = await request('/admin/cashout-export?accountId=acc_1', alice);
    assert.equal(adminCsv.status, 200);
    assert.match(await adminCsv.text(), /"Firebase UID"/);
  }

  const { ui, openAdmin, errors, close } = await stageBrowser(root, port);
  try {
    await openAdmin('alice', alice, '/', '#settings');
    await ui.waitForSelector('.phone-setup-row');
    await ui.$eval('.phone-setup-row button', button => button.click());
    await ui.waitForFunction(() => document.querySelector('#phone-setups-title')?.parentElement.parentElement.textContent.includes('Two phone view applied.'));
    await ui.click('.panel-nav a[href="#cashout"]');
    await ui.waitForFunction(() => document.querySelector('.cashout-table')?.textContent.includes('RECEIPT-1'));
    await ui.$$eval('.cashout-report-controls button', buttons => buttons.find(button => button.textContent === 'Settled bets').click());
    await ui.waitForFunction(() => document.querySelector('.cashout-table')?.textContent.includes('BET-1'));
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

const emulator = /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '');

test('manual payment codes activate only the intended user and enforce plan access', { skip: !emulator || !privateFixturesAvailable }, async t => {
  const project = `demo-sporty-${randomBytes(5).toString('hex')}`;
  const { root, port, request, login } = await stageBackend(t, project, true);
  const { initializeApp, deleteApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  const fixtureApp = initializeApp({ projectId: project }, project);
  const db = getFirestore(fixtureApp);
  t.after(async () => { await db.terminate(); await deleteApp(fixtureApp); });
  const cookie = async uid => (await login(uid)).headers.get('set-cookie').split(';')[0];
  const [alice, bob] = await Promise.all([cookie('alice'), cookie('bob')]);
  const post = (path, user, body) => request(path, user, 'POST', body);
  const read = async (path, user) => (await request(path, user)).json();
  const launch = (id, user) => post(`/init-account/${id}`, user, { headless: true });
  const changeSportsbook = user => request('/alternate-provider', user, 'PUT', { provider: 'bet365' });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const adminCode = (body, user = alice) => post('/admin/plans/codes', user, body);

  assert.equal((await read('/plans', bob)).membership, null);
  assert.equal((await changeSportsbook(bob)).status, 403);
  assert.equal((await launch('acc_5', bob)).status, 403);
  assert.equal((await launch('acc_10', bob)).status, 403);
  const trial = await (await post('/plans/trial', bob)).json();
  assert.equal(trial.membership.planId, 'free');
  assert.equal(trial.membership.expiresAt - trial.membership.startsAt, 86_400_000);
  assert.equal((await launch('acc_10', bob)).status, 404);
  assert.equal((await changeSportsbook(bob)).status, 403);
  assert.equal((await launch('acc_5', bob)).status, 403);
  assert.equal((await request('/frame/acc_5', bob)).status, 403);
  assert.equal((await request('/stream-sources', bob)).status, 403);
  assert.equal((await post('/interact/acc_1', bob, { action: 'scroll', deltaY: 1, mirrored: true })).status, 403);

  const payment = { uid: 'bob', planId: 'individual', days: 3, reference: 'TRANSFER-1234' };
  assert.equal((await adminCode(payment, bob)).status, 403);
  for (const invalid of [{ uid: '/' }, { uid: ['bob'] }, { planId: 'free' }, { days: '3' }, { days: 366 }, { reference: '✓' }, { replace: 1 }]) {
    assert.equal((await adminCode({ ...payment, ...invalid })).status, 400);
  }
  assert.equal((await adminCode({ ...payment, uid: 'unknown' })).status, 404);

  const issued = await adminCode(payment);
  assert.equal(issued.status, 201);
  const first = await issued.json();
  assert.equal((await request('/admin/plans/payments', bob)).status, 403);
  assert.equal((await read('/admin/plans/customers?q=bob%40example.test', alice)).entries[0].uid, 'bob');
  assert.deepEqual((await read('/admin/plans/customers?q=%25', alice)).entries, []);
  const issuedHistory = await read('/admin/plans/payments?uid=bob', alice);
  assert.equal(issuedHistory.customer.membership.planId, 'free');
  assert.equal(issuedHistory.entries[0].status, 'issued');
  assert.equal(issuedHistory.entries[0].reference, 'TRANSFER-1234');
  assert.equal(issuedHistory.entries[0].token, undefined);
  assert.equal((await read('/plans', bob)).membership.planId, 'free');
  assert.equal((await adminCode({ ...payment, reference: 'transfer-1234' })).status, 409);
  const replacePath = `/admin/plans/payments/${issuedHistory.entries[0].id}/replace`;
  const replacement = await (await post(replacePath, alice)).json();
  assert.notEqual(replacement.token, first.token);
  assert.equal((await post('/plans/redeem', bob, { token: first.token })).status, 404);
  assert.equal((await post('/plans/redeem', alice, { token: replacement.token })).status, 404);
  const stored = (await db.collection('sportyManualPayments').doc(hash('transfer-1234')).get()).data();
  assert.equal(stored.amountKobo, 2_000_000);
  assert.equal(stored.currency, 'NGN');
  assert.doesNotMatch(JSON.stringify(stored), /SB-/);

  const claims = await Promise.all(Array.from({ length: 2 }, () => post('/plans/redeem', bob, { token: replacement.token })));
  assert.deepEqual(claims.map(claim => claim.status), [200, 200]);
  const [grant, repeated] = await Promise.all(claims.map(claim => claim.json()));
  assert.deepEqual(grant.membership, repeated.membership);
  assert.equal(grant.membership.planId, 'individual');
  assert.equal((await request('/stream-sources', bob)).status, 200);
  assert.equal((await read('/admin/plans/payments?uid=bob', alice)).entries[0].status, 'redeemed');
  const entitlements = await read('/admin/plans/entitlements?uid=bob', alice);
  assert(entitlements.entries.some(entry => entry.action === 'trial-started'));
  assert(entitlements.entries.some(entry => entry.action === 'code-replaced'));
  assert(entitlements.entries.some(entry => entry.action === 'plan-activated'));
  assert.doesNotMatch(JSON.stringify(entitlements), /SB-/);
  assert.equal((await post(replacePath, alice)).status, 409);
  assert.equal(grant.membership.expiresAt - grant.membership.startsAt, 3 * 86_400_000);
  assert.equal((await adminCode({ ...payment, replace: true })).status, 409);
  assert.equal((await changeSportsbook(bob)).status, 200);
  const batch = await post('/init-all', bob, { headless: true });
  assert.equal(batch.status, 200);
  assert.deepEqual((await batch.json()).results.map(result => [result.accId, result.status]),
    [['acc_5', 'success'], ['acc_1', 'success'], ['acc_2', 'success']]);
  assert.equal((await launch('acc_3', bob)).status, 403);

  const next = await (await adminCode({ ...payment, reference: 'TRANSFER-1235' })).json();
  const renewed = await (await post('/plans/redeem', bob, { token: next.token })).json();
  assert.equal(renewed.membership.expiresAt - grant.membership.expiresAt, 3 * 86_400_000);
  const reloaded = (await db.collection('sportyPlanMemberships').doc(hash('bob')).get()).data();
  assert.equal(reloaded.expiresAt, renewed.membership.expiresAt);
  assert.equal((await post('/plans/trial', bob)).status, 409);

  const expired = await (await adminCode({ ...payment, reference: 'TRANSFER-EXPIRED' })).json();
  const expiredDigest = hash(JSON.stringify(['bob', expired.token]));
  await db.collection('sportyPlanCodes').doc(expiredDigest).update({ expiresAt: Date.now() - 1 });
  assert.equal((await post('/plans/redeem', bob, { token: expired.token })).status, 404);
  const anonymousWrite = await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/${project}/databases/(default)/documents/sportyPlanMemberships/forged`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: { planId: { stringValue: 'pro' } } })
  });
  assert.equal(anonymousWrite.status, 403);

  const { ui, select, openAdmin, errors, close } = await stageBrowser(root, port);
  try {
    await openAdmin('alice', alice);
    await ui.waitForSelector('.admin-sidebar nav');
    await select('Plans');
    await ui.waitForSelector('.admin-plan-form input[name="uid"]:enabled');
    await ui.waitForSelector('#entitlement-history-title');
    await ui.type('.admin-plan-form input[name="uid"]', 'bob');
    await ui.select('.admin-plan-form select', 'pro');
    await ui.type('.admin-plan-form input[name="reference"]', 'TRANSFER-BROWSER');
    await ui.click('.admin-plan-form button[type="submit"]');
    await ui.waitForSelector('.admin-code input');
    const token = await ui.$eval('.admin-code input', input => input.value);
    await openAdmin('bob', bob, '/');
    await ui.waitForSelector('.plan-redemption input');
    assert.match(await ui.$eval('.panel-plan', element => element.textContent), /Individual/);
    await ui.type('.plan-redemption input', token);
    await ui.click('.plan-redemption button[type="submit"]');
    await ui.waitForFunction(() => document.querySelector('.panel-plan strong')?.textContent === 'Pro');
    await ui.reload();
    await ui.waitForFunction(() => document.querySelector('.panel-plan strong')?.textContent === 'Pro');
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
  assert.equal((await launch('acc_10', bob)).status, 404);
  const teamCode = await (await adminCode({ ...payment, planId: 'team', reference: 'TRANSFER-TEAM' })).json();
  const teamGrant = await (await post('/plans/redeem', bob, { token: teamCode.token })).json();
  assert.equal(teamGrant.membership.planId, 'team');
  const teamLaunch = await (await post('/init-all', bob, { headless: true })).json();
  assert.equal(teamLaunch.success, true);
  assert.equal(teamLaunch.results.length, 10);
  assert.equal((await read('/status', bob)).accounts.filter(phone => phone.status === 'ready').length, 10);
  for (let index = 0; index < 11; index++) {
    assert.equal((await post('/plans/redeem', alice, { token: `SB-${randomBytes(24).toString('base64url')}` })).status, 404);
  }
  assert.equal((await post('/plans/redeem', alice, { token: `SB-${randomBytes(24).toString('base64url')}` })).status, 429);

  const time = Date.now();
  await db.collection('sportyPlanMemberships').doc(hash('alice')).set({ uid: 'alice', planId: 'pro', startsAt: time, expiresAt: time + 2000, revision: 1 });
  assert.equal((await launch('acc_5', alice)).status, 200);
  await until(async () => (await request('/frame/acc_5', alice)).status === 200, 'active membership could not receive a frame');
  await until(async () => !(await read('/status', alice)).accounts.find(account => account.id === 'acc_5').connected, 'expired membership kept a phone open');
  assert.equal((await request('/frame/acc_5', alice)).status, 403);
});
