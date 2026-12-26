import { useEffect, useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../lib/router'
import { InstanceNotice, SourceLink } from '../components/common'
import { useHandlePreview } from '../lib/handlePreview'
import { useInstanceNotice } from '../lib/instance'
import { passkeysSupported } from '../lib/passkey'

// ---------- Register (account creation, /register; profile setup follows) ----------

export function RegisterPage() {
  const { register, cancelRegister, message, setMessage } = useAuth()
  const navigate = useNavigate()
  const [handle, setHandle] = useState('')
  const [password, setPassword] = useState('')
  const [email, setEmail] = useState('')
  // Optional plain-text message to the instance owner (vibe-topics #145),
  // shown to the approver at review time; capped at 500 chars here and
  // server-side.
  const [ownerMessage, setOwnerMessage] = useState('')
  const [busy, setBusy] = useState(false)
  // The instance notice acknowledgement (vibe-topics #148): required when
  // the instance shows a notice.
  const notice = useInstanceNotice()
  const [acknowledged, setAcknowledged] = useState(false)
  // Passkey at signup (vibe-topics #147): optional. The ceremony can NOT
  // run here — it would be after the register round trip (CAPTCHA proof of
  // work included), outside the click's transient user activation, which
  // Safari/iOS require for navigator.credentials.create. Instead the choice
  // is carried to step 2 (ProfileSetup), whose button runs the ceremony
  // inside a fresh click. A pending account can register a passkey but must
  // not be able to LOG IN with it until approved (#145) — enforced
  // server-side when #145 lands.
  const [wantPasskey, setWantPasskey] = useState(false)
  const passkeys = passkeysSupported()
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
    // The 500-character cap counts CODE POINTS, matching the PDS
    // (webui#92 R1 m4): [...s].length, not UTF-16 units (maxLength) and
    // not bytes — an emoji is one character, not two.
    if ([...ownerMessage].length > 500) {
      setMessage('the message must be at most 500 characters')
      return
    }
    // The notice is still loading: the submit button is disabled in this
    // window, and a programmatic submit must not skip the checkbox either
    // (#90 review R1 m1).
    if (notice === null) return
    if (notice && !acknowledged) {
      setMessage('please confirm you have read the notice')
      return
    }
    setBusy(true)
    const result = await register(
      name,
      password,
      email.trim(),
      notice && acknowledged ? new Date().toISOString() : undefined,
      ownerMessage.trim() || undefined,
    )
    if (result === 'ok' && wantPasskey) {
      // Carry the choice to step 2, where a button runs the ceremony with
      // a fresh user activation (#91 R1 m2). Signup itself never blocks on
      // the passkey.
      sessionStorage.setItem('topics.wantPasskey', '1')
    }
    if (result === 'pending') {
      // Approval mode (#145): no session was created; the message set by
      // the auth context says the account waits for the owner. Back to
      // login, where the same message shows after a login attempt.
      setBusy(false)
      navigate('/login')
      return
    }
    setBusy(false)
    // On success the auth context sets auth and the shell unmounts this
    // page; the forced ProfileSetup page takes over for step 2.
  }
  return (
    <div className="auth">
      <h1>topics</h1>
      <h2>register</h2>
      <p className="hint">step 1 of 2: account</p>
      <InstanceNotice />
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
        <textarea
          placeholder="message to the instance owner (optional, max 500 characters)"
          value={ownerMessage}
          rows={3}
          aria-describedby="message-count"
          onChange={(e) => setOwnerMessage(e.target.value)}
        />
        <p id="message-count" className="hint" aria-live="polite">{[...ownerMessage].length}/500</p>
        {notice && (
          <label className="ack">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
            I have read the notice above
          </label>
        )}
        {passkeys && (
          <label className="ack">
            <input
              type="checkbox"
              checked={wantPasskey}
              onChange={(e) => setWantPasskey(e.target.checked)}
            />
            also create a passkey on this device (no password needed at login)
          </label>
        )}
        <button type="submit" disabled={busy || notice === null}>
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
