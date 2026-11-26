import { useEffect, useState } from 'react';
import { dashboardJson } from './api';
import { CashoutAudit, CashoutDownload, CashoutEntryForm, CashoutFilters } from './CashoutControls';

const money = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', currencyDisplay: 'narrowSymbol' });
const day = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Africa/Lagos' });
const kinds = { winnings: 'Winnings', deposit: 'Deposits', withdrawal: 'Withdrawals', 'bet-cashout': 'Bet cash-outs' };
const currency = kobo => money.format(kobo / 100);

export default function CashoutPage({ accounts }) {
  const [data, setData] = useState(null);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [filters, setFilters] = useState({});
  const [settled, setSettled] = useState(false);
  const [editing, setEditing] = useState(null);
  const [auditing, setAuditing] = useState(null);
  const [readError, setReadError] = useState('');
  const basePath = settled ? '/cashout/settlements' : '/cashout';
  const path = `${basePath}?${new URLSearchParams({ ...filters, page })}`;
  const names = Object.fromEntries(accounts.map(account => [account.id, account.name]));
  const count = data?.count ?? data?.pnl?.count;

  useEffect(() => {
    const controller = new AbortController();
    dashboardJson(path, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) {
        setData(result);
        setReadError('');
      }
    }).catch(error => {
      if (!controller.signal.aborted) setReadError(error.message);
    });
    return () => controller.abort();
  }, [path, revision]);

  function resetList() {
    setData(null);
    setEditing(null);
    setAuditing(null);
    setReadError('');
    setPage(1);
  }

  function changeMode(showSettled) {
    if (settled === showSettled) return;
    resetList();
    setSettled(showSettled);
  }

  function saved() {
    setEditing(null);
    setAuditing(null);
    setPage(1);
    setRevision(value => value + 1);
  }

  return (
    <section className="feature-page" aria-labelledby="cashout-title">
      <header className="feature-heading">
        <h2 id="cashout-title">Cashout</h2>
        <p>Track your recorded SportyBet receipts and settled bets.</p>
      </header>
      <div className="feature-card cashout-report-controls">
        <div className="feature-actions">
          <button type="button" className="btn btn-secondary" aria-pressed={!settled} onClick={() => changeMode(false)}>Activity receipts</button>
          <button type="button" className="btn btn-secondary" aria-pressed={settled} onClick={() => changeMode(true)}>Settled bets</button>
          <CashoutDownload path="/cashout/export" filters={filters} />
        </div>
        <CashoutFilters accounts={accounts} onChange={next => { resetList(); setFilters(next); setRevision(value => value + 1); }} />
      </div>
      {settled ? (
        <dl className="cashout-totals">
          {[['stakes', 'Recorded stakes'], ['payouts', 'Recorded payouts'], ['net', 'Net on recorded bets']].map(([key, label]) => (
            <div className="feature-card" key={key}><dt>{label}</dt><dd>{data?.pnl?.count ? currency(data.pnl[key]) : '—'}</dd></div>
          ))}
        </dl>
      ) : (
        <dl className="cashout-totals">
          {Object.entries(kinds).map(([kind, title]) => (
            <div className="feature-card" key={kind}><dt>{title}</dt><dd>{data?.summary ? currency(data.summary[kind]) : '—'}</dd></div>
          ))}
        </dl>
      )}
      <details className="feature-card cashout-record" key={basePath}>
        <summary>{settled ? 'Record a settled bet' : 'Record activity'}</summary>
        {settled && <p className="panel-hint">Enter the full amount returned. Enter zero for a loss. Include losing bets for an accurate total.</p>}
        <CashoutEntryForm path={basePath} accounts={accounts} settled={settled} onSave={saved} />
      </details>
      {editing && (
        <section className="feature-card" aria-label="Correct activity">
          <h3>Correct {editing.reference}</h3>
          <CashoutEntryForm key={editing.id} path={`${basePath}/${editing.id}`} accounts={accounts} entry={editing} settled={settled}
            onSave={saved} onCancel={() => setEditing(null)} />
        </section>
      )}
      {auditing && <CashoutAudit key={auditing.id} path={`${basePath}/${auditing.id}`} onClose={() => setAuditing(null)} />}
      <section className="feature-card cashout-history" aria-labelledby="history-title">
        <h3 id="history-title">{settled ? 'Settled bet history' : 'Activity history'}</h3>
        {readError && <p className="feature-error" role="alert">{readError} <button className="btn btn-secondary" type="button" onClick={() => setRevision(value => value + 1)}>Retry</button></p>}
        {!data && !readError && <p role="status">Loading history…</p>}
        {count === 0 && <p>No entries match this report.</p>}
        {data?.entries.length > 0 && (
          <div className="cashout-table" tabIndex={0}>
            <table aria-labelledby="history-title">
              <thead><tr>
                <th scope="col">Date</th><th scope="col">Account</th><th scope="col">Reference</th>
                {settled ? <><th scope="col">Stake</th><th scope="col">Payout</th></> : <><th scope="col">Activity</th><th scope="col">Amount</th></>}
                <th scope="col">Actions</th>
              </tr></thead>
              <tbody>{data.entries.map(entry => (
                <tr key={entry.id}>
                  <td>{day.format(new Date(`${entry.date}T12:00:00Z`))}</td>
                  <td>{names[entry.accountId] ?? entry.accountId}</td><td>{entry.reference}</td>
                  {settled ? <><td>{currency(entry.stakeKobo)}</td><td>{currency(entry.payoutKobo)}</td></> :
                    <><td>{kinds[entry.kind]}</td><td>{currency(entry.amountKobo)}</td></>}
                  <td><div className="feature-actions">
                    <button type="button" className="btn btn-secondary" onClick={() => { setEditing(entry); setAuditing(null); }}>Correct</button>
                    {entry.revision > 0 && <button type="button" className="btn btn-secondary" onClick={() => { setAuditing(entry); setEditing(null); }}>History</button>}
                  </div></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {count > data?.pageSize && (
          <div className="feature-actions cashout-pages">
            <button type="button" className="btn btn-secondary" disabled={page === 1 || page !== data.page} onClick={() => setPage(page - 1)}>Previous</button>
            <span>Page {data.page} of {Math.ceil(count / data.pageSize)}</span>
            <button type="button" className="btn btn-secondary" disabled={page * data.pageSize >= count || page !== data.page} onClick={() => setPage(page + 1)}>Next</button>
          </div>
        )}
      </section>
    </section>
  );
}
