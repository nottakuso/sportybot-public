const express = require('express');
const { isIP } = require('node:net');
const { plans, plansById, activePlan, isUid } = require('./catalog');
const { PlanError } = require('./errors');

const parse = express.json({ limit: '4kb', inflate: false });
const unavailable = 'Plan access is unavailable. Try again later.';

function networkOf(address) {
  const value = (address || '').split('%')[0].replace(/^::ffff:(?=\d+\.)/i, '');
  if (isIP(value) !== 6) return value;
  const [prefix, suffix = ''] = value.split('::');
  const left = prefix ? prefix.split(':') : [];
  const right = suffix ? suffix.split(':') : [];
  const sections = value.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return sections.slice(0, 4).map(part => Number.parseInt(part, 16).toString(16)).join(':');
}

function publicMembership(membership) {
  if (!membership) return null;
  const { planId, startsAt, expiresAt } = membership;
  return { planId, startsAt, expiresAt, active: Boolean(activePlan(membership)) };
}

function createPlanRoutes(store, { findUser, searchUsers }, applyMembership) {
  const user = express.Router();
  const admin = express.Router();
  const networkFailures = new Map();
  const paymentInstructions = process.env.DASHBOARD_PAYMENT_INSTRUCTIONS?.trim().slice(0, 500);
  const response = membership => ({ configured: Boolean(store), plans, membership: publicMembership(membership), paymentInstructions });

  function record(action, actor, target, outcome = 'success') {
    console.info('Plan event', JSON.stringify({ action, actor, target, outcome }));
  }

  function withStore(handler) {
    return async (req, res) => {
      if (!store) return res.status(503).json({ error: unavailable });
      try {
        await handler(req, res);
      } catch (error) {
        if (error instanceof PlanError) return res.status(error.status).json({ error: error.message });
        console.warn('Plan operation failed:', error.code);
        res.status(503).json({ error: unavailable });
      }
    };
  }

  user.get('/', async (req, res) => {
    try {
      const membership = store && await store.getMembership(req.dashboardSession.uid);
      res.json(response(membership));
    } catch (error) {
      console.warn('Plan lookup failed:', error.code);
      res.status(503).json({ error: unavailable });
    }
  });

  user.post('/trial', withStore(async (req, res) => {
    const { uid } = req.dashboardSession;
    const membership = await store.startTrial(uid);
    applyMembership(uid, membership);
    record('trial', uid, uid);
    res.json(response(membership));
  }));

  user.post('/redeem', parse, withStore(async (req, res) => {
    const { uid } = req.dashboardSession;
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!/^SB-[A-Za-z0-9_-]{32}$/.test(token)) return res.status(400).json({ error: 'Enter the access code from the administrator.' });
    const network = networkOf(req.ip);
    const previous = networkFailures.get(network);
    const current = previous?.until > Date.now() ? previous : { count: 0, until: Date.now() + 15 * 60_000, blockedUntil: 0 };
    if (current.blockedUntil > Date.now()) return res.status(429).json({ error: 'Too many invalid codes from this network. Try again later.' });
    try {
      const { membership, replayed } = await store.redeem(uid, token);
      applyMembership(uid, membership);
      if (!replayed) record('redeem', uid, uid);
      res.json({ ...response(membership), replayed });
    } catch (error) {
      if (error instanceof PlanError && error.status === 404) {
        const stored = networkFailures.get(network);
        const state = stored?.until > Date.now() ? stored : current;
        state.count++;
        if (state.count >= 30) {
          const delay = 30_000 * 2 ** Math.floor((state.count - 30) / 5);
          state.blockedUntil = Math.min(state.until, Date.now() + delay);
        }
        if (!networkFailures.has(network) && networkFailures.size >= 1024) networkFailures.delete(networkFailures.keys().next().value);
        networkFailures.set(network, state);
      }
      if (error instanceof PlanError) record('redeem', uid, uid, 'denied');
      throw error;
    }
  }));

  admin.get('/', (_req, res) => res.json(response(null)));
  admin.get('/customers', (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!query || query.length > 254) return res.status(400).json({ error: 'Enter an email address or Firebase UID.' });
    res.json({ entries: searchUsers(query) });
  });
  admin.get('/payments', withStore(async (req, res) => {
    const { uid, before } = req.query;
    if (uid !== undefined && !isUid(uid)) return res.status(400).json({ error: 'Choose a valid customer UID.' });
    const pattern = uid ? /^([a-f0-9]{64})$/ : /^(\d{1,16})-([a-f0-9]{64})$/;
    const cursor = typeof before === 'string' && before.match(pattern);
    if (before !== undefined && (!cursor || (!uid && !Number.isSafeInteger(Number(cursor[1]))))) {
      return res.status(400).json({ error: 'Choose a valid payment history page.' });
    }
    const person = uid && findUser(uid);
    if (uid && !person) return res.status(404).json({ error: 'No dashboard user was found for that UID.' });
    const [history, membership] = await Promise.all([
      store.listPayments({ uid, before: cursor && { id: cursor.at(-1), time: Number(cursor[1]) } }),
      uid ? store.getMembership(uid) : null
    ]);
    res.json({ ...history, customer: person ? { ...person, membership: publicMembership(membership) } : null });
  }));
  admin.get('/entitlements', withStore(async (req, res) => {
    const { uid, before } = req.query;
    if (uid !== undefined && !isUid(uid)) return res.status(400).json({ error: 'Choose a valid customer UID.' });
    const pattern = uid ? /^([A-Za-z0-9]{20})$/ : /^(\d{1,16})-([A-Za-z0-9]{20})$/;
    const cursor = typeof before === 'string' && before.match(pattern);
    if (before !== undefined && (!cursor || (!uid && !Number.isSafeInteger(Number(cursor[1]))))) {
      return res.status(400).json({ error: 'Choose a valid entitlement history page.' });
    }
    const person = uid && findUser(uid);
    if (uid && !person) return res.status(404).json({ error: 'No dashboard user was found for that UID.' });
    res.json(await store.listEntitlements({ uid, before: cursor && { id: cursor.at(-1), time: Number(cursor[1]) } }));
  }));
  admin.post('/payments/:id/replace', withStore(async (req, res) => {
    if (!/^[a-f0-9]{64}$/.test(req.params.id)) return res.status(400).json({ error: 'Choose a valid payment.' });
    const actor = req.dashboardSession.uid;
    const { uid, ...code } = await store.replacePaymentCode(req.params.id, actor);
    record('replace-code', actor, uid);
    res.status(201).json(code);
  }));
  admin.post('/codes', parse, withStore(async (req, res) => {
    const { uid, planId, days, replace } = req.body || {};
    const reference = typeof req.body?.reference === 'string' ? req.body.reference.trim() : '';
    if (!isUid(uid) || !plansById.get(planId)?.priceKobo || !Number.isInteger(days) || days < 1 || days > 365 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:/ -]{0,79}$/.test(reference) || (replace !== undefined && typeof replace !== 'boolean')) {
      return res.status(400).json({ error: 'Enter a user UID, paid plan, payment reference, and 1 to 365 access days.' });
    }
    if (!findUser(uid)) return res.status(404).json({ error: 'No dashboard user was found for that UID. Ask the user to sign in first.' });
    const actor = req.dashboardSession.uid;
    const code = await store.issue({ uid, planId, days, reference, replace, actor });
    record(replace ? 'replace-code' : 'issue-code', actor, uid);
    res.status(201).json(code);
  }));

  const parseError = (error, _req, res, _next) => {
    res.status(error.status === 413 ? 413 : 400).json({ error: 'The plan request is invalid or too large.' });
  };
  user.use(parseError);
  admin.use(parseError);
  return { user, admin };
}

module.exports = { createPlanRoutes };
