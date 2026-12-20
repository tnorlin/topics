import { useEffect, useRef, useState } from 'react'
import { APIError, api, currentDID } from '../../api'
import type { Topic } from '../../types'

type ActionName = 'MODERATION_ACTION_WARN' | 'MODERATION_ACTION_RESTRICT' | 'MODERATION_ACTION_BLOCK'

interface ModerationEntry {
  uri: string
  did: string
  action: ActionName
  reason?: string
  expiresAt?: string // unix micros, protojson string; absent = permanent
  createdAt?: string
  moderatorDid?: string
  name?: string // resolved member name
  moderatorName?: string // resolved moderator name
}

const ACTION_LABEL: Record<ActionName, string> = {
  MODERATION_ACTION_WARN: 'warn',
  MODERATION_ACTION_RESTRICT: 'restrict',
  MODERATION_ACTION_BLOCK: 'block',
}

// pairKey is the overlay's reconciliation key for restrict/block: those are
// one live record per (did, action) — a deterministic rkey — so a pending add
// is reconciled by the pair, not by the record URI (which the PUT response
// doesn't carry). Warns have a unique TID rkey per event and can't be lifted;
// they reconcile on did + reason + createdAt at/after the apply time
// (webui#112 R1 m1).
const pairKey = (did: string, action: ActionName) => `${did}|${action}`

// pending holds this page's own applies and lifts per topic until the index
// agrees, the same bridge as the moderators list (#69 R1 W37). Module-level
// so it outlives the dialog; entries drop once a load reflects them or after
// PENDING_TTL_MS.
const PENDING_TTL_MS = 60_000

// A lifted mark remembers the lifted row's URI, so "the index still lists the
// pair" is decided by URI, not by the clocks: same URI = the lifted row
// (index lagging, stay hidden); a different URI = a re-apply from elsewhere
// (show it); no row = the index caught up (webui#112 R2 m2).
interface LiftedMark {
  at: number
  uri: string
}

const pending = new Map<
  string,
  { added: Map<string, ModerationEntry & { at: number; seen?: string[] }>; lifted: Map<string, LiftedMark> }
>()

function pendingFor(topicUri: string) {
  let p = pending.get(topicUri)
  if (!p) {
    p = { added: new Map(), lifted: new Map() }
    pending.set(topicUri, p)
  }
  return p
}

// warnReconciled matches a pending warn against a loaded row with the same
// did and reason whose URI was NOT already listed when the apply happened
// (warns have unique TID rkeys; comparing timestamps would trust the client
// clock — webui#112 R2 n3).
function warnReconciled(a: ModerationEntry & { at: number; seen?: string[] }, loaded: ModerationEntry[]): boolean {
  const seen = new Set(a.seen ?? [])
  return loaded.some(
    (l) =>
      l.did === a.did &&
      l.action === 'MODERATION_ACTION_WARN' &&
      (l.reason ?? '') === (a.reason ?? '') &&
      !seen.has(l.uri),
  )
}

// withPending applies a topic's pending changes to a loaded list, and forgets
// the ones the index now reflects or that have expired.
function withPending(topicUri: string, loaded: ModerationEntry[]): ModerationEntry[] {
  const p = pendingFor(topicUri)
  const now = Date.now()
  const live = (did: string, action: ActionName) =>
    loaded.find((l) => l.did === did && l.action === action)
  for (const [k, a] of [...p.added]) {
    const reconciled =
      a.action === 'MODERATION_ACTION_WARN' ? warnReconciled(a, loaded) : !!live(a.did, a.action)
    if (reconciled || now - a.at > PENDING_TTL_MS) p.added.delete(k)
  }
  for (const [k, m] of [...p.lifted]) {
    const [did, action] = k.split('|') as [string, ActionName]
    const l = live(did, action)
    const synthetic = m.uri.startsWith('pending-')
    // Synthetic marks (pending lifts) live until the TTL: the real row's
    // deterministic URI never equals the synthetic one, and the pair may be
    // unlisted between the lift and the put landing. Real marks drop when
    // the index caught up (row gone) or a different real URI holds the pair
    // (webui#112 R3 mi3).
    if (now - m.at > PENDING_TTL_MS || (!synthetic && (!l || l.uri !== m.uri))) p.lifted.delete(k)
  }
  return [
    ...loaded.filter((a) => !p.lifted.has(pairKey(a.did, a.action))),
    ...[...p.added.values()].map((a) => {
      const { at, seen, ...rest } = a
      void at
      void seen
      return rest
    }),
  ]
}

// resetPendingModeration clears the overlay; tests use it between cases.
export function resetPendingModeration(): void {
  pending.clear()
}

// namesOf resolves a set of DIDs to display names with ONE profile GET per
// DID (webui#112 R1 mi2), falling back to handle then DID. Exported for the
// handover history section (slice 4), which resolves the same way.
export async function namesOf(dids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  await Promise.all(
    [...new Set(dids)].map(async (did) => {
      try {
        const res = await api<{ profile?: { displayName?: string; handle?: string } }>(
          `/api/v1/profiles/${encodeURIComponent(did)}`,
        )
        const p = res.profile
        out.set(did, p?.displayName || (p?.handle ? `@${p.handle}` : did))
      } catch {
        out.set(did, did)
      }
    }),
  )
  return out
}

// ModerationSection is the topic settings' Moderation section (vibe-topics
// #87, slice 2): warn / restrict / block a member, lift a restrict or block,
// and see the topic's action history. Only the creator and appointed
// moderators may use it — the API answers 403 to anyone else, and the section
// then stays hidden. The server enforces every gate; this shows its answers.
export function ModerationSection({ topic }: { topic: Topic }) {
  const [allowed, setAllowed] = useState(false)
  const [entries, setEntries] = useState<ModerationEntry[]>([])
  const [cursor, setCursor] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [handle, setHandle] = useState('')
  const [action, setAction] = useState<ActionName>('MODERATION_ACTION_WARN')
  const [reason, setReason] = useState('')
  const [expires, setExpires] = useState('')
  const [busy, setBusy] = useState(false)
  const seq = useRef(0)
  const entriesRef = useRef(entries)
  entriesRef.current = entries

  async function loadPage(topicUri: string, cur: number, cursorArg: string, append: boolean) {
    const q = `/api/v1/moderation?topicUri=${encodeURIComponent(topicUri)}&limit=100` +
      (cursorArg ? `&cursor=${encodeURIComponent(cursorArg)}` : '')
    const res = await api<{ actions?: ModerationEntry[]; cursor?: string }>(q)
    if (cur !== seq.current) return
    setAllowed(true)
    const names = await namesOf((res.actions || []).flatMap((a) => [a.did, a.moderatorDid || '']))
    if (cur !== seq.current) return
    const named = (res.actions || []).map((a) => ({
      ...a,
      name: names.get(a.did) || a.did,
      moderatorName: a.moderatorDid ? names.get(a.moderatorDid) || a.moderatorDid : undefined,
    }))
    setCursor(res.cursor || '')
    setEntries((prev) => withPending(topicUri, append ? [...prev, ...named] : named))
  }

  async function load(topicUri: string, cur: number) {
    try {
      await loadPage(topicUri, cur, '', false)
    } catch (e) {
      if (cur !== seq.current) return
      if (e instanceof APIError && e.status === 403) {
        setAllowed(false) // not a moderator: the section stays hidden
        return
      }
      setAllowed(true)
      setStatus(e instanceof APIError ? e.message : 'could not load moderation actions')
    }
    if (cur === seq.current) setLoaded(true)
  }

  useEffect(() => {
    const cur = ++seq.current
    // Hide until this topic's load proves otherwise, so a switch from a
    // moderated topic to one the user cannot moderate never flashes the
    // section (same fix as HandoverHistorySection, webui#114 R1 n1).
    setAllowed(false)
    setEntries([])
    setCursor('')
    setLoaded(false)
    setStatus(null)
    void load(topic.uri, cur)
  }, [topic.uri])

  async function apply(e: React.FormEvent) {
    e.preventDefault()
    const h = handle.trim().replace(/^@/, '')
    if (!h || busy) return
    setBusy(true)
    setStatus(null)
    try {
      let did: string | undefined
      try {
        const res = await api<{ profile?: { did: string } }>(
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
      const body: Record<string, unknown> = { topicUri: topic.uri, did, action }
      if (reason.trim()) body.reason = reason.trim()
      if (expires && action !== 'MODERATION_ACTION_WARN') {
        // protojson int64: unix micros as a string; warn ignores expiry.
        body.expiresAt = String((Date.now() + Number(expires) * 1000) * 1000)
      }
      await api('/api/v1/moderation', { method: 'PUT', body: JSON.stringify(body) })
      // The index lists the action a moment later; show it now. Keyed by
      // (did, action) for restrict/block so the overlay reconciles against
      // the real row; warns by their synthetic URI (unique TID rkey).
      const entry: ModerationEntry & { at: number; seen?: string[] } = {
        uri: `pending-${did}-${action}-${Date.now()}`,
        did,
        action,
        reason: body.reason as string | undefined,
        expiresAt: body.expiresAt as string | undefined,
        createdAt: String(Date.now() * 1000),
        moderatorDid: currentDID() || undefined,
        name: `@${h}`,
        at: Date.now(),
        // Warns reconcile by "a row that wasn't listed at apply time", so
        // snapshot the listed URIs now (no clock comparison — R2 n3).
        seen: entriesRef.current.map((e) => e.uri),
      }
      const key = action === 'MODERATION_ACTION_WARN' ? entry.uri : pairKey(did, action)
      pendingFor(topic.uri).added.set(key, entry)
      setEntries((es) => [...es, entry])
      setHandle('')
      setReason('')
      setExpires('')
      setStatus(`${ACTION_LABEL[action]} applied to @${h}`)
      void load(topic.uri, seq.current)
    } catch (e2) {
      setStatus(e2 instanceof APIError ? e2.message : 'could not apply the action')
    } finally {
      setBusy(false)
    }
  }

  async function lift(a: ModerationEntry) {
    if (busy) return
    setBusy(true)
    setStatus(null)
    try {
      await api('/api/v1/moderation', {
        method: 'DELETE',
        body: JSON.stringify({ topicUri: topic.uri, did: a.did, action: a.action }),
      })
      // Remove the pending add for this pair too, and mark the pair lifted
      // by (did, action) so a reloaded list hides the indexed row as well.
      const p = pendingFor(topic.uri)
      const k = pairKey(a.did, a.action)
      p.added.delete(k)
      p.lifted.set(k, { at: Date.now(), uri: a.uri })
      setEntries((es) => es.filter((x) => pairKey(x.did, x.action) !== k))
      setStatus(`${ACTION_LABEL[a.action]} lifted for ${a.name || a.did}`)
      void load(topic.uri, seq.current)
    } catch (e2) {
      setStatus(e2 instanceof APIError ? e2.message : 'could not lift the action')
    } finally {
      setBusy(false)
    }
  }

  if (!allowed) return null

  const nowMicros = Date.now() * 1000
  const isExpired = (a: ModerationEntry) => !!a.expiresAt && Number(a.expiresAt) <= nowMicros

  return (
    <section className="moderation" aria-label={`moderation actions in ${topic.name}`}>
      <h3>moderation</h3>
      <p className="hint">
        warn, restrict (read-only) or block (removed, cannot rejoin) a member; restrict and block can be
        lifted
      </p>
      {!loaded && <p className="hint">loading…</p>}
      {loaded && entries.length === 0 && <p className="hint">no moderation actions yet</p>}
      <ul className="request-list">
        {entries.map((a) => (
          <li key={a.uri} className="request-row">
            <span className="person-name">
              {a.name || a.did} — {ACTION_LABEL[a.action]}
              {a.expiresAt
                ? isExpired(a)
                  ? ' (expired)'
                  : ` until ${new Date(Number(a.expiresAt) / 1000).toLocaleString()}`
                : ' (permanent)'}
              {a.reason ? ` — “${a.reason}”` : ''}
              {a.moderatorName ? ` — by ${a.moderatorName}` : ''}
            </span>
            {a.action !== 'MODERATION_ACTION_WARN' && !isExpired(a) && (
              <button
                type="button"
                className="secondary"
                disabled={busy}
                aria-label={`lift ${ACTION_LABEL[a.action]} for ${a.name || a.did}`}
                onClick={() => void lift(a)}
              >
                lift
              </button>
            )}
          </li>
        ))}
      </ul>
      {cursor && (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void (async () => {
            const cur = seq.current
            setBusy(true)
            try {
              await loadPage(topic.uri, cur, cursor, true)
            } catch (e) {
              // Guard the error too: a page requested for the previous
              // topic must not land its error on this topic's section
              // (webui#114 R1 mi1; pre-existing shape, fixed here too).
              if (cur === seq.current) {
                setStatus(e instanceof APIError ? e.message : 'could not load more actions')
              }
            } finally {
              setBusy(false)
            }
          })()}
        >
          show more
        </button>
      )}
      <form className="moderation-apply" onSubmit={(e) => void apply(e)}>
        <input
          placeholder="member handle"
          aria-label="handle of the member to sanction"
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
        />
        <select aria-label="action" value={action} onChange={(e) => setAction(e.target.value as ActionName)}>
          <option value="MODERATION_ACTION_WARN">warn</option>
          <option value="MODERATION_ACTION_RESTRICT">restrict</option>
          <option value="MODERATION_ACTION_BLOCK">block</option>
        </select>
        <input
          placeholder="reason (optional, shown to the member on warn)"
          aria-label="reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <select aria-label="expires" value={expires} onChange={(e) => setExpires(e.target.value)}>
          <option value="">never expires</option>
          <option value="3600">1 hour</option>
          <option value="86400">24 hours</option>
          <option value="604800">7 days</option>
        </select>
        <button type="submit" disabled={busy || !handle.trim().replace(/^@/, '')}>
          {busy ? 'saving…' : 'apply'}
        </button>
      </form>
      {/* Always mounted, so the live region exists before its first
          message (#69 R1 W38). */}
      <p className="hint" role="status">{status ?? ''}</p>
    </section>
  )
}
