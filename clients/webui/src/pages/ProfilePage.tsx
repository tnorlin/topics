import { useEffect, useState } from 'react'
import { APIError } from '../api'
import { MAX_BIO_CHARS, ROLES, changeMyPassword, deleteMyAccount, rolesFromWire, saveProfile } from '../lib/topics'
import { fileToAvatarDataURL } from '../lib/avatar'
import { InstanceNotice } from '../components/common'
import {
  deletePasskey,
  listPasskeys,
  PASSKEY_NAME_MAX,
  passkeyRegister,
  passkeysSupported,
  renamePasskey,
  type PasskeyInfo,
} from '../lib/passkey'
import { useAuth } from '../context/AuthContext'
import {
  addTrustedMediaHost,
  getMediaAutoload,
  getTrustedMediaHosts,
  normalizeMediaHostInput,
  removeTrustedMediaHost,
  setMediaAutoload,
  type MediaAutoload,
} from '../lib/mediaSettings'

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
  // Viewer media settings (#228): click-to-load default, per-viewer
  // auto-load opt-in and trusted media hosts.
  const [mediaAutoload, setMediaAutoloadState] = useState<MediaAutoload>(() => getMediaAutoload())
  const [trustedHosts, setTrustedHosts] = useState<string[]>(() => getTrustedMediaHosts())
  const [trustedInput, setTrustedInput] = useState('')
  const handleRemoveTrustedHost = (h: string) => {
    removeTrustedMediaHost(h)
    setTrustedHosts(getTrustedMediaHosts())
  }
  const handleAddTrustedHost = () => {
    // normalizeMediaHostInput punycodes IDN and strips scheme/path;
    // invalid input is rejected, not stored.
    if (!normalizeMediaHostInput(trustedInput)) return
    addTrustedMediaHost(trustedInput)
    setTrustedHosts(getTrustedMediaHosts())
    setTrustedInput('')
  }
  const [confirmText, setConfirmText] = useState('')
  const [deleting, setDeleting] = useState(false)
  // Change password (vibe-topics #148 M1): both passwords cross the edge,
  // so the instance notice is shown next to this form as well.
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  // Repeat field (#90 review R2 m3): a typo in the new password would be
  // saved and every other session revoked, and the user could not fix it —
  // changing again needs the old password, which is now the typo.
  const [repeatPassword, setRepeatPassword] = useState('')
  const [pwBusy, setPwBusy] = useState(false)
  // Passkeys (vibe-topics #147): list / rename / remove / add. passkeys
  // null = loading (or off, after a 404); pkError = the list failed —
  // shown as an error, never as "no passkeys yet" (#91 R1 m1).
  const [passkeys, setPasskeys] = useState<PasskeyInfo[] | null>(null)
  const [pkError, setPkError] = useState(false)
  const [pkLoadKey, setPkLoadKey] = useState(0)
  const [newPkName, setNewPkName] = useState('')
  const [pkBusy, setPkBusy] = useState(false)

  useEffect(() => {
    setDisplayName(profile?.displayName || '')
    setCity(profile?.city || '')
    setCountry(profile?.country || '')
    setAvatar(profile?.avatar || '')
    setBio(profile?.bio || '')
    setRoles(profile?.roles || [])
  }, [profile])

  // Load the passkey list once (and on retry); 404 = passkeys off on this
  // instance: render nothing. Any other error is shown as an error, not as
  // an empty list — an empty list invites duplicate registrations
  // (#91 R1 m1).
  useEffect(() => {
    let live = true
    setPkError(false)
    void listPasskeys()
      .then((l) => {
        if (live) setPasskeys(l)
      })
      .catch((e) => {
        if (!live) return
        if (e instanceof APIError && e.status === 404) setPasskeys(null) // off: hide
        else setPkError(true)
      })
    return () => {
      live = false
    }
  }, [pkLoadKey])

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
    // Nested in the profile form; don't let the submit bubble to handleSave.
    e.stopPropagation()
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

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault()
    // This form is nested in the profile form; don't let the submit bubble
    // up to handleSave as well.
    e.stopPropagation()
    if (newPassword.length < 8) {
      setMessage('the new password must be at least 8 characters')
      return
    }
    if (newPassword !== repeatPassword) {
      setMessage('the new passwords do not match')
      return
    }
    setPwBusy(true)
    try {
      await changeMyPassword(oldPassword, newPassword)
      setMessage('password changed — your other sessions are signed out')
      setOldPassword('')
      setNewPassword('')
      setRepeatPassword('')
    } catch (e2) {
      setMessage(e2 instanceof APIError ? e2.message : 'password change failed')
    } finally {
      setPwBusy(false)
    }
  }

  async function refreshPasskeys() {
    try {
      setPasskeys(await listPasskeys())
      setPkError(false)
    } catch {
      setPkError(true)
      setMessage('could not load passkeys')
    }
  }

  async function handleAddPasskey(e: React.FormEvent) {
    e.preventDefault()
    e.stopPropagation() // nested in the profile form
    const name = newPkName.trim() || 'passkey'
    setPkBusy(true)
    try {
      await passkeyRegister(name)
      setNewPkName('')
      await refreshPasskeys()
      setMessage(`passkey "${name}" added`)
    } catch (err) {
      setMessage(err instanceof APIError ? err.message : 'could not add the passkey (cancelled?)')
    } finally {
      setPkBusy(false)
    }
  }

  async function handleRenamePasskey(id: string, name: string) {
    try {
      await renamePasskey(id, name)
      await refreshPasskeys()
      setMessage('passkey renamed')
    } catch (err) {
      setMessage(err instanceof APIError ? err.message : 'rename failed')
    }
  }

  async function handleRemovePasskey(id: string, name: string) {
    try {
      await deletePasskey(id)
      await refreshPasskeys()
      setMessage(`passkey "${name}" removed — it stops working immediately`)
    } catch (err) {
      setMessage(err instanceof APIError ? err.message : 'remove failed')
    }
  }

  function handleRetryList() {
    setPasskeys(null)
    setPkLoadKey((k) => k + 1)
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
      <div className="change-password">
        <h2>change password</h2>
        {/* Both the old and the new password cross the edge here, so the
            per-instance trust-model notice belongs on this form too. */}
        <InstanceNotice />
        <form onSubmit={(e) => void handleChangePassword(e)}>
          <input
            placeholder="current password"
            type="password"
            value={oldPassword}
            onChange={(e) => setOldPassword(e.target.value)}
            autoComplete="current-password"
          />
          <input
            placeholder="new password (min 8 characters)"
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            autoComplete="new-password"
          />
          <input
            placeholder="repeat new password"
            type="password"
            value={repeatPassword}
            onChange={(e) => setRepeatPassword(e.target.value)}
            autoComplete="new-password"
          />
          <button type="submit" disabled={pwBusy}>
            {pwBusy ? 'changing…' : 'change password'}
          </button>
        </form>
      </div>
      {(passkeys !== null || pkError) && passkeysSupported() && (
        <div className="passkeys">
          <h2>passkeys</h2>
          {pkError ? (
            <p className="hint">
              could not load passkeys{' '}
              <button type="button" className="secondary" onClick={handleRetryList}>
                retry
              </button>
            </p>
          ) : (
            passkeys !== null && (
              <>
                <p className="hint">
                  Sign in without typing a password. Topics stores only the public key; the private key
                  stays with your device or password manager (synced passkeys such as iCloud Keychain or
                  Google Password Manager copy it between your devices, end-to-end encrypted). Removing
                  one takes effect immediately.
                </p>
                {passkeys.length === 0 && <p className="hint">no passkeys yet</p>}
                {passkeys.map((p) => (
                  <PasskeyRow
                    key={p.id}
                    info={p}
                    onRename={(name) => handleRenamePasskey(p.id, name)}
                    onRemove={() => void handleRemovePasskey(p.id, p.name)}
                  />
                ))}
                <form onSubmit={(e) => void handleAddPasskey(e)}>
                  <input
                    placeholder="new passkey name (e.g. phone)"
                    value={newPkName}
                    maxLength={PASSKEY_NAME_MAX}
                    onChange={(e) => setNewPkName(e.target.value)}
                  />
                  <button type="submit" disabled={pkBusy}>
                    {pkBusy ? 'adding…' : 'add a passkey'}
                  </button>
                </form>
              </>
            )
          )}
        </div>
      )}
      <div className="media-settings">
        <h2>media</h2>
        <p className="hint">
          Post media is hosted by each post's author and loaded directly from their host — topics
          never proxies it. To keep that from leaking your IP and reading times to media hosts,
          media loads only when you click it unless you opt in below. Video and audio always require
          a click unless you choose "always".
        </p>
        <label>
          auto-load media from
          <select
            value={mediaAutoload}
            onChange={(e) => {
              const v = e.target.value as MediaAutoload
              setMediaAutoload(v)
              setMediaAutoloadState(v)
            }}
          >
            <option value="never">never (click to load)</option>
            <option value="trusted">trusted hosts only</option>
            <option value="always">always</option>
          </select>
        </label>
        <p className="hint">trusted hosts (auto-load images from these hosts):</p>
        {trustedHosts.length === 0 && <p className="hint">none</p>}
        {trustedHosts.map((h) => (
          <span key={h} className="tag-chip">
            {h}{' '}
            <button type="button" className="secondary" onClick={() => handleRemoveTrustedHost(h)}>
              remove
            </button>
          </span>
        ))}
        {/* Not a <form>: this section sits inside the profile <form>, and a
            nested form's submit would bubble to handleSave (profile save).
            A div + type="button" keeps the add local (#228 bug report). */}
        <div className="trusted-host-add">
          <input
            placeholder="add a trusted host — e.g. myzone.b-cdn.net"
            value={trustedInput}
            onChange={(e) => setTrustedInput(e.target.value)}
            onKeyDown={(e) => {
              // isComposing: an IME's Enter confirms the composition, not the
              // input (#105 R1 n1).
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                handleAddTrustedHost()
              }
            }}
          />
          <button type="button" onClick={handleAddTrustedHost}>
            add host
          </button>
        </div>
      </div>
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

// PasskeyRow is one credential row: an editable name (rename to save) and a
// two-step remove button — removal is immediate, so a misclick must not do
// it silently (vibe-topics #147).
function PasskeyRow({
  info,
  onRename,
  onRemove,
}: {
  info: PasskeyInfo
  onRename: (name: string) => Promise<void>
  onRemove: () => void
}) {
  const [name, setName] = useState(info.name)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  return (
    <div className="passkey-row">
      <input
        value={name}
        maxLength={PASSKEY_NAME_MAX}
        onChange={(e) => setName(e.target.value)}
        aria-label={`name of passkey created ${info.createdAt}`}
      />
      <button
        type="button"
        className="secondary"
        disabled={busy || name.trim() === info.name}
        onClick={() => {
          // The rename promise is awaited so busy spans the request —
          // a double click must not send two renames (#91 R1 m3).
          setBusy(true)
          void onRename(name.trim()).finally(() => setBusy(false))
        }}
      >
        rename
      </button>
      <button
        type="button"
        className="danger"
        onClick={() => {
          if (!confirming) {
            setConfirming(true)
            return
          }
          setConfirming(false)
          onRemove()
        }}
      >
        {confirming ? 'confirm remove?' : 'remove'}
      </button>
      <span className="hint">
        added {new Date(info.createdAt).toLocaleDateString()}
        {info.lastUsedAt ? ` · last used ${new Date(info.lastUsedAt).toLocaleDateString()}` : ''}
      </span>
    </div>
  )
}
