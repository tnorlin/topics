import { useEffect, useRef, useState } from 'react'
import { APIError, api, currentDID } from '../../api'
import type { Topic } from '../../types'

// Handover state values as protojson emits them for the HandoverState enum
// (api#147 R1 n1: the proto field is an enum, so the wire names are the
// enum names, not the record's lowercase encoding).
const HANDOVER_PENDING = 'HANDOVER_STATE_PENDING'
const HANDOVER_ACCEPTED = 'HANDOVER_STATE_ACCEPTED'

interface Handover {
  uri: string
  topicUri: string
  fromOwner?: string
  newOwner: string
  state: string
  createdAt: string
  acceptedAt: string
}

// OwnershipSection is the topic settings' ownership block (vibe-topics #87,
// slice 3). The creator sees the handover control: offer ownership to an
// appointed moderator, or cancel a pending offer. The addressed member sees
// an accept/decline banner. The server enforces every rule (creator only,
// target must be a member, system topics refuse); this shows its answers.
// The creator cannot unsubscribe from their own topic — the server answers
// 409 "hand over ownership first" — so the topic list links here instead.
// SettingsDialog mounts this with key={topic.uri} (webui#113 R1 m1): the
// popup is not modal, so without the remount a topic switch would keep the
// previous topic's target and shown state and send the offer to the wrong
// member.
export function OwnershipSection({ topic, onOwnershipChanged }: { topic: Topic; onOwnershipChanged?: () => void }) {
  const me = currentDID()
  const isCreator = !!topic.creator && topic.creator === me
  const [handover, setHandover] = useState<Handover | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [candidates, setCandidates] = useState<{ did: string; name: string }[]>([])
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const seq = useRef(0)
  // webui#113 R3 n8: the accept poll must stop when the dialog closes
  // (or the topic switches, which remounts via key={topic.uri}) — a late
  // onOwnershipChanged re-search is harmless but a late setStatus on an
  // unmounted component is not.
  const alive = useRef(true)
  // webui#113 R4 mi5: the effect body must set alive back to true — under
  // React.StrictMode (dev) the mount→cleanup→mount cycle would otherwise
  // leave it false for the component's whole life and the accept poll
  // would return early without ever calling onOwnershipChanged.
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const pending = handover?.state === HANDOVER_PENDING ? handover : null
  const isTarget = !!pending && pending.newOwner === me
  // The section is only for the creator and the pending target; anyone
  // else gets the API's 404 and no UI. Once shown it stays mounted, so a
  // just-accepted handover keeps its status line instead of vanishing.
  const shown = useRef(false)
  if (isCreator || isTarget) shown.current = true
  const visible = shown.current

  useEffect(() => {
    const cur = ++seq.current
    setHandover(null)
    setCandidates([])
    setLoaded(false)
    setStatus(null)
    void (async () => {
      try {
        const res = await api<{ handover?: Handover }>(
          `/api/v1/handover?topicUri=${encodeURIComponent(topic.uri)}`,
        )
        if (cur !== seq.current) return
        setHandover(res.handover ?? null)
        if (topic.creator === me) {
          const mods = await api<{ moderators?: { did: string }[] }>(
            `/api/v1/moderators?topicUri=${encodeURIComponent(topic.uri)}`,
          )
          if (cur !== seq.current) return
          const named = await Promise.all((mods.moderators || []).map(async (m) => ({
            did: m.did,
            name: await nameOf(m.did),
          })))
          if (cur !== seq.current) return
          setCandidates(named)
          if (named.length > 0 && !target) setTarget(named[0].did)
        }
      } catch (e) {
        if (cur !== seq.current) return
        setStatus(e instanceof APIError ? e.message : 'could not load the handover state')
      }
      if (cur === seq.current) setLoaded(true)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topic.uri])

  async function offer(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    // webui#113 R1 m1: never send an offer to a DID that isn't one of
    // this topic's listed candidates — a stale target from a previous
    // topic must not silently become the recipient.
    if (!target || !candidates.some((c) => c.did === target)) {
      setStatus('pick one of the listed moderators')
      return
    }
    setBusy(true)
    setStatus(null)
    try {
      await api('/api/v1/handover', {
        method: 'PUT',
        body: JSON.stringify({ topicUri: topic.uri, newOwner: target }),
      })
      setStatus('offer sent — the new owner sees it in their topic settings')
      const res = await api<{ handover?: Handover }>(
        `/api/v1/handover?topicUri=${encodeURIComponent(topic.uri)}`,
      )
      // The index lists the record a moment later; show the pending offer
      // optimistically so a reopen in between doesn't hide it. Overlay
      // whenever the indexed record isn't a pending offer for this target
      // (webui#113 R1 mi1): a stale accepted record or a previous offer to
      // someone else must not hide the just-sent offer.
      const fresh = res.handover
      if (fresh && fresh.state === HANDOVER_PENDING && fresh.newOwner === target) {
        setHandover(fresh)
      } else {
        setHandover({
          uri: 'pending', topicUri: topic.uri, fromOwner: me ?? undefined, newOwner: target,
          state: HANDOVER_PENDING, createdAt: '', acceptedAt: '',
        })
      }
    } catch (e2) {
      setStatus(e2 instanceof APIError ? e2.message : 'could not offer ownership')
    } finally {
      setBusy(false)
    }
  }

  async function cancel(decline: boolean) {
    if (busy) return
    setBusy(true)
    setStatus(null)
    try {
      await api('/api/v1/handover', {
        method: 'DELETE',
        body: JSON.stringify({ topicUri: topic.uri }),
      })
      setHandover(null)
      // webui#113 R1 n1: the target declines; the creator cancels.
      setStatus(decline ? 'offer declined' : 'handover cancelled')
    } catch (e2) {
      setStatus(e2 instanceof APIError ? e2.message : 'could not cancel the handover')
    } finally {
      setBusy(false)
    }
  }

  async function accept() {
    if (busy) return
    setBusy(true)
    setStatus(null)
    try {
      await api('/api/v1/handover/accept', {
        method: 'POST',
        body: JSON.stringify({ topicUri: topic.uri }),
      })
      setHandover((h) => (h ? { ...h, state: HANDOVER_ACCEPTED } : h))
      // webui#113 R2 n5: the index moves the creator ~50-200 ms after the
      // POST (through the firehose), so an immediate refetch still shows
      // the old owner and the new owner's list would offer an unsubscribe
      // that ends in a 409. Poll the topic until the index shows us as
      // creator — bounded, so a stuck index cannot hang the dialog — then
      // refresh the list and subscriptions. R3 n7: say something is
      // happening while the buttons are disabled.
      setStatus('accepting…')
      let owned = false
      for (let i = 0; i < 10 && !owned && alive.current; i++) {
        try {
          const res = await api<{ topic?: { creator?: string } }>(
            `/api/v1/topics/item?uri=${encodeURIComponent(topic.uri)}`,
          )
          owned = res.topic?.creator === me
        } catch {
          // keep polling within the bound
        }
        if (!owned && i < 9) await new Promise((r) => setTimeout(r, 500))
      }
      if (!alive.current) return
      onOwnershipChanged?.()
      // R3 n9: the open dialog still renders member-mode sections (topic
      // is a snapshot), so the success branch also says to reopen settings.
      setStatus(
        owned
          ? `you now own ${topic.name} — reopen settings for the owner controls`
          : `you now own ${topic.name} — reopen settings once the index catches up to see the owner controls`,
      )
    } catch (e2) {
      setStatus(e2 instanceof APIError ? e2.message : 'could not accept the handover')
    } finally {
      setBusy(false)
    }
  }

  if (!visible) return null

  return (
    <section className="ownership" aria-label={`ownership of ${topic.name}`}>
      <h3>ownership</h3>
      {!loaded && <p className="hint">loading…</p>}
      {loaded && isCreator && (
        <>
          <p className="hint">you own this topic — you cannot unsubscribe until you hand it over</p>
          {pending ? (
            <>
              <p>
                ownership offered to <Name did={pending.newOwner} />
              </p>
              <button type="button" className="secondary" disabled={busy} onClick={() => void cancel(false)}>
                cancel offer
              </button>
            </>
          ) : (
            <form onSubmit={(e) => void offer(e)}>
              {candidates.length === 0 ? (
                // webui#113 R1 n2: offering to moderators is a UI policy,
                // not a server rule — the API accepts any subscribed member.
                <p className="hint">appoint a moderator first — ownership can be offered to one of your moderators</p>
              ) : (
                <>
                  <label>
                    hand over to{' '}
                    <select aria-label="hand over to" value={target} onChange={(e) => setTarget(e.target.value)}>
                      {candidates.map((c) => (
                        <option key={c.did} value={c.did}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="submit" disabled={busy || !target}>
                    hand over ownership
                  </button>
                </>
              )}
            </form>
          )}
        </>
      )}
      {loaded && !isCreator && isTarget && (
        <>
          <p>
            <Name did={topic.creator} /> offered you ownership of {topic.name}
          </p>
          <span className="notif-actions">
            <button type="button" disabled={busy} onClick={() => void accept()}>
              accept
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void cancel(true)}>
              decline
            </button>
          </span>
        </>
      )}
      {status && <div className="message">{status}</div>}
    </section>
  )
}

// Name resolves a DID to a display name, falling back to the DID.
function Name({ did }: { did: string }) {
  const [name, setName] = useState(did)
  useEffect(() => {
    void nameOf(did).then(setName)
  }, [did])
  return <>{name}</>
}

async function nameOf(did: string): Promise<string> {
  try {
    const res = await api<{ profile?: { displayName?: string; handle?: string } }>(
      `/api/v1/profiles/${encodeURIComponent(did)}`,
    )
    const p = res.profile
    return p?.displayName || (p?.handle ? `@${p.handle}` : did)
  } catch {
    return did
  }
}
