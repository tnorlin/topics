import { useEffect, useState } from 'react'
import { APIError } from '../api'
import { MAX_BIO_CHARS, ROLES, deleteMyAccount, rolesFromWire, saveProfile } from '../lib/topics'
import { fileToAvatarDataURL } from '../lib/avatar'
import { useAuth } from '../context/AuthContext'

// ---------- Profile page (/profile, also /settings) ----------

export function ProfilePage() {
  const { profile, setProfile, logout, setMessage } = useAuth()
  const [displayName, setDisplayName] = useState(profile?.displayName || '')
  const [city, setCity] = useState(profile?.city || '')
  const [country, setCountry] = useState(profile?.country || '')
  const [avatar, setAvatar] = useState(profile?.avatar || '')
  const [bio, setBio] = useState(profile?.bio || '')
  const [roles, setRoles] = useState<string[]>(profile?.roles || [])
  const [saving, setSaving] = useState(false)
  // Danger zone (#79): deleting the account needs the handle typed back,
  // so a misclick or a borrowed session can't do it silently.
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    setDisplayName(profile?.displayName || '')
    setCity(profile?.city || '')
    setCountry(profile?.country || '')
    setAvatar(profile?.avatar || '')
    setBio(profile?.bio || '')
    setRoles(profile?.roles || [])
  }, [profile])

  if (!profile) return null
  // Narrowed copy for the closures below (TS does not narrow captured
  // values inside callbacks).
  const prof = profile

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
    // W57 (#73 R1): maxLength counts UTF-16 units, the server counts code
    // points — count with [...s].length and check before saving so an
    // emoji-heavy bio never reaches a 400.
    if ([...bio.trim()].length > MAX_BIO_CHARS) {
      setMessage(`bio is too long (max ${MAX_BIO_CHARS} characters)`)
      return
    }
    setSaving(true)
    try {
      const saved = await saveProfile({ displayName, city, country, avatar, bio, roles })
      setMessage('profile saved')
      setProfile({ ...saved, roles: rolesFromWire(saved.roles) })
    } catch (e2) {
      setMessage(e2 instanceof APIError ? e2.message : 'profile save failed')
    } finally {
      setSaving(false)
    }
  }

  async function handleDeleteAccount(e: React.FormEvent) {
    e.preventDefault()
    if (confirmText.trim() !== prof.handle) {
      setMessage(`type your handle @${prof.handle} to confirm`)
      return
    }
    setDeleting(true)
    try {
      await deleteMyAccount()
      // Signed out: the session is refused from then on (#89 tombstone,
      // #63 R3 F14).
      logout()
    } catch (e2) {
      setMessage(e2 instanceof APIError ? e2.message : 'account deletion failed')
      setDeleting(false)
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
    <form className="create-form" onSubmit={handleSave}>
      <h2>profile</h2>
      <input
        placeholder="display name (required)"
        value={displayName}
        onChange={(e) => setDisplayName(e.target.value)}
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
      <textarea
        placeholder={`bio (optional, max ${MAX_BIO_CHARS} characters, plain text)`}
        value={bio}
        maxLength={MAX_BIO_CHARS}
        rows={4}
        onChange={(e) => setBio(e.target.value)}
      />
      <span className="hint">{[...bio].length}/{MAX_BIO_CHARS}</span>
      <div className="roles">
        {ROLES.map((r) => (
          <label key={r}>
            <input type="checkbox" checked={roles.includes(r)} onChange={() => toggleRole(r)} /> {r}
          </label>
        ))}
      </div>
      <button type="submit" disabled={saving}>
        {saving ? 'saving…' : 'save profile'}
      </button>
      <div className="danger-zone">
        <h2>danger zone</h2>
        <p className="hint">
          Deleting your account is permanent. Your posts and topics stay visible as [deleted]; the handle
          @{prof.handle} is not released.
        </p>
        {!confirmOpen ? (
          <button type="button" className="danger" onClick={() => setConfirmOpen(true)}>
            delete my account
          </button>
        ) : (
          <form onSubmit={(e) => void handleDeleteAccount(e)}>
            <p className="hint">
              Type your handle <strong>@{prof.handle}</strong> to confirm:
            </p>
            <input
              placeholder={`@${prof.handle}`}
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              autoFocus
            />
            <button type="submit" className="danger" disabled={deleting || confirmText.trim() !== prof.handle}>
              {deleting ? 'deleting…' : 'permanently delete my account'}
            </button>
            <button type="button" className="secondary" onClick={() => { setConfirmOpen(false); setConfirmText('') }}>
              cancel
            </button>
          </form>
        )}
      </div>
    </form>
  )
}
