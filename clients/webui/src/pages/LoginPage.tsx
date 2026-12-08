import { useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../lib/router'
import { InstanceNotice, SourceLink } from '../components/common'
import { passkeysSupported } from '../lib/passkey'

// ---------- Login (standalone page, /login) ----------

export function LoginPage() {
  const { login, loginWithPasskey, message } = useAuth()
  const navigate = useNavigate()
  const [handle, setHandle] = useState('')
  const [password, setPassword] = useState('')
  // Passkeys (vibe-topics #147): shown only where the browser can do
  // WebAuthn; if the instance has them off, the click answers with a
  // message instead of a failed ceremony.
  const passkeys = passkeysSupported()
  return (
    <div className="auth">
      <h1>topics</h1>
      <h2>log in</h2>
      <InstanceNotice />
      {message && <div className="message">{message}</div>}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void login(handle, password)
        }}
      >
        <input
          placeholder="handle (your name, or your full handle)"
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
          autoComplete="username"
        />
        <input
          placeholder="password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="current-password"
        />
        <button type="submit">log in</button>
      </form>
      {passkeys && (
        <button type="button" className="secondary" onClick={() => void loginWithPasskey()}>
          sign in with a passkey
        </button>
      )}
      <button type="button" className="secondary" onClick={() => navigate('/register')}>
        need an account? register
      </button>
      <p className="source-note"><SourceLink /></p>
    </div>
  )
}
