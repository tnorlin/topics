import { useEffect, useRef, useState } from 'react'
import { APIError, api, currentDID } from '../../api'
import type { Topic } from '../../types'

interface Moderator {
  did: string
  name: string
}

// pending holds this page's own adds and removes per topic until the
// index agrees (#69 R1 W37). The index lists a change a moment after the
// write, so a reload in between, or reopening the dialog, would show the
// old list. Module-level, so it outlives the dialog; each entry is dropped
// once a load reflects it, or once it's older than PENDING_TTL_MS: it
// only bridges a few seconds of index lag, and an entry no load confirmed
// must not mask a later change made elsewhere (#69 R2 W40).
const PENDING_TTL_MS = 60_000
const pending = new Map<string, { added: Map<string, Moderator & { at: number }>; removed: Map<string, number> }>()

function pendingFor(topicUri: string) {
  let p = pending.get(topicUri)
  if (!p) {
    p = { added: new Map(), removed: new Map() }
    pending.set(topicUri, p)
  }
  return p
}

// withPending applies a topic's pending changes to a loaded list, and
// forgets the ones the index now reflects or that have expired.
function withPending(topicUri: string, loaded: Moderator[]): Moderator[] {
  const p = pendingFor(topicUri)
  const now = Date.now()
  const listed = (did: string) => loaded.some((m) => m.did === did)
  for (const [did, a] of [...p.added]) if (listed(did) || now - a.at > PENDING_TTL_MS) p.added.delete(did)
  for (const [did, at] of [...p.removed]) if (!listed(did) || now - at > PENDING_TTL_MS) p.removed.delete(did)
  return [
    ...loaded.filter((m) => !p.removed.has(m.did)),
    ...[...p.added.values()].filter((a) => !listed(a.did)).map(({ did, name }) => ({ did, name })),
  ]
}

// resetPendingModerators clears the overlay; tests use it between cases.
export function resetPendingModerators(): void {
  pending.clear()
}

// ModeratorsSection is the topic settings' moderators list (vibe-topics
// #176, #87). Anyone who can see the topic sees who moderates it; its
// creator also appoints moderators by handle and removes them. The
// server enforces all of it (creator only, the appointee must be a
// member, not the creator); this shows its answers.
export function ModeratorsSection({ topic }: { topic: Topic }) {
  const isCreator = !!topic.creator && topic.creator === currentDID()
  const [moderators, setModerators] = useState<Moderator[]>([])
  const [loaded, setLoaded] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [handle, setHandle] = useState('')
  const [busy, setBusy] = useState(false)
  const seq = useRef(0)

  useEffect(() => {
    const cur = ++seq.current
    setModerators([])
    setLoaded(false)
    setStatus(null)
    void (async () => {
      try {
        const res = await api<{ moderators?: { did: string }[] }>(
          `/api/v1/moderators?topicUri=${encodeURIComponent(topic.uri)}`,
        )
        const named = await Promise.all((res.moderators || []).map((m) => withName(m.did)))
        if (cur !== seq.current) return
        setModerators(withPending(topic.uri, named))
      } catch (e) {
        if (cur !== seq.current) return
        setStatus(e instanceof APIError ? e.message : 'could not load moderators')
      }
      if (cur === seq.current) setLoaded(true)
    })()
  }, [topic.uri])

  async function add(e: React.FormEvent) {
    e.preventDefault()
    const h = handle.trim().replace(/^@/, '')
    if (!h || busy) return
    setBusy(true)
    setStatus(null)
    try {
      let did: string | undefined
      try {
        const res = await api<{ profile?: { did: string; displayName?: string; handle?: string } }>(
          `/api/v1/profiles/handle/${encodeURIComponent(h)}`,
        )
        did = res.profile?.did
      } catch {
        did = undefined
      }
      if (!did) {
        setStatus(`user @${h} not found`)
        return
      }
      await api('/api/v1/moderators', {
        method: 'PUT',
        body: JSON.stringify({ topicUri: topic.uri, moderator: did }),
      })
      // The index lists the appointment a moment later; show it now.
      const added = { did, name: `@${h}` }
      const p = pendingFor(topic.uri)
      p.removed.delete(did)
      p.added.set(did, { ...added, at: Date.now() })
      setModerators((ms) => (ms.some((m) => m.did === did) ? ms : [...ms, added]))
      setHandle('')
      setStatus(`@${h} is now a moderator of ${topic.name}`)
    } catch (e2) {
      setStatus(e2 instanceof APIError ? e2.message : 'could not add the moderator')
    } finally {
      setBusy(false)
    }
  }

  async function remove(m: Moderator) {
    if (busy) return
    setBusy(true)
    setStatus(null)
    try {
      await api('/api/v1/moderators', {
        method: 'DELETE',
        body: JSON.stringify({ topicUri: topic.uri, moderator: m.did }),
      })
      const p = pendingFor(topic.uri)
      p.added.delete(m.did)
      p.removed.set(m.did, Date.now())
      setModerators((ms) => ms.filter((x) => x.did !== m.did))
      setStatus(`${m.name} is no longer a moderator`)
    } catch (e2) {
      setStatus(e2 instanceof APIError ? e2.message : 'could not remove the moderator')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="moderators" aria-label={`moderators of ${topic.name}`}>
      <h3>moderators</h3>
      <p className="hint">
        moderators can delete any post in this topic{isCreator ? '; you moderate it as its creator' : ''}
      </p>
      {!loaded && <p className="hint">loading…</p>}
      {loaded && moderators.length === 0 && <p className="hint">no appointed moderators</p>}
      <ul className="request-list">
        {moderators.map((m) => (
          <li key={m.did} className="request-row">
            <span className="person-name">{m.name}</span>
            {isCreator && (
              <button
                type="button"
                className="secondary"
                disabled={busy}
                aria-label={`remove ${m.name} as moderator`}
                onClick={() => void remove(m)}
              >
                remove
              </button>
            )}
          </li>
        ))}
      </ul>
      {isCreator && (
        <form className="moderator-add" onSubmit={(e) => void add(e)}>
          <input
            placeholder="add a moderator by handle"
            aria-label="handle of the member to make moderator"
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
          />
          <button type="submit" disabled={busy || !handle.trim().replace(/^@/, '')}>
            {busy ? 'saving…' : 'add'}
          </button>
          <p className="hint">only members of the topic can be appointed</p>
        </form>
      )}
      {/* Always mounted, so the live region exists before its first
          message (#69 R1 W38). */}
      <p className="hint" role="status">{status ?? ''}</p>
    </section>
  )
}

// withName resolves a moderator's display name, falling back to the
// handle, then the DID (an unindexed or blocked profile comes back bare).
async function withName(did: string): Promise<Moderator> {
  try {
    const res = await api<{ profile?: { displayName?: string; handle?: string } }>(
      `/api/v1/profiles/${encodeURIComponent(did)}`,
    )
    const p = res.profile
    return { did, name: p?.displayName || (p?.handle ? `@${p.handle}` : did) }
  } catch {
    return { did, name: did }
  }
}
