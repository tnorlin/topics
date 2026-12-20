import { useEffect, useRef, useState } from 'react'
import { APIError, api } from '../../api'
import type { Topic } from '../../types'
import { namesOf } from './ModerationSection'

// Handover state values as protojson emits them for the HandoverState enum
// (the wire names are the enum names, same as OwnershipSection).
const HANDOVER_PENDING = 'HANDOVER_STATE_PENDING'

interface HandoverEntry {
  uri: string
  fromOwner?: string
  newOwner: string
  state: string
  createdAt: string // unix micros, protojson string
  acceptedAt?: string // unix micros, protojson string; "0" while pending
}

interface NamedHandover extends HandoverEntry {
  fromName?: string
  toName: string
}

// fmt renders a protojson int64 (unix micros as a string) as a local date.
function fmt(micros?: string): string {
  return micros && Number(micros) > 0 ? new Date(Number(micros) / 1000).toLocaleString() : ''
}

// HandoverHistorySection is the topic settings' handover history (vibe-topics
// #87, slice 4 — the moderation inbox's ownership half). It lists the
// topic's accepted handovers (the ownership chain) plus the current pending
// offer, if any, newest first; cancelled, declined and superseded offers are
// not retained in the index (they appear in the audit log as
// topic.handover_offer / topic.handover_cancel). Only the topic's creator
// and appointed moderators may list — the API answers 403 to anyone else,
// former owners included, and the section then stays hidden like
// ModerationSection. The list loads when the dialog opens; reopen settings
// to see a handover that happened meanwhile.
export function HandoverHistorySection({ topic }: { topic: Topic }) {
  const [allowed, setAllowed] = useState(false)
  const [entries, setEntries] = useState<NamedHandover[]>([])
  const [cursor, setCursor] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const seq = useRef(0)

  async function loadPage(topicUri: string, cur: number, cursorArg: string, append: boolean) {
    const q =
      `/api/v1/handovers?topicUri=${encodeURIComponent(topicUri)}&limit=100` +
      (cursorArg ? `&cursor=${encodeURIComponent(cursorArg)}` : '')
    const res = await api<{ handovers?: HandoverEntry[]; cursor?: string }>(q)
    if (cur !== seq.current) return
    setAllowed(true)
    const names = await namesOf((res.handovers || []).flatMap((h) => [h.fromOwner || '', h.newOwner]))
    if (cur !== seq.current) return
    const named = (res.handovers || []).map((h) => ({
      ...h,
      fromName: h.fromOwner ? names.get(h.fromOwner) || h.fromOwner : undefined,
      toName: names.get(h.newOwner) || h.newOwner,
    }))
    setCursor(res.cursor || '')
    setEntries((prev) => (append ? [...prev, ...named] : named))
  }

  async function load(topicUri: string, cur: number) {
    try {
      await loadPage(topicUri, cur, '', false)
    } catch (e) {
      if (cur !== seq.current) return
      if (e instanceof APIError && e.status === 403) {
        setAllowed(false) // not creator/moderator: the section stays hidden
        return
      }
      setAllowed(true)
      setStatus(e instanceof APIError ? e.message : 'could not load the handover history')
    }
    if (cur === seq.current) setLoaded(true)
  }

  useEffect(() => {
    const cur = ++seq.current
    // Hide until this topic's load proves otherwise, so a switch from a
    // moderated topic to one the user cannot moderate never flashes the
    // section (webui#114 R1 n1).
    setAllowed(false)
    setEntries([])
    setCursor('')
    setLoaded(false)
    setStatus(null)
    void load(topic.uri, cur)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load is recreated every render; the effect must run only on a topic switch, same intentional pattern as OwnershipSection.
  }, [topic.uri])

  if (!allowed) return null

  return (
    <section className="handovers" aria-label={`handover history of ${topic.name}`}>
      <h3>handovers</h3>
      <p className="hint">
        the ownership chain — accepted handovers plus the current pending offer, if any; cancelled,
        declined and superseded offers are not kept
      </p>
      {!loaded && <p className="hint">loading…</p>}
      {loaded && entries.length === 0 && <p className="hint">no handovers yet</p>}
      <ul className="request-list">
        {entries.map((h) => (
          <li key={h.uri} className="request-row">
            <span className="person-name">
              {h.fromName || h.fromOwner || '…'} → {h.toName}
              {h.state === HANDOVER_PENDING
                ? ` — offer pending since ${fmt(h.createdAt)}`
                : ` — accepted ${fmt(h.acceptedAt)}`}
            </span>
          </li>
        ))}
      </ul>
      {cursor && (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() =>
            void (async () => {
              const cur = seq.current
              setBusy(true)
              try {
                await loadPage(topic.uri, cur, cursor, true)
              } catch (e) {
                // Guard the error too: a page requested for the previous
                // topic must not land its error on this topic's section
                // (webui#114 R1 mi1).
                if (cur === seq.current) {
                  setStatus(e instanceof APIError ? e.message : 'could not load more handovers')
                }
              } finally {
                setBusy(false)
              }
            })()
          }
        >
          show more
        </button>
      )}
      {/* Always mounted, so the live region exists before its first
          message (#69 R1 W38). */}
      <p className="hint" role="status">
        {status ?? ''}
      </p>
    </section>
  )
}
