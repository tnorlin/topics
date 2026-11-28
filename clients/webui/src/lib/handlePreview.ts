import { useEffect, useState } from 'react'
import { api } from '../api'

// What a registration name would become, as the server decides it
// (vibe-topics #59). The BFF's GET /api/auth/handle-preview applies the
// PDS's own rule and HANDLE_DOMAIN (topics-webui#45 review F1/F2), so the
// page never guesses a domain from its hostname or promises a name the
// server would refuse. Uniqueness is still only known at registration.
export type HandlePreview =
  | { state: 'idle' } // nothing typed, or still waiting out the debounce
  | { state: 'ok'; handle: string }
  | { state: 'invalid'; error: string }
  | { state: 'unavailable' } // no preview endpoint (or it failed): show nothing

const DEBOUNCE_MS = 300

export function useHandlePreview(name: string): HandlePreview {
  const [preview, setPreview] = useState<HandlePreview>({ state: 'idle' })
  useEffect(() => {
    // Drop the previous answer at once: a stale "invalid" must not block a
    // submit of the newly typed name while the debounce runs. Keeping the
    // same object when it's already idle lets React skip a re-render of
    // the whole form on each keystroke (#46 review F1).
    setPreview(p => (p.state === 'idle' ? p : { state: 'idle' }))
    if (!name) return
    // A newer keystroke cancels this one's timer and request, so only the
    // newest name's answer ever applies (#45 review F10).
    const ctrl = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const res = await api<{ handle?: string; error?: string }>(
          `/api/auth/handle-preview?name=${encodeURIComponent(name)}`,
          { signal: ctrl.signal },
        )
        if (ctrl.signal.aborted) return
        if (res.handle) setPreview({ state: 'ok', handle: res.handle })
        else setPreview({ state: 'invalid', error: res.error || 'invalid handle' })
      } catch {
        if (!ctrl.signal.aborted) setPreview({ state: 'unavailable' })
      }
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [name])
  return preview
}
