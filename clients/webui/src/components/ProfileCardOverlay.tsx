import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { Profile } from '../types'
import { rolesFromWire } from '../lib/topics'
import { OPEN_PROFILE_EVENT } from './common'

// ProfileCard: shows another user's public profile in a dialog. Opened via
// a 'topics-open-profile' CustomEvent so any component can trigger it without
// module-level mutable state. The full-page view lives at /u/:handle.
export function ProfileCardOverlay() {
  const [viewProfile, setViewProfile] = useState<Profile | null>(null)
  const [viewProfileDID, setViewProfileDID] = useState<string | null>(null)
  const profileSeq = useRef(0)
  useEffect(() => {
    const handler = (e: Event) => {
      const did = (e as CustomEvent<{ did: string }>).detail?.did
      if (!did) return
      const seq = ++profileSeq.current
      setViewProfileDID(did)
      setViewProfile(null)
      void (async () => {
        try {
          const res = await api<{ profile: Profile }>(`/api/v1/profiles/${encodeURIComponent(did)}`)
          if (seq !== profileSeq.current) return
          setViewProfile({ ...res.profile, roles: rolesFromWire(res.profile.roles) })
        } catch {
          if (seq !== profileSeq.current) return
          setViewProfileDID(null)
        }
      })()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setViewProfileDID(null)
    }
    window.addEventListener(OPEN_PROFILE_EVENT, handler)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener(OPEN_PROFILE_EVENT, handler)
      window.removeEventListener('keydown', onKey)
    }
  }, [])
  if (!viewProfileDID) return null
  return (
    <div
      className="profile-card-overlay"
      onClick={() => setViewProfileDID(null)}
      role="dialog"
      aria-modal="true"
      aria-label="profile"
    >
      <div
        className="profile-card"
        onClick={(e) => e.stopPropagation()}
        ref={(el) => el?.focus()}
        tabIndex={-1}
      >
        {viewProfile ? (
          <>
            <div className="panel-header">
              {/* A bare profile (unknown to the index, or hidden by a
                  block, vibe-topics #161) has no name or handle. */}
              <h2>{viewProfile.displayName || viewProfile.handle || viewProfile.did}</h2>
              <button className="secondary" onClick={() => setViewProfileDID(null)}>
                close
              </button>
            </div>
            {viewProfile.handle && <p className="hint">@{viewProfile.handle}</p>}
            {viewProfile.avatar && /^data:image\//.test(viewProfile.avatar) && (
              <img src={viewProfile.avatar} alt="avatar" className="avatar-preview" />
            )}
            {(viewProfile.city || viewProfile.country) && (
              <p className="hint">
                {viewProfile.city}
                {viewProfile.city && viewProfile.country ? ', ' : ''}
                {viewProfile.country}
              </p>
            )}
            {viewProfile.roles.length > 0 && (
              <div className="tag-preview">
                {viewProfile.roles.map((r) => (
                  <span key={r} className="tag-chip">{r}</span>
                ))}
              </div>
            )}
          </>
        ) : (
          <p className="hint">loading…</p>
        )}
      </div>
    </div>
  )
}
