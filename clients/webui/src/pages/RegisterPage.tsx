import { useEffect, useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../lib/router'
import { SourceLink } from '../components/common'
import { useHandlePreview } from '../lib/handlePreview'

// ---------- Register (account creation, /register; profile setup follows) ----------

export function RegisterPage() {
  const { register, cancelRegister, message, setMessage } = useAuth()
  const navigate = useNavigate()
  const [handle, setHandle] = useState('')
  const [password, setPassword] = useState('')
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  // Leaving the register view cancels the proof of work so the worker
  // stops burning CPU.
  useEffect(() => () => cancelRegister(), [cancelRegister])
  // The trimmed name, computed once per render (#45 review F5).
  const name = handle.trim()
  const preview = useHandlePreview(name)
  async function handleAccountStep(e: React.FormEvent) {
    e.preventDefault()
    if (!name || password.length < 8) {
      setMessage('a name and a password of at least 8 characters are required')
      return
    }
    // The server's own rule already said no: don't make the round trip
    // (#45 review F3). If the preview is unavailable, the server decides.
    if (preview.state === 'invalid') {
      setMessage(preview.error)
      return
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) {
      setMessage('a valid email address is required')
      return
    }
    setBusy(true)
    await register(name, password, email.trim())
    setBusy(false)
    // On success the auth context sets auth and the shell unmounts this
    // page; the forced ProfileSetup page takes over for step 2.
  }
  return (
    <div className="auth">
      <h1>topics</h1>
      <h2>register</h2>
      <p className="hint">step 1 of 2: account</p>
      {message && <div className="message">{message}</div>}
      <form onSubmit={handleAccountStep}>
        <input
          placeholder="name (3–63 characters: a-z, 0-9, hyphens)"
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
          autoComplete="username"
          aria-describedby="handle-preview"
          aria-invalid={preview.state === 'invalid'}
        />
        {/* Always mounted so screen readers announce updates (#45 F4). */}
        <p id="handle-preview" className={`hint${preview.state === 'invalid' ? ' hint-error' : ''}`} aria-live="polite">
          {preview.state === 'ok' && <>your handle would be @{preview.handle}</>}
          {preview.state === 'invalid' && preview.error}
        </p>
        <input
          placeholder="password (min 8 characters)"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="new-password"
        />
        <input
          placeholder="email address"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="email"
        />
        <button type="submit" disabled={busy}>
          {busy ? 'creating…' : 'continue'}
        </button>
        <button type="button" className="secondary" onClick={() => navigate('/login')}>
          back to login
        </button>
      </form>
      <p className="source-note"><SourceLink /></p>
    </div>
  )
}
