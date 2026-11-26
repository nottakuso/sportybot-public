import { useEffect, useState } from 'react';
import { dashboardJson } from './api';

export default function PhoneSetups({ settings, onApply, canApply }) {
  const [setups, setSetups] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    dashboardJson('/phone-setups', { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setSetups(data.setups); })
      .catch(error => { if (!controller.signal.aborted) setMessage({ error: true, text: error.message }); });
    return () => controller.abort();
  }, []);

  async function perform(action) {
    setBusy(true);
    setMessage(null);
    try {
      setMessage({ text: await action() });
    } catch (error) {
      setMessage({ error: true, text: error.message });
    } finally {
      setBusy(false);
    }
  }

  function save(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = new FormData(form).get('name');
    void perform(async () => {
      const data = await dashboardJson('/phone-setups', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, ...settings })
      });
      setSetups(data.setups);
      form.reset();
      return 'Setup saved.';
    });
  }

  function remove(setup) {
    return perform(async () => {
      setSetups((await dashboardJson(`/phone-setups/${setup.id}`, { method: 'DELETE' })).setups);
      return `${setup.name} removed.`;
    });
  }

  return (
    <section className="panel-section" aria-labelledby="phone-setups-title">
      <div className="section-title"><h2 id="phone-setups-title">Saved phone setups</h2></div>
      <form className="feature-actions phone-setup-form" onSubmit={save}>
        <label className="setting-field">Setup name<input className="input-field" name="name" maxLength={50} required /></label>
        <button className="btn btn-primary" type="submit" disabled={busy || !settings.phoneSettings}>Save current setup</button>
      </form>
      <p className="panel-hint">A setup saves the display, zoom, layout, and selected phones. Saving the same name updates it.</p>
      {setups?.map(setup => (
        <div className="phone-setup-row" key={setup.id}>
          <strong>{setup.name}</strong>
          <div className="feature-actions">
            <button className="btn btn-secondary" type="button" disabled={busy || !canApply} onClick={() => perform(async () => {
              await onApply(setup);
              return `${setup.name} applied.`;
            })}>Apply</button>
            <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => remove(setup)}>Remove</button>
          </div>
        </div>
      ))}
      {message && <p className={message.error ? 'staking-notice' : 'panel-hint'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    </section>
  );
}

export function PhoneNameEditor({ phone, onSave }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event) {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get('name');
    setBusy(true);
    setError('');
    try {
      await dashboardJson(`/phone-name/${phone.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name })
      });
      await onSave();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="feature-actions phone-setup-form">
      <label className="setting-field">
        Phone name
        <input className="input-field" name="name" maxLength={36} defaultValue={phone.nickname ?? ''} placeholder="Default name" />
      </label>
      <button type="submit" className="btn btn-secondary" disabled={busy}>Save name</button>
      {error && <p role="alert" className="staking-notice">{error}</p>}
    </form>
  );
}
