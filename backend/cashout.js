const express = require('express');

const KINDS = ['winnings', 'deposit', 'withdrawal', 'bet-cashout'];
const PAGE_SIZE = 25;
const ENTRY_LIMIT = 10_000;
const FILTER_SQL = "date BETWEEN ? AND ? AND (? = '' OR account_id = ?)";
const RECEIPT_FIELDS = 'id, kind, account_id AS accountId, amount_kobo AS amountKobo, date, reference, revision';
const BET_FIELDS = 'id, account_id AS accountId, stake_kobo AS stakeKobo, payout_kobo AS payoutKobo, date, reference, revision';
const filterParams = ({ from, to, accountId }) => [from, to, accountId, accountId];

function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const calendar = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(calendar.getTime()) && calendar.toISOString().slice(0, 10) === date;
}

function toKobo(amount, allowZero = false) {
  if (typeof amount !== 'string' || !/^\d{1,9}(?:\.\d{1,2})?$/.test(amount)) return null;
  const [naira, fraction = ''] = amount.split('.');
  const kobo = Number(naira) * 100 + Number(fraction.padEnd(2, '0'));
  return kobo || (allowZero ? 0 : null);
}

function readEntry(body, accounts, settled) {
  const { kind, accountId, amount, stake, payout, date, reference } = body ?? {};
  const receipt = typeof reference === 'string' ? reference.trim() : '';
  if (!accounts.has(accountId) || !validDate(date) || !/^[A-Za-z0-9#][A-Za-z0-9# /_.:-]{0,79}$/.test(receipt)) return null;
  const common = { accountId, date, reference: receipt };
  if (settled) {
    const stakeKobo = toKobo(stake);
    const payoutKobo = toKobo(payout, true);
    return stakeKobo === null || payoutKobo === null ? null : { ...common, stakeKobo, payoutKobo };
  }
  const amountKobo = toKobo(amount);
  return !KINDS.includes(kind) || amountKobo === null ? null : { ...common, kind, amountKobo };
}

function csvCell(value) {
  const text = String(value ?? '');
  const escaped = typeof value === 'string' && /^[=+@\-\t\r\n]/.test(text) ? "'" + text : text;
  return `"${escaped.replaceAll('"', '""')}"`;
}

function createCashout(db, accountIds) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cashout (
      id INTEGER PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, account_id TEXT NOT NULL,
      amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0), date TEXT NOT NULL, reference TEXT NOT NULL COLLATE NOCASE,
      revision INTEGER NOT NULL DEFAULT 0, UNIQUE (owner, account_id, kind, reference)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cashout_owner_date ON cashout(owner, date DESC, id DESC);
    CREATE INDEX IF NOT EXISTS cashout_date ON cashout(date DESC);
    CREATE TABLE IF NOT EXISTS settled_bets (
      id INTEGER PRIMARY KEY, owner TEXT NOT NULL, account_id TEXT NOT NULL, date TEXT NOT NULL, reference TEXT NOT NULL COLLATE NOCASE,
      stake_kobo INTEGER NOT NULL CHECK (stake_kobo > 0), payout_kobo INTEGER NOT NULL CHECK (payout_kobo >= 0),
      revision INTEGER NOT NULL DEFAULT 0, UNIQUE (owner, account_id, reference)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS settled_bets_owner_date ON settled_bets(owner, date DESC, id DESC);
    CREATE INDEX IF NOT EXISTS settled_bets_date ON settled_bets(date DESC);
    CREATE TABLE IF NOT EXISTS cashout_corrections (
      ledger TEXT NOT NULL, owner TEXT NOT NULL, receipt_id INTEGER NOT NULL, revision INTEGER NOT NULL,
      actor TEXT NOT NULL, source TEXT NOT NULL, reason TEXT NOT NULL, corrected_at INTEGER NOT NULL,
      previous TEXT NOT NULL, corrected TEXT NOT NULL, PRIMARY KEY (ledger, owner, receipt_id, revision)
    ) STRICT;
  `);
  if (!db.prepare('PRAGMA table_info(cashout)').all().some(column => column.name === 'revision')) {
    db.exec('ALTER TABLE cashout ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
  }
  const accounts = new Set(accountIds);
  const totals = db.prepare(`SELECT kind, SUM(amount_kobo) AS total, COUNT(*) AS count FROM cashout WHERE owner = ? AND ${FILTER_SQL} GROUP BY kind`);
  const profit = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(stake_kobo), 0) AS stakes, COALESCE(SUM(payout_kobo), 0) AS payouts
    FROM settled_bets WHERE owner = ? AND ${FILTER_SQL}`);
  const addAudit = db.prepare(`INSERT INTO cashout_corrections
    (ledger, owner, receipt_id, revision, actor, source, reason, corrected_at, previous, corrected) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const readAudit = db.prepare(`SELECT revision, actor, source, reason, corrected_at AS correctedAt, previous, corrected
    FROM cashout_corrections WHERE ledger = ? AND owner = ? AND receipt_id = ? AND revision < ? ORDER BY revision DESC LIMIT 26`);

  function ledger(table, fields, columns, values, conflict) {
    const insert = db.prepare(`INSERT INTO ${table} (owner, ${columns.join(', ')})
      SELECT ?, ${columns.map(() => '?').join(', ')} WHERE (SELECT COUNT(*) FROM ${table} WHERE owner = ?) < ?
      ON CONFLICT (owner, ${conflict}) DO NOTHING`);
    const one = db.prepare(`SELECT ${fields} FROM ${table} WHERE owner = ? AND id = ?`);
    const update = db.prepare(`UPDATE ${table} SET ${columns.map(column => `${column} = ?`).join(', ')},
      revision = revision + 1 WHERE owner = ? AND id = ? AND revision = ?`);
    const list = db.prepare(`SELECT ${fields} FROM ${table} WHERE owner = ? AND ${FILTER_SQL} ORDER BY date DESC, id DESC LIMIT ? OFFSET ?`);
    return { table, insert, one, update, values, list };
  }

  const receipts = ledger('cashout', RECEIPT_FIELDS, ['kind', 'account_id', 'amount_kobo', 'date', 'reference'],
    entry => [entry.kind, entry.accountId, entry.amountKobo, entry.date, entry.reference], 'account_id, kind, reference');
  const bets = ledger('settled_bets', BET_FIELDS, ['account_id', 'stake_kobo', 'payout_kobo', 'date', 'reference'],
    entry => [entry.accountId, entry.stakeKobo, entry.payoutKobo, entry.date, entry.reference], 'account_id, reference');
  const exportQuery = db.prepare(`SELECT date, account_id AS accountId, kind, reference, amount_kobo AS amountKobo,
      NULL AS stakeKobo, NULL AS payoutKobo FROM cashout WHERE owner = ? AND ${FILTER_SQL}
    UNION ALL SELECT date, account_id, 'settled-bet', reference, NULL, stake_kobo, payout_kobo
      FROM settled_bets WHERE owner = ? AND ${FILTER_SQL} ORDER BY date DESC, reference LIMIT ?`);
  const router = express.Router();

  function readFilters(query) {
    const { from = '0000-01-01', to = '9999-12-31', accountId = '' } = query;
    if (!validDate(from) || !validDate(to) || from > to || (accountId !== '' && !accounts.has(accountId))) return null;
    return { from, to, accountId };
  }

  function exportCsv(owner, filters, res) {
    const values = filterParams(filters);
    const limit = 2 * ENTRY_LIMIT + 1;
    const rows = owner ? exportQuery.all(owner, ...values, owner, ...values, limit) : db.prepare(`
      SELECT date, account_id AS accountId, kind, reference, amount_kobo AS amountKobo, NULL AS stakeKobo, NULL AS payoutKobo, u.uid
      FROM cashout c LEFT JOIN dashboard_users u ON c.owner = u.owner WHERE ${FILTER_SQL}
      UNION ALL SELECT date, account_id, 'settled-bet', reference, NULL, stake_kobo, payout_kobo, u.uid
      FROM settled_bets b LEFT JOIN dashboard_users u ON b.owner = u.owner WHERE ${FILTER_SQL}
      ORDER BY date DESC, reference LIMIT ?`).all(...values, ...values, limit);
    if (rows.length === limit) return res.status(409).json({ error: 'This report is too large. Choose a shorter date range or a user.' });
    const header = ['Date', 'Account', 'Activity', 'Reference', 'Amount (NGN)', 'Stake (NGN)', 'Payout (NGN)', ...(!owner ? ['Firebase UID'] : [])];
    const money = kobo => kobo === null ? '' : (kobo / 100).toFixed(2);
    const lines = rows.map(row => [row.date, row.accountId, row.kind, row.reference, money(row.amountKobo), money(row.stakeKobo), money(row.payoutKobo), ...(!owner ? [row.uid] : [])]);
    res.attachment('cashout.csv').type('text/csv').send([header, ...lines].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n');
  }

  function readPnl(owner, filters) {
    const { count, stakes, payouts } = profit.get(owner, ...filterParams(filters));
    return { count, stakes, payouts, net: payouts - stakes };
  }

  function pageFor(req, res, settled) {
    const filters = readFilters(req.query);
    const page = req.query.page ?? '1';
    if (!filters || typeof page !== 'string' || !/^[1-9]\d{0,2}$/.test(page) || Number(page) > Math.ceil(ENTRY_LIMIT / PAGE_SIZE)) {
      return res.status(400).json({ error: 'Choose valid dates, account, and history page.' });
    }
    const { profileKey } = req.phoneWorkspace;
    const table = settled ? bets : receipts;
    const entries = table.list.all(profileKey, ...filterParams(filters), PAGE_SIZE, (Number(page) - 1) * PAGE_SIZE);
    if (settled) {
      return res.json({ pnl: readPnl(profileKey, filters), entries, page: Number(page), pageSize: PAGE_SIZE });
    }
    const grouped = totals.all(profileKey, ...filterParams(filters));
    const summary = Object.fromEntries(KINDS.map(kind => [kind, 0]));
    for (const { kind, total } of grouped) summary[kind] = total;
    const count = grouped.reduce((sum, row) => sum + row.count, 0);
    res.json({ summary, count, entries, page: Number(page), pageSize: PAGE_SIZE });
  }

  function writeNew(req, res, settled) {
    const entry = readEntry(req.body, accounts, settled);
    if (!entry) {
      return res.status(400).json({ error: settled
        ? 'Enter an account, date, reference, a positive stake and a payout of zero or more.'
        : 'Enter a SportyBet account, a valid date, a positive amount with up to two decimals, and a receipt reference.' });
    }
    const { profileKey } = req.phoneWorkspace;
    const table = settled ? bets : receipts;
    if (table.insert.run(profileKey, ...table.values(entry), profileKey, ENTRY_LIMIT).changes) {
      return res.status(201).json({ saved: true });
    }
    res.status(409).json({ error: 'That reference is already recorded for this activity and account, or your history is full.' });
  }

  function correct(req, res, owner, source, settled = false) {
    const id = Number(req.params.id);
    const { revision, reason } = req.body ?? {};
    const explanation = typeof reason === 'string' ? reason.trim() : '';
    const entry = readEntry(req.body, accounts, settled);
    if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(id) || !entry || !Number.isInteger(revision) || revision < 0 || !explanation || explanation.length > 180) {
      return res.status(400).json({ error: 'Enter valid receipt details and a correction reason of up to 180 characters.' });
    }
    const table = settled ? bets : receipts;
    const previous = table.one.get(owner, id);
    if (!previous) return res.status(404).json({ error: 'Receipt not found.' });
    if (previous.revision !== revision) return res.status(409).json({ error: 'This receipt has changed. Reload it before editing.' });
    const next = { id, ...entry, revision: revision + 1 };
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!table.update.run(...table.values(entry), owner, id, revision).changes) {
        db.exec('ROLLBACK');
        return res.status(409).json({ error: 'This receipt has changed. Reload it before editing.' });
      }
      addAudit.run(table.table, owner, id, next.revision, req.dashboardSession.uid, source, explanation, Date.now(), JSON.stringify(previous), JSON.stringify(next));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      if (error.errcode === 2067) return res.status(409).json({ error: 'This reference is already recorded for the account.' });
      throw error;
    }
    res.json({ saved: true, entry: next });
  }

  function audit(req, res, owner, admin, settled = false) {
    const id = Number(req.params.id);
    const before = Number(req.query.before ?? Number.MAX_SAFE_INTEGER);
    const table = settled ? bets : receipts;
    if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(id) || !Number.isSafeInteger(before) || before < 1) {
      return res.status(400).json({ error: 'Choose a valid audit history page.' });
    }
    if (!table.one.get(owner, id)) return res.status(404).json({ error: 'Receipt not found.' });
    const rows = readAudit.all(table.table, owner, id, before);
    const entries = rows.slice(0, 25).map(({ actor, previous, corrected, ...row }) => ({
      ...row, actor: admin ? actor : undefined, previous: JSON.parse(previous), corrected: JSON.parse(corrected)
    }));
    res.json({ entries, next: rows.length > 25 ? entries.at(-1).revision : null });
  }

  router.get('/', (req, res) => pageFor(req, res, false));
  router.post('/', (req, res) => writeNew(req, res, false));
  router.get('/settlements', (req, res) => pageFor(req, res, true));
  router.post('/settlements', (req, res) => writeNew(req, res, true));
  router.get('/export', (req, res) => {
    const filters = readFilters(req.query);
    if (!filters) return res.status(400).json({ error: 'Choose valid dates and account.' });
    exportCsv(req.phoneWorkspace.profileKey, filters, res);
  });
  router.patch('/settlements/:id', (req, res) => correct(req, res, req.phoneWorkspace.profileKey, 'user', true));
  router.patch('/:id', (req, res) => correct(req, res, req.phoneWorkspace.profileKey, 'user'));
  router.get('/settlements/:id/corrections', (req, res) => audit(req, res, req.phoneWorkspace.profileKey, false, true));
  router.get('/:id/corrections', (req, res) => audit(req, res, req.phoneWorkspace.profileKey, false));
  router.use((error, _req, res, _next) => {
    console.warn('Cashout operation failed:', error.code);
    res.status(500).json({ error: 'The Cashout request could not be completed. Try again.' });
  });

  return { router, readFilters, exportCsv, correct, audit, readPnl, accountIds };
}

module.exports = { createCashout, KINDS, FILTER_SQL, filterParams };
