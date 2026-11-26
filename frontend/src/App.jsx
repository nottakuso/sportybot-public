import { useState, useEffect, useRef } from 'react';
import { API_BASE, WS_URL, dashboardFetch } from './api';
import { PricingPage, ProfilePage } from './DashboardPages';
import CashoutPage from './CashoutPage';
import { ConnectionSignal } from './PhoneStatus';
import { CASHOUT_ACCOUNTS, phoneState, phoneStateLabel } from './phoneState';
import PhoneSetups, { PhoneNameEditor } from './PhoneSetups';
import HealthCenter from './HealthCenter';
import StreamWorkspace from './StreamWorkspace';
import logo from './assets/sb-investors.png';
import './App.css';

const latestStaking = (previous, next) => previous.instanceId !== next.instanceId || next.version >= previous.version ? next : previous;

const SPORTYBET = 'SportyBet';
const SPORTYBET_SHORTCUTS = ['Enter', 'Backspace', 'Delete'];
const SPORTYBET_ACCOUNTS = [1, 2, 3, 4].map(number => ({
  id: `acc_${number}`, name: `Account ${number}`, site: SPORTYBET, connected: false, hasStream: false
}));
const ALTERNATE_PHONE_ID = 'acc_5';
const DEFAULT_ALTERNATE_PHONE = { id: ALTERNATE_PHONE_ID, name: 'Betano', site: 'Betano', connected: false, hasStream: false };
const DEFAULT_ACCOUNTS = [...SPORTYBET_ACCOUNTS, DEFAULT_ALTERNATE_PHONE];
const COLUMN_OPTIONS = [5, 4, 3, 2];
const COMPACT_PHONE_GRID_WIDTH = 500;
const PHONE_GRID_GAP = 10;
const PAIRED_LAYOUT = 'phone-betano';
const PHONE_VIEWPORT = { width: 393, height: 852 };
const DEFAULT_MAX_BET = 20000;
const ZOOM_OPTIONS = ['fit', '50', '75', '100', '125', '150', '200'];
const PANEL_SECTIONS = [
  ['home', 'Home'], ['stream', 'Stream'], ['health', 'Health'], ['accounts', 'Accounts'], ['settings', 'Settings'], ['auto-fill', 'Auto-fill'],
  ['activity', 'Activity'], ['profile', 'Profile'], ['cashout', 'Cashout'], ['pricing', 'Pricing']
];
// Chromium can discard discrete wheel gestures sent closer together.
const SCROLL_INTERVAL_MS = 1000 / 30;
const accountSite = account => account?.site ?? SPORTYBET;
const interactionClock = () => window.performance.now();

function currentPanelSection() {
  const section = window.location.hash.slice(1);
  return PANEL_SECTIONS.some(([id]) => id === section) ? section : 'home';
}

function flushPhoneScroll(buffer, accId, sendInteract) {
  if (!buffer?.pending) return;
  const { x, y, deltaX, deltaY } = buffer.pending;
  clearTimeout(buffer.timer);
  buffer.timer = null;
  buffer.pending = null;
  if (deltaX || deltaY) {
    buffer.lastSent = performance.now();
    void sendInteract(accId, { action: 'scroll', x, y, deltaX, deltaY });
  }
}

function queuePhoneScroll(buffers, accId, input, sendInteract) {
  let buffer = buffers.get(accId);
  if (!buffer) {
    buffer = { lastSent: -Infinity, timer: null, pending: null };
    buffers.set(accId, buffer);
  }
  if (!buffer.pending) buffer.pending = { x: input.x, y: input.y, deltaX: 0, deltaY: 0 };
  buffer.pending.deltaX += input.deltaX;
  buffer.pending.deltaY += input.deltaY;
  if (buffer.timer === null) {
    const remaining = buffer.lastSent + SCROLL_INTERVAL_MS - performance.now();
    if (remaining <= 0) flushPhoneScroll(buffer, accId, sendInteract);
    else buffer.timer = setTimeout(() => flushPhoneScroll(buffer, accId, sendInteract), Math.ceil(remaining));
  }
}

export default function App({ onSignOut, signOutError, user, sessionExpiresAt }) {
  const [accounts, setAccounts] = useState(DEFAULT_ACCOUNTS);
  const [alternateProviders, setAlternateProviders] = useState([]);
  const [savingProvider, setSavingProvider] = useState(false);
  const providerRevision = useRef(0);
  const pushedStatus = useRef(false);
  const statusRequest = useRef(0);
  const [planData, setPlanData] = useState(null);
  const [planError, setPlanError] = useState('');
  const [selectedAccs, setSelectedAccs] = useState(() => Object.fromEntries(SPORTYBET_ACCOUNTS.map(account => [account.id, true])));

  const [runHeadless, setRunHeadless] = useState(true);
  const [section, setSection] = useState(currentPanelSection);
  const pageRef = useRef(null);

  const [profit, setProfit] = useState(7500);
  const [maxBetInput, setMaxBetInput] = useState(DEFAULT_MAX_BET);
  const [autoFillEnabled, setAutoFillEnabled] = useState(false);
  const [staking, setStaking] = useState({ version: -1, accounts: {} });
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [configurationError, setConfigurationError] = useState('');
  const [backendError, setBackendError] = useState('');
  const [betActionError, setBetActionError] = useState('');
  const settingsLoadedRef = useRef(false);

  const [quickTexts, setQuickTexts] = useState({});

  // Touch visual ripples for immediate feedback
  const [ripples, setRipples] = useState({});

  const [mirrorMode, setMirrorMode] = useState(false);
  const [deliveries, setDeliveries] = useState([]);
  const deliverySequence = useRef(0);
  const [streamMode, setStreamMode] = useState('split');
  const [streamPlaying, setStreamPlaying] = useState(false);

  const [viewport, setViewport] = useState(PHONE_VIEWPORT);
  const [phoneSettings, setPhoneSettings] = useState(null);
  const [phoneDraft, setPhoneDraft] = useState(null);
  const [applyingPhoneSettings, setApplyingPhoneSettings] = useState(false);
  const [phoneSettingsError, setPhoneSettingsError] = useState('');
  const [zoom, setZoom] = useState(() => {
    const saved = localStorage.getItem('phoneZoom');
    return ZOOM_OPTIONS.includes(saved) ? saved : 'fit';
  });
  const [columns, setColumns] = useState(() => {
    const saved = localStorage.getItem('phoneColumns');
    if (saved === PAIRED_LAYOUT) return saved;
    const count = Number(saved);
    return COLUMN_OPTIONS.includes(count) ? count : COLUMN_OPTIONS[0];
  });
  const membership = planData?.membership;
  const currentPlan = planData?.plans.find(plan => plan.id === membership?.planId);
  const phoneAccess = !planData?.configured || membership?.active === true;
  const mirrorAllowed = !planData?.configured || (phoneAccess && currentPlan?.mirror);
  const alternateAllowed = !planData?.configured || (phoneAccess && currentPlan?.betano);
  const pairedLayout = columns === PAIRED_LAYOUT && alternateAllowed && mirrorAllowed;
  const mirrorEnabled = mirrorAllowed && (mirrorMode || pairedLayout);
  const gridRef = useRef(null);
  const [gridSize, setGridSize] = useState(null);

  const scrollBuffers = useRef(new Map());
  const phonePointer = useRef(null);

  // Live video over WebSocket: <img> elements are updated directly (no React re-render per frame)
  const imgRefs = useRef(new Map());
  const frameUrls = useRef({});
  const [frameReady, setFrameReady] = useState({});
  const [netStats, setNetStats] = useState({});
  const [wsConnected, setWsConnected] = useState(false);
  const [tabVisible, setTabVisible] = useState(!document.hidden);

  // Loading & Logs
  const [isInitializing, setIsInitializing] = useState(false);
  const [logs, setLogs] = useState([
    { time: new Date().toLocaleTimeString(), type: 'info', text: 'Choose a live market, then enable profit auto-fill.' }
  ]);

  const logsRef = useRef(null);

  const addLog = (type, text) => {
    setLogs(prev => [...prev.slice(-199), { time: new Date().toLocaleTimeString(), type, text }]);
  };

  useEffect(() => {
    const controller = new AbortController();
    async function readPlan() {
      try {
        const result = await dashboardFetch(`${API_BASE}/plans`, { signal: controller.signal });
        if (!result.ok) throw new Error('Plan access could not be loaded. Reload to try again.');
        const data = await result.json();
        if (!controller.signal.aborted) {
          setPlanData(data);
          setPlanError('');
        }
      } catch (error) {
        if (!controller.signal.aborted) setPlanError(error.message);
      }
    }
    void readPlan();
    return () => controller.abort();
  }, [sessionExpiresAt]);

  useEffect(() => {
    if (!membership?.active) return;
    let timer;
    function updateAtExpiry() {
      const remaining = membership.expiresAt - Date.now();
      if (remaining > 0) timer = setTimeout(updateAtExpiry, Math.min(2_147_483_647, remaining));
      else setPlanData(previous => previous?.membership === membership ? { ...previous, membership: { ...membership, active: false } } : previous);
    }
    timer = setTimeout(updateAtExpiry, Math.max(0, Math.min(2_147_483_647, membership.expiresAt - Date.now())));
    return () => clearTimeout(timer);
  }, [membership]);

  useEffect(() => {
    const panel = logsRef.current;
    if (section === 'activity' && panel) panel.scrollTop = panel.scrollHeight;
  }, [section, logs]);

  useEffect(() => {
    const changeSection = () => {
      setSection(currentPanelSection());
      if (pageRef.current) pageRef.current.scrollTop = 0;
    };
    window.addEventListener('hashchange', changeSection);
    return () => window.removeEventListener('hashchange', changeSection);
  }, []);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setGridSize({ width, height });
    });
    observer.observe(gridRef.current);
    return () => observer.disconnect();
  }, []);

  // Fetch account status
  const fetchStatus = async signal => {
    const revision = providerRevision.current;
    const request = ++statusRequest.current;
    try {
      const res = await dashboardFetch(`${API_BASE}/status`, { signal });
      if (!res.ok) throw new Error('Backend status unavailable.');
      if (res.ok) {
        const data = await res.json();
        if (request !== statusRequest.current) return;
        pushedStatus.current = data.pushedStatus === true;
        if (revision === providerRevision.current && Array.isArray(data.accounts)) {
          const hasAlternate = data.accounts.some(account => account.id === ALTERNATE_PHONE_ID);
          setAccounts(hasAlternate ? data.accounts : [...data.accounts, { ...DEFAULT_ALTERNATE_PHONE, requiresRestart: true }]);
          setAlternateProviders(data.alternateProviders ?? []);
        }
        if (data.viewport) setViewport(data.viewport);
        setPhoneSettings(data.phoneSettings ?? null);
        if (typeof data.staking?.instanceId !== 'string') {
          setBackendError('The backend is running an older version. Restart the backend to enable auto-fill.');
          settingsLoadedRef.current = false;
          setSettingsLoaded(false);
          setAutoFillEnabled(false);
          setStaking({ version: -1, accounts: {} });
          return;
        }
        if (data.staking) {
          setStaking(prev => latestStaking(prev, data.staking));
          if (settingsLoadedRef.current !== data.staking.instanceId) {
            settingsLoadedRef.current = data.staking.instanceId;
            setProfit(data.staking.targetProfit);
            setMaxBetInput(data.staking.maxBet ?? DEFAULT_MAX_BET);
            setAutoFillEnabled(data.staking.enabled);
            setSelectedAccs(Object.fromEntries((data.accounts ?? SPORTYBET_ACCOUNTS).filter(account => accountSite(account) === SPORTYBET)
              .map(account => [account.id, data.staking.targetAccounts.includes(account.id)])));
            setSettingsLoaded(true);
          }
        }
        setBackendError('');
      }
    } catch {
      if (!signal?.aborted && request === statusRequest.current) setBackendError('Cannot reach the backend. Start the backend to manage auto-fill.');
    }
  };

  useEffect(() => {
    let timer;
    let refreshing = false;
    const controller = new AbortController();
    async function refresh() {
      clearTimeout(timer);
      if (document.hidden || refreshing) return;
      refreshing = true;
      await fetchStatus(controller.signal);
      refreshing = false;
      if (!controller.signal.aborted) timer = setTimeout(refresh, pushedStatus.current ? 15000 : 2000);
    }
    function visibilityChanged() {
      setTabVisible(!document.hidden);
      void refresh();
    }
    timer = setTimeout(refresh, 0);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, []);

  useEffect(() => {
    const scrolls = scrollBuffers.current;
    return () => {
      for (const scroll of scrolls.values()) clearTimeout(scroll.timer);
      scrolls.clear();
    };
  }, []);

  // WebSocket: receives every phone's frames (binary) and network stats (JSON)
  useEffect(() => {
    let ws;
    let retryTimer;
    let statusTimer;
    let closed = false;
    const decoder = new TextDecoder();
    const urls = frameUrls.current;
    const reportView = () => {
      if (ws?.readyState === WebSocket.OPEN) {
        const viewing = !document.hidden && ['home', 'stream', 'accounts'].includes(currentPanelSection());
        ws.send(viewing ? 'view:on' : 'view:off');
      }
    };

    const connect = () => {
      ws = new WebSocket(WS_URL);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        setWsConnected(true);
        reportView();
        if (!document.hidden) void fetchStatus();
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (!closed) retryTimer = setTimeout(connect, 1500);
      };
      ws.onerror = () => ws.close();
      ws.onmessage = (evt) => {
        if (typeof evt.data === 'string') {
          try {
            const msg = JSON.parse(evt.data);
            if (msg.type === 'stats') setNetStats(msg.stats || {});
            if (msg.type === 'staking') setStaking(prev => latestStaking(prev, msg.state));
            if (msg.type === 'phone-status' && !document.hidden && !statusTimer) {
              statusTimer = setTimeout(() => {
                statusTimer = null;
                void fetchStatus();
              }, 120);
            }
          } catch { return; }
          return;
        }
        // Binary: [8-byte account id][jpeg]
        const accId = decoder.decode(new Uint8Array(evt.data, 0, 8)).trim();
        const url = URL.createObjectURL(new Blob([new Uint8Array(evt.data, 8)], { type: 'image/jpeg' }));
        const old = frameUrls.current[accId];
        frameUrls.current[accId] = url;
        for (const img of imgRefs.current.get(accId) ?? []) img.src = url;
        if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
        setFrameReady(prev => (prev[accId] ? prev : { ...prev, [accId]: true }));
      };
    };

    connect();
    window.addEventListener('hashchange', reportView);
    document.addEventListener('visibilitychange', reportView);
    return () => {
      closed = true;
      clearTimeout(retryTimer);
      clearTimeout(statusTimer);
      window.removeEventListener('hashchange', reportView);
      document.removeEventListener('visibilitychange', reportView);
      ws && ws.close();
      for (const id of Object.keys(urls)) {
        URL.revokeObjectURL(urls[id]);
        delete urls[id];
      }
    };
  }, []);

  // When a phone goes offline, forget its last frame so a relaunch shows "Loading" again
  useEffect(() => {
    accounts.forEach(acc => {
      if (!acc.connected && frameUrls.current[acc.id]) {
        URL.revokeObjectURL(frameUrls.current[acc.id]);
        delete frameUrls.current[acc.id];
        setFrameReady(prev => ({ ...prev, [acc.id]: false }));
      }
    });
  }, [accounts]);

  const attachPhoneImage = (accId, image) => {
    const images = imgRefs.current.get(accId) ?? new Set();
    imgRefs.current.set(accId, images);
    images.add(image);
    const url = frameUrls.current[accId];
    if (url && image.src !== url) image.src = url;
    return () => {
      images.delete(image);
      if (!images.size) imgRefs.current.delete(accId);
    };
  };

  const formatSpeed = (kbps) => {
    if (kbps == null) return '—';
    if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
    return `${kbps} kbps`;
  };

  const targetProfit = Number(profit);
  const validProfit = Number.isFinite(targetProfit) && targetProfit > 0;
  const maxBetSupported = typeof staking.maxBet === 'number';
  const maxBet = Number(maxBetInput);
  const validMaxBet = maxBet >= 0.01 && maxBet <= Number.MAX_SAFE_INTEGER / 100 && Number(maxBet.toFixed(2)) === maxBet;
  const activeSelectedCount = Object.values(selectedAccs).filter(Boolean).length;
  const readyAccounts = accounts.filter(account => account.connected && selectedAccs[account.id] && staking.accounts[account.id]?.status === 'ready');
  const totalOutlay = readyAccounts.reduce((sum, account) => sum + (staking.accounts[account.id].stake || 0), 0);
  const money = value => Number.isFinite(value) ? `₦${value.toLocaleString('en-NG', { maximumFractionDigits: 2 })}` : '—';

  const handleToggle = (id) => {
    setSelectedAccs(prev => ({ ...prev, [id]: !prev[id] }));
  };

  const changeProvider = async provider => {
    setSavingProvider(true);
    try {
      const response = await dashboardFetch(`${API_BASE}/alternate-provider`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save your sportsbook choice.');
      providerRevision.current++;
      setBetActionError('');
      await fetchStatus();
    } catch (error) {
      setBetActionError(error.message);
    } finally {
      setSavingProvider(false);
    }
  };

  // Launch all browsers
  const initAllBrowsers = async () => {
    setIsInitializing(true);
    addLog('info', `Launching phones (${runHeadless ? 'Headless embedded' : 'Native windows + embedded stream'})...`);
    try {
      const res = await dashboardFetch(`${API_BASE}/init-all`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ headless: runHeadless })
      });
      const data = await res.json();
      if (data.cancelled) {
        addLog('info', data.message);
      } else if (data.success) {
        setBetActionError('');
        addLog('success', data.message || 'Mobile workers online.');
      } else {
        addLog('fail', `Launch error: ${data.error || data.message}`);
        setBetActionError(data.error || data.message || 'Could not launch the phones.');
      }
      (data.results || []).forEach(r => {
        if (r.error) addLog('fail', `[${r.accId}] ${r.error}`);
      });
      fetchStatus();
    } catch {
      addLog('fail', 'Failed to reach backend port 5050.');
    } finally {
      setIsInitializing(false);
    }
  };

  // Launch single account
  const initSingleAccount = async (id) => {
    addLog('info', `Launching mobile view for ${id}...`);
    try {
      const res = await dashboardFetch(`${API_BASE}/init-account/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ headless: runHeadless })
      });
      const data = await res.json();
      if (data.result?.status === 'cancelled') {
        addLog('info', `Launch cancelled for ${id}.`);
      } else if (data.success) {
        setBetActionError('');
        addLog('success', `Account ${id} ready.`);
      } else {
        addLog('fail', `Error for ${id}: ${data.error}`);
        setBetActionError(data.error || 'Could not launch this phone.');
      }
      fetchStatus();
    } catch (err) {
      addLog('fail', `Error: ${err.message}`);
    }
  };

  // Close single account
  const closeSingleAccount = async (id) => {
    try {
      const response = await dashboardFetch(`${API_BASE}/close-account/${id}`, { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not close the phone.');
      addLog('info', `Account ${id} closed.`);
      fetchStatus();
    } catch (err) {
      addLog('fail', `Error: ${err.message}`);
      setBetActionError(err.message);
    }
  };

  // Close all
  const closeAllBrowsers = async () => {
    try {
      const response = await dashboardFetch(`${API_BASE}/close-all`, { method: 'POST' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Could not close all phones.');
      setBetActionError('');
      addLog('info', 'All phone sessions closed.');
      fetchStatus();
    } catch (err) {
      addLog('fail', `Error: ${err.message}`);
      setBetActionError(err.message);
    }
  };

  const getInteractTargets = (accId) => {
    if (!mirrorEnabled || accountSite(accounts.find(account => account.id === accId)) !== SPORTYBET) return [accId];
    const mirrored = accounts
      .filter(a => a.connected && selectedAccs[a.id] && a.id !== accId && accountSite(a) === SPORTYBET)
      .map(a => a.id);
    return [accId, ...mirrored];
  };

  const sendInteract = async (accId, payload) => {
    const targets = getInteractTargets(accId);
    const startedAt = interactionClock();
    const results = await Promise.all(targets.map(async id => {
      const targetStartedAt = interactionClock();
      try {
        const response = await dashboardFetch(`${API_BASE}/interact/${id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(targets.length > 1 ? { ...payload, mirrored: true } : payload)
        });
        if (response.ok) return { id, error: null, durationMs: Math.round(interactionClock() - targetStartedAt) };
        if (response.status === 403 || response.status === 409) {
          const { error } = await response.json();
          const reason = `${accounts.find(account => account.id === id)?.name ?? id} — ${error}`;
          addLog('fail', reason);
          return { id, error: reason, durationMs: Math.round(interactionClock() - targetStartedAt) };
        }
      } catch (error) {
        if (error.name === 'AbortError') return { id, error: null, durationMs: Math.round(interactionClock() - targetStartedAt) };
      }
      const reason = `Could not send ${payload.action} to ${accounts.find(account => account.id === id)?.name ?? id}.`;
      addLog('fail', reason);
      return { id, error: reason, durationMs: Math.round(interactionClock() - targetStartedAt) };
    }));
    if (payload.action !== 'scroll' || results.some(result => result.error)) {
      setDeliveries(previous => [{
        id: ++deliverySequence.current,
        at: new Date(),
        action: payload.action === 'nav' ? `Navigate · ${payload.target}` : payload.action === 'key' ? `Key · ${payload.key}` : payload.action,
        delivered: results.filter(result => !result.error).length,
        durationMs: Math.round(interactionClock() - startedAt),
        targets: results.map(result => ({ ...result, name: accounts.find(account => account.id === result.id)?.name ?? result.id }))
      }, ...previous].slice(0, 50));
    }
    return results.map(result => result.error);
  };

  const phonePoint = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(viewport.width - 1, Math.round((e.clientX - rect.left) * viewport.width / rect.width))),
      y: Math.max(0, Math.min(viewport.height - 1, Math.round((e.clientY - rect.top) * viewport.height / rect.height)))
    };
  };

  const tapPhone = (accId, point) => {
    setBetActionError('');
    const x = `${100 * point.x / viewport.width}%`;
    const y = `${100 * point.y / viewport.height}%`;
    const targets = getInteractTargets(accId);
    setRipples(prev => {
      const next = { ...prev };
      for (const id of targets) next[id] = { x, y, id: (prev[id]?.id ?? 0) + 1 };
      return next;
    });
    flushPhoneScroll(scrollBuffers.current.get(accId), accId, sendInteract);
    void sendInteract(accId, { action: 'click', ...point });
  };

  const handlePhoneWheel = (accId, e) => {
    const mode = e.deltaMode;
    const unitX = mode === WheelEvent.DOM_DELTA_PAGE ? viewport.width : mode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
    const unitY = mode === WheelEvent.DOM_DELTA_PAGE ? viewport.height : unitX;
    queuePhoneScroll(scrollBuffers.current, accId, { ...phonePoint(e), deltaX: e.deltaX * unitX, deltaY: e.deltaY * unitY }, sendInteract);
  };

  const handlePhonePointerDown = (accId, e) => {
    if (!e.isPrimary || e.button !== 0) return;
    if (e.currentTarget.parentElement.tabIndex === 0) e.currentTarget.parentElement.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    const point = phonePoint(e);
    phonePointer.current = { accId, id: e.pointerId, start: point, last: point, dragging: false };
  };

  const handlePhonePointerMove = (accId, e) => {
    const pointer = phonePointer.current;
    if (pointer?.id !== e.pointerId || pointer.accId !== accId) return;
    const point = phonePoint(e);
    const deltaX = pointer.last.x - point.x;
    const deltaY = pointer.last.y - point.y;
    if (!pointer.dragging && Math.hypot(deltaX, deltaY) < 8) return;
    pointer.dragging = true;
    pointer.last = point;
    queuePhoneScroll(scrollBuffers.current, accId, { ...pointer.start, deltaX, deltaY }, sendInteract);
  };

  const handlePhonePointerEnd = (accId, e) => {
    const pointer = phonePointer.current;
    if (pointer?.id !== e.pointerId || pointer.accId !== accId) return;
    phonePointer.current = null;
    if (!pointer.dragging && e.type === 'pointerup') tapPhone(accId, phonePoint(e));
  };

  // Send navigation action (home, reload, login, back)
  const handlePhoneNav = async (accId, target) => {
    await sendInteract(accId, { action: 'nav', target });
  };

  const handleSendKey = async (accId, key) => {
    const failures = await sendInteract(accId, { action: 'key', key });
    setBetActionError(failures.filter(Boolean).join(' '));
  };

  const handlePhoneShortcut = (accId, event) => {
    if (event.target !== event.currentTarget || !SPORTYBET_SHORTCUTS.includes(event.key) ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!event.repeat) void handleSendKey(accId, event.key);
  };

  // Send quick text / typing to phone
  const handleQuickType = async account => {
    const textKey = account.provider ?? account.id;
    const text = quickTexts[textKey];
    if (!text) return;
    await sendInteract(account.id, { action: 'type', text });
    setQuickTexts(prev => ({ ...prev, [textKey]: '' }));
  };

  useEffect(() => {
    if (!settingsLoaded) return;
    const controller = new AbortController();
    const targetAccounts = Object.keys(selectedAccs).filter(id => selectedAccs[id]);
    const enabled = phoneAccess && autoFillEnabled && validProfit && validMaxBet && targetAccounts.length > 0;
    const timer = setTimeout(async () => {
      try {
        const response = await dashboardFetch(`${API_BASE}/live-staking`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({ enabled, targetProfit, maxBet: maxBetSupported && validMaxBet ? maxBet : undefined, targetAccounts })
        });
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.error || 'Could not update auto-fill.');
        setStaking(prev => latestStaking(prev, data.staking));
        setConfigurationError('');
      } catch (error) {
        if (error.name !== 'AbortError') setConfigurationError(error.message);
      }
    }, enabled ? 250 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [autoFillEnabled, selectedAccs, targetProfit, validProfit, maxBet, validMaxBet, maxBetSupported, settingsLoaded, phoneAccess]);

  const readyCount = accounts.filter(account => phoneState(account) === 'ready').length;
  const sportyPhones = accounts.filter(account => accountSite(account) === SPORTYBET);
  const leadPhone = sportyPhones.find(account => account.connected && selectedAccs[account.id]) ??
    sportyPhones.find(account => account.connected) ?? sportyPhones[0];
  const alternatePhone = alternateAllowed && accounts.find(account => account.id === ALTERNATE_PHONE_ID);
  const pairedLayoutName = `Phone and ${alternatePhone?.site ?? DEFAULT_ALTERNATE_PHONE.site}`;
  const compactGrid = gridSize?.width <= COMPACT_PHONE_GRID_WIDTH;
  const displayColumns = columns === PAIRED_LAYOUT && !pairedLayout ? COLUMN_OPTIONS[0] : columns;
  const phonesPerRow = pairedLayout || compactGrid ? 2 : displayColumns;
  let visiblePhones = sportyPhones;
  if (pairedLayout) {
    visiblePhones = [alternatePhone, leadPhone].filter(Boolean);
  } else if (alternatePhone) {
    visiblePhones = sportyPhones.length ? sportyPhones.flatMap((account, index) =>
      index % (phonesPerRow - 1) === 0 ? [alternatePhone, account] : [account]) : [alternatePhone];
  }
  const notice = backendError || configurationError || (['home', 'stream', 'health', 'accounts'].includes(section) ? betActionError : '') ||
    (!phoneAccess && ['home', 'stream', 'health', 'accounts', 'settings', 'auto-fill'].includes(section) ? 'Activate a plan in Pricing to use the phones.' : '') ||
    (settingsLoaded && !maxBetSupported && section === 'auto-fill' ? 'Restart the backend to enable the max bet.' : '') ||
    (!validMaxBet ? 'Enter a valid max bet of at least ₦0.01 with up to two decimal places.' : '') ||
    (autoFillEnabled && (!validProfit || !activeSelectedCount) ? 'Auto-fill paused. Enter a valid profit and select an account.' : '');
  const draft = phoneDraft ?? phoneSettings ?? { ...viewport, network: 'none', saveData: 'default' };
  const isIphone16 = (Number(draft.width) === PHONE_VIEWPORT.width && Number(draft.height) === PHONE_VIEWPORT.height) ||
    (Number(draft.width) === PHONE_VIEWPORT.height && Number(draft.height) === PHONE_VIEWPORT.width);
  const fitWidth = gridSize ? Math.max(1, gridSize.width - (phonesPerRow - 1) * PHONE_GRID_GAP) / phonesPerRow : viewport.width;
  const fitScale = gridSize ? Math.min(1, fitWidth / viewport.width, gridSize.height / viewport.height) : 1;
  const scale = zoom === 'fit' ? fitScale : Number(zoom) / 100;
  const phoneWidth = `${viewport.width * scale}px`;
  const phoneHeight = `${viewport.height * scale}px`;

  const editPhoneSettings = fields => {
    setPhoneDraft({ ...draft, ...fields });
    setPhoneSettingsError('');
  };

  const applyPhoneSettings = async settings => {
    setApplyingPhoneSettings(true);
    try {
      const response = await dashboardFetch(`${API_BASE}/phone-settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings)
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Could not apply phone settings.');
      setPhoneSettings(data.phoneSettings);
      setViewport({ width: data.phoneSettings.width, height: data.phoneSettings.height });
      setPhoneDraft(null);
      addLog('success', 'Applied phone display and network settings.');
    } finally {
      setApplyingPhoneSettings(false);
    }
  };

  const savePhoneSettings = async event => {
    event.preventDefault();
    setPhoneSettingsError('');
    try {
      await applyPhoneSettings({ width: Number(draft.width), height: Number(draft.height), network: draft.network, saveData: draft.saveData });
    } catch (error) {
      setPhoneSettingsError(error.message);
    }
  };

  const applySetup = async setup => {
    await applyPhoneSettings(setup.phoneSettings);
    setColumns(setup.columns);
    setZoom(setup.zoom);
    localStorage.setItem('phoneColumns', String(setup.columns));
    localStorage.setItem('phoneZoom', setup.zoom);
    setSelectedAccs(Object.fromEntries(sportyPhones.map(phone => [phone.id, setup.selectedAccounts.includes(phone.id)])));
  };

  return (
    <>
      <aside className="control-panel" aria-labelledby="panel-title">
        <header className="panel-header">
          <div className="panel-brand">
            <span className="panel-logo"><img src={logo} width="677" height="369" alt="" /></span>
            <h1 id="panel-title">Takosss Bot</h1>
          </div>
          <nav className="panel-nav" aria-label="Dashboard">
            {PANEL_SECTIONS.map(([id, label]) => (
              <a key={id} href={`#${id}`} aria-current={section === id ? 'page' : undefined}>{label}</a>
            ))}
          </nav>
          <a className="panel-plan" href="#pricing"><span>Current plan</span><strong>{currentPlan ? `${currentPlan.name}${phoneAccess ? '' : ' · Expired'}` : 'No active plan'}</strong></a>
          {onSignOut && <button className="btn btn-secondary panel-signout" type="button" onClick={onSignOut}>Sign out</button>}
          {signOutError && <p className="staking-notice" role="alert">{signOutError}</p>}
        </header>
      </aside>

      <main className={`dashboard-content${section === 'stream' ? ` stream-page stream-${streamMode}` : ''}${streamPlaying ? ' has-active-stream' : ''}`} aria-label={`${PANEL_SECTIONS.find(([id]) => id === section)[1]} page`}>
        <div ref={pageRef} className={`panel-body${section === 'home' ? ' home-controls' : ''}`}>
          {notice && <p className="staking-notice" role="alert">{notice}</p>}

          <StreamWorkspace
            available={Boolean(planData && (!planData.configured || (phoneAccess && currentPlan?.stream)))}
            mode={streamMode}
            onModeChange={setStreamMode}
            pageActive={section === 'stream'}
            onPlaybackChange={setStreamPlaying}
          />

          {section === 'home' && planData?.configured && !phoneAccess && (
            <section className="panel-section" aria-label="Getting started">
              <div>
                <h2>{membership ? 'Renew your access' : 'Set up your first phone'}</h2>
                <p className="panel-hint">{membership ? 'Redeem a new plan code in Pricing to reopen your phones.' : 'Your email is verified. Start a free trial or redeem a paid code in Pricing, then return here to launch your phones.'}</p>
              </div>
              <a className="btn btn-primary" href="#pricing">Open Pricing</a>
            </section>
          )}
          <section className="panel-section" aria-labelledby="home-title" hidden={section !== 'home'}>
            <div className="section-title">
              <h2 id="home-title">Phones</h2>
              <span>{readyCount}/{alternateAllowed ? accounts.length : sportyPhones.length} ready</span>
            </div>
            <div className="panel-actions">
              {alternatePhone && alternateProviders.length > 1 && (
                <label className="sportsbook-picker">
                  Sportsbook
                  <select
                    className="input-field"
                    value={alternatePhone.provider}
                    onChange={event => changeProvider(event.target.value)}
                    disabled={savingProvider || isInitializing || alternatePhone.connected || alternatePhone.launching}
                    aria-describedby={alternatePhone.connected ? 'sportsbook-switch-help' : undefined}
                  >
                    {alternateProviders.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
                  </select>
                </label>
              )}
              <button type="button" className="btn btn-primary" onClick={initAllBrowsers} disabled={isInitializing || savingProvider || !phoneAccess}>
                {isInitializing ? 'Launching…' : 'Launch all'}
              </button>
              <button type="button" className="btn btn-danger" onClick={closeAllBrowsers}>Close all</button>
            </div>
            {alternatePhone?.connected && alternateProviders.length > 1 && (
              <a id="sportsbook-switch-help" className="sportsbook-switch-help" href="#accounts">Close {alternatePhone.name} in Accounts to switch.</a>
            )}
          </section>

          <section className="panel-section" aria-labelledby="phone-settings-title" hidden={section !== 'settings'}>
            <div className="section-title"><h2 id="phone-settings-title">Phone display</h2></div>
            <form className="device-settings" onSubmit={savePhoneSettings}>
              <fieldset disabled={applyingPhoneSettings || !phoneAccess}>
                <label className="setting-field">
                  Device preset
                  <select
                    className="input-field"
                    value={draft.preset ?? (isIphone16 ? 'iphone16' : 'custom')}
                    onChange={event => editPhoneSettings(event.target.value === 'iphone16'
                      ? { ...PHONE_VIEWPORT, preset: 'iphone16' }
                      : { preset: 'custom' })}
                  >
                    <option value="iphone16">iPhone 16</option>
                    <option value="custom">Custom</option>
                  </select>
                </label>
                <div className="device-dimensions">
                  <label className="setting-field">
                    Width (px)
                    <input className="input-field" type="number" min="200" max="1200" required value={draft.width} onChange={event => editPhoneSettings({ width: event.target.value, preset: 'custom' })} />
                  </label>
                  <label className="setting-field">
                    Height (px)
                    <input className="input-field" type="number" min="200" max="1200" required value={draft.height} onChange={event => editPhoneSettings({ height: event.target.value, preset: 'custom' })} />
                  </label>
                  <button type="button" className="btn btn-secondary" onClick={() => editPhoneSettings({ width: draft.height, height: draft.width })}>Rotate</button>
                </div>
                <label className="setting-field">
                  Network
                  <select id="phone-network" className="input-field" value={draft.network} onChange={event => editPhoneSettings({ network: event.target.value })}>
                    <option value="none">No throttling</option>
                    <option value="fast4g">Fast 4G</option>
                    <option value="slow4g">Slow 4G</option>
                    <option value="slow3g">Slow 3G</option>
                    <option value="offline">Offline</option>
                  </select>
                </label>
                <label className="setting-field">
                  Save-Data
                  <select id="phone-save-data" className="input-field" value={draft.saveData} onChange={event => editPhoneSettings({ saveData: event.target.value })}>
                    <option value="default">Default</option>
                    <option value="on">On</option>
                    <option value="off">Off</option>
                  </select>
                </label>
                {phoneSettingsError && <p className="staking-notice" role="alert">{phoneSettingsError}</p>}
                {!phoneSettings && <p className="staking-notice">Connect to the updated backend to apply phone settings.</p>}
                <button className="btn btn-primary" type="submit" disabled={!phoneSettings || !phoneDraft}>
                  {applyingPhoneSettings ? 'Applying…' : 'Apply to phones'}
                </button>
              </fieldset>
            </form>
            <label className="setting-field zoom-setting">
              Zoom
              <select
                id="phone-zoom"
                className="input-field"
                value={zoom}
                onChange={event => {
                  setZoom(event.target.value);
                  localStorage.setItem('phoneZoom', event.target.value);
                }}
              >
                {ZOOM_OPTIONS.map(value => <option key={value} value={value}>{value === 'fit' ? 'Fit to window' : `${value}%`}</option>)}
              </select>
            </label>
          </section>

          <section className="panel-section" aria-labelledby="dashboard-settings-title" hidden={section !== 'settings'}>
            <div className="section-title"><h2 id="dashboard-settings-title">Dashboard settings</h2></div>
            <div className="panel-options">
              <label className="setting-check" title="Launch phones without opening desktop Chrome windows">
                <input type="checkbox" checked={runHeadless} onChange={event => setRunHeadless(event.target.checked)} />
                Headless mode
              </label>
              <label className="setting-check" title="Copy actions between selected SportyBet phones">
                <input
                  type="checkbox"
                  checked={mirrorEnabled}
                  disabled={pairedLayout || !mirrorAllowed}
                  onChange={event => {
                    const enabled = event.target.checked;
                    setMirrorMode(enabled);
                    addLog('info', enabled ? 'Mirror mode enabled for selected SportyBet phones.' : 'Mirror mode disabled.');
                  }}
                />
                {pairedLayout ? `Mirror mode (${pairedLayoutName})` : 'Mirror mode'}
              </label>
              <label className="setting-field">
                Phones per row
                <select
                  className="input-field"
                  value={displayColumns}
                  onChange={event => {
                    setColumns(event.target.value === PAIRED_LAYOUT ? PAIRED_LAYOUT : Number(event.target.value));
                    localStorage.setItem('phoneColumns', event.target.value);
                  }}
                >
                  {COLUMN_OPTIONS.map(count => <option key={count} value={count}>{count}</option>)}
                  <option value={PAIRED_LAYOUT} disabled={!alternateAllowed || !mirrorAllowed}>{pairedLayoutName}</option>
                </select>
                {!pairedLayout && compactGrid && columns > phonesPerRow && <small>This screen shows two phones per row.</small>}
              </label>
            </div>
          </section>

          {section === 'settings' && (
            <PhoneSetups
              settings={{ phoneSettings, columns, zoom, selectedAccounts: sportyPhones.filter(phone => selectedAccs[phone.id]).map(phone => phone.id) }}
              canApply={phoneAccess && !applyingPhoneSettings}
              onApply={applySetup}
            />
          )}

          <section className="panel-section" aria-labelledby="account-settings-title" hidden={section !== 'accounts'}>
            <div className="section-title"><h2 id="account-settings-title">Accounts</h2></div>
            <div className="account-list">
              {accounts.map(acc => {
                const site = accountSite(acc);
                const isSportyBet = site === SPORTYBET;
                const textKey = acc.provider ?? acc.id;
                const isSelected = isSportyBet && !!selectedAccs[acc.id];
                const net = netStats[acc.id] || acc.net;
                const live = staking.accounts[acc.id];
                const connection = phoneStateLabel(acc);
                return (
                  <details key={acc.id} className="account-settings">
                    <summary>
                      <strong>{acc.name}</strong>
                      <span className="account-meta">
                        <span>{connection}</span>
                        <ConnectionSignal phone={acc} net={net} />
                      </span>
                    </summary>
                    <div className="account-controls">
                      {acc.issue && <p className="staking-notice">{acc.issue}</p>}
                      {phoneAccess && (isSportyBet || alternateAllowed) && (
                        <PhoneNameEditor key={acc.nickname ?? ''} phone={acc} onSave={fetchStatus} />
                      )}
                      {isSportyBet && (
                        <label className="setting-check">
                          <input type="checkbox" checked={isSelected} onChange={() => handleToggle(acc.id)} />
                          Include in Mirror and auto-fill
                        </label>
                      )}

                      {acc.connected ? (
                        <>
                          <dl className="account-stats">
                            <div><dt>Download</dt><dd>{formatSpeed(net?.downKbps)}</dd></div>
                            <div><dt>Frame rate</dt><dd>{net?.fps == null ? '—' : `${net.fps} fps`}</dd></div>
                            <div><dt>Data used</dt><dd>{net?.totalMB == null ? '—' : `${net.totalMB} MB`}</dd></div>
                            <div><dt>Response time</dt><dd>{net?.pingMs == null ? '—' : `${net.pingMs} ms`}</dd></div>
                          </dl>
                          <div className="panel-actions">
                            {isSportyBet && <button type="button" className="btn btn-secondary" onClick={() => handlePhoneNav(acc.id, 'login')}>Login</button>}
                            <button type="button" className="btn btn-secondary" onClick={() => handlePhoneNav(acc.id, 'home')}>Home</button>
                            <button type="button" className="btn btn-secondary" onClick={() => handlePhoneNav(acc.id, 'reload')}>Reload</button>
                            <button type="button" className="btn btn-danger" onClick={() => closeSingleAccount(acc.id)}>Close phone</button>
                          </div>
                          <label className="setting-field">
                            Text for {acc.name}
                            <input
                              type="text"
                              className="input-field"
                              value={quickTexts[textKey] || ''}
                              onChange={event => setQuickTexts(prev => ({ ...prev, [textKey]: event.target.value }))}
                              onKeyDown={event => event.key === 'Enter' && handleQuickType(acc)}
                            />
                          </label>
                          <div className="panel-actions">
                            <button type="button" className="btn btn-secondary" onClick={() => handleQuickType(acc)}>Send text</button>
                            <button type="button" className="btn btn-secondary" onClick={() => handleSendKey(acc.id, 'Enter')}>Send Enter</button>
                            <button type="button" className="btn btn-secondary" onClick={() => handleSendKey(acc.id, 'Backspace')}>Backspace</button>
                          </div>
                        </>
                      ) : acc.requiresRestart ? <p>Restart the backend to start Betano.</p> : (
                        <div className="panel-actions">
                          <button type="button" className="btn btn-secondary" onClick={() => initSingleAccount(acc.id)} disabled={acc.launching || !phoneAccess || (acc.id === ALTERNATE_PHONE_ID && (!alternateAllowed || savingProvider))}>
                            {acc.launching ? 'Starting…' : 'Start phone'}
                          </button>
                          {acc.launching && <button type="button" className="btn btn-danger" onClick={() => closeSingleAccount(acc.id)}>Cancel start</button>}
                        </div>
                      )}

                      {isSportyBet && (
                        <section className={`live-stake-panel ${live?.status || 'off'}`} aria-label={`${acc.name} live stake`}>
                          <div className="live-stake-heading">
                            <strong>{live?.status === 'ready' ? 'Stake ready' : live?.status === 'updating' ? 'Updating stake' : live?.status === 'paused' ? 'Paused' : live?.status === 'error' ? 'Check stake' : autoFillEnabled && isSelected ? 'Waiting for selection' : 'Auto-fill off'}</strong>
                            {live?.odds != null && <span>{live.odds.toFixed(2)} odds</span>}
                          </div>
                          {live?.selection && <div className="live-selection" title={live.event}>{live.selection}</div>}
                          <div className="live-stake-values">
                            <span>Stake <b>{money(live?.stake)}</b></span>
                            <span>Pot. Win <b>{money(live?.potentialWin)}</b></span>
                            <span>Profit if won <b>{money(live?.actualProfit)}</b></span>
                          </div>
                          {live?.reason && <p>{live.reason}</p>}
                        </section>
                      )}
                    </div>
                  </details>
                );
              })}
            </div>
          </section>

          <section className="panel-section" aria-labelledby="auto-fill-title" hidden={section !== 'auto-fill'}>
            <div className="section-title">
              <h2 id="auto-fill-title">Live profit auto-fill</h2>
              <span>{readyAccounts.length} ready</span>
            </div>
            <div className="form-group">
              <label htmlFor="panel-profit-target">Profit per account if it wins (₦)</label>
              <input id="panel-profit-target" className="input-field" type="number" min="0.01" step="0.01" value={profit} onChange={event => {
                setProfit(event.target.value);
                if (phoneAccess && settingsLoaded && maxBetSupported && event.target.valueAsNumber > 0 && event.target.validity.valid) setAutoFillEnabled(true);
              }} />
            </div>
            <div className="form-group">
              <label htmlFor="panel-max-bet">Max bet per account (₦)</label>
              <input id="panel-max-bet" className="input-field" type="number" min="0.01" step="0.01" value={maxBetInput}
                onChange={event => setMaxBetInput(event.target.value)} disabled={!settingsLoaded || !maxBetSupported} aria-invalid={!validMaxBet} />
            </div>
            <button type="button" className={`btn ${autoFillEnabled ? 'btn-secondary' : 'btn-success'}`} onClick={() => setAutoFillEnabled(value => !value)} disabled={!settingsLoaded || (!autoFillEnabled && (!maxBetSupported || !validProfit || !validMaxBet || activeSelectedCount === 0))}>
              {autoFillEnabled ? 'Stop auto-fill' : 'Start auto-fill'}
            </button>
            <p className="live-stake-help">Set a profit target, then switch live selections in SportyBet to recalculate. With the phone focused, press Enter for Place Bet or Confirm, or Backspace or Delete to return to the bet slip from confirmation.</p>
            <div className="live-total"><span>Verified stake total</span><strong>{money(totalOutlay)}</strong></div>
          </section>

          <section className="panel-section" aria-labelledby="audit-log-title" hidden={section !== 'activity'}>
            <div className="section-title"><h2 id="audit-log-title">Event audit log</h2></div>
            <div className="panel-log-box" ref={logsRef}>
              {logs.map((log, i) => (
                <div key={i} className={`log-row ${log.type}`}>
                  <span>[{log.time}]</span>
                  <span>{log.text}</span>
                </div>
              ))}
            </div>
          </section>
          {section === 'profile' && <ProfilePage key={user?.uid} user={user} />}
          {section === 'cashout' && <CashoutPage accounts={CASHOUT_ACCOUNTS.map(account => sportyPhones.find(phone => phone.id === account.id) ?? account)} />}
          {section === 'pricing' && <PricingPage data={planData} error={planError} uid={user?.uid} onPlanChange={data => { setPlanData(data); setBetActionError(''); void fetchStatus(); }} />}
          {section === 'health' && <HealthCenter accounts={accounts} deliveries={deliveries} netStats={netStats} selected={selectedAccs} onToggle={handleToggle} onRetry={initSingleAccount} onClose={closeSingleAccount} />}
        </div>
        <section
          ref={gridRef}
          className={`phones-viewport${pairedLayout ? ' paired-layout' : ''}`}
          aria-label="Phone screens"
          hidden={section !== 'home' && section !== 'stream'}
          tabIndex={0}
          style={{ '--phone-cols': phonesPerRow, '--phone-width': phoneWidth, '--phone-height': phoneHeight, '--phone-gap': `${PHONE_GRID_GAP}px` }}
        >
          {visiblePhones.map((acc, index) => (
            <article
              key={acc.id === ALTERNATE_PHONE_ID ? `${acc.provider ?? acc.id}-${index}` : acc.id}
              aria-label={acc.name}
              className={`phone-screen-container${acc.connected ? ' connected' : ''}`}
              tabIndex={acc.connected && accountSite(acc) === SPORTYBET ? 0 : undefined}
              aria-keyshortcuts={acc.connected && accountSite(acc) === SPORTYBET ? SPORTYBET_SHORTCUTS.join(' ') : undefined}
              onKeyDown={acc.connected && accountSite(acc) === SPORTYBET ? event => handlePhoneShortcut(acc.id, event) : undefined}
              onWheel={event => acc.connected && handlePhoneWheel(acc.id, event)}
            >
              {acc.connected ? (
                <>
                  <img
                    ref={image => attachPhoneImage(acc.id, image)}
                    src={wsConnected || !tabVisible || !['home', 'stream'].includes(section) ? undefined : `${API_BASE}/stream/${acc.id}`}
                    alt={`${acc.name} live view`}
                    className="phone-live-stream"
                    draggable={false}
                    onDragStart={event => event.preventDefault()}
                    onPointerDown={event => handlePhonePointerDown(acc.id, event)}
                    onPointerMove={event => handlePhonePointerMove(acc.id, event)}
                    onPointerUp={event => handlePhonePointerEnd(acc.id, event)}
                    onLostPointerCapture={event => handlePhonePointerEnd(acc.id, event)}
                    style={{ display: (frameReady[acc.id] || !wsConnected) ? 'block' : 'none' }}
                  />
                  {!frameReady[acc.id] && wsConnected && (
                    <div className="phone-screen-loading">
                      <span className="net-spinner" aria-hidden="true" />
                      <span>Loading {acc.name}…</span>
                    </div>
                  )}
                  {ripples[acc.id] && (
                    <div
                      key={ripples[acc.id].id}
                      className="touch-ripple"
                      style={{ left: ripples[acc.id].x, top: ripples[acc.id].y }}
                    />
                  )}
                </>
              ) : (
                <div className="phone-offline-state">
                  {acc.launching && <span className="net-spinner" aria-hidden="true" />}
                  <strong>{acc.name}</strong>
                </div>
              )}
              <div className="phone-status-badge">
                {phoneStateLabel(acc)}
                <ConnectionSignal phone={acc} net={netStats[acc.id] || acc.net} />
              </div>
              {acc.issue && !acc.launching && (
                <div className="phone-issue">
                  <p>{acc.issue}</p>
                  <div className="panel-actions">
                    <button type="button" className="btn btn-secondary" onClick={() => initSingleAccount(acc.id)} disabled={!phoneAccess}>Retry</button>
                    {acc.connected && <button type="button" className="btn btn-danger" onClick={() => closeSingleAccount(acc.id)}>Close</button>}
                    {acc.homeUrl && phoneState(acc) === 'blocked' && <a href={acc.homeUrl} target="_blank" rel="noopener noreferrer">Open site</a>}
                  </div>
                </div>
              )}
            </article>
          ))}
        </section>
      </main>
    </>
  );
}
