import { useEffect, useState } from 'react'
import { APIError } from '../api'
import { ROLES, rolesFromWire, saveProfile } from '../lib/topics'
import { fileToAvatarDataURL } from '../lib/avatar'
import { passkeyRegister, passkeysSupported } from '../lib/passkey'
import { useAuth } from '../context/AuthContext'

// ---------- Profile setup (forced after register when no profile) ----------

export function ProfileSetupPage() {
  const { message, setMessage, setProfile } = useAuth()
  const [displayName, setDisplayName] = useState('')
  const [city, setCity] = useState('')
  const [country, setCountry] = useState('')
  const [avatar, setAvatar] = useState('')
  const [roles, setRoles] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  // Passkey at signup (vibe-topics #147): the register page's checkbox is
  // carried here, and this button runs the ceremony inside a fresh click —
  // Safari/iOS require transient user activation for
  // navigator.credentials.create, which is gone by the time the register
  // round trip returns (#91 R1 m2).
  const [wantPasskey] = useState(() => sessionStorage.getItem('topics.wantPasskey') === '1')
  const passkeys = passkeysSupported()
  const [pkBusy, setPkBusy] = useState(false)
  // The flag is per signup: clear it when leaving this page (whether or
  // not the button was used), so a later signup in the same tab doesn't
  // show the button without the checkbox (#91 R2 n6).
  useEffect(() => () => sessionStorage.removeItem('topics.wantPasskey'), [])

  async function handlePasskey() {
    setPkBusy(true)
    try {
      await passkeyRegister('this device')
      sessionStorage.removeItem('topics.wantPasskey')
      setMessage('passkey added — you can sign in with it next time')
    } catch (e) {
      sessionStorage.removeItem('topics.wantPasskey')
      if (e instanceof DOMException && e.name === 'NotAllowedError') {
        setMessage('passkey not added (cancelled) — you can add one later in settings')
      } else {
        setMessage(e instanceof APIError ? e.message : 'could not add the passkey — you can add one later in settings')
      }
    } finally {
      setPkBusy(false)
    }
  }

  function toggleRole(role: string) {
    setRoles((rs) => (rs.includes(role) ? rs.filter((r) => r !== role) : [...rs, role]))
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!displayName.trim()) {
      setMessage('display name is required')
      return
    }
    if (roles.length === 0) {
      setMessage('select at least one role')
      return
    }
    setSaving(true)
    try {
      const profile = await saveProfile({ displayName, city, country, avatar, roles })
      if (!profile?.did) {
        setMessage('profile saved but the response carried no profile (refresh to continue)')
        return
      }
      setMessage(null)
      sessionStorage.removeItem('topics.wantPasskey')
      // The save response is authoritative for the UI; re-fetching now
      // would race the firehose index and clobber the profile with the
      // not-yet-converged (empty) projection.
      setProfile({ ...profile, roles: rolesFromWire(profile.roles) })
    } catch (e2) {
      setMessage(e2 instanceof APIError ? e2.message : 'profile save failed')
    } finally {
      setSaving(false)
    }
  }

  async function handleAvatarChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      setAvatar(await fileToAvatarDataURL(file))
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'could not load image')
    }
  }

  return (
    <div className="auth">
      <h1>welcome — set up your profile</h1>
      <p className="hint">step 2 of 2: profile — account created, one step to go</p>
      {message && <div className="message">{message}</div>}
      <form onSubmit={handleSave}>
        <input
          placeholder="display name (required)"
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          autoFocus
        />
        <input placeholder="city (recommended)" value={city} onChange={(e) => setCity(e.target.value)} />
        <input
          placeholder="country (recommended)"
          value={country}
          onChange={(e) => setCountry(e.target.value)}
        />
        <div className="avatar-picker">
          {avatar && <img src={avatar} alt="avatar preview" className="avatar-preview" />}
          <label>
            <input type="file" accept="image/*" onChange={(e) => void handleAvatarChange(e)} />
            profile image (optional, max 400x400px, auto-compressed)
          </label>
        </div>
        <div className="roles">
          <span className="hint">role (required):</span>
          {ROLES.map((r) => (
            <label key={r}>
              <input type="checkbox" checked={roles.includes(r)} onChange={() => toggleRole(r)} />{' '}
              {r}
            </label>
          ))}
        </div>
        <button type="submit" disabled={saving}>
          {saving ? 'saving…' : 'finish'}
        </button>
      </form>
      {wantPasskey && passkeys && (
        <div className="passkeys">
          <p className="hint">want to sign in without a password next time?</p>
          <button type="button" className="secondary" disabled={pkBusy} onClick={() => void handlePasskey()}>
            {pkBusy ? 'creating…' : 'create a passkey on this device'}
          </button>
        </div>
      )}
    </div>
  )
}
