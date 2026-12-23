import { useEffect, useRef, useState } from 'react'
import { APIError, api, currentDID } from '../../api'
import type { Topic } from '../../types'

// DELETE_FREEZE_MS mirrors the service's deleteFreeze (service_delete.go):
// a topic must be archived at least 7 days before it can be deleted, and
// the clock runs from the record's archivedAt — unarchiving and
// re-archiving restarts it (vibe-topics #91 step 4, owner-confirmed
// design). The UI countdown is advisory: the server reads the PDS record,
// never the index, so its refusal is the authority.
const DELETE_FREEZE_MS = 7 * 24 * 60 * 60 * 1000

interface FreshTopic {
  archived?: boolean
  archivedAt?: string
  subscriberCount?: number
}

// ArchiveSection is the topic settings' archive/delete block (vibe-topics
// #91 step 4 slice C). Archiving is the normal end state of a subtopic —
// read-only for everyone, reversible by the creator; delete is the
// permanent one and requires the 7-day freeze, a type-the-name
// confirmName and zero subscriptions other than the creator's own. The
// server enforces every rule (creator only, system topics refuse); this
// shows its answers. Members who are not the creator get a read-only
// note on an archived topic and nothing otherwise.
//
// SettingsDialog mounts this UNKEYED, after OwnershipSection: an
// identical second key={topic.uri} collides with OwnershipSection's key
// and made React duplicate both components (webui#114 worklog gotcha) —
// the effect reset on topic.uri below is the choice, matching
// ModerationSection and HandoverHistorySection. Because the section is
// unkeyed and the popup is not modal, a topic switch reuses the instance:
// every action captures seq.current and drops its writes when the topic
// changed mid-flight (webui#116 R1 mi1), so a stale result can never
// land on the next topic.
export function ArchiveSection({ topic, subscribed, onArchiveChanged }: { topic: Topic; subscribed: boolean; onArchiveChanged?: () => void }) {
  const me = currentDID()
  const isCreator = !!topic.creator && topic.creator === me
  const [fresh, setFresh] = useState<FreshTopic | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [confirmName, setConfirmName] = useState('')
  const [busy, setBusy] = useState(false)
  const [deleted, setDeleted] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const seq = useRef(0)
  // webui#113 R3 n8 / R4 mi5: the poll must stop when the dialog closes,
  // and the effect body must set alive back to true — under
  // React.StrictMode the mount→cleanup→mount cycle would otherwise leave
  // it false for the component's whole life. The topic switch stops the
  // poll via the seq check in the loop condition (webui#116 R1 mi1).
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    const cur = ++seq.current
    setFresh(null)
    setLoaded(false)
    setConfirming(false)
    setConfirmName('')
    setBusy(false)
    setDeleted(false)
    setStatus(null)
    void (async () => {
      try {
        const res = await api<{ topic?: FreshTopic }>(
          `/api/v1/topics/item?uri=${encodeURIComponent(topic.uri)}`,
        )
        if (cur !== seq.current) return
        setFresh(res.topic ?? null)
      } catch {
        // A non-creator on a hidden/invited topic gets 404 here; the
        // list snapshot the dialog was opened from still carries the
        // archive state, so fall back to it silently.
        if (cur !== seq.current) return
      }
      if (cur === seq.current) setLoaded(true)
    })()
  }, [topic.uri])

  // The fresh fetch wins; until it lands (or on its failure) the list
  // snapshot the dialog was opened from is the best available state.
  const archived = fresh?.archived ?? topic.archived === true
  const archivedAtMicros = Number(fresh?.archivedAt ?? topic.archivedAt ?? '0')
  const archivedAtMs = Number.isFinite(archivedAtMicros) ? archivedAtMicros / 1000 : 0
  const subs = fresh?.subscriberCount ?? topic.subscriberCount ?? 0
  // Other subscribers = everyone minus the caller's own subscription
  // when they have one (webui#116 R1 n1: assuming the creator is always
  // subscribed undercounted after a handover to an owner who never
  // subscribed). The server's 412 remains the authority either way.
  const others = Math.max(0, subs - (subscribed ? 1 : 0))
  const freezeLeft = archived && archivedAtMs > 0 ? archivedAtMs + DELETE_FREEZE_MS - Date.now() : 0
  const freezeElapsed = archived && archivedAtMs > 0 && freezeLeft <= 0

  async function setArchived(next: boolean) {
    if (busy || deleted) return
    // webui#116 R1 mi1: the section is unkeyed, so a topic switch mid-
    // flight reuses this instance — capture seq and drop every write
    // when the topic changed (ModerationSection L333-341 pattern).
    const cur = seq.current
    setBusy(true)
    setStatus(null)
    try {
      const res = await api<{ archived?: boolean; archivedAt?: string }>('/api/v1/topics/archive', {
        method: 'PUT',
        body: JSON.stringify({ topicUri: topic.uri, archived: next }),
      })
      if (cur !== seq.current) return
      setFresh((f) => ({ ...(f ?? {}), archived: res.archived ?? next, archivedAt: String(res.archivedAt ?? '0') }))
      setConfirming(false)
      setConfirmName('')
      setStatus(next
        ? 'topic archived — it is now read-only for everyone; you can unarchive or delete it here'
        : 'topic unarchived — writes are open again')
      onArchiveChanged?.()
    } catch (e) {
      if (cur !== seq.current) return
      setStatus(e instanceof APIError ? e.message : 'could not change the archive state')
    } finally {
      if (cur === seq.current) setBusy(false)
    }
  }

  async function deleteTopic() {
    if (busy || deleted) return
    // Never send a confirmName that is not the topic's exact name — the
    // server refuses it (400), but the button is also disabled below, so
    // this guard is for programmatic calls only.
    if (confirmName !== topic.name) {
      setStatus(`type the topic name exactly: ${topic.name}`)
      return
    }
    const cur = seq.current
    setBusy(true)
    setStatus(null)
    try {
      await api('/api/v1/topics', {
        method: 'DELETE',
        body: JSON.stringify({ topicUri: topic.uri, confirmName }),
      })
      if (cur !== seq.current) return
      // The index cascade follows the firehose tombstone (~50-200 ms),
      // so poll the topic until it is gone — bounded, so a stuck index
      // cannot hang the dialog; the seq check stops the poll on a topic
      // switch (webui#116 R1 mi1) — then refresh the list (webui#113
      // R2 n5 pattern).
      setStatus('deleting…')
      let gone = false
      for (let i = 0; i < 10 && !gone && alive.current && cur === seq.current; i++) {
        try {
          await api(`/api/v1/topics/item?uri=${encodeURIComponent(topic.uri)}`)
        } catch (e) {
          if (e instanceof APIError && e.status === 404) gone = true
        }
        if (!gone && i < 9) await new Promise((r) => setTimeout(r, 500))
      }
      if (cur !== seq.current || !alive.current) return
      setDeleted(true)
      setStatus(gone
        ? 'topic deleted'
        : 'topic deleted — it disappears from the list once the index catches up')
      onArchiveChanged?.()
    } catch (e) {
      if (cur !== seq.current) return
      setStatus(e instanceof APIError ? e.message : 'could not delete the topic')
    } finally {
      if (cur === seq.current) setBusy(false)
    }
  }

  if (!loaded) return null
  if (deleted) {
    // webui#116 R1 n2: terminal state — the topic is gone, so no
    // controls stay offered (both would answer 404).
    return (
      <section className="archive" aria-label={`archive and delete for ${topic.name}`}>
        <h3>archive &amp; delete</h3>
        {status && <div className="message">{status}</div>}
        <p className="hint">this topic no longer exists — close the dialog.</p>
      </section>
    )
  }
  if (!isCreator) {
    // Members get the read-only note on an archived topic, nothing else.
    if (!archived) return null
    return (
      <section className="archive" aria-label={`archive state of ${topic.name}`}>
        <h3>archive</h3>
        <p className="hint">this topic is archived — read-only. the creator can unarchive or delete it.</p>
      </section>
    )
  }

  return (
    <section className="archive" aria-label={`archive and delete for ${topic.name}`}>
      <h3>archive &amp; delete</h3>
      {!archived && (
        <>
          <p className="hint">
            archiving makes the topic read-only for everyone — members keep reading, writes are refused.
            you can unarchive later; delete becomes possible after 7 days.
          </p>
          {confirming ? (
            <>
              <p>archive {topic.name}? this makes the topic read-only for everyone.</p>
              <span className="notif-actions">
                <button type="button" disabled={busy} onClick={() => void setArchived(true)}>
                  confirm archive
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setConfirming(false)}>
                  cancel
                </button>
              </span>
            </>
          ) : (
            <button type="button" className="secondary" disabled={busy} onClick={() => setConfirming(true)}>
              archive topic
            </button>
          )}
        </>
      )}
      {archived && (
        <>
          <p className="hint">
            archived{archivedAtMs > 0 ? ` on ${new Date(archivedAtMs).toISOString().slice(0, 10)}` : ''} —
            read-only for everyone.
            {archivedAtMs > 0 && (
              freezeElapsed
                ? ' the 7-day freeze has elapsed — delete is possible.'
                : ` can be deleted in ${Math.ceil(freezeLeft / (24 * 60 * 60 * 1000))} day(s).`
            )}
          </p>
          <button type="button" className="secondary" disabled={busy} onClick={() => void setArchived(false)}>
            unarchive topic
          </button>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void deleteTopic()
            }}
          >
            <p className="hint">
              deleting is permanent: the topic record and its moderator, moderation and handover records are
              removed; posts stay in their authors' repos but disappear from the app.
              {others > 0 && ` ${others} other subscriber(s) must unsubscribe first.`}
            </p>
            <label>
              type the topic name to confirm{' '}
              <input
                aria-label="confirm topic name"
                value={confirmName}
                onChange={(e) => setConfirmName(e.target.value)}
                placeholder={topic.name}
              />
            </label>
            <button type="submit" disabled={busy || !freezeElapsed || confirmName !== topic.name}>
              delete topic permanently
            </button>
          </form>
        </>
      )}
      {status && <div className="message">{status}</div>}
    </section>
  )
}
