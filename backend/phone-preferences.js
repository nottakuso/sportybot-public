const express = require('express');

const SETUP_LIMIT = 10;
const validDimension = value => Number.isInteger(value) && value >= 200 && value <= 1200;
const cleanLabel = (value, size) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length <= size && !/[\x00-\x1f\x7f]/u.test(trimmed) ? trimmed : null;
};

function createPhonePreferences(database, accountIds, networkProfiles) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS phone_names (
      owner TEXT NOT NULL, account_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (owner, account_id)
    );
    CREATE TABLE IF NOT EXISTS phone_setups (
      id INTEGER PRIMARY KEY, owner TEXT NOT NULL, name TEXT COLLATE NOCASE NOT NULL, settings TEXT NOT NULL,
      UNIQUE (owner, name)
    );
  `);
  const names = database.prepare('SELECT account_id, name FROM phone_names WHERE owner = ?');
  const name = database.prepare(`INSERT INTO phone_names (owner, account_id, name) VALUES (?, ?, ?)
    ON CONFLICT (owner, account_id) DO UPDATE SET name = excluded.name`);
  const resetName = database.prepare('DELETE FROM phone_names WHERE owner = ? AND account_id = ?');
  const list = database.prepare('SELECT id, name, settings FROM phone_setups WHERE owner = ? ORDER BY name');
  const insert = database.prepare(`INSERT INTO phone_setups (owner, name, settings)
    SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM phone_setups WHERE owner = ?) < ?
      OR EXISTS (SELECT 1 FROM phone_setups WHERE owner = ? AND name = ?)
    ON CONFLICT (owner, name) DO UPDATE SET name = excluded.name, settings = excluded.settings`);
  const remove = database.prepare('DELETE FROM phone_setups WHERE owner = ? AND id = ?');

  const router = express.Router();
  const setupsFor = owner => list.all(owner).map(row => ({ id: row.id, name: row.name, ...JSON.parse(row.settings) }));
  const displaySettingsValid = value => value && validDimension(value.width) && validDimension(value.height) &&
    typeof value.network === 'string' && Object.hasOwn(networkProfiles, value.network) && ['default', 'on', 'off'].includes(value.saveData);

  router.get('/', (req, res) => res.json({ setups: setupsFor(req.phoneWorkspace.profileKey) }));
  router.post('/', (req, res) => {
    const title = cleanLabel(req.body?.name, 50);
    const { phoneSettings, columns, zoom, selectedAccounts } = req.body ?? {};
    if (!title || !displaySettingsValid(phoneSettings) || !['phone-betano', 2, 3, 4, 5].includes(columns) ||
      !['fit', '50', '75', '100', '125', '150', '200'].includes(zoom) || !Array.isArray(selectedAccounts) ||
      selectedAccounts.length > accountIds.size || !selectedAccounts.every(id => accountIds.has(id) && id !== 'acc_5')) {
      return res.status(400).json({ error: 'Enter a name and choose valid phone, layout, and account settings.' });
    }
    const owner = req.phoneWorkspace.profileKey;
    const { width, height, network, saveData } = phoneSettings;
    const snapshot = JSON.stringify({ phoneSettings: { width, height, network, saveData }, columns, zoom, selectedAccounts: [...new Set(selectedAccounts)] });
    if (!insert.run(owner, title, snapshot, owner, SETUP_LIMIT, owner, title).changes) {
      return res.status(409).json({ error: 'You can save up to 10 setups. Remove one or save over an existing name.' });
    }
    res.status(201).json({ setups: setupsFor(owner) });
  });
  router.delete('/:id', (req, res) => {
    const id = Number(req.params.id);
    const owner = req.phoneWorkspace.profileKey;
    if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(id) || !remove.run(owner, id).changes) {
      return res.status(404).json({ error: 'Saved setup not found.' });
    }
    res.json({ setups: setupsFor(owner) });
  });
  router.use((error, _req, res, _next) => {
    console.warn('Phone setup storage failed:', error.code);
    res.status(500).json({ error: 'Could not save or read phone setups. Try again.' });
  });

  return {
    router,
    displaySettingsValid,
    readNames: owner => new Map(names.all(owner).map(row => [row.account_id, row.name])),
    saveName(workspace, id, value) {
      const label = cleanLabel(value, 36);
      if (label === null) return false;
      if (label) {
        name.run(workspace.profileKey, id, label);
        workspace.phoneNames.set(id, label);
      } else {
        resetName.run(workspace.profileKey, id);
        workspace.phoneNames.delete(id);
      }
      return true;
    }
  };
}

module.exports = { createPhonePreferences };
