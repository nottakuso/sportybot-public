import { useEffect, useState } from 'react';
import { API_BASE, dashboardFetch, dashboardJson } from './api';

const money = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', currencyDisplay: 'narrowSymbol' });
const dateTime = new Intl.DateTimeFormat('en-NG', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Africa/Lagos' });
const kinds = {
  winnings: 'Winning bet payout',
  deposit: 'Deposit',
  withdrawal: 'Withdrawal',
  'bet-cashout': 'Bet cash-out payout'
};

export function CashoutFilters({ accounts, onChange }) {
  return (
    <form className="feature-actions phone-setup-form" onSubmit={event => {
      event.preventDefault();
      onChange(Object.fromEntries([...new FormData(event.currentTarget)].filter(([, value]) => value)));
    }} onReset={() => onChange({})}>
      <label className="setting-field">From<input name="from" className="input-field" type="date" /></label>
      <label className="setting-field">To<input name="to" className="input-field" type="date" /></label>
      <label className="setting-field">Account
        <select className="input-field" name="accountId">
          <option value="">All accounts</option>
          {accounts.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
        </select>
      </label>
      <button type="submit" className="btn btn-secondary">Apply filters</button>
      <button type="reset" className="btn btn-secondary">Clear</button>
    </form>
  );
}

export function CashoutDownload({ path, filters }) {
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    setMessage('');
    try {
      const response = await dashboardFetch(`${API_BASE}${path}?${new URLSearchParams(filters)}`);
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(data?.error ?? 'Could not export Cashout.');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'cashout.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="feature-actions">
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={download}>{busy ? 'Exporting…' : 'Export CSV'}</button>
      {message && <p className="staking-notice" role="alert">{message}</p>}
    </div>
  );
}

export function CashoutEntryForm({ accounts, path, entry, settled, onSave, onCancel }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  async function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    setBusy(true);
    setMessage(null);
    try {
      await dashboardJson(path, {
        method: entry ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entry ? { ...fields, revision: entry.revision } : fields)
      });
      if (!entry) form.reset();
      setMessage({ text: entry ? 'Correction saved.' : 'Activity recorded.' });
      onSave();
    } catch (error) {
      setMessage({ error: true, text: error.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="cashout-form" onSubmit={submit}>
      {!settled && (
        <label className="setting-field">Activity type
          <select className="input-field" name="kind" defaultValue={entry?.kind} required>
            {Object.entries(kinds).map(([kind, label]) => <option value={kind} key={kind}>{label}</option>)}
          </select>
        </label>
      )}
      <label className="setting-field">SportyBet account
        <select className="input-field" name="accountId" defaultValue={entry?.accountId} required>
          {accounts.map(account => <option value={account.id} key={account.id}>{account.name}</option>)}
        </select>
      </label>
      {(settled ? [['Stake', 'stake', entry?.stakeKobo], ['Payout', 'payout', entry?.payoutKobo]] : [['Amount', 'amount', entry?.amountKobo]])
        .map(([label, name, amount]) => (
          <label className="setting-field" key={name}>{label} (₦)
            <input className="input-field" name={name} type="number" inputMode="decimal" min={name === 'payout' ? '0' : '0.01'}
              max="999999999.99" step="0.01" defaultValue={amount != null ? (amount / 100).toFixed(2) : undefined} required />
          </label>
        ))}
      <label className="setting-field">Date completed
        <input className="input-field" name="date" type="date" defaultValue={entry?.date} required />
      </label>
      <label className="setting-field cashout-reference">SportyBet receipt or bet reference
        <input className="input-field" name="reference" maxLength={80} defaultValue={entry?.reference} required />
      </label>
      {entry && <label className="setting-field cashout-reference">Correction reason
        <input className="input-field" name="reason" maxLength={180} required />
      </label>}
      <div className="feature-actions cashout-reference">
        <button className="btn btn-primary" type="submit" disabled={busy || !accounts.length}>{busy ? 'Saving…' : entry ? 'Save correction' : 'Save entry'}</button>
        {onCancel && <button type="button" className="btn btn-secondary" disabled={busy} onClick={onCancel}>Cancel</button>}
        {message && <span className={message.error ? 'feature-error' : 'feature-success'} role={message.error ? 'alert' : 'status'}>{message.text}</span>}
      </div>
    </form>
  );
}

export function CashoutAudit({ path, onClose }) {
  const [history, setHistory] = useState(null);
  const [before, setBefore] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    dashboardJson(`${path}/corrections${before ? `?before=${before}` : ''}`, { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      setHistory(previous => ({ entries: [...(before ? previous?.entries ?? [] : []), ...data.entries], next: data.next }));
      setError('');
    }).catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [path, before]);

  function describe(record) {
    const financials = record.amountKobo != null ? money.format(record.amountKobo / 100) :
      `Stake ${money.format(record.stakeKobo / 100)}, payout ${money.format(record.payoutKobo / 100)}`;
    return [kinds[record.kind], record.date, record.accountId, record.reference, financials].filter(Boolean).join(' · ');
  }

  return (
    <section className="cashout-audit" aria-label="Correction history">
      <div className="section-title"><strong>Correction history</strong><button type="button" className="btn btn-secondary" onClick={onClose}>Close history</button></div>
      {error && <p className="staking-notice" role="alert">{error}</p>}
      {!history && !error && <p role="status">Loading corrections…</p>}
      {history?.entries.length === 0 && <p>No corrections recorded.</p>}
      {history?.entries.map(correction => (
        <div key={correction.revision}>
          <strong>{correction.reason}</strong>
          <p>{dateTime.format(correction.correctedAt)} · {correction.source === 'admin' ? 'Administrator' : 'Account owner'}{correction.actor && ` · ${correction.actor}`}</p>
          <p>Before · {describe(correction.previous)}</p>
          <p>After · {describe(correction.corrected)}</p>
        </div>
      ))}
      {history?.next && <button type="button" className="btn btn-secondary" onClick={() => setBefore(history.next)}>Load older corrections</button>}
    </section>
  );
}
