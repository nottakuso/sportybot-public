import { useState } from 'react';
import { updateProfile } from 'firebase/auth';
import { API_BASE, dashboardFetch } from './api';

const day = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'Africa/Lagos' });
export function ProfilePage({ user }) {
  const [name, setName] = useState(user?.displayName ?? '');
  const [savedName, setSavedName] = useState(name);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState(null);

  async function save(event) {
    event.preventDefault();
    const displayName = name.trim();
    if (!displayName || displayName.length > 60) {
      setMessage({ error: true, text: 'Enter a display name between 1 and 60 characters.' });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      await updateProfile(user, { displayName });
      setName(displayName);
      setSavedName(displayName);
      setMessage({ text: 'Profile saved.' });
    } catch {
      setMessage({ error: true, text: 'Could not save your profile. Try again.' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="feature-page" aria-labelledby="profile-title">
      <header className="feature-heading"><h2 id="profile-title">Profile</h2></header>
      {user && (
        <form className="feature-card profile-form" onSubmit={save}>
          <div className="profile-identity">
            <span className="profile-initial" aria-hidden="true">{(savedName || user.email || 'S').charAt(0).toUpperCase()}</span>
            <div><strong>{savedName || user.email}</strong><span>SB Investors-Takosss Bot account</span></div>
          </div>
          <label className="setting-field">Display name
            <input className="input-field" name="displayName" autoComplete="nickname" value={name} maxLength={60} required
              onChange={event => { setName(event.target.value); setMessage(null); }} disabled={saving} />
          </label>
          <label className="setting-field">Sign-in email
            <input className="input-field" type="email" value={user.email ?? ''} readOnly />
          </label>
          <div className="feature-actions">
            <button className="btn btn-primary" type="submit" disabled={saving || !name.trim() || name.trim() === savedName}>{saving ? 'Saving…' : 'Save profile'}</button>
            {message && <span className={message.error ? 'feature-error' : 'feature-success'} role={message.error ? 'alert' : 'status'}>{message.text}</span>}
          </div>
        </form>
      )}
    </section>
  );
}

const planPrice = new Intl.NumberFormat('en-NG');

export function PlanCards({ plans }) {
  return (
    <div className="plan-grid">
      {plans.map(plan => (
        <article className="feature-card plan-card" key={plan.id}>
          <h3>{plan.name}</h3>
          <p className="plan-price"><strong>₦{planPrice.format(plan.priceKobo / 100)}</strong>{plan.priceKobo > 0 && <span> / month</span>}</p>
          <ul>
            <li>{plan.days} {plan.days === 1 ? 'day' : 'days'} of access</li>
            <li>Up to {plan.screens} {plan.betano ? 'phones total' : 'SportyBet phones'}</li>
            {plan.mirror && <li>Mirror mode</li>}
            {plan.betano && <li>One slot can run Betano or Bet365</li>}
            {plan.stream && <li>Live Stream workspace</li>}
          </ul>
        </article>
      ))}
    </div>
  );
}

export function PricingPage({ data, error, onPlanChange, uid }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [uidMessage, setUidMessage] = useState('');

  async function copyUid() {
    try {
      await navigator.clipboard.writeText(uid);
      setUidMessage('UID copied.');
    } catch {
      setUidMessage('Select and copy the UID manually.');
    }
  }

  async function activate(route, payload) {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await dashboardFetch(`${API_BASE}/plans/${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      });
      const updated = await result.json();
      if (!result.ok) throw new Error(updated.error || 'Could not activate access.');
      onPlanChange(updated);
      setToken('');
      setMessage({ text: updated.replayed ? 'This code was already redeemed.' : 'Your plan is active.' });
    } catch (failure) {
      setMessage({ error: true, text: failure.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="feature-page" aria-labelledby="pricing-title">
      <header className="feature-heading"><h2 id="pricing-title">Pricing</h2></header>
      {error && <p className="feature-error" role="alert">{error}</p>}
      {!data && !error && <p role="status">Loading plans…</p>}
      {data && <PlanCards plans={data.plans} />}
      {data && !data.configured && <p role="status">Plan activation is being set up.</p>}
      {data?.configured && (
        <section className="feature-card plan-payment" aria-labelledby="pay-plan-title">
          <h3 id="pay-plan-title">Pay for a plan</h3>
          <p>{data.paymentInstructions || 'Contact the dashboard administrator for payment details.'} Share your chosen plan and UID, and keep your transfer reference. After payment is confirmed, the administrator sends your access code.</p>
          {uid && (
            <div className="feature-actions">
              <label className="setting-field">Your UID<input className="input-field" value={uid} readOnly /></label>
              <button type="button" className="btn btn-secondary" onClick={copyUid}>Copy UID</button>
              {uidMessage && <span role="status">{uidMessage}</span>}
            </div>
          )}
        </section>
      )}
      {data?.configured && (
        <section className="feature-card plan-redemption" aria-labelledby="redeem-plan-title">
          <h3 id="redeem-plan-title">Redeem a plan code</h3>
          <p>Enter the code you received after paying. A different plan starts immediately. Renewing the same plan adds time.</p>
          <form className="feature-actions" onSubmit={event => { event.preventDefault(); void activate('redeem', { token }); }}>
            <input className="input-field" aria-label="Access code" autoComplete="off" spellCheck={false} maxLength={42} value={token} onChange={event => setToken(event.target.value)} required />
            <button type="submit" className="btn btn-primary" disabled={busy}>Redeem code</button>
          </form>
          {!data.membership && <button type="button" className="btn btn-secondary" onClick={() => void activate('trial')} disabled={busy}>Start free trial</button>}
          {data.membership?.active && (
            <p>Access until {day.format(data.membership.expiresAt)}. <a href="#home">Go to your phones</a></p>
          )}
          {message && <p className={message.error ? 'feature-error' : 'feature-success'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
        </section>
      )}
    </section>
  );
}
