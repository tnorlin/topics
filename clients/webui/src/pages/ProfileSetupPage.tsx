import { useState } from 'react'
import { APIError } from '../api'
import { ROLES, rolesFromWire, saveProfile } from '../lib/topics'
import { fileToAvatarDataURL } from '../lib/avatar'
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
    </div>
  )
}
