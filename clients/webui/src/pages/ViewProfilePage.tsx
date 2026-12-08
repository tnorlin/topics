import { useEffect, useRef, useState } from 'react'
import { api, currentDID } from '../api'
import type { Profile } from '../types'
import { rolesFromWire } from '../lib/topics'
import { useNavigate, useParams } from '../lib/router'
import { useAuth } from '../context/AuthContext'
import { BlockButton, ConnectButton, MutualConnections } from '../components/Connections'

// ViewProfilePage shows another user's public profile full-page (/u/:handle,
// vibe-topics #152). The param may be a handle or a DID — the profiles
// endpoint serves both. The profile card overlay remains for mention-chip
// quick views. Profile-page avatar: 160x160, click opens the full-size
// (400x400) stored source in a lightbox (vibe-topics #43).
export function ViewProfilePage() {
  const { handle } = useParams()
  const navigate = useNavigate()
  const { setMessage } = useAuth()
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  // Lightbox (#43): Escape or the close button closes; focus moves to the
  // close button on open and back to the avatar button on close. It resets
  // when the handle changes so another profile never re-opens it (#73 R1 W58).
  const [avatarOpen, setAvatarOpen] = useState(false)
  const avatarBtnRef = useRef<HTMLButtonElement>(null)
  const lightboxCloseRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!avatarOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAvatarOpen(false)
    }
    window.addEventListener('keydown', onKey)
    const btn = avatarBtnRef.current
    lightboxCloseRef.current?.focus()
    return () => {
      window.removeEventListener('keydown', onKey)
      btn?.focus()
    }
  }, [avatarOpen])
  // Fetch the target profile when the page opens. The previous profile is
  // cleared BEFORE the fetch: navigating A → other page → author B must
  // not flash A's data while B loads. The fetch failure state
  // distinguishes "unavailable" from "loading".
  useEffect(() => {
    if (!handle) return
    let cancelled = false
    setProfile(null)
    setLoadFailed(false)
    setAvatarOpen(false)
    void (async () => {
      try {
        const path = handle.startsWith('did:')
          ? `/api/v1/profiles/${encodeURIComponent(handle)}`
          : `/api/v1/profiles/handle/${encodeURIComponent(handle)}`
        const res = await api<{ profile: Profile }>(path)
        if (!cancelled) setProfile({ ...res.profile, roles: rolesFromWire(res.profile.roles) })
      } catch {
        if (!cancelled) setLoadFailed(true)
      }
    })()
    return () => { cancelled = true }
  }, [handle])
  return (
    <div className="view-profile panel">
      <div className="panel-header">
        {/* A profile the index doesn't know, or one hidden by a block,
            comes back bare: fall back to the DID. */}
        <h2>{profile ? (profile.displayName || profile.handle || profile.did) : 'profile'}</h2>
        <button className="secondary" onClick={() => navigate('/')}>back</button>
      </div>
      {profile ? (
        <>
          {profile.handle && <p className="hint">@{profile.handle}</p>}
          {profile.avatar && /^data:image\//.test(profile.avatar) && (
            <button
              type="button"
              className="avatar-profile-btn"
              ref={avatarBtnRef}
              onClick={() => setAvatarOpen(true)}
              aria-label="view full-size avatar"
            >
              <img src={profile.avatar} alt="avatar" className="avatar-profile" />
            </button>
          )}
          {profile.bio && <p className="profile-bio">{profile.bio}</p>}
          {(profile.newsReputation || 0) > 0 && (
            <p className="hint">news reputation: {profile.newsReputation}</p>
          )}
          {(profile.city || profile.country) && (
            <p className="hint">
              {profile.city}
              {profile.city && profile.country ? ', ' : ''}
              {profile.country}
            </p>
          )}
          {profile.roles.length > 0 && (
            <div className="tag-preview">
              {profile.roles.map((r) => (
                <span key={r} className="tag-chip">{r}</span>
              ))}
            </div>
          )}
          {/* Connections (vibe-topics #154), not on your own profile. */}
          {profile.did && profile.did !== currentDID() && (
            <>
              <ConnectButton
                did={profile.did}
                name={profile.displayName || profile.handle}
                onError={setMessage}
              />
              <MutualConnections did={profile.did} />
              {/* Blocks (vibe-topics #161): hides both of you from each
                  other; undone from "blocked users" in settings. */}
              <BlockButton
                did={profile.did}
                name={profile.displayName || profile.handle || profile.did}
                onBlocked={() => {
                  setMessage(`blocked ${profile.displayName || profile.handle || 'the user'}`)
                  navigate('/')
                }}
                onError={setMessage}
              />
            </>
          )}
        </>
      ) : loadFailed ? (
        <p className="hint">profile unavailable</p>
      ) : (
        <p className="hint">loading…</p>
      )}
      {avatarOpen && profile?.avatar && (
        <div
          className="avatar-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="full-size avatar"
          onClick={() => setAvatarOpen(false)}
        >
          {/* A focusable close control inside the dialog, so keyboard focus
              has somewhere to land besides the backdrop (#73 R1 W58). */}
          <button
            type="button"
            className="secondary avatar-lightbox-close"
            ref={lightboxCloseRef}
            onClick={() => setAvatarOpen(false)}
          >
            close
          </button>
          <img
            src={profile.avatar}
            alt="full-size avatar"
            className="avatar-full"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  )
}
