const assert = require('node:assert/strict');
const { before, after, afterEach, test } = require('node:test');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const puppeteer = require('puppeteer');
const { calculateStake, createLiveStaking, pressSportyBetBetslipKey } = require('../betting');

const sessions = new Map();
const accounts = ['acc_1', 'acc_2', 'acc_3', 'acc_4'].map(id => ({ id, name: id }));
const phoneViewport = { width: 393, height: 852 };
const defaultPhoneSettings = { ...phoneViewport, network: 'none', saveData: 'default' };
let phoneSettings = defaultPhoneSettings;
let betanoConnected = false;
const scrollInputs = [];
const keyInputs = [];
let browser;
let staking;
let server;
let wss;
let base;

function fixture(odds = 1.08, native = false) {
  return `<div class="m-fast-betslip-wrap" data-op="fast-betslip-wrap"><div class="m-outcome-desc">Over 3.5</div><div class="m-desc"><span class="mr">Total Goals</span></div><div class="m-outcome-odds">${odds.toFixed(2)}</div><div class="m-icon-live">Live</div><div class="m-vs-desc">Home vs Away</div><span class="market-state"></span>${native ? '<input type="number" data-op="betslip-single-stake" value="123">' : '<span tabindex="0" class="m-keybord-input" data-op="betslip-single-stake">123</span>'}<div data-op="fast-betslip-keyboard" style="display:none">${['clear', ...'0123456789.'].map(key => `<span class="m-keyboard-key" data-key="${key}">${key}</span>`).join('')}</div><div class="stake-info"><div><span data-cms-key="pot_win">Pot. Win</span><span class="value"></span></div></div><div class="place-bet"><button data-op="single-placebet" onclick="window.submissions++">Place Bet</button></div></div><input id="phone" type="tel" value="08000000000"><script>
window.submissions=0;window.keyClicks=0;window.amount='123';window.rejectStake=false;window.wrongPotential=false;
const field=document.querySelector('[data-op="betslip-single-stake"]');
window.renderStake=()=>{const price=Number(document.querySelector('.m-outcome-odds').textContent);if(field.tagName==='INPUT')field.value=amount;else field.textContent=amount||'min. 10.00';field.classList.toggle('m-input--placeholder',!amount);const cents=Math.round(Math.round((Number(amount)||0)*100)*Math.round(price*100)/100);document.querySelector('.value').textContent=(cents/100+(wrongPotential?10:0)).toFixed(2);};
field.addEventListener('click',()=>document.querySelector('[data-op="fast-betslip-keyboard"]').style.display='block');
field.addEventListener('input',()=>{amount=rejectStake?'123':field.value;renderStake();});
document.querySelector('[data-op="fast-betslip-keyboard"]').addEventListener('click',event=>{const key=event.target.dataset.key;if(!key)return;keyClicks++;if(rejectStake)return;amount=key==='clear'?'':amount+key;renderStake();});
window.setOdds=price=>{document.querySelector('.m-outcome-odds').textContent=price.toFixed(2);renderStake();};
renderStake();
</script>`;
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, message, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await pause(25);
  }
  assert.fail(message + ': ' + JSON.stringify(staking.snapshot()));
}
async function phone(id = 'acc_1', odds = 1.08, native = false) {
  const page = await browser.newPage();
  await page.setViewport({ ...phoneViewport, isMobile: true, hasTouch: true });
  await page.setContent(fixture(odds, native));
  const session = { browser, page, actionQueue: Promise.resolve() };
  sessions.set(id, session);
  await staking.attach(id, session);
  return page;
}
const enable = (targetProfit = 1000, ids = ['acc_1']) => staking.configure({ enabled: true, targetProfit, targetAccounts: ids });
const state = id => staking.snapshot().accounts[id || 'acc_1'];
const ready = id => waitFor(() => state(id).status === 'ready', 'stake never became ready');

async function showBetConfirmation(page) {
  await page.evaluate(() => {
    const dialog = document.createElement('div');
    dialog.dataset.op = 'betslip-confirm-wrap';
    dialog.innerHTML = '<button data-op="betslip-confirm-cancel">Cancel</button><button data-op="betslip-confirm">Confirm</button>';
    dialog.firstElementChild.onclick = () => dialog.remove();
    dialog.lastElementChild.onclick = () => { window.confirmed = true; };
    document.body.append(dialog);
  });
}

before(async () => {
  browser = await puppeteer.launch({ headless: true, args: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] });
  staking = createLiveStaking(sessions, accounts, value => {
    for (const client of wss?.clients || []) if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: 'staking', state: value }));
  });
  const app = express();
  app.use(require('cors')({ origin: true, credentials: true }));
  app.use(express.json());
  app.get('/api/status', (req, res) => res.json({
    accounts: [...accounts, { id: 'acc_5', name: 'Betano', site: 'Betano' }].map(account => ({
      ...account,
      connected: sessions.has(account.id) || (account.id === 'acc_5' && betanoConnected),
      net: sessions.has(account.id) ? { pingMs: 42, downKbps: 1500, fps: 30, totalMB: 4.5, online: true, quality: 'very-fast' } : null
    })),
    staking: staking.snapshot(),
    viewport: { width: phoneSettings.width, height: phoneSettings.height },
    phoneSettings
  }));
  app.put('/api/phone-settings', (req, res) => {
    phoneSettings = req.body;
    res.json({ success: true, phoneSettings });
  });
  app.get('/api/stream-sources', (_req, res) => res.json({ allowedHosts: ['youtube.com', 'youtu.be', 'twitch.tv'], sources: [] }));
  app.get('/api/plans', (_req, res) => res.json({ configured: false, plans: [], membership: null }));
  app.post('/api/interact/:id', async (req, res) => {
    const { id } = req.params;
    const { action, key } = req.body;
    if (action === 'scroll') scrollInputs.push({ id, ...req.body });
    if (action === 'key') {
      const { page } = sessions.get(id);
      const result = await pressSportyBetBetslipKey(page, key, state(id));
      if (result === 'native') await page.keyboard.press(key);
      keyInputs.push({ id, key, result });
    }
    res.json({ success: true });
  });
  app.post('/api/live-staking', (req, res) => {
    try { res.json({ success: true, staking: staking.configure(req.body) }); }
    catch (error) { res.status(400).json({ success: false, error: error.message }); }
  });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port + '/api';
  wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', client => client.send(JSON.stringify({ type: 'staking', state: staking.snapshot() })));
});
afterEach(async () => {
  betanoConnected = false;
  staking.configure({ enabled: false, maxBet: 20000, targetAccounts: [] });
  for (const [id, session] of sessions) {
    staking.detach(id, session);
    sessions.delete(id);
    await session.page.close();
  }
});
after(async () => {
  if (browser) await browser.close();
  for (const client of wss?.clients || []) client.terminate();
  if (wss) await new Promise(resolve => wss.close(resolve));
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

test('calculates profit stakes with externally specified expected amounts', () => {
  for (const [profit, odds, expected] of [[1000, 1.08, 12500], [7500, 2.5, 5000], [1000, 4, 333.33], [1000, 1.01, 100000], [0, 2, 0], [-1, 2, 0], [1000, 1, 0], [Infinity, 2, 0], [1000, Infinity, 0]]) assert.equal(calculateStake(profit, odds), expected);
});
test('uses SportyBet’s custom keypad and verifies Pot. Win without submitting', async () => {
  const page = await phone();
  enable();
  await ready();
  assert.equal(state().stake, 12500);
  assert.equal(state().potentialWin, 13500);
  assert.equal(state().actualProfit, 1000);
  assert.equal(await page.evaluate(() => window.amount), '12500');
  assert.equal(await page.evaluate(() => window.submissions), 0);
  assert.equal(await page.$eval('#phone', input => input.value), '08000000000');
  const clicks = await page.evaluate(() => window.keyClicks);
  await pause(300);
  assert.equal(await page.evaluate(() => window.keyClicks), clicks);
});
test('supports a native quick-stake input and replaces existing digits', async () => {
  const page = await phone('acc_1', 2.5, true);
  enable(7500);
  await ready();
  assert.equal(await page.$eval('[data-op="betslip-single-stake"]', input => input.value), '5000');
});
test('recalculates when live odds change', async () => {
  const page = await phone();
  enable();
  await ready();
  await page.evaluate(() => setOdds(2.5));
  await waitFor(() => state().status === 'ready' && state().odds === 2.5, 'odds update was not applied');
  assert.equal(state().stake, 666.67);
  assert.equal(state().potentialWin, 1666.68);
});
test('calculates each selected account from its own odds', async () => {
  await phone('acc_1', 1.08);
  await phone('acc_2', 2.5);
  const unselected = await phone('acc_3', 4);
  enable(1000, ['acc_1', 'acc_2']);
  await Promise.all([ready('acc_1'), ready('acc_2')]);
  assert.equal(state('acc_1').stake, 12500);
  assert.equal(state('acc_2').stake, 666.67);
  assert.equal(await unselected.evaluate(() => amount), '123');
});
test('updates the profit target and stops updating after auto-fill is disabled', async () => {
  const page = await phone();
  enable();
  await ready();
  enable(1400);
  await waitFor(() => state().status === 'ready' && state().stake === 17500, 'profit change was not applied');
  staking.configure({ enabled: false, targetAccounts: ['acc_1'] });
  await page.evaluate(() => setOdds(2));
  await pause(350);
  assert.equal(await page.evaluate(() => amount), '17500');
  assert.equal(state().status, 'off');
});
test('caps auto-fill by default and recalculates when the cap or live odds change', async () => {
  const page = await phone();
  enable(2000);
  await ready();
  assert.equal(await page.evaluate(() => amount), '20000');
  assert.equal(state().potentialWin, 21600);
  assert.equal(state().actualProfit, 1600);
  assert.match(state().reason, /max bet reached/i);

  staking.configure({ enabled: true, targetProfit: 2000, maxBet: 15000.5, targetAccounts: ['acc_1'] });
  await waitFor(() => state().status === 'ready' && state().stake === 15000.5, 'edited cap was not applied');
  assert.equal(state().potentialWin, 16200.54);
  assert.equal(state().actualProfit, 1200.04);
  await page.evaluate(() => setOdds(1.25));
  await waitFor(() => state().status === 'ready' && state().odds === 1.25, 'odds update was not applied');
  assert.equal(await page.evaluate(() => amount), '8000');
  assert.equal(state().actualProfit, 2000);
  assert.equal(await page.evaluate(() => submissions), 0);
});
test('pauses for Accept Changes and resumes after the user resolves it', async () => {
  const page = await phone();
  await page.$eval('[data-op="single-placebet"]', element => { element.textContent = 'Accept Changes'; });
  enable();
  await waitFor(() => state().status === 'paused', 'price change was not paused');
  assert.equal(await page.evaluate(() => amount), '123');
  assert.match(state().reason, /odds changed/i);
  await page.$eval('[data-op="single-placebet"]', element => { element.textContent = 'Place Bet'; });
  await ready();
  assert.equal(await page.evaluate(() => submissions), 0);
});
test('pauses for suspended markets and removed selections', async () => {
  const page = await phone();
  enable();
  await ready();
  await page.$eval('.market-state', element => { element.textContent = 'Market suspended'; });
  await waitFor(() => state().status === 'paused', 'suspended market was not paused');
  await page.$eval('.m-fast-betslip-wrap', element => element.remove());
  await waitFor(() => state().status === 'waiting', 'removed selection was not cleared');
  assert.equal(state().stake, undefined);
});
test('never chooses an unrelated numeric or phone-number field', async () => {
  const page = await phone();
  await page.$eval('[data-op="betslip-single-stake"]', element => element.remove());
  enable();
  await waitFor(() => state().status === 'paused', 'missing stake field was not paused');
  assert.equal(await page.$eval('#phone', element => element.value), '08000000000');
});
test('rejects multiple quick selections and pre-match selections', async () => {
  const page = await phone();
  await page.evaluate(() => { const field=document.querySelector('[data-op="betslip-single-stake"]');field.after(field.cloneNode(true)); });
  enable();
  await waitFor(() => state().status === 'paused', 'multiple selections were not paused');
  assert.match(state().reason, /exactly one/);
  await page.evaluate(() => { document.querySelectorAll('[data-op="betslip-single-stake"]')[1].remove();document.querySelector('.m-icon-live').remove(); });
  await waitFor(() => /live betting market/.test(state().reason), 'pre-match selection was accepted');
});
test('reports a rejected stake without retrying endlessly or submitting', async () => {
  const page = await phone();
  await page.evaluate(() => { rejectStake=true; });
  enable();
  await waitFor(() => state().status === 'error', 'rejected stake did not fail');
  assert.match(state().reason, /stake verification mismatch/i);
  const clicks = await page.evaluate(() => keyClicks);
  await pause(300);
  assert.equal(await page.evaluate(() => keyClicks), clicks);
  assert.equal(await page.evaluate(() => submissions), 0);
});
test('does not report ready when Pot. Win disagrees with the requested profit', async () => {
  const page = await phone();
  await page.evaluate(() => { wrongPotential=true;renderStake(); });
  enable();
  await waitFor(() => state().status === 'error', 'incorrect potential win did not fail');
  assert.match(state().reason, /potential win verification failed/i);
  assert.equal(await page.evaluate(() => submissions), 0);
});
test('verifies the amount but flags login and insufficient-balance states', async () => {
  const page = await phone();
  await page.$eval('[data-op="single-placebet"]', element => { element.textContent = 'Log in to Place Bet'; });
  enable();
  await waitFor(() => state().status === 'paused' && state().stake === 12500 && state().potentialWin === 13500, 'login state was not reported');
  assert.match(state().reason, /log in/i);
  await page.evaluate(() => { document.querySelector('[data-op="single-placebet"]').textContent='Place Bet';document.querySelector('.market-state').textContent='You need a balance of NGN 12500'; });
  await waitFor(() => /insufficient balance/.test(state().reason), 'balance state was not reported');
});
test('follows a newly selected live market and retains settings across navigation', async () => {
  const page = await phone();
  enable();
  await ready();
  await page.goto('data:text/html,' + encodeURIComponent(fixture(4)));
  await waitFor(() => state().status === 'ready' && state().odds === 4, 'navigation did not reinstall the live monitor');
  assert.equal(state().stake, 333.33);
});
test('recalculates same-page selections during continual changes to the bet slip', async () => {
  const page = await phone();
  enable();
  await ready();
  await Promise.all([page.waitForNavigation(), page.evaluate(() => { location.hash = 'new-live-event'; })]);
  await page.evaluate(() => {
    document.querySelector('.m-outcome-desc').textContent = 'Away';
    document.querySelector('.m-desc .mr').textContent = '1X2';
    setOdds(2.5);
    window.continualUpdates = setInterval(() => document.querySelector('.market-state').classList.toggle('heartbeat'), 15);
  });
  await waitFor(() => state().status === 'ready' && state().selection === 'Away · 1X2', 'new selection was not recalculated while the slip kept changing', 2200);
  assert.equal(state().stake, 666.67);
  await page.evaluate(() => {
    clearInterval(continualUpdates);
    amount = '123';
    document.querySelector('.m-outcome-desc').textContent = 'Draw';
    renderStake();
  });
  await waitFor(() => state().status === 'ready' && state().selection === 'Draw · 1X2', 'same-priced selection was not filled');
  assert.equal(await page.evaluate(() => amount), '666.67');
  assert.equal(await page.evaluate(() => submissions), 0);
});
test('Enter activates one ready bet slip step and blocks stale stakes and price changes', async () => {
  const page = await phone('acc_1', 2, true);
  enable();
  await ready();
  const readyStake = state();
  await page.evaluate(() => setOdds(3));
  assert.equal(await pressSportyBetBetslipKey(page, 'Enter', readyStake), 'blocked');
  await waitFor(() => state().status === 'ready' && state().stake === 500, 'new odds were not filled');
  await page.$eval('[data-op="single-placebet"]', button => {
    button.textContent = 'Accept Changes';
  });
  assert.equal(await pressSportyBetBetslipKey(page, 'Enter', state()), 'blocked');
  assert.equal(await page.evaluate(() => submissions), 0);
  await page.$eval('[data-op="single-placebet"]', button => {
    button.textContent = 'Place Bet';
    button.addEventListener('click', () => {
      const dialog = document.createElement('div');
      dialog.dataset.op = 'betslip-confirm-wrap';
      dialog.innerHTML = '<button data-op="betslip-confirm" disabled>Confirm</button>';
      button.after(dialog);
      dialog.firstElementChild.onclick = () => { window.confirmed = true; };
    }, { once: true });
  });
  await ready();
  assert.equal(await pressSportyBetBetslipKey(page, 'Enter', state()), 'handled');
  assert.equal(await page.evaluate(() => submissions), 1);
  assert.equal(await page.evaluate(() => window.confirmed), undefined);
  assert.equal(await pressSportyBetBetslipKey(page, 'Enter', state()), 'blocked');
  await page.$eval('[data-op="betslip-confirm"]', button => { button.disabled = false; });
  assert.equal(await pressSportyBetBetslipKey(page, 'Enter', state()), 'handled');
  assert.equal(await page.evaluate(() => window.confirmed), true);
  assert.equal(await page.evaluate(() => submissions), 1);
});
test('blocks a back key when SportyBet disables the confirmation Cancel control', async () => {
  const page = await phone();
  await showBetConfirmation(page);
  await page.$eval('[data-op="betslip-confirm-cancel"]', cancel => cancel.classList.add('disabled'));
  assert.equal(await pressSportyBetBetslipKey(page, 'Backspace'), 'blocked');
  assert.equal(await pressSportyBetBetslipKey(page, 'Delete'), 'blocked');
  assert.ok(await page.$('[data-op="betslip-confirm-wrap"]'));
  assert.equal(await page.evaluate(() => window.confirmed), undefined);
});
test('rejects invalid configuration at the HTTP boundary', async () => {
  for (const body of [{ enabled: true, targetProfit: 0, targetAccounts: ['acc_1'] }, { enabled: true, targetProfit: -1, targetAccounts: ['acc_1'] }, { enabled: true, targetProfit: '1000', targetAccounts: ['acc_1'] }, { enabled: true, targetProfit: 1000, targetAccounts: [] }, { enabled: true, targetProfit: 1000, targetAccounts: ['unknown'] }, { enabled: 'true', targetProfit: 1000, targetAccounts: ['acc_1'] }]) {
    const response = await fetch(base + '/live-staking', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).success, false);
  }
  for (const maxBet of [0, -1, 0.001, 1e30, '20000', null, [], { amount: 20000 }]) {
    const response = await fetch(base + '/live-staking', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false, maxBet, targetAccounts: ['acc_1'] })
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /max bet/i);
  }
  assert.equal(staking.snapshot().maxBet, 20000);
});
test('waits for an account that is launched after auto-fill is enabled', async () => {
  enable();
  await phone();
  await ready();
  assert.equal(state().stake, 12500);
});
test('honors the quick-stake field’s minimum and maximum without changing the amount', async () => {
  const page = await phone('acc_1', 2, true);
  await page.$eval('[data-op="betslip-single-stake"]', field => { field.min = '1000'; });
  enable(1);
  let minimumReason;
  await waitFor(() => {
    const current = state();
    if (current.status !== 'paused' || !/allowed amounts/.test(current.reason)) return false;
    minimumReason = current.reason;
    return true;
  }, 'minimum stake was ignored');
  assert.equal(await page.$eval('[data-op="betslip-single-stake"]', field => field.value), '123');
  assert.match(minimumReason, /allowed amounts/);
  await page.$eval('[data-op="betslip-single-stake"]', field => { field.min = '1'; field.max = '10000'; });
  enable(25000);
  await waitFor(() => state().status === 'paused' && state().stake === 20000, 'maximum stake was ignored');
  assert.equal(await page.$eval('[data-op="betslip-single-stake"]', field => field.value), '123');
});
test('abandons a stale price if odds change during keypad entry', async () => {
  const page = await phone();
  await page.$eval('[data-key="1"]', key => key.addEventListener('click', () => setOdds(2.5), { once: true }));
  enable();
  await waitFor(() => state().status === 'ready' && state().odds === 2.5, 'mid-entry odds were not recalculated');
  assert.equal(state().stake, 666.67);
  assert.equal(await page.evaluate(() => submissions), 0);
});
test('stops an in-progress keypad entry when auto-fill is disabled', async () => {
  const page = await phone();
  await page.exposeFunction('stopAutoFill', () => staking.configure({ enabled: false, targetAccounts: ['acc_1'] }));
  await page.$eval('[data-key="clear"]', key => key.addEventListener('click', () => window.stopAutoFill(), { once: true }));
  enable();
  await waitFor(() => !staking.snapshot().enabled, 'in-progress auto-fill did not stop');
  await pause(100);
  const amount = await page.evaluate(() => window.amount);
  await pause(250);
  assert.equal(await page.evaluate(() => window.amount), amount);
  assert.equal(state().status, 'off');
  assert.equal(await page.evaluate(() => submissions), 0);
});
test('serializes stake filling with interactions already queued for the account', async () => {
  const page = await phone();
  sessions.get('acc_1').actionQueue = pause(300).then(() => page.evaluate(() => setOdds(4)));
  enable();
  await ready();
  assert.equal(state().odds, 4);
  assert.equal(state().stake, 333.33);
});
test('dashboard navigates pages, keeps phone settings, and mirrors the paired layout', async t => {
  const phonePage = await phone();
  await phone('acc_2');
  staking.configure({ enabled: false, targetAccounts: ['acc_1'] });
  const root = path.resolve(__dirname, '../../frontend');
  const load = name => import(pathToFileURL(require.resolve(name, { paths: [root] })).href);
  const { createServer } = await load('vite');
  const react = (await load('@vitejs/plugin-react')).default;
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'sportybot-vite-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const vite = await createServer({
    configFile: false,
    root,
    cacheDir,
    plugins: [{
      name: 'dashboard-fixture-entry',
      enforce: 'pre',
      transform(_source, id) {
        if (id !== path.join(root, 'src/main.jsx')) return;
        return `import { StrictMode } from 'react'; import { createRoot } from 'react-dom/client'; import './index.css'; import App from './App.jsx'; createRoot(document.getElementById('root')).render(<StrictMode><App /></StrictMode>);`;
      }
    }, react()],
    server: { host: '127.0.0.1', port: 0 },
    optimizeDeps: { noDiscovery: true, include: ['react', 'react-dom/client', 'react/jsx-dev-runtime'] },
    define: { 'import.meta.env.VITE_API_BASE': JSON.stringify(base) }
  });
  const ui = await browser.newPage();
  const errors = [];
  ui.on('pageerror', error => errors.push(error.message));
  try {
    await vite.listen();
    await ui.setViewport({ width: 1600, height: 1000 });
    await ui.goto('http://127.0.0.1:' + vite.httpServer.address().port);
    await ui.waitForSelector('.phone-screen-container.connected');
    await waitFor(() => [...wss.clients].some(client => client.readyState === WebSocket.OPEN), 'dashboard did not connect to the frame socket');
    const frame = Buffer.concat([Buffer.from('acc_1   '), Buffer.from(await phonePage.screenshot({ type: 'jpeg' }))]);
    for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(frame);
    await ui.waitForFunction(() => document.querySelector('main img')?.naturalWidth > 0);
    assert.equal(await ui.$('.phones-viewport button, .phones-viewport .live-stake-panel, .phones-viewport .account-stats'), null);
    await ui.$eval('.phone-screen-container.connected', tile => {
      const screen = tile.getBoundingClientRect();
      const stream = tile.querySelector('img').getBoundingClientRect();
      if (!['x', 'y', 'width', 'height'].every(key => screen[key] === stream[key])) throw new Error('Live view did not fill the phone tile');
      if (Math.abs(screen.width * 852 / 393 - screen.height) > 0.05) throw new Error('Desktop tile did not preserve the 393 × 852 canvas ratio');
    });
    const desktop = await ui.evaluate(() => {
      const panel = document.querySelector('.control-panel').getBoundingClientRect();
      const screens = document.querySelector('.phones-viewport').getBoundingClientRect();
      return { panelWidth: panel.width, panelRight: panel.right, screensLeft: screens.left };
    });
    assert(desktop.panelWidth > 0 && desktop.panelRight === desktop.screensLeft);
    assert.equal(await ui.$eval('.phones-viewport', grid => getComputedStyle(grid).overflowY), 'scroll');
    assert.equal(await ui.$('dialog, .burger-btn'), null);
    assert.equal(await ui.$eval('.panel-nav [aria-current="page"]', link => link.textContent), 'Home');
    scrollInputs.length = 0;
    const dispatchTimes = await ui.$eval('.phone-screen-container.connected', async tile => {
      const { x, y, width, height } = tile.getBoundingClientRect();
      const fetch = window.fetch;
      const times = [];
      window.fetch = (...args) => {
        if (args[0].endsWith('/interact/acc_1')) times.push(performance.now());
        return fetch(...args);
      };
      try {
        for (let i = 0; i < 20; i++) {
          tile.dispatchEvent(new WheelEvent('wheel', { bubbles: true, clientX: Math.round(x + width * 123 / 393), clientY: Math.round(y + height * 456 / 852), deltaY: 11 }));
          await new Promise(resolve => setTimeout(resolve, 8));
        }
        await new Promise(resolve => setTimeout(resolve, 100));
        return times;
      } finally {
        window.fetch = fetch;
      }
    });
    await waitFor(() => scrollInputs.reduce((total, input) => total + input.deltaY, 0) === 220, 'dashboard lost wheel movement');
    assert(dispatchTimes.length > 1);
    assert(dispatchTimes.slice(1).every((at, i) => at - dispatchTimes[i] >= 31), 'wheel commands were sent too close together');
    assert(scrollInputs.every(input => input.id === 'acc_1' && Math.abs(input.x - 123) <= 1 && Math.abs(input.y - 456) <= 1));
    await ui.click('.panel-nav a[href="#accounts"]');
    await ui.waitForSelector('#account-settings-title', { visible: true });
    assert.equal(await ui.$eval('.phones-viewport', grid => grid.hidden), true);
    await ui.click('.account-settings summary');
    const account = await ui.$eval('.account-settings[open]', element => element.textContent);
    for (const item of ['Ready', 'Very fast', '42 ms', '1.5 Mbps', '30 fps', '4.5 MB', 'Include in Mirror and auto-fill']) assert(account.includes(item), item);
    await ui.click('.panel-nav a[href="#auto-fill"]');
    await ui.waitForSelector('#auto-fill-title', { visible: true });
    await ui.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent === 'Start auto-fill' && !button.disabled));
    assert.equal(await ui.$eval('#panel-max-bet', element => element.value), '20000');
    await ui.$eval('#panel-max-bet', element => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, '18000'); element.dispatchEvent(new Event('input', { bubbles: true })); });
    await waitFor(() => staking.snapshot().maxBet === 18000, 'dashboard did not save the edited max bet');
    assert.equal(staking.snapshot().enabled, false);
    await ui.$eval('#panel-profit-target', element => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, '1200'); element.dispatchEvent(new Event('input', { bubbles: true })); });
    await ready();
    assert.equal(staking.snapshot().targetProfit, 1200);
    await ui.waitForFunction(() => document.querySelector('.live-stake-panel.ready')?.textContent.includes('15,000'));
    await ui.$eval('#panel-profit-target', element => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, '2000'); element.dispatchEvent(new Event('input', { bubbles: true })); });
    await waitFor(() => state().status === 'ready' && state().stake === 18000, 'dashboard did not cap the calculated stake');
    await ui.$eval('#panel-max-bet', element => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, '20000'); element.dispatchEvent(new Event('input', { bubbles: true })); });
    await waitFor(() => state().status === 'ready' && state().stake === 20000, 'dashboard max bet edit did not update the stake');
    await ui.$eval('#panel-profit-target', element => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, '1000'); element.dispatchEvent(new Event('input', { bubbles: true })); });
    await waitFor(() => state().status === 'ready' && state().stake === 12500, 'dashboard profit reset did not update the stake');
    await ui.$eval('#panel-max-bet', element => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, '0'); element.dispatchEvent(new Event('input', { bubbles: true })); });
    await waitFor(() => !staking.snapshot().enabled, 'invalid max bet did not pause auto-fill');
    assert.equal(staking.snapshot().maxBet, 20000);
    await ui.$eval('#panel-max-bet', element => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, '20000'); element.dispatchEvent(new Event('input', { bubbles: true })); });
    await ready();
    assert.equal((await ui.content()).includes('Booking Code'), false);
    assert.equal((await ui.content()).includes('Place LIVE'), false);
    await ui.evaluate(() => [...document.querySelectorAll('button')].find(button => button.textContent === 'Stop auto-fill').click());
    await waitFor(() => !staking.snapshot().enabled, 'dashboard did not stop auto-fill');
    await phonePage.evaluate(() => setOdds(2));
    await pause(300);
    assert.equal(await phonePage.evaluate(() => amount), '12500');
    await ui.click('.panel-nav a[href="#settings"]');
    await ui.waitForSelector('.device-settings', { visible: true });
    assert.equal(await ui.$eval('.device-settings select', select => select.selectedOptions[0].textContent), 'iPhone 16');
    assert.equal(await ui.$eval('#phone-zoom', select => select.selectedOptions[0].textContent), 'Fit to window');
    await ui.select('#phone-zoom', '125');
    await ui.click('.panel-nav a[href="#home"]');
    await ui.waitForFunction(() => document.querySelector('main article').getBoundingClientRect().width === 491.25);
    await ui.click('.panel-nav a[href="#settings"]');
    await ui.waitForSelector('.device-settings', { visible: true });
    await ui.select('#phone-zoom', '100');
    await ui.click('.device-dimensions button');
    await ui.select('#phone-network', 'offline');
    await ui.select('#phone-save-data', 'on');
    await ui.click('.device-settings button[type="submit"]');
    await waitFor(() => phoneSettings.width === 852 && phoneSettings.height === 393 && phoneSettings.network === 'offline' && phoneSettings.saveData === 'on', 'rotated phone settings were not applied');
    await ui.click('.panel-nav a[href="#home"]');
    await ui.waitForFunction(() => document.querySelector('main article').getBoundingClientRect().width === 852);
    await ui.click('.panel-nav a[href="#settings"]');
    await ui.waitForSelector('.device-settings', { visible: true });
    await ui.select('#phone-zoom', 'fit');
    await ui.click('.device-dimensions button');
    await ui.select('#phone-network', 'none');
    await ui.select('#phone-save-data', 'default');
    await ui.click('.device-settings button[type="submit"]');
    await waitFor(() => phoneSettings.width === 393 && phoneSettings.height === 852 && phoneSettings.network === 'none' && phoneSettings.saveData === 'default', 'default phone settings were not restored');
    await ui.click('.panel-nav a[href="#activity"]');
    await ui.waitForFunction(() => document.querySelector('.panel-log-box').innerText.includes('Applied phone display and network settings.'));
    await ui.click('.panel-nav a[href="#accounts"]');
    await ui.waitForSelector('#account-settings-title', { visible: true });
    await ui.click('.account-settings:nth-child(2) summary');
    await ui.click('.account-settings:nth-child(2) input[type="checkbox"]');
    await waitFor(() => staking.snapshot().targetAccounts.includes('acc_2'), 'second phone was not selected');
    await ui.click('.panel-nav a[href="#settings"]');
    await ui.waitForSelector('.panel-options select', { visible: true });
    await ui.select('.panel-options select', 'phone-betano');
    await ui.click('.panel-nav a[href="#home"]');
    await ui.waitForSelector('.paired-layout', { visible: true });
    assert.deepEqual(await ui.$$eval('.paired-layout article', tiles => tiles.map(tile => tile.getAttribute('aria-label'))), ['Betano', 'acc_1']);
    scrollInputs.length = 0;
    await ui.$eval('.paired-layout article.connected', tile => {
      const rect = tile.getBoundingClientRect();
      tile.dispatchEvent(new WheelEvent('wheel', { bubbles: true, clientX: rect.left + 40, clientY: rect.top + 60, deltaY: 40 }));
    });
    await waitFor(() => scrollInputs.length === 2, 'paired phone did not mirror the hidden phone');
    assert.deepEqual(scrollInputs.map(input => input.id).sort(), ['acc_1', 'acc_2']);
    keyInputs.length = 0;
    await ui.focus('.paired-layout article.connected');
    await ui.keyboard.down('Enter');
    await ui.keyboard.down('Enter');
    await ui.keyboard.up('Enter');
    await waitFor(() => keyInputs.length === 2, 'Enter did not reach both mirrored SportyBet phones');
    assert.deepEqual(keyInputs.map(input => input.id).sort(), ['acc_1', 'acc_2']);
    await ui.click('.panel-nav a[href="#health"]');
    await ui.waitForFunction(() => document.querySelector('#mirror-delivery-title')?.parentElement.textContent.includes('2/2 delivered'));
    assert.match(await ui.$eval('#mirror-delivery-title', element => element.parentElement.textContent), /Key · Enter/);
    await ui.click('.panel-nav a[href="#home"]');
    await ui.waitForSelector('.paired-layout article.connected', { visible: true });
    await ui.focus('.paired-layout article.connected');
    for (const key of ['Backspace', 'Delete']) {
      keyInputs.length = 0;
      await showBetConfirmation(sessions.get('acc_1').page);
      await showBetConfirmation(sessions.get('acc_2').page);
      await ui.keyboard.down(key);
      await ui.keyboard.down(key);
      await ui.keyboard.up(key);
      await waitFor(() => keyInputs.length === 2, `${key} did not reach both mirrored SportyBet phones`);
      assert.deepEqual(keyInputs.sort((first, second) => first.id.localeCompare(second.id)), [
        { id: 'acc_1', key, result: 'handled' },
        { id: 'acc_2', key, result: 'handled' }
      ]);
      for (const [id, { page }] of sessions) {
        assert.equal(await page.$('[data-op="betslip-confirm-wrap"]'), null);
        assert.equal(await page.evaluate(() => window.confirmed), undefined);
        assert.equal(await page.$eval('[data-op="betslip-single-stake"]', field => field.textContent), id === 'acc_1' ? '12500' : '123');
      }
    }
    keyInputs.length = 0;
    await phonePage.$eval('#phone', field => {
      field.focus();
      field.setSelectionRange(5, 5);
    });
    await ui.keyboard.press('Backspace');
    await ui.keyboard.press('Delete');
    await waitFor(() => keyInputs.length === 4, 'editing keys did not reach both mirrored SportyBet phones');
    assert(keyInputs.every(input => input.result === 'native'));
    assert.equal(await phonePage.$eval('#phone', field => field.value), '080000000');
    await ui.click('.panel-nav a[href="#stream"]');
    await ui.waitForSelector('.stream-form input[type="url"]', { visible: true });
    await ui.type('.stream-form input[type="url"]', 'https://media.example.test/live/match.mp4');
    await ui.click('.stream-form button[type="submit"]');
    await ui.waitForSelector('.stream-player video');
    assert.equal(await ui.$eval('.phones-viewport', grid => grid.hidden), false);
    await ui.$$eval('.stream-toolbar button', buttons => buttons.find(button => button.textContent === 'Floating').click());
    await ui.click('.panel-nav a[href="#health"]');
    await ui.waitForSelector('.stream-workspace.stream-floating video');
    await ui.click('.stream-workspace .btn-danger');
    const desktopRows = [
      ['5', [['Betano', 'acc_1', 'acc_2', 'acc_3', 'acc_4']]],
      ['4', [['Betano', 'acc_1', 'acc_2', 'acc_3'], ['Betano', 'acc_4']]],
      ['3', [['Betano', 'acc_1', 'acc_2'], ['Betano', 'acc_3', 'acc_4']]],
      ['2', [['Betano', 'acc_1'], ['Betano', 'acc_2'], ['Betano', 'acc_3'], ['Betano', 'acc_4']]]
    ];
    const readPhoneGrid = () => ui.$eval('.phones-viewport', grid => {
      const tiles = [...grid.querySelectorAll('article')].map(tile => ({ name: tile.getAttribute('aria-label'), rect: tile.getBoundingClientRect() }));
      const rows = new Map();
      const overlaps = tiles.some(({ rect: first }, index) => tiles.slice(index + 1).some(({ rect: second }) =>
        first.left < second.right && second.left < first.right && first.top < second.bottom && second.top < first.bottom));
      for (const { name, rect } of tiles) {
        if (!rows.has(rect.top)) rows.set(rect.top, []);
        rows.get(rect.top).push({ name, left: rect.left });
      }
      return {
        rows: [...rows.values()].map(row => row.sort((a, b) => a.left - b.left).map(tile => tile.name)),
        overlaps,
        overflow: grid.scrollWidth - grid.clientWidth
      };
    });
    for (const [count, rows] of [...desktopRows, desktopRows[0]]) {
      await ui.click('.panel-nav a[href="#settings"]');
      await ui.waitForSelector('.panel-options select', { visible: true });
      await ui.select('.panel-options select', count);
      await ui.click('.panel-nav a[href="#home"]');
      await ui.waitForSelector('.phones-viewport', { visible: true });
      assert.deepEqual(await readPhoneGrid(), { rows, overlaps: false, overflow: 0 }, `Fit layout with ${count} phones per row`);
    }
    await ui.setViewport({ width: 320, height: 800 });
    await ui.waitForFunction(() => {
      const grid = document.querySelector('.phones-viewport');
      return grid.scrollWidth === grid.clientWidth && grid.querySelectorAll('article').length === 8;
    });
    assert.deepEqual(await readPhoneGrid(), { rows: desktopRows[3][1], overlaps: false, overflow: 0 });
    betanoConnected = true;
    await ui.waitForSelector('article[aria-label="Betano"] img');
    const betanoFrame = Buffer.concat([Buffer.from('acc_5   '), frame.subarray(8)]);
    for (const client of wss.clients) if (client.readyState === WebSocket.OPEN) client.send(betanoFrame);
    const waitForBetanoFrames = count => ui.waitForFunction(expectedCount => {
      const images = [...document.querySelectorAll('article[aria-label="Betano"] img')];
      return images.length === expectedCount && images.every(image => image.naturalWidth > 0 && image.src === images[0].src);
    }, {}, count);
    await waitForBetanoFrames(4);
    await ui.setViewport({ width: 1600, height: 1000 });
    await waitForBetanoFrames(1);
    await ui.setViewport({ width: 320, height: 800 });
    await waitForBetanoFrames(4);
    scrollInputs.length = 0;
    await ui.$$eval('article[aria-label="Betano"]', tiles => {
      const tile = tiles.at(-1);
      const rect = tile.getBoundingClientRect();
      tile.dispatchEvent(new WheelEvent('wheel', { bubbles: true, clientX: rect.left + 20, clientY: rect.top + 20, deltaY: 40 }));
    });
    await waitFor(() => scrollInputs.length === 1, 'repeated Betano tile did not send one wheel command');
    assert.equal(scrollInputs[0].id, 'acc_5');
    const narrow = await ui.evaluate(() => {
      const panel = document.querySelector('.control-panel');
      const screens = document.querySelector('.phones-viewport');
      return {
        panelBottom: panel.getBoundingClientRect().bottom,
        pageTop: document.querySelector('.dashboard-content').getBoundingClientRect().top,
        panelOverflow: panel.scrollWidth - panel.clientWidth,
        screensOverflow: screens.scrollWidth - screens.clientWidth
      };
    });
    assert.equal(narrow.panelBottom, narrow.pageTop);
    assert.equal(narrow.panelOverflow, 0);
    assert.equal(narrow.screensOverflow, 0);
    assert.deepEqual(errors, []);
    await ui.setRequestInterception(true);
    ui.on('request', request => {
      if (request.url() === base + '/status') {
        return request.respond({
          status: 200,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': new URL(ui.url()).origin, 'Access-Control-Allow-Credentials': 'true' },
          body: JSON.stringify({ accounts: accounts.map(account => ({ ...account, connected: false })) })
        });
      }
      return request.continue();
    });
    await ui.reload();
    await ui.waitForFunction(() => document.querySelector('.dashboard-content [role="alert"]')?.textContent.includes('older version'), { timeout: 2000 });
    assert.equal(await ui.evaluate(() => [...document.querySelectorAll('button')].find(button => button.textContent === 'Start auto-fill').disabled), true);
  } finally { await ui.close(); await vite.close(); }
});
