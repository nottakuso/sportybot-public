const express = require('express');
const { createHash } = require('node:crypto');
const cors = require('cors');
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocketServer, WebSocket } = require('ws');
const { createLiveStaking, pressSportyBetBetslipKey } = require('./betting');
const { createDashboardAuth } = require('./auth');
const { createCashout } = require('./cashout');
const { createControlPlaneClient } = require('./control-plane-client');
const { createDesktopCapability } = require('./desktop-capability');
const { createPlanRoutes } = require('./plans/router');
const { activePlan } = require('./plans/catalog');
const { createPhonePreferences } = require('./phone-preferences');
const { createStreamPreferences } = require('./stream-preferences');

const envFile = ['.env', '.env.local'].map(file => path.join(__dirname, file)).find(file => fs.existsSync(file));
if (envFile) process.loadEnvFile(envFile);
const desktopCapability = createDesktopCapability();
const PROFILES_DIR = process.env.SPORTY_DATA_DIR ? path.resolve(process.env.SPORTY_DATA_DIR) : path.resolve(__dirname, 'profiles');
fs.mkdirSync(PROFILES_DIR, { recursive: true });
const databasePath = path.join(PROFILES_DIR, 'cashout.sqlite');
fs.closeSync(fs.openSync(databasePath, 'a', 0o600));
const database = new DatabaseSync(databasePath, { timeout: 2000 });
const profileKeyFor = uid => createHash('sha256').update(JSON.stringify([process.env.FIREBASE_PROJECT_ID, uid])).digest('hex');

const DEFAULT_PHONE_SETTINGS = { width: 393, height: 852, network: 'none', saveData: 'default' };
const NETWORK_PROFILES = {
  none: null,
  fast4g: puppeteer.PredefinedNetworkConditions['Fast 4G'],
  slow4g: puppeteer.PredefinedNetworkConditions['Slow 4G'],
  slow3g: puppeteer.PredefinedNetworkConditions['Slow 3G'],
  offline: { offline: true, upload: -1, download: -1, latency: 0 }
};
// Rendering above the screencast resolution adds work without improving the stream.
const DEVICE_SCALE_FACTOR = 1;
// Skip stream frames for a viewer whose socket buffer is backed up (prevents growing visual delay)
const MAX_STREAM_BUFFER = 512 * 1024;

const SPORTYBET = {
  name: 'SportyBet',
  home: 'https://www.sportybet.com/ng/m/',
  login: 'https://www.sportybet.com/ng/m/#login'
};
const BASE_SPORTY_ACCOUNTS = [
  { id: 'acc_1', name: 'Account 1', site: SPORTYBET, posX: 20, posY: 40 },
  { id: 'acc_2', name: 'Account 2', site: SPORTYBET, posX: 480, posY: 40 },
  { id: 'acc_3', name: 'Account 3', site: SPORTYBET, posX: 20, posY: 490 },
  { id: 'acc_4', name: 'Account 4', site: SPORTYBET, posX: 480, posY: 490 }
];
const TEAM_SPORTY_ACCOUNTS = [6, 7, 8, 9, 10].map(number => ({
  id: `acc_${number}`, name: `Account ${number - 1}`, site: SPORTYBET,
  posX: (number % 3) * 460, posY: number % 2 ? 40 : 490, teamOnly: true
}));
const SPORTY_ACCOUNTS = [...BASE_SPORTY_ACCOUNTS, ...TEAM_SPORTY_ACCOUNTS];
const ALTERNATE_PHONE_ID = 'acc_5';
const ALTERNATE_ACCOUNTS = new Map([
  ['betano', { name: 'Betano', home: 'https://www.betano.ng', profile: ALTERNATE_PHONE_ID }],
  ['bet365', { name: 'Bet365', home: 'https://www.bet365.com/', profile: 'acc_5_bet365' }]
].map(([provider, site]) => [provider, {
  id: ALTERNATE_PHONE_ID, provider, name: site.name, site, profile: site.profile, posX: 940, posY: 40
}]));
const alternateProviders = [...ALTERNATE_ACCOUNTS.values()].map(({ provider, name }) => ({ id: provider, name }));
const accountsFor = workspace => [
  ...BASE_SPORTY_ACCOUNTS, workspace.alternateAccount,
  ...(workspacePlan(workspace)?.id === 'team' ? TEAM_SPORTY_ACCOUNTS : [])
];

database.exec(`CREATE TABLE IF NOT EXISTS workspace_preferences (
  owner TEXT PRIMARY KEY,
  alternate_provider TEXT NOT NULL
)`);
const readAlternateProvider = database.prepare('SELECT alternate_provider FROM workspace_preferences WHERE owner = ?');
const saveAlternateProvider = database.prepare(`INSERT INTO workspace_preferences (owner, alternate_provider)
  VALUES (?, ?) ON CONFLICT(owner) DO UPDATE SET alternate_provider = excluded.alternate_provider`);
const cashout = createCashout(database, SPORTY_ACCOUNTS.map(account => account.id));
const phonePreferences = createPhonePreferences(database, new Set([...SPORTY_ACCOUNTS.map(account => account.id), ALTERNATE_PHONE_ID]), NETWORK_PROFILES);
const streamPreferences = createStreamPreferences(database);
const privateAdminAvailable = fs.existsSync(path.join(__dirname, 'admin', 'store.js')) && fs.existsSync(path.join(__dirname, 'admin', 'router.js'));
const adminStore = privateAdminAvailable
  ? require('./admin/store').createAdminStore(database, profileKeyFor, cashout)
  : { recordSignIn() {}, findUser: () => null, searchUsers: () => [] };
const controlPlane = createControlPlaneClient(process.env.CONTROL_PLANE_URL, process.env.SPORTY_APP_VERSION);
const dashboardAuth = createDashboardAuth({
  verifyToken: controlPlane?.verifyToken,
  trustVerifiedIdentity: Boolean(controlPlane),
  recordSignIn: adminStore.recordSignIn,
  authorizeSocket: desktopCapability.authorizeSocket
});
let planStore = controlPlane;
if (!planStore && process.env.FIRESTORE_PLANS_ENABLED === 'true') {
  if (!fs.existsSync(path.join(__dirname, 'plans', 'store.js'))) throw new Error('The private plan store is unavailable.');
  const { getApp } = require('firebase-admin/app');
  const { getFirestore } = require('firebase-admin/firestore');
  planStore = require('./plans/store').createPlanStore(getFirestore(getApp('sporty-dashboard')));
}
const planRoutes = createPlanRoutes(planStore, adminStore, applyMembership);
const app = express();
app.use(cors({ origin: (origin, callback) => callback(null, !origin || dashboardAuth.isAllowedOrigin(origin)), credentials: true }));
app.use('/api', desktopCapability.middleware);
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
dashboardAuth.mount(app);
app.use('/api', dashboardAuth.requireSession);

const WORKSPACE_LIMIT = 64;
const PHONE_LIMIT = 15;
const workspaces = new Map();

function workspaceFor(uid) {
  if (workspaces.has(uid)) return workspaces.get(uid);
  if (workspaces.size >= WORKSPACE_LIMIT) {
    const idle = [...workspaces].find(([, workspace]) => !workspace.activeSessions.size && !workspace.launchingSessions.size && !workspace.clients.size && !workspace.requests && !workspace.launchBatch && !workspace.closingAll);
    if (!idle) return null;
    clearTimeout(idle[1].membershipTimer);
    for (const timer of idle[1].recoveryTimers.values()) clearTimeout(timer);
    workspaces.delete(idle[0]);
  }
  const profileKey = profileKeyFor(uid);
  const savedProvider = readAlternateProvider.get(profileKey)?.alternate_provider;
  const workspace = {
    activeSessions: new Map(), launchingSessions: new Map(), closingPhones: new Map(), phoneFailures: new Map(),
    clients: new Set(), requests: 0, launchBatch: null, closingAll: null,
    recoveryAttempts: new Map(), recoveryTimers: new Map(), preferredHeadless: new Map(),
    alternateAccount: ALTERNATE_ACCOUNTS.get(savedProvider) ?? ALTERNATE_ACCOUNTS.get('betano'),
    phoneNames: phonePreferences.readNames(profileKey),
    phoneSettings: DEFAULT_PHONE_SETTINGS, settingsQueue: Promise.resolve(), profileKey, profileDir: path.join(PROFILES_DIR, 'users', profileKey)
  };
  workspace.liveStaking = createLiveStaking(workspace.activeSessions, SPORTY_ACCOUNTS, state => broadcastJSON(workspace, { type: 'staking', state }));
  workspaces.set(uid, workspace);
  return workspace;
}

if (privateAdminAvailable) app.use('/api/admin/plans', dashboardAuth.requireAdmin, planRoutes.admin);
app.use('/api/plans', planRoutes.user);
if (privateAdminAvailable) {
  const { createAdminRouter } = require('./admin/router');
  app.use('/api/admin', dashboardAuth.requireAdmin, createAdminRouter({
    store: adminStore, listFirebaseUsers: dashboardAuth.listFirebaseUsers, readWorkspaces: readAdminWorkspaces, readPhoneMetrics,
    cashout, profileKeyFor
  }));
}
app.use(express.json());

app.use('/api', (req, res, next) => {
  const workspace = workspaceFor(req.dashboardSession.uid);
  if (!workspace) return res.status(503).json({ success: false, error: 'The dashboard is busy. Try again in a moment.' });
  workspace.requests++;
  res.once('close', () => { workspace.requests--; });
  req.phoneWorkspace = workspace;
  next();
});

app.use('/api/cashout', cashout.router);
app.use('/api/phone-setups', phonePreferences.router);
app.use('/api/stream-sources', requireStreamAccess, streamPreferences.router);

const legacyAccess = { screens: BASE_SPORTY_ACCOUNTS.length + 1, betano: true, mirror: true, stream: true };
const workspacePlan = workspace => planStore ? activePlan(workspace.membership) : legacyAccess;
const accountAllowed = (plan, account) => Boolean(plan && account &&
  (!account.teamOnly || plan.id === 'team') && (plan.betano || account.site === SPORTYBET));

function applyMembership(uid, membership, force = false) {
  const workspace = workspaces.get(uid);
  if (!workspace || workspace.membership?.revision > (membership?.revision ?? 0) || (!force && workspace.membership === membership)) return;
  clearTimeout(workspace.membershipTimer);
  workspace.membership = membership;
  const plan = workspacePlan(workspace);
  if (plan && membership) {
    const wait = Math.min(2_147_483_647, membership.expiresAt - Date.now());
    workspace.membershipTimer = setTimeout(() => applyMembership(uid, membership, true), Math.max(1, wait));
    workspace.membershipTimer.unref();
  }
  const { activeSessions, liveStaking } = workspace;
  const keep = accountsFor(workspace).filter(account => activeSessions.has(account.id) && accountAllowed(plan, account)).slice(0, plan?.screens ?? 0);
  if (!plan && liveStaking.snapshot().enabled) {
    liveStaking.configure({ enabled: false, targetAccounts: liveStaking.snapshot().targetAccounts });
  }
  for (const [id, session] of activeSessions) {
    if (keep.some(account => account.id === id)) continue;
    if (session.site === SPORTYBET) liveStaking.detach(id, session);
    activeSessions.delete(id);
    for (const response of session.listeners) response.end();
    void closeBrowser(session.browser).catch(error => console.warn('Phone access close failed:', error.code));
    notifyPhones(workspace);
  }
}

async function requirePhoneAccess(req, res, next) {
  if (planStore) {
    const { uid } = req.dashboardSession;
    try {
      applyMembership(uid, await planStore.getMembership(uid));
    } catch (error) {
      console.warn('Phone plan check failed:', error.code);
      return res.status(503).json({ error: 'Phone access could not be checked. Try again.' });
    }
  }
  const plan = workspacePlan(req.phoneWorkspace);
  if (!plan) return res.status(403).json({ error: 'Activate a plan in Pricing to use the phones.' });
  const { id } = req.params;
  const account = id && accountsFor(req.phoneWorkspace).find(item => item.id === id);
  if (account && !accountAllowed(plan, account)) {
    return res.status(403).json({ error: 'This phone is unavailable on your current plan.' });
  }
  if (req.body?.mirrored === true && !plan.mirror) return res.status(403).json({ error: 'Mirror mode is unavailable on your current plan.' });
  next();
}

async function requireStreamAccess(req, res, next) {
  if (planStore) {
    const { uid } = req.dashboardSession;
    try {
      applyMembership(uid, await planStore.getMembership(uid));
    } catch (error) {
      console.warn('Stream plan check failed:', error.code);
      return res.status(503).json({ error: 'Stream access could not be checked. Try again.' });
    }
  }
  if (!workspacePlan(req.phoneWorkspace)?.stream) return res.status(403).json({ error: 'Streaming is available on paid plans.' });
  next();
}

function phoneViewport({ width, height }) {
  return { width, height, isMobile: true, hasTouch: true, isLandscape: width > height, deviceScaleFactor: DEVICE_SCALE_FACTOR };
}

function queueSettings(workspace, operation) {
  const result = workspace.settingsQueue.then(operation);
  workspace.settingsQueue = result.catch(() => {});
  return result;
}

function queuePhoneAction(session, action) {
  const result = session.actionQueue.then(action);
  session.actionQueue = result.catch(() => {});
  return result;
}

async function applyPhoneSettings(session, next, previous) {
  if (next.width !== previous?.width || next.height !== previous?.height) {
    await session.page.setViewport(phoneViewport(next));
  }
  if (next.network !== previous?.network) {
    await session.page.emulateNetworkConditions(NETWORK_PROFILES[next.network]);
  }
  if (next.saveData !== previous?.saveData) {
    if (session.cdp) {
      const override = next.saveData === 'default' ? {} : { dataSaverEnabled: next.saveData === 'on' };
      await session.cdp.send('Emulation.setDataSaverOverride', override);
    } else if (next.saveData !== 'default') {
      throw new Error('Save-Data requires a DevTools session.');
    }
    await session.page.setExtraHTTPHeaders(next.saveData === 'on' ? { 'save-data': 'on' } : {});
  }
}

async function updatePhoneSettings(workspace, next) {
  const previous = workspace.phoneSettings;
  const sessions = [...workspace.activeSessions.values()];
  const update = (settings, from) => Promise.allSettled(sessions.map(session =>
    queuePhoneAction(session, async () => {
      if (session.browser.connected && !session.page.isClosed()) await applyPhoneSettings(session, settings, from);
    })
  ));
  const results = await update(next, previous);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) {
    const rollback = await update(previous, next);
    for (const result of rollback) {
      if (result.status === 'rejected') console.warn('Could not restore phone settings:', result.reason.message);
    }
    throw failure.reason;
  }
  workspace.phoneSettings = next;
  if (next.network !== previous.network) {
    for (const { stats } of sessions) {
      stats.samples = [];
      stats.pingMs = null;
      stats.online = next.network !== 'offline';
      stats.nextProbeAt = 0;
    }
  }
  return next;
}

// Remove Chrome profile lock files left behind by a previous or crashed Chrome instance.
// When our server launches an account profile, any lock file present is stale and must be removed
// so Chrome starts cleanly without hanging on a dead socket.
function clearStaleProfileLock(profileDir) {
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      const p = path.join(profileDir, f);
      try {
        fs.unlinkSync(p);
      } catch (_) {
        if (fs.existsSync(p) || fs.lstatSync(p).isSymbolicLink()) {
          fs.rmSync(p, { force: true });
        }
      }
    } catch (_) {}
  }
}

function newStats() {
  return {
    bytesTick: 0,      // bytes received since last 1s tick
    framesTick: 0,     // screencast frames since last tick
    downKbps: 0,       // smoothed download throughput
    fps: 0,
    pingMs: null,
    online: true,
    totalBytes: 0,
    pingPending: false,
    nextProbeAt: 0,
    samples: []
  };
}

const pendingBrowserCloses = new WeakMap();
const expectedBrowserCloses = new WeakSet();
const notifyPhones = workspace => broadcastJSON(workspace, { type: 'phone-status' });

function closeBrowser(browser) {
  if (!browser?.connected) return Promise.resolve();
  if (!pendingBrowserCloses.has(browser)) {
    expectedBrowserCloses.add(browser);
    const closing = browser.close().finally(() => pendingBrowserCloses.delete(browser));
    pendingBrowserCloses.set(browser, closing);
  }
  return pendingBrowserCloses.get(browser);
}

function closePhone(workspace, id) {
  if (workspace.closingPhones.has(id)) return workspace.closingPhones.get(id);
  clearTimeout(workspace.recoveryTimers.get(id));
  workspace.recoveryTimers.delete(id);
  workspace.recoveryAttempts.delete(id);
  const job = workspace.launchingSessions.get(id);
  workspace.launchBatch?.queued.delete(id);
  job?.controller.abort();
  const closing = Promise.resolve().then(async () => {
    await closeBrowser(workspace.activeSessions.get(id)?.browser ?? job?.browser);
    await job?.promise;
    await closeBrowser(job?.browser);
    workspace.phoneFailures.delete(id);
  }).finally(() => {
    workspace.closingPhones.delete(id);
    notifyPhones(workspace);
  });
  workspace.closingPhones.set(id, closing);
  notifyPhones(workspace);
  return closing;
}

function launchAccountBrowser(workspace, acc, headless = false, retryExisting = false) {
  const { activeSessions, launchingSessions } = workspace;
  const plan = workspacePlan(workspace);
  if (!accountAllowed(plan, acc)) throw new Error('This phone is unavailable on your current plan.');
  if (workspace.closingAll || workspace.closingPhones.has(acc.id)) throw new Error('Wait for the phone to finish closing.');
  clearTimeout(workspace.recoveryTimers.get(acc.id));
  workspace.recoveryTimers.delete(acc.id);
  workspace.preferredHeadless.set(acc.id, headless);
  if (launchingSessions.has(acc.id)) return launchingSessions.get(acc.id).promise;
  const occupied = new Set([...activeSessions.keys(), ...launchingSessions.keys()]);
  if (!occupied.has(acc.id) && occupied.size >= plan.screens) throw new Error('Your plan’s phone screen limit has been reached.');
  const phoneCount = [...workspaces.values()].reduce((count, entry) =>
    count + new Set([...entry.activeSessions.keys(), ...entry.launchingSessions.keys()]).size, 0);
  if (!activeSessions.has(acc.id) && phoneCount >= PHONE_LIMIT) throw new Error('All phone slots are in use. Close a phone and try again.');
  const job = { controller: new AbortController(), browser: null };
  workspace.phoneFailures.delete(acc.id);
  job.promise = doLaunchAccountBrowser(workspace, acc, headless, job, retryExisting).catch(async error => {
    try {
      await closeBrowser(job.browser);
    } catch (failure) {
      console.warn(`[${acc.id}] Browser cleanup failed:`, failure.name);
    }
    if (job.controller.signal.aborted) return { accId: acc.id, status: 'cancelled' };
    console.warn(`[${acc.id}] Phone startup failed:`, error.name);
    const failure = { accId: acc.id, status: 'error', error: 'The browser could not start. Try again.' };
    workspace.phoneFailures.set(acc.id, failure);
    return failure;
  }).then(result => {
    recordPhoneLaunch(acc.site.name, result);
    return result;
  }).finally(() => {
    launchingSessions.delete(acc.id);
    notifyPhones(workspace);
  });
  launchingSessions.set(acc.id, job);
  notifyPhones(workspace);
  return job.promise;
}

function schedulePhoneRecovery(workspace, acc) {
  if (workspace.closingAll || workspace.closingPhones.has(acc.id) || workspace.recoveryTimers.has(acc.id) || !accountAllowed(workspacePlan(workspace), acc)) return;
  const now = Date.now();
  const recent = (workspace.recoveryAttempts.get(acc.id) ?? []).filter(at => now - at < 5 * 60_000);
  if (recent.length >= 3) {
    workspace.phoneFailures.set(acc.id, { status: 'error', error: 'Automatic recovery paused after three attempts. Retry when ready.' });
    notifyPhones(workspace);
    return;
  }
  recent.push(now);
  workspace.recoveryAttempts.set(acc.id, recent);
  workspace.phoneFailures.set(acc.id, { status: 'starting', error: `Recovering phone (attempt ${recent.length} of 3)…` });
  const timer = setTimeout(async () => {
    workspace.recoveryTimers.delete(acc.id);
    const result = await launchAccountBrowser(workspace, acc, workspace.preferredHeadless.get(acc.id) ?? true);
    if (result.status === 'success') workspace.recoveryAttempts.delete(acc.id);
  }, Math.min(8000, 1000 * 2 ** (recent.length - 1)));
  timer.unref();
  workspace.recoveryTimers.set(acc.id, timer);
  notifyPhones(workspace);
}

async function openPhonePage(workspace, session, navigate) {
  session.navigation = { status: 'starting' };
  notifyPhones(workspace);
  const startedAt = performance.now();
  let navigation;
  try {
    const response = await navigate();
    const code = response?.status();
    if ([401, 403, 451].includes(code)) {
      navigation = { status: 'blocked', error: `${session.site.name} denied access (HTTP ${code}).` };
    } else if (code >= 400) {
      navigation = { status: 'error', error: `${session.site.name} returned HTTP ${code}.` };
    } else {
      navigation = { status: 'ready', readyMs: Math.round(performance.now() - startedAt) };
    }
  } catch (error) {
    navigation = error.name === 'TimeoutError'
      ? { status: 'timeout', error: `${session.site.name} took too long to load.` }
      : { status: 'error', error: `Could not open ${session.site.name}. Try again.` };
  }
  session.navigation = navigation;
  notifyPhones(workspace);
  if (navigation.status === 'ready' && workspace.clients.size) void measurePing(session);
  return navigation;
}

async function doLaunchAccountBrowser(workspace, acc, headless, job, retryExisting) {
  const { activeSessions, liveStaking } = workspace;
  const { signal } = job.controller;
  const startedAt = performance.now();
  const profileDir = path.join(workspace.profileDir, acc.profile ?? acc.id);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  if (activeSessions.has(acc.id)) {
    const existing = activeSessions.get(acc.id);
    if (existing.browser && existing.browser.connected && existing.page && !existing.page.isClosed()) {
      if (existing.navigation.status === 'ready') return { accId: acc.id, status: 'already_running' };
      if (!retryExisting) return { accId: acc.id, ...existing.navigation };
      job.browser = existing.browser;
      const result = await queuePhoneAction(existing, () => {
        signal.throwIfAborted();
        return openPhonePage(workspace, existing, () => existing.page.goto(acc.site.home, { waitUntil: 'domcontentloaded', timeout: 20000 }));
      });
      signal.throwIfAborted();
      return { accId: acc.id, ...result, status: result.status === 'ready' ? 'success' : result.status };
    }
    await closeBrowser(existing.browser);
    activeSessions.delete(acc.id);
  }

  signal.throwIfAborted();
  clearStaleProfileLock(profileDir);

  const startingSettings = workspace.phoneSettings;
  const browser = job.browser = await puppeteer.launch({
    headless: headless ? 'new' : false,
    protocolTimeout: 90000,
    defaultViewport: phoneViewport(startingSettings),
    userDataDir: profileDir,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      // Covered windows still need to render for their dashboard streams.
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
      // Skip the "Chrome didn't shut down correctly / Restore pages?" bubble after crashes
      '--hide-crash-restore-bubble',
      '--no-first-run',
      '--no-default-browser-check',
      `--window-position=${acc.posX},${acc.posY}`,
      `--window-size=${startingSettings.width + 20},${startingSettings.height + 40}`
    ]
  });
  signal.throwIfAborted();

  browser.on('disconnected', () => {
    console.log(`[${acc.id}] Browser disconnected.`);
    const expected = expectedBrowserCloses.delete(browser);
    if (activeSessions.get(acc.id)?.browser === browser) {
      const session = activeSessions.get(acc.id);
      if (acc.site === SPORTYBET) liveStaking.detach(acc.id, session);
      activeSessions.delete(acc.id);
      for (const response of session.listeners) response.end();
      notifyPhones(workspace);
      if (!expected) schedulePhoneRecovery(workspace, acc);
    }
  });

  const pages = await browser.pages();
  const page = pages.length > 0 ? pages[0] : await browser.newPage();

  if (acc.site === SPORTYBET) {
    await page.setUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
    );
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
  }

  // Start CDP screencast + network monitoring BEFORE navigating, so the phone shows
  // up in the dashboard right away and we capture the initial page-load traffic.
  let cdp = null;
  const sessionObj = {
    browser,
    page,
    site: acc.site,
    cdp: null,
    latestFrame: null,
    listeners: new Set(),
    stats: newStats(),
    navigation: { status: 'starting' },
    // Serializes interactions so rapid taps/keys run in order instead of racing each other
    actionQueue: Promise.resolve()
  };

  try {
    cdp = await page.target().createCDPSession();
    sessionObj.cdp = cdp;

    // Network throughput tracking (HTTP responses + WebSocket live-odds frames)
    await cdp.send('Network.enable');
    cdp.on('Network.dataReceived', (e) => {
      const n = e.encodedDataLength || e.dataLength || 0;
      sessionObj.stats.bytesTick += n;
      sessionObj.stats.totalBytes += n;
    });
    cdp.on('Network.webSocketFrameReceived', (e) => {
      const n = e.response?.payloadData?.length || 0;
      sessionObj.stats.bytesTick += n;
      sessionObj.stats.totalBytes += n;
    });

    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 60,
      everyNthFrame: 1
    });

    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      // Ack immediately (non-blocking) so Chrome keeps producing frames without waiting on us
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      if (activeSessions.get(acc.id) !== sessionObj || !accountAllowed(workspacePlan(workspace), acc)) return;

      const buffer = Buffer.from(data, 'base64');
      sessionObj.latestFrame = buffer;
      sessionObj.stats.framesTick++;

      broadcastFrame(workspace, acc.id, buffer);

      for (const res of sessionObj.listeners) {
        // Viewer is behind: drop this frame rather than queueing stale images
        if (res.writableLength > MAX_STREAM_BUFFER) continue;
        try {
          res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buffer.length}\r\n\r\n`);
          res.write(buffer);
          res.write('\r\n');
        } catch (_) {
          sessionObj.listeners.delete(res);
        }
      }
    });
  } catch (cdpErr) {
    console.warn(`[${acc.id}] CDP screencast setup warning:`, cdpErr.message);
  }

  await queueSettings(workspace, async () => {
    const current = page.viewport();
    await applyPhoneSettings(sessionObj, workspace.phoneSettings, { ...DEFAULT_PHONE_SETTINGS, width: current?.width, height: current?.height });
    signal.throwIfAborted();
    if (!browser.connected || page.isClosed()) throw new Error('Phone closed while starting.');
    const plan = workspacePlan(workspace);
    if (!accountAllowed(plan, acc) || activeSessions.size >= plan.screens) throw new Error('Phone access changed while starting.');
    activeSessions.set(acc.id, sessionObj);
    if (acc.site === SPORTYBET) await liveStaking.attach(acc.id, sessionObj);
  });
  signal.throwIfAborted();
  const result = await openPhonePage(workspace, sessionObj, () => page.goto(acc.site.home, { waitUntil: 'domcontentloaded', timeout: 20000 }));
  signal.throwIfAborted();
  return { accId: acc.id, ...result, ...(result.status === 'ready' && { status: 'success', readyMs: Math.round(performance.now() - startedAt) }) };
}

// ---- Per-phone network stats ----
const phoneLaunches = new Map();
let firstReadyTotal = 0;
let firstReadyCount = 0;
let previousCpu = process.cpuUsage();
let previousCpuAt = performance.now();
let backendCpuPercent = 0;

function recordPhoneLaunch(provider, result) {
  if (['already_running', 'cancelled'].includes(result.status)) return;
  const counts = phoneLaunches.get(provider) ?? { ready: 0, blocked: 0, failed: 0, readyMs: 0 };
  if (result.status === 'success') {
    counts.ready++;
    counts.readyMs += result.readyMs;
  } else if (result.status === 'blocked') {
    counts.blocked++;
  } else {
    counts.failed++;
  }
  phoneLaunches.set(provider, counts);
}

function readPhoneMetrics() {
  return {
    backendCpuPercent,
    firstReadyMs: firstReadyCount ? Math.round(firstReadyTotal / firstReadyCount) : null,
    providers: [...phoneLaunches].map(([provider, counts]) => ({
      provider, ready: counts.ready, blocked: counts.blocked, failed: counts.failed,
      averageReadyMs: counts.ready ? Math.round(counts.readyMs / counts.ready) : null
    }))
  };
}

async function measurePing(session) {
  const { page, site, stats } = session;
  if (stats.pingPending || stats.nextProbeAt > Date.now() || session.navigation.status !== 'ready' || page.isClosed()) return;
  stats.pingPending = true;
  stats.nextProbeAt = Date.now() + 15000;
  try {
    const ms = await page.evaluate(async url => {
      const started = performance.now();
      try {
        await fetch(url, { method: 'HEAD', mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(5000) });
        return Math.round(performance.now() - started);
      } catch {
        return -1;
      }
    }, site.home);
    stats.samples = ms >= 0 ? [...stats.samples.slice(-2), ms] : [];
    const samples = [...stats.samples].sort((a, b) => a - b);
    stats.pingMs = samples[Math.floor(samples.length / 2)] ?? null;
    stats.online = ms >= 0;
  } catch {
    stats.pingMs = null;
    stats.samples = [];
  } finally {
    stats.pingPending = false;
  }
}

function connectionQuality(stats) {
  if (!stats.online) return 'very-bad';
  if (stats.pingMs === null) return 'measuring';
  if (stats.pingMs < 80) return 'very-fast';
  if (stats.pingMs < 160) return 'fast';
  if (stats.pingMs < 300) return 'average';
  if (stats.pingMs < 650) return 'slow';
  return 'very-bad';
}

function publicStats(session) {
  const s = session?.stats;
  if (!s) return null;
  return {
    downKbps: Math.round(s.downKbps),
    fps: s.fps,
    pingMs: s.pingMs,
    quality: session.navigation.status === 'ready' ? connectionQuality(s) : null,
    online: s.online,
    totalMB: +(s.totalBytes / (1024 * 1024)).toFixed(1)
  };
}

setInterval(() => {
  const cpu = process.cpuUsage();
  const now = performance.now();
  backendCpuPercent = Math.round((cpu.user + cpu.system - previousCpu.user - previousCpu.system) / (now - previousCpuAt)) / 10;
  previousCpu = cpu;
  previousCpuAt = now;
  for (const workspace of workspaces.values()) {
    if (!workspace.activeSessions.size) continue;
    const payload = {};
    for (const [id, session] of workspace.activeSessions) {
      const s = session.stats;
      if (!s) continue;
      const instantKbps = (s.bytesTick * 8) / 1000;
      s.downKbps = s.downKbps * 0.5 + instantKbps * 0.5;
      s.fps = s.framesTick;
      s.bytesTick = 0;
      s.framesTick = 0;
      if ([...workspace.clients].some(client => client.viewingPhones) || session.listeners.size) void measurePing(session);
      payload[id] = publicStats(session);
    }
    const statsMessage = JSON.stringify({ type: 'stats', stats: payload });
    for (const client of workspace.clients) {
      if (client.viewingPhones && client.readyState === WebSocket.OPEN && client.bufferedAmount <= MAX_STREAM_BUFFER) {
        client.send(statsMessage);
      }
    }
  }
}, 1000);

function readAccountStatuses(workspace) {
  const { activeSessions, launchingSessions } = workspace;
  return accountsFor(workspace).map(acc => {
    const session = activeSessions.get(acc.id);
    const isAlive = session && session.browser && session.browser.connected && session.page && !session.page.isClosed();
    const navigation = isAlive ? session.navigation : workspace.phoneFailures.get(acc.id);
    const queued = workspace.launchBatch?.queued.has(acc.id);
    const launching = launchingSessions.has(acc.id);
    const status = workspace.closingPhones.has(acc.id) ? 'closing' :
      launching ? 'starting' : queued && !isAlive ? 'queued' : navigation?.status ?? 'offline';
    const nickname = workspace.phoneNames.get(acc.id);
    return {
      id: acc.id,
      name: nickname && acc.provider ? `${nickname} · ${acc.name}` : nickname ?? acc.name,
      nickname,
      site: acc.site.name,
      provider: acc.provider,
      homeUrl: acc.provider ? acc.site.home : undefined,
      connected: !!isAlive,
      launching: launching || Boolean(queued),
      status,
      issue: navigation?.error,
      hasStream: !!(isAlive && session.latestFrame),
      net: isAlive ? publicStats(session) : null
    };
  });
}

function readAdminWorkspaces() {
  return [...workspaces].map(([uid, workspace]) => {
    const { enabled, targetProfit, maxBet, targetAccounts, accounts } = workspace.liveStaking.snapshot();
    const phones = readAccountStatuses(workspace).map(phone => {
      const live = accounts[phone.id];
      const autoFill = live && { status: live.status, selection: live.selection, odds: live.odds, stake: live.stake, potentialWin: live.potentialWin, actualProfit: live.actualProfit };
      return { ...phone, autoFill };
    });
    return {
      user: adminStore.findUser(uid) ?? { uid },
      phones,
      settings: workspace.phoneSettings,
      staking: { enabled, targetProfit, maxBet, targetAccounts }
    };
  });
}

// 1. Get status of all accounts
app.get('/api/status', async (req, res) => {
  const workspace = req.phoneWorkspace;
  const { liveStaking, phoneSettings } = workspace;
  if (planStore) {
    try {
      applyMembership(req.dashboardSession.uid, await planStore.getMembership(req.dashboardSession.uid));
    } catch (error) {
      console.warn('Phone plan check failed:', error.code);
    }
  }
  res.json({
    success: true,
    pushedStatus: true,
    accounts: readAccountStatuses(req.phoneWorkspace),
    alternateProviders,
    staking: liveStaking.snapshot(),
    viewport: { width: phoneSettings.width, height: phoneSettings.height },
    phoneSettings
  });
});

app.put('/api/alternate-provider', requirePhoneAccess, (req, res) => {
  const workspace = req.phoneWorkspace;
  if (!accountAllowed(workspacePlan(workspace), workspace.alternateAccount)) {
    return res.status(403).json({ error: 'Betano and Bet365 are unavailable on your current plan.' });
  }
  const account = ALTERNATE_ACCOUNTS.get(req.body?.provider);
  if (!account) return res.status(400).json({ error: 'Choose Betano or Bet365.' });
  if (account !== workspace.alternateAccount) {
    if (workspace.launchBatch || workspace.closingAll || workspace.launchingSessions.has(account.id) || workspace.closingPhones.has(account.id)) {
      return res.status(409).json({ error: 'Wait for the phones to finish starting before switching.' });
    }
    if (workspace.activeSessions.has(account.id)) {
      return res.status(409).json({ error: `Close the ${workspace.alternateAccount.name} phone before switching.` });
    }
    try {
      saveAlternateProvider.run(workspace.profileKey, account.provider);
    } catch (error) {
      console.warn('Could not save sportsbook preference:', error.code);
      return res.status(500).json({ error: 'Could not save your sportsbook choice. Try again.' });
    }
    workspace.alternateAccount = account;
    workspace.phoneFailures.delete(account.id);
    notifyPhones(workspace);
  }
  res.json({ success: true });
});

app.put('/api/phone-settings', requirePhoneAccess, async (req, res) => {
  const { width, height, network, saveData } = req.body || {};
  if (!phonePreferences.displaySettingsValid(req.body)) {
    return res.status(400).json({ success: false, error: 'Enter dimensions from 200 to 1200 px and choose valid network and Save-Data options.' });
  }
  try {
    const workspace = req.phoneWorkspace;
    const settings = await queueSettings(workspace, () => updatePhoneSettings(workspace, { width, height, network, saveData }));
    notifyPhones(workspace);
    res.json({ success: true, phoneSettings: settings });
  } catch (error) {
    console.warn('Could not apply phone settings:', error.message);
    res.status(500).json({ success: false, error: 'Could not apply the phone settings. Try again.' });
  }
});

app.put('/api/phone-name/:id', requirePhoneAccess, (req, res) => {
  const workspace = req.phoneWorkspace;
  const { id } = req.params;
  if (!accountsFor(workspace).some(account => account.id === id)) return res.status(404).json({ error: 'Phone not found.' });
  try {
    if (!phonePreferences.saveName(workspace, id, req.body?.name)) {
      return res.status(400).json({ error: 'Use up to 36 characters for the phone name.' });
    }
    notifyPhones(workspace);
    res.json({ success: true });
  } catch (error) {
    console.warn('Phone name could not be saved:', error.code);
    res.status(500).json({ error: 'Could not save the phone name. Try again.' });
  }
});

// 2. Stream live view of a phone session via MJPEG
app.get('/api/stream/:id', requirePhoneAccess, (req, res) => {
  const { id } = req.params;
  const session = req.phoneWorkspace.activeSessions.get(id);

  if (!session || !session.browser || !session.browser.connected) {
    return res.status(404).send('Session not active');
  }

  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Connection': 'keep-alive'
  });

  if (session.latestFrame) {
    res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${session.latestFrame.length}\r\n\r\n`);
    res.write(session.latestFrame);
    res.write('\r\n');
  }

  session.listeners.add(res);
  const untrack = dashboardAuth.track(req.dashboardSession, () => res.end());

  res.on('close', () => {
    untrack();
    session.listeners.delete(res);
  });
});

// 3. Get latest single screenshot frame
app.get('/api/frame/:id', requirePhoneAccess, (req, res) => {
  const { id } = req.params;
  const session = req.phoneWorkspace.activeSessions.get(id);
  if (!session || !session.latestFrame) {
    return res.status(404).send('No frame available');
  }
  res.writeHead(200, {
    'Content-Type': 'image/jpeg',
    'Cache-Control': 'no-cache'
  });
  res.end(session.latestFrame);
});

// 4. Interactive control (click, scroll, type, navigation) directly from the embedded phone UI
app.post('/api/interact/:id', requirePhoneAccess, async (req, res) => {
  const { id } = req.params;
  const { action, x, y, deltaX = 0, deltaY, text, key, target, mirrored } = req.body || {};
  const workspace = req.phoneWorkspace;
  const session = workspace.activeSessions.get(id);

  if (!session || !session.page) {
    return res.status(404).json({ success: false, error: 'Session not active' });
  }

  const { page, cdp, site } = session;
  if (action === 'nav' && target === 'login' && !site.login) {
    return res.status(400).json({ success: false, error: 'Use the sign-in button on the phone.' });
  }
  if (action === 'scroll' && (
    !Number.isFinite(deltaX) || !Number.isFinite(deltaY) ||
    (x !== undefined && !Number.isFinite(x)) || (y !== undefined && !Number.isFinite(y))
  )) {
    return res.status(400).json({ success: false, error: 'Invalid scroll coordinates or distance.' });
  }

  const runAction = async () => {
    const plan = workspacePlan(workspace);
    if (workspace.activeSessions.get(id) !== session || !accountAllowed(plan, accountsFor(workspace).find(account => account.id === id)) || (mirrored === true && !plan.mirror)) {
      return 'This phone is unavailable on your current plan.';
    }
    switch (action) {
      case 'click':
        if (typeof x === 'number' && typeof y === 'number') {
          // Chrome synthesizes the click from a touch tap.
          try {
            await page.touchscreen.tap(x, y);
          } catch (_) {
            await page.mouse.click(x, y);
          }
        }
        break;

      case 'scroll': {
        const { width, height } = page.viewport() ?? workspace.phoneSettings;
        const scrollX = Math.max(0, Math.min(width - 1, x ?? width / 2));
        const scrollY = Math.max(0, Math.min(height - 1, y ?? height / 2));
        const deltas = {
          deltaX: Math.max(-4 * width, Math.min(4 * width, deltaX)),
          deltaY: Math.max(-4 * height, Math.min(4 * height, deltaY))
        };
        if (!deltas.deltaX && !deltas.deltaY) break;
        if (cdp) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: scrollX, y: scrollY, ...deltas });
        } else {
          await page.mouse.move(scrollX, scrollY);
          await page.mouse.wheel(deltas);
        }
        break;
      }

      case 'type':
        if (text) {
          await page.keyboard.type(text, { delay: 8 });
        }
        break;

      case 'key':
        if (key) {
          if (site === SPORTYBET && ['Enter', 'Backspace', 'Delete'].includes(key) && new URL(page.url()).origin === new URL(site.home).origin) {
            const liveStake = key === 'Enter' ? workspace.liveStaking.snapshot().accounts[id] : undefined;
            const result = await pressSportyBetBetslipKey(page, key, liveStake);
            if (result === 'blocked') {
              return key === 'Enter'
                ? 'There is no ready Place Bet or Confirm button. Review the bet slip before pressing Enter.'
                : 'Cancel is unavailable. Review the confirmation on the phone.';
            }
            if (result === 'handled') break;
          }
          await page.keyboard.press(key);
        }
        break;

      case 'nav': {
        const options = { waitUntil: 'domcontentloaded', timeout: 20000 };
        let navigate;
        if (target === 'reload') {
          navigate = () => page.reload(options);
        } else if (target === 'home') {
          navigate = () => page.goto(site.home, options);
        } else if (target === 'login') {
          navigate = () => page.goto(site.login, options);
        } else if (target === 'back') {
          navigate = () => page.goBack(options);
        }
        if (navigate) return (await openPhonePage(workspace, session, navigate)).error;
        break;
      }

      default:
        throw new Error('Unknown action');
    }
  };

  try {
    const problem = await queuePhoneAction(session, runAction);
    if (problem) return res.status(409).json({ success: false, error: problem });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/init-all', requirePhoneAccess, async (req, res) => {
  const { headless = false } = req.body || {};
  const workspace = req.phoneWorkspace;
  if (workspace.launchBatch || workspace.closingAll) {
    return res.status(409).json({ success: false, error: 'A launch or close operation is already in progress.' });
  }
  const plan = workspacePlan(workspace);
  const accounts = accountsFor(workspace);
  const alreadyRunning = accounts.filter(account => workspace.activeSessions.has(account.id) || workspace.launchingSessions.has(account.id));
  const remaining = [workspace.alternateAccount, ...accounts.filter(account => account.site === SPORTYBET)].filter(account => !alreadyRunning.includes(account));
  const launchable = [...alreadyRunning, ...remaining].filter(account => accountAllowed(plan, account)).slice(0, plan.screens);
  const batch = {
    queued: new Set(launchable.map(account => account.id)), cancelled: false,
    next: 0, startedAt: performance.now(), firstReady: false
  };
  workspace.launchBatch = batch;
  notifyPhones(workspace);
  const formatted = [];
  async function startLane() {
    while (batch.next < launchable.length) {
      const index = batch.next++;
      const acc = launchable[index];
      if (!batch.queued.delete(acc.id)) {
        formatted[index] = { accId: acc.id, status: 'cancelled' };
        continue;
      }
      try {
        const result = await launchAccountBrowser(workspace, acc, headless);
        formatted[index] = result;
        if (!batch.firstReady && ['success', 'already_running'].includes(result.status)) {
          batch.firstReady = true;
          firstReadyTotal += performance.now() - batch.startedAt;
          firstReadyCount++;
        }
      } catch (err) {
        formatted[index] = { accId: acc.id, status: 'error', error: err.message };
        if (!workspace.activeSessions.has(acc.id)) workspace.phoneFailures.set(acc.id, formatted[index]);
        notifyPhones(workspace);
      }
      if (!batch.cancelled && batch.next < launchable.length) await delay(450);
    }
  }
  batch.done = Promise.all([startLane(), delay(350).then(startLane)]);
  try {
    await batch.done;
    const successCount = formatted.filter(result => ['success', 'already_running'].includes(result.status)).length;
    res.json({
      success: !batch.cancelled && successCount > 0,
      cancelled: batch.cancelled,
      message: batch.cancelled ? 'Phone launch cancelled.' : `${successCount} of ${launchable.length} phones ready.`,
      results: formatted
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  } finally {
    if (workspace.launchBatch === batch) workspace.launchBatch = null;
    notifyPhones(workspace);
  }
});

// 6. Initialize a single specific account
app.post('/api/init-account/:id', requirePhoneAccess, async (req, res) => {
  const { id } = req.params;
  const { headless = false } = req.body || {};
  const workspace = req.phoneWorkspace;
  const acc = accountsFor(workspace).find(a => a.id === id);
  if (!acc) {
    return res.status(404).json({ success: false, error: `Account ${id} not found.` });
  }
  const occupied = new Set([...workspace.activeSessions.keys(), ...workspace.launchingSessions.keys()]);
  if (!occupied.has(id) && occupied.size >= workspacePlan(workspace).screens) {
    return res.status(403).json({ error: 'Your plan’s phone screen limit has been reached.' });
  }
  try {
    const result = await launchAccountBrowser(workspace, acc, headless, true);
    res.json({ success: ['success', 'already_running'].includes(result.status), error: result.error, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/close-account/:id', async (req, res) => {
  const { id } = req.params;
  const workspace = req.phoneWorkspace;
  if (!accountsFor(workspace).some(account => account.id === id) && !workspace.activeSessions.has(id) && !workspace.launchingSessions.has(id)) {
    return res.status(404).json({ success: false, error: 'Phone not found.' });
  }
  try {
    await closePhone(workspace, id);
    res.json({ success: true });
  } catch (error) {
    console.warn(`[${id}] Phone close failed:`, error.name);
    res.status(500).json({ success: false, error: 'Could not close the phone. Try again.' });
  }
});

app.post('/api/close-all', async (req, res) => {
  const workspace = req.phoneWorkspace;
  if (!workspace.closingAll) {
    const batch = workspace.launchBatch;
    if (batch) {
      batch.cancelled = true;
      batch.queued.clear();
    }
    workspace.closingAll = Promise.resolve().then(async () => {
      const ids = new Set([...workspace.activeSessions.keys(), ...workspace.launchingSessions.keys(), ...workspace.phoneFailures.keys()]);
      const results = await Promise.allSettled([...ids].map(id => closePhone(workspace, id)));
      await batch?.done;
      return results.every(result => result.status === 'fulfilled');
    }).finally(() => {
      workspace.closingAll = null;
      notifyPhones(workspace);
    });
    notifyPhones(workspace);
  }
  if (await workspace.closingAll) return res.json({ success: true, message: 'All browsers closed.' });
  res.status(500).json({ success: false, error: 'Some phones could not close. Try Close all again.' });
});

app.post('/api/live-staking', (req, res, next) => req.body?.enabled === false ? next() : requirePhoneAccess(req, res, next), (req, res) => {
  try {
    res.json({ success: true, staking: req.phoneWorkspace.liveStaking.configure(req.body) });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

const staticDir = process.env.SPORTY_STATIC_DIR && path.resolve(process.env.SPORTY_STATIC_DIR);
if (staticDir) {
  if (!fs.existsSync(path.join(staticDir, 'index.html'))) throw new Error('The desktop frontend is unavailable.');
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com; frame-src https://*.firebaseapp.com https://accounts.google.com; object-src 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.static(staticDir, { index: false, fallthrough: true }));
  app.use((req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) || req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(staticDir, 'index.html'));
  });
}

const PORT = Number(process.env.PORT ?? 5050);
const HOST = process.env.HOST || undefined;
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) throw new Error('PORT must be between 0 and 65535.');
const server = http.createServer(app);

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
wss.on('error', () => {});
dashboardAuth.mountWebSockets(server, wss);

function broadcastJSON(workspace, obj) {
  if (!workspace.clients.size) return;
  const msg = JSON.stringify(obj);
  for (const client of workspace.clients) {
    if (client.readyState === WebSocket.OPEN && client.bufferedAmount <= MAX_STREAM_BUFFER) client.send(msg);
  }
}

// Binary frame layout: [8 bytes ASCII account id, space padded][JPEG bytes]
function encodeFrame(accId, jpeg) {
  return Buffer.concat([Buffer.from(accId.padEnd(8).slice(0, 8), 'ascii'), jpeg]);
}

function broadcastFrame(workspace, accId, jpeg) {
  let packet = null;
  for (const client of workspace.clients) {
    if (!client.viewingPhones || client.readyState !== WebSocket.OPEN) continue;
    // Viewer is behind: skip this frame so the picture stays live instead of lagging
    if (client.bufferedAmount > MAX_STREAM_BUFFER) continue;
    packet = packet || encodeFrame(accId, jpeg);
    client.send(packet, { binary: true });
  }
}

wss.on('connection', (ws, session) => {
  const workspace = workspaceFor(session.uid);
  if (!workspace) return ws.close(1013, 'Dashboard is busy');
  workspace.clients.add(ws);
  ws.viewingPhones = true;
  ws.once('close', () => workspace.clients.delete(ws));
  const sendFrames = () => {
    for (const [id, session] of workspace.activeSessions) {
      if (session.latestFrame && accountAllowed(workspacePlan(workspace), accountsFor(workspace).find(account => account.id === id))) {
        ws.send(encodeFrame(id, session.latestFrame), { binary: true });
      }
    }
  };
  ws.on('message', data => {
    const message = data.toString();
    if (message !== 'view:off' && message !== 'view:on') return;
    const resume = !ws.viewingPhones && message === 'view:on';
    ws.viewingPhones = message === 'view:on';
    if (resume) sendFrames();
  });
  ws.send(JSON.stringify({ type: 'staking', state: workspace.liveStaking.snapshot() }));
  sendFrames();
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n❌ Port ${PORT} is already in use by another process.`);
    console.error(`Run this command to free it: lsof -ti :${PORT} | xargs kill -9\n`);
  } else {
    console.error('Server error:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const { port } = server.address();
  const host = HOST || 'localhost';
  console.log(`Backend server running on http://${host}:${port}`);
  if (process.send) process.send({ type: 'ready', port });
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  for (const client of wss.clients) client.close(1001, 'Server restarting');
  const closes = [];
  for (const workspace of workspaces.values()) {
    clearTimeout(workspace.membershipTimer);
    for (const timer of workspace.recoveryTimers.values()) clearTimeout(timer);
    workspace.launchBatch?.controller.abort();
    const ids = new Set([...workspace.activeSessions.keys(), ...workspace.launchingSessions.keys()]);
    closes.push(...[...ids].map(id => closePhone(workspace, id)));
  }
  const deadline = setTimeout(() => process.exit(1), 10_000);
  deadline.unref();
  await Promise.allSettled(closes);
  clearTimeout(deadline);
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
