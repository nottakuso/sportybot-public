const { app, BrowserWindow, dialog, shell } = require('electron');
const { fork } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const tar = require('tar');

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();

let engine;
let mainWindow;
let quitting = false;

function publicConfig() {
  const file = path.join(__dirname, 'app-config.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const config = {
    CONTROL_PLANE_URL: process.env.CONTROL_PLANE_URL || saved.controlPlaneUrl,
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID || saved.firebase?.projectId,
    FIREBASE_API_KEY: process.env.FIREBASE_API_KEY || saved.firebase?.apiKey,
    FIREBASE_AUTH_DOMAIN: process.env.FIREBASE_AUTH_DOMAIN || saved.firebase?.authDomain,
    FIREBASE_APP_ID: process.env.FIREBASE_APP_ID || saved.firebase?.appId
  };
  if (!/^https:\/\//.test(config.CONTROL_PLANE_URL || '') || Object.values(config).some(value => typeof value !== 'string' || !value)) {
    throw new Error('The release is missing its public sign-in configuration.');
  }
  return config;
}

function appendEngineLog(stream, capability, logPath) {
  stream.on('data', chunk => {
    fs.appendFile(logPath, chunk.toString().replaceAll(capability, '[redacted]'), error => {
      if (error) console.error('Could not write the engine log:', error.message);
    });
  });
}

async function ensureBrowser(resourceRoot, dataDir) {
  const archive = path.join(resourceRoot, 'backend', 'puppeteer-browser.tgz');
  const expected = fs.readFileSync(`${archive}.sha256`, 'utf8').trim();
  const browserCache = path.join(dataDir, 'browser');
  const marker = path.join(browserCache, '.sporty-archive');
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === expected) return browserCache;
  const next = path.join(dataDir, 'browser-next');
  fs.rmSync(next, { recursive: true, force: true });
  fs.mkdirSync(next, { recursive: true });
  await tar.x({ file: archive, cwd: next, strict: true });
  fs.writeFileSync(path.join(next, '.sporty-archive'), expected, { mode: 0o600 });
  fs.rmSync(browserCache, { recursive: true, force: true });
  fs.renameSync(next, browserCache);
  return browserCache;
}

async function startEngine() {
  const resourceRoot = app.isPackaged ? process.resourcesPath : path.join(__dirname, 'resources');
  const backendDir = path.join(resourceRoot, 'backend');
  const capability = randomBytes(32).toString('hex');
  const dataDir = path.join(app.getPath('userData'), 'engine');
  const logPath = path.join(app.getPath('userData'), 'engine.log');
  const config = publicConfig();
  fs.mkdirSync(dataDir, { recursive: true });
  const browserCache = await ensureBrowser(resourceRoot, dataDir);
  if (fs.existsSync(logPath) && fs.statSync(logPath).size > 5 * 1024 * 1024) fs.truncateSync(logPath, 0);

  engine = fork(path.join(backendDir, 'server.js'), [], {
    cwd: backendDir,
    execPath: process.execPath,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      HOST: '127.0.0.1',
      PORT: '0',
      SPORTY_DESKTOP: 'true',
      SPORTY_DESKTOP_CAPABILITY: capability,
      SPORTY_DATA_DIR: dataDir,
      SPORTY_STATIC_DIR: path.join(resourceRoot, 'frontend'),
      SPORTY_APP_VERSION: app.getVersion(),
      PUPPETEER_CACHE_DIR: browserCache,
      ...config
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  appendEngineLog(engine.stdout, capability, logPath);
  appendEngineLog(engine.stderr, capability, logPath);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The local engine did not start in time.')), 30_000);
    const fail = (message, detail) => {
      clearTimeout(timer);
      reject(new Error(`${message}${detail ? ` (${detail})` : ''}`));
    };
    engine.once('error', error => fail('The local engine could not start.', error.message));
    engine.once('exit', code => {
      if (!quitting) fail('The local engine stopped unexpectedly.', `exit ${code}`);
    });
    engine.on('message', message => {
      if (message?.type !== 'ready' || !Number.isInteger(message.port)) return;
      clearTimeout(timer);
      resolve({ port: message.port, capability, config });
    });
  });
}

function openWindow(port, capability, config) {
  const origin = `http://127.0.0.1:${port}`;
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1000,
    minHeight: 700,
    show: false,
    backgroundColor: '#0b1020',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--sporty-capability=${capability}`, `--sporty-version=${app.getVersion()}`]
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url);
      if (target.protocol === 'https:' && [config.FIREBASE_AUTH_DOMAIN, 'accounts.google.com'].includes(target.hostname)) {
        return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } } };
      }
    } catch {
      return { action: 'deny' };
    }
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(origin + '/')) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  void mainWindow.loadURL(origin);
}

async function launch() {
  try {
    const { port, capability, config } = await startEngine();
    openWindow(port, capability, config);
  } catch (error) {
    await dialog.showMessageBox({ type: 'error', title: 'SportyBot could not start', message: error.message, detail: 'Open engine.log in the SportyBot app-data folder for details.' });
    app.quit();
  }
}

if (singleInstance) {
  app.whenReady().then(launch);
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    quitting = true;
    if (engine && engine.exitCode === null) engine.kill('SIGTERM');
  });
}
