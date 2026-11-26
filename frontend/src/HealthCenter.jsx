import { ConnectionSignal } from './PhoneStatus';
import { phoneState, phoneStateLabel } from './phoneState';

const time = new Intl.DateTimeFormat('en-NG', { timeStyle: 'medium', timeZone: 'Africa/Lagos' });

export default function HealthCenter({ accounts, deliveries, netStats, selected, onToggle, onRetry, onClose }) {
  const counts = accounts.reduce((result, phone) => {
    const state = phoneState(phone);
    result[state] = (result[state] ?? 0) + 1;
    return result;
  }, {});
  return (
    <section className="feature-page health-page" aria-labelledby="health-title">
      <header className="feature-heading"><h2 id="health-title">Session health</h2><p>Phone readiness, recovery, connection quality, and recent Mirror delivery.</p></header>
      <dl className="health-metrics">
        {['ready', 'starting', 'blocked', 'offline'].map(state => <div key={state}><dt>{state}</dt><dd>{counts[state] ?? 0}</dd></div>)}
      </dl>
      <section className="feature-card" aria-labelledby="phone-health-title">
        <h3 id="phone-health-title">Phones</h3>
        <div className="health-list">
          {accounts.map(phone => {
            const state = phoneState(phone);
            return (
              <article key={phone.id} className={`health-phone state-${state}`}>
                <div><strong>{phone.name}</strong><span>{phone.site} · {phoneStateLabel(phone)}</span></div>
                <ConnectionSignal phone={phone} net={netStats[phone.id] || phone.net} />
                {phone.site === 'SportyBet' && (
                  <label className="setting-check"><input type="checkbox" checked={Boolean(selected[phone.id])} onChange={() => onToggle(phone.id)} />Mirror and auto-fill</label>
                )}
                <div className="feature-actions">
                  {['blocked', 'error', 'timeout', 'offline'].includes(state) && <button className="btn btn-secondary" type="button" onClick={() => onRetry(phone.id)}>Retry</button>}
                  {phone.connected && <button className="btn btn-danger" type="button" onClick={() => onClose(phone.id)}>Close</button>}
                </div>
                {phone.issue && <p>{phone.issue}</p>}
              </article>
            );
          })}
        </div>
      </section>
      <section className="feature-card" aria-labelledby="mirror-delivery-title">
        <h3 id="mirror-delivery-title">Mirror delivery</h3>
        {!deliveries.length && <p className="stream-help">Mirror a click, keypress, text, or navigation action to see delivery receipts here.</p>}
        {deliveries.length > 0 && (
          <div className="mirror-deliveries">
            {deliveries.map(delivery => (
              <article key={delivery.id}>
                <div><strong>{delivery.action}</strong><span>{time.format(delivery.at)} · {delivery.delivered}/{delivery.targets.length} delivered · {delivery.durationMs} ms</span></div>
                <ul>{delivery.targets.map(target => <li key={target.id} className={target.error ? 'failed' : 'delivered'}>{target.name}: {target.error || 'Delivered'}</li>)}</ul>
              </article>
            ))}
          </div>
        )}
      </section>
    </section>
  );
}
