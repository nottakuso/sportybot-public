function calculateStake(targetProfit, odds) {
  if (![targetProfit, odds].every(value => typeof value === 'number' && Number.isFinite(value)) || targetProfit <= 0 || odds <= 1) return 0;
  const stake = Number((targetProfit / (odds - 1)).toFixed(2));
  return Number.isFinite(stake) && stake > 0 ? stake : 0;
}

function installLiveReader() {
  window.__sportyLiveAssistant?.disconnect();
  const rootSelector = '[data-op="fast-betslip-wrap"], .m-fast-betslip-wrap';
  const stakeSelector = '[data-op="betslip-single-stake"]';
  const visible = element => element && element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
  const money = text => {
    const value = String(text ?? '').replace(/NGN|₦|,/gi, '').trim();
    return /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)) ? Number(value) : null;
  };
  const text = element => element?.textContent.trim().replace(/\s+/g, ' ') || '';
  let last = '';
  let timer;
  let observer;
  let minimum = 0;
  const root = () => [...document.querySelectorAll(rootSelector)].find(visible);
  const read = () => {
    const panel = root();
    if (!panel) return { status: 'waiting', reason: 'Select a live market in SportyBet.' };
    const fields = [...panel.querySelectorAll(stakeSelector)].filter(visible);
    if (fields.length !== 1) return { status: 'paused', reason: 'Choose exactly one live selection.' };
    const field = fields[0];
    const selection = text(panel.querySelector('.m-outcome-desc'));
    const market = text(panel.querySelector('.sporty-picks-market-text, .m-desc .mr'));
    const event = text(panel.querySelector('.m-vs-desc'));
    const oddsNode = panel.querySelector('.m-outcome-odds');
    const odds = money(text(oddsNode));
    const identity = [location.pathname, event, market, selection].join('|');
    const base = { identity, selection: [selection, market].filter(Boolean).join(' · '), event, odds };
    if (!panel.querySelector('.m-icon-live')) return { ...base, status: 'paused', reason: 'Select a live betting market.' };
    if (!selection || !event || !odds || odds <= 1) return { ...base, status: 'paused', reason: 'Live odds are unavailable.' };
    const content = text(panel);
    const action = text(panel.querySelector('[data-op="single-placebet"], .place-bet'));
    if (/accept changes/i.test(action)) return { ...base, status: 'paused', reason: 'Odds changed. Review the changes in SportyBet.' };
    if (/suspended|unavailable|selection removed|market closed/i.test(content) || oddsNode.matches('.disabled, .m-disabled, [data-suspended="true"]')) {
      return { ...base, status: 'paused', reason: 'The live market is suspended or unavailable.' };
    }
    if (field.matches(':disabled, [readonly], [aria-disabled="true"]')) return { ...base, status: 'paused', reason: 'The stake field is not editable.' };
    const placeholder = field.matches('.m-input--placeholder') || (field instanceof HTMLInputElement && field.value === '');
    const hint = text(field).match(/min\.?\s*([\d,.]+)/i);
    minimum = hint ? money(hint[1]) || 0 : minimum;
    const stake = placeholder ? 0 : money(field instanceof HTMLInputElement ? field.value : text(field));
    const label = panel.querySelector('[data-cms-key="pot_win"]');
    const potential = panel.querySelector('[data-op="betslip-single-win-amount"]') || label?.parentElement.querySelector('.value');
    const potentialWin = money(text(potential));
    const warning = /log in to place bet/i.test(action) ? 'Stake filled. Log in to SportyBet before confirming.'
      : /insufficient|you need a balance|additional NGN/i.test(content) ? 'Stake filled. SportyBet reports insufficient balance.' : '';
    return { ...base, status: 'selected', stake, potentialWin, minimum: Number(field.min) || minimum, maximum: Number(field.max) || null, warning };
  };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const assistant = {
    revision: 0,
    read,
    async write(amount, expected, revision) {
      const check = () => {
        const state = read();
        if (assistant.revision !== revision) throw new Error('Auto-fill settings changed.');
        if (state.status !== 'selected' || state.identity !== expected.identity || state.odds !== expected.odds) throw new Error('The live selection or odds changed.');
        return [...root().querySelectorAll(stakeSelector)].find(visible);
      };
      const field = check();
      if (field instanceof HTMLInputElement) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, amount);
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        await tick();
      } else {
        field.click();
        await tick();
        const keyboard = () => [...root().querySelectorAll('[data-op="fast-betslip-keyboard"]')].find(visible);
        const key = value => {
          check();
          const element = [...(keyboard()?.querySelectorAll('.m-keyboard-key[data-key]') || [])].find(node => node.dataset.key === value && visible(node));
          if (!element) throw new Error('SportyBet keypad key is unavailable.');
          element.click();
        };
        key('clear');
        await tick();
        for (const digit of amount) {
          key(digit);
          await tick();
        }
      }
      check();
      if (read().stake !== Number(amount)) throw new Error('Stake verification mismatch. SportyBet did not accept the amount.');
      return read();
    },
    disconnect() {
      clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener('input', schedule, true);
      document.removeEventListener('change', schedule, true);
      document.removeEventListener('DOMContentLoaded', start);
    }
  };
  const emit = () => {
    const state = read();
    const encoded = JSON.stringify(state);
    if (encoded === last) return;
    last = encoded;
    window.__sportyLiveState(state).catch(error => console.error('Live stake monitor:', error.message));
  };
  function schedule() {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      emit();
    }, 60);
  }
  function start() {
    observer = new MutationObserver(records => {
      if (records.some(record => record.target.parentElement?.closest(rootSelector) || record.target.closest?.(rootSelector) ||
        (record.type === 'attributes' && record.target.querySelector(rootSelector)) ||
        [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1 && (node.matches(rootSelector) || node.querySelector(rootSelector))))) schedule();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'disabled', 'readonly', 'aria-disabled', 'data-suspended', 'min', 'max', 'value'] });
    document.addEventListener('input', schedule, true);
    document.addEventListener('change', schedule, true);
    emit();
  }
  window.__sportyLiveAssistant = assistant;
  if (document.documentElement) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

function createLiveStaking(sessions, accounts, onChange = () => {}) {
  const instanceId = require('node:crypto').randomUUID();
  const entries = new Map(accounts.map(({ id }) => [id, { revision: 0, running: false, dirty: false, session: null, timer: null, failure: null, view: { status: 'off', reason: 'Auto-fill is off.' } }]));
  let settings = { enabled: false, targetProfit: 7500, maxBet: 20000, targetAccounts: [...entries.keys()] };
  let version = 0;
  const snapshot = () => ({ ...settings, instanceId, version, accounts: Object.fromEntries([...entries].map(([id, entry]) => [id, { ...entry.view }])) });
  const selected = id => settings.enabled && settings.targetAccounts.includes(id);
  function update(id, value) {
    const entry = entries.get(id);
    const view = { ...value, enabled: selected(id), targetProfit: settings.targetProfit, maxBet: settings.maxBet };
    if (JSON.stringify(view) === JSON.stringify(entry.view)) return;
    entry.view = view;
    version++;
    onChange(snapshot());
  }
  const validSession = (id, session) => sessions.get(id) === session && session?.browser?.connected && !session.page.isClosed();
  async function reconcile(id, session) {
    const entry = entries.get(id);
    const revision = entry.revision;
    const current = () => selected(id) && revision === entry.revision && validSession(id, session);
    if (!current()) return;
    const state = await session.page.evaluate(currentRevision => {
      const assistant = window.__sportyLiveAssistant;
      if (!assistant) return null;
      assistant.revision = Math.max(assistant.revision, currentRevision);
      return assistant.read();
    }, revision);
    if (!current()) return;
    if (!state) return update(id, { status: 'waiting', reason: 'Waiting for the live page…' });
    if (state.status !== 'selected') return update(id, state);
    const { targetProfit, maxBet } = settings;
    const profitStake = calculateStake(targetProfit, state.odds);
    const stake = Math.min(profitStake, maxBet);
    const capped = profitStake > maxBet;
    const expectedProfit = capped ? stake * (state.odds - 1) : targetProfit;
    const key = JSON.stringify([state.identity, state.odds, targetProfit, maxBet]);
    const base = { identity: state.identity, selection: state.selection, event: state.event, odds: state.odds, stake, potentialWin: null, actualProfit: null };
    if (!stake || stake < state.minimum || (state.maximum && stake > state.maximum)) {
      return update(id, { ...base, status: 'paused', reason: 'The calculated stake is outside SportyBet’s allowed amounts.' });
    }
    const tolerance = Math.max(0.02, (state.odds - 1) * 0.005 + 0.005);
    const verified = value => value.status === 'selected' && value.identity === state.identity && value.odds === state.odds && value.stake === stake &&
      value.potentialWin !== null && Math.abs(value.potentialWin - stake - expectedProfit) <= tolerance;
    const readyReason = capped ? 'Max bet reached. Confirm the bet yourself in SportyBet.' : 'Stake verified. Confirm the bet yourself in SportyBet.';
    const ready = value => update(id, { ...base, potentialWin: value.potentialWin, actualProfit: Number((value.potentialWin - stake).toFixed(2)), status: value.warning ? 'paused' : 'ready', reason: value.warning || readyReason });
    if (verified(state)) {
      entry.failure = null;
      return ready(state);
    }
    if (entry.failure?.key === key) return update(id, { ...base, status: 'error', reason: entry.failure.reason });
    update(id, { ...base, status: 'updating', reason: 'Filling and verifying the live stake…' });
    try {
      await session.page.evaluate(({ stake, state, revision }) => window.__sportyLiveAssistant.write(String(stake), state, revision), { stake, state, revision });
      const handle = await session.page.waitForFunction(({ identity, odds, stake, expectedProfit, tolerance, revision }) => {
        const assistant = window.__sportyLiveAssistant;
        const value = assistant.read();
        if (assistant.revision !== revision || value.status !== 'selected' || value.identity !== identity || value.odds !== odds) return value;
        return value.stake === stake && value.potentialWin !== null && Math.abs(value.potentialWin - stake - expectedProfit) <= tolerance ? value : false;
      }, { polling: 50, timeout: 2500 }, { identity: state.identity, odds: state.odds, stake, expectedProfit, tolerance, revision });
      const result = await handle.jsonValue();
      await handle.dispose();
      if (!current()) return;
      if (!verified(result)) {
        entry.dirty = true;
        return update(id, { ...result, status: result.status === 'selected' ? 'updating' : result.status, reason: result.reason || 'Live odds changed. Recalculating…' });
      }
      entry.failure = null;
      ready(result);
    } catch (error) {
      if (!current()) return;
      const latest = await session.page.evaluate(() => window.__sportyLiveAssistant.read());
      if (!current()) return;
      if (latest.identity !== state.identity || latest.odds !== state.odds || latest.status !== 'selected') {
        entry.dirty = true;
        return update(id, latest);
      }
      const reason = error.name === 'TimeoutError' ? 'Potential win verification failed. Review the amount in SportyBet.' : error.message;
      entry.failure = { key, identity: state.identity, odds: state.odds, reason };
      update(id, { ...base, status: 'error', reason });
    }
  }
  function schedule(id) {
    const entry = entries.get(id);
    if (!selected(id) || !entry.session) return;
    entry.dirty = true;
    if (entry.running || entry.timer !== null) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (entry.running || !selected(id)) return;
      const session = entry.session;
      if (!validSession(id, session)) return;
      entry.running = true;
      entry.dirty = false;
      const run = () => reconcile(id, session);
      const queued = (session.actionQueue || Promise.resolve()).then(run, run);
      session.actionQueue = queued.catch(error => {
        if (validSession(id, session) && selected(id)) update(id, { status: 'error', reason: error.message });
      }).finally(() => {
        entry.running = false;
        if (entry.dirty) schedule(id);
      });
    }, 50);
  }
  async function syncRevision(id, session) {
    const entry = entries.get(id);
    await session.page.evaluate(revision => {
      const assistant = window.__sportyLiveAssistant;
      if (assistant) assistant.revision = Math.max(assistant.revision, revision);
    }, entry.revision);
    schedule(id);
  }
  async function attach(id, session) {
    const entry = entries.get(id);
    entry.session = session;
    await session.page.exposeFunction('__sportyLiveState', state => {
      if (!validSession(id, session)) return;
      if (entry.failure && (state.status !== 'selected' || state.identity !== entry.failure.identity || state.odds !== entry.failure.odds)) entry.failure = null;
      if (selected(id) && state.status !== 'selected') update(id, state);
      else if (selected(id) && (entry.view.identity !== state.identity || entry.view.odds !== state.odds || entry.view.stake !== state.stake || entry.view.potentialWin !== state.potentialWin)) {
        update(id, { selection: state.selection, event: state.event, odds: state.odds, status: 'updating', reason: 'Checking the live selection…' });
      }
      schedule(id);
    });
    session.page.on('framenavigated', frame => {
      if (frame !== session.page.mainFrame() || !validSession(id, session)) return;
      entry.revision++;
      entry.failure = null;
      if (selected(id)) update(id, { status: 'waiting', reason: 'Waiting for the live page…' });
      schedule(id);
    });
    session.page.on('domcontentloaded', () => {
      syncRevision(id, session).catch(error => { if (validSession(id, session)) update(id, { status: 'error', reason: error.message }); });
    });
    await session.page.evaluateOnNewDocument(installLiveReader);
    await session.page.evaluate(installLiveReader);
    await syncRevision(id, session);
  }
  function detach(id, session) {
    const entry = entries.get(id);
    if (entry.session !== session) return;
    clearTimeout(entry.timer);
    entry.timer = null;
    entry.revision++;
    entry.session = null;
    entry.failure = null;
    update(id, { status: selected(id) ? 'waiting' : 'off', reason: selected(id) ? 'Launch this account to auto-fill its live stake.' : 'Auto-fill is off.' });
  }
  function configure(value) {
    const { enabled, targetProfit, maxBet = settings.maxBet, targetAccounts } = value || {};
    if (typeof enabled !== 'boolean' || !Array.isArray(targetAccounts) || targetAccounts.some(id => !entries.has(id)) || (enabled && !targetAccounts.length)) throw new Error('Choose valid accounts for auto-fill.');
    if (enabled && (typeof targetProfit !== 'number' || !Number.isFinite(targetProfit) || targetProfit <= 0)) throw new Error('Enter a profit target above zero.');
    if (typeof maxBet !== 'number' || !Number.isFinite(maxBet) || maxBet < 0.01 || maxBet > Number.MAX_SAFE_INTEGER / 100 || Number(maxBet.toFixed(2)) !== maxBet) {
      throw new Error('Enter a valid max bet of at least ₦0.01 with up to two decimal places.');
    }
    const next = { enabled, targetProfit: enabled ? targetProfit : settings.targetProfit, maxBet, targetAccounts: [...new Set(targetAccounts)] };
    if (JSON.stringify(next) === JSON.stringify(settings)) return snapshot();
    settings = next;
    for (const [id, entry] of entries) {
      entry.revision++;
      entry.failure = null;
      update(id, { status: selected(id) ? 'waiting' : 'off', reason: selected(id) ? 'Select a live market in SportyBet.' : 'Auto-fill is off.' });
      if (entry.session) syncRevision(id, entry.session).catch(error => { if (selected(id)) update(id, { status: 'error', reason: error.message }); });
    }
    return snapshot();
  }
  return { snapshot, configure, attach, detach };
}

async function pressSportyBetBetslipKey(page, key, liveStake) {
  return page.evaluate((key, expected) => {
    const visible = element => element?.getClientRects().length && getComputedStyle(element).visibility === 'visible';
    const label = element => element.textContent.trim().replace(/\s+/g, ' ');
    const disabled = ':disabled, [aria-disabled="true"], [inert], .disabled, .bet-disabled, .bet-accept-change';
    const activate = control => {
      if (!control || control.closest(disabled)) return false;
      const rect = control.getBoundingClientRect();
      if (!control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return false;
      control.click();
      return true;
    };
    const dialog = [...document.querySelectorAll('[data-op="betslip-confirm-wrap"]')].find(visible);
    if (dialog) {
      if (key !== 'Enter') {
        const cancel = [...dialog.querySelectorAll('[data-op="betslip-confirm-cancel"]')].find(visible);
        return activate(cancel) ? 'handled' : 'blocked';
      }
      const confirm = [...dialog.querySelectorAll('[data-op="betslip-confirm"]')].find(visible);
      return confirm && /^confirm$/i.test(label(confirm)) && activate(confirm) ? 'handled' : 'blocked';
    }
    if (key !== 'Enter') return 'native';
    if (document.activeElement?.matches('input:not([data-op="betslip-single-stake"]), textarea, select, [contenteditable="true"]')) return 'native';
    const actions = [...document.querySelectorAll('[data-op="single-placebet"]')].filter(visible);
    if (!actions.length) return 'native';
    if (actions.length !== 1 || !/^place bet$/i.test(label(actions[0]))) return 'blocked';
    const action = actions[0];
    if (expected?.enabled && action.closest('[data-op="fast-betslip-wrap"], .m-fast-betslip-wrap')) {
      const actual = window.__sportyLiveAssistant?.read();
      if (expected.status !== 'ready' || actual?.status !== 'selected' || actual.warning ||
        actual.identity !== expected.identity || actual.odds !== expected.odds || actual.stake !== expected.stake || actual.potentialWin !== expected.potentialWin) return 'blocked';
    }
    const control = action.closest('button, [role="button"], .place-bet') || action;
    return activate(control) ? 'handled' : 'blocked';
  }, key, liveStake);
}

module.exports = { calculateStake, installLiveReader, createLiveStaking, pressSportyBetBetslipKey };
