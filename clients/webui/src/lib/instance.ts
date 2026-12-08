import { useEffect, useState } from 'react'
import { api } from '../api'

// The per-instance trust-model notice (vibe-topics #148): the BFF's
// GET /api/auth/instance returns { notice }; an empty notice means the
// instance shows none (e.g. a local dev stack). The full explanation lives
// in the public repo's TRUST.md.
export const TRUST_URL = 'https://github.com/tnorlin/topics/blob/main/TRUST.md'

let cached: string | null = null
let inflight: Promise<string> | null = null

// Fetch the notice once per page load. This fails open on purpose — a
// deliberate trade-off: a broken or stalled endpoint must never block
// sign-in or sign-up, and the notice is informational, not a gate (#90
// review R1 m1, R2 nit). The timeout bounds the loading window, so a
// request that never finishes still fails open after 5 s instead of
// keeping registration disabled forever.
export function fetchInstanceNotice(): Promise<string> {
  if (cached !== null) return Promise.resolve(cached)
  inflight ??= api<{ notice?: unknown }>('/api/auth/instance', { signal: AbortSignal.timeout(5000) })
    .then((res) => (cached = typeof res.notice === 'string' ? res.notice : ''))
    .catch(() => (cached = ''))
  return inflight
}

// The notice for the current page load: null while loading, '' when the
// instance has none.
export function useInstanceNotice(): string | null {
  const [notice, setNotice] = useState<string | null>(cached)
  useEffect(() => {
    if (cached !== null) {
      setNotice(cached)
      return
    }
    let live = true
    void fetchInstanceNotice().then((n) => {
      if (live) setNotice(n)
    })
    return () => {
      live = false
    }
  }, [])
  return notice
}
