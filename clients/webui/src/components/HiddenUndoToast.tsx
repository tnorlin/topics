import { useEffect, useState } from 'react'
import { APIError } from '../api'
import { HIDE_ANNOUNCE, unhideMessage } from '../lib/hides'

// HiddenUndoToast (vibe-topics #171): the undo right after hiding — a
// short-lived toast ("post hidden — undo") fired by HIDE_ANNOUNCE. Undo
// calls unhideMessage (which fires HIDES_CHANGED with hidden=false, so
// open lists re-read) and clears that toast. Mounted once in App.
// Several hides within the window stack (up to 5, deduplicated by URI —
// webui#111 R2 mi6, a single slot would lose the first undo). There is
// ONE shared timer: it restarts on every change and expires the oldest
// toast 8 s after the last hide/undo.
export function HiddenUndoToast({ onError }: { onError: (m: string) => void }) {
  const [uris, setUris] = useState<string[]>([])
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    const onHide = (e: Event) => {
      const u = (e as CustomEvent<{ uri?: string }>).detail?.uri
      if (u) setUris((prev) => (prev.includes(u) ? prev : [...prev.slice(-4), u]))
    }
    window.addEventListener(HIDE_ANNOUNCE, onHide)
    return () => window.removeEventListener(HIDE_ANNOUNCE, onHide)
  }, [])

  // Each toast lasts a few seconds; undo is also in settings → hidden posts.
  useEffect(() => {
    if (uris.length === 0) return
    const t = setTimeout(() => setUris((prev) => prev.slice(1)), 8000)
    return () => clearTimeout(t)
  }, [uris])

  if (uris.length === 0) return null
  return (
    <div className="hidden-undo-toasts">
      {uris.map((uri) => (
        <div className="hidden-undo-toast" role="status" key={uri}>
          <span>post hidden</span>
          <button
            type="button"
            className="link-button"
            disabled={busy === uri}
            onClick={async () => {
              setBusy(uri)
              try {
                await unhideMessage(uri)
                setUris((prev) => prev.filter((u) => u !== uri))
              } catch (e) {
                onError(e instanceof APIError ? e.message : 'could not unhide the post')
              }
              setBusy(null)
            }}
          >
            undo
          </button>
        </div>
      ))}
    </div>
  )
}
