import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import AuthGate from './AuthGate.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <AuthGate>{(onSignOut, signOutError, user, session) => (
      <App key={user?.uid} onSignOut={onSignOut} signOutError={signOutError} user={user} sessionExpiresAt={session?.expiresAt} />
    )}</AuthGate>
  </StrictMode>,
)
