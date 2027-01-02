import { useEffect, useRef, useState } from 'react'
import { APIError, api, currentDID } from '../../api'
import type { Topic } from '../../types'

// Size caps mirror the service (atproto.MaxTopic*CodePoints, vibe-topics
// #242): the server refuses over-long writes with 400; the UI counts code
// points the same way so the user sees the limit before saving.
const MAX_ON_TOPIC = 200
const MAX_OFF_TOPIC = 200
const MAX_RULES = 2000

function codePoints(s: string): number {
  return [...s].length
}

interface GuidanceState {
  onTopic: string
  offTopic: string
  rules: string
  guidanceLocked: boolean
}

interface FreshTopic {
  onTopic?: string
  offTopic?: string
  rules?: string
  guidanceLocked?: boolean
  archived?: boolean
}

// GuidanceSection is the topic settings' community-guidance block
// (vibe-topics #242 slice 3). The three fields — on-topic, off-topic,
// rules — plus the creator lock live on the topic record and are written
// only via SetTopicGuidance (PUT /api/v1/topics/guidance). The server
// enforces every rule; this shows its answers.
//
// Permission model (owner decisions 2026-12-31), mirrored from the
// service contract:
// - Field edits: the creator or an appointed moderator; platform admins
//   always (the webui cannot identify platform admins client-side, so
//   they get the read-only view — the server remains the authority).
// - While guidanceLocked: moderators are refused; only the creator (and
//   platform admins) edit.
// - The lock bit itself: set/cleared only by the creator (and platform
//   admins); a moderator never sees the lock control.
// - Archived topics refuse writes; the section shows read-only.
//
// SettingsDialog mounts this UNKEYED (webui#114 worklog gotcha: a second
// key={topic.uri} would collide with OwnershipSection's key). The effect
// resets on topic.uri and every action captures seq.current, dropping
// writes when the topic changed mid-flight (webui#116 R1 mi1 pattern).
export function GuidanceSection({ topic, onGuidanceChanged }: { topic: Topic; onGuidanceChanged?: () => void }) {
  const me = currentDID()
  const isCreator = !!topic.creator && topic.creator === me
  const [fresh, setFresh] = useState<FreshTopic | null>(null)
  const [moderators, setModerators] = useState<string[]>([])
  const [loaded, setLoaded] = useState(false)
  const [onTopic, setOnTopic] = useState('')
  const [offTopic, setOffTopic] = useState('')
  const [rules, setRules] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const seq = useRef(0)

  useEffect(() => {
    const cur = ++seq.current
    setFresh(null)
    setModerators([])
    setLoaded(false)
    setStatus(null)
    setBusy(false)
    void (async () => {
      try {
        const res = await api<{ topic?: FreshTopic }>(
          `/api/v1/topics/item?uri=${encodeURIComponent(topic.uri)}`,
        )
        if (cur !== seq.current) return
        const t = res.topic ?? null
        setFresh(t)
        setOnTopic(t?.onTopic ?? topic.onTopic ?? '')
        setOffTopic(t?.offTopic ?? topic.offTopic ?? '')
        setRules(t?.rules ?? topic.rules ?? '')
      } catch {
        // A non-creator on a hidden/invited topic may get 403 here; fall
        // back to the list snapshot the dialog was opened from.
        if (cur !== seq.current) return
        setOnTopic(topic.onTopic ?? '')
        setOffTopic(topic.offTopic ?? '')
        setRules(topic.rules ?? '')
      }
      // Moderators list determines whether the caller can edit (when not
      // locked). The creator already knows they can; skip the fetch.
      if (!isCreator) {
        try {
          const res = await api<{ moderators?: { did: string }[] }>(
            `/api/v1/moderators?topicUri=${encodeURIComponent(topic.uri)}`,
          )
          if (cur !== seq.current) return
          setModerators((res.moderators || []).map((m) => m.did))
        } catch {
          if (cur !== seq.current) return
        }
      }
      if (cur === seq.current) setLoaded(true)
    })()
  }, [topic.uri]) // eslint-disable-line react-hooks/exhaustive-deps

  // The fresh fetch wins; until it lands the list snapshot is the best
  // available state.
  const guidanceLocked = fresh?.guidanceLocked ?? topic.guidanceLocked === true
  const archived = fresh?.archived ?? topic.archived === true
  const isModerator = !!me && moderators.includes(me)
  const canEdit = !archived && (isCreator || (isModerator && !guidanceLocked))
  const canToggleLock = !archived && isCreator
  const hasGuidance = !!(onTopic || offTopic || rules)

  // Nothing to show for a non-creator, non-moderator on a topic with no
  // guidance set — the fields are empty and they cannot edit.
  if (loaded && !canEdit && !hasGuidance && !guidanceLocked) return null
  if (!loaded) return null

  async function save(lockNext?: boolean) {
    if (busy) return
    const cur = seq.current
    setBusy(true)
    setStatus(null)
    const body: Record<string, unknown> = {
      topicUri: topic.uri,
      onTopic,
      offTopic,
      rules,
    }
    // guidanceLocked is optional in the contract: absent means "no
    // change to the lock". Send it only when the caller toggles the lock
    // (lockNext !== undefined); a plain field save omits the key.
    if (lockNext !== undefined) body.guidanceLocked = lockNext
    try {
      const res = await api<GuidanceState>('/api/v1/topics/guidance', {
        method: 'PUT',
        body: JSON.stringify(body),
      })
      if (cur !== seq.current) return
      setFresh((f) => ({
        ...(f ?? {}),
        onTopic: res.onTopic,
        offTopic: res.offTopic,
        rules: res.rules,
        guidanceLocked: res.guidanceLocked,
      }))
      setOnTopic(res.onTopic)
      setOffTopic(res.offTopic)
      setRules(res.rules)
      setStatus('guidance saved')
      onGuidanceChanged?.()
    } catch (e) {
      if (cur !== seq.current) return
      setStatus(e instanceof APIError ? e.message : 'could not save guidance')
    } finally {
      if (cur === seq.current) setBusy(false)
    }
  }

  return (
    <section className="guidance-section" aria-label={`community guidance for ${topic.name}`}>
      <h3>community guidance</h3>
      {archived && (
        <p className="hint">this topic is archived — read-only.</p>
      )}
      {guidanceLocked && !isCreator && (
        <p className="hint">
          the guidance is locked — only the creator can change it.
        </p>
      )}
      {canEdit ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <label>
            on-topic{' '}
            <span className="hint">
              ({codePoints(onTopic)}/{MAX_ON_TOPIC})
            </span>
            <input
              aria-label="on-topic"
              value={onTopic}
              onChange={(e) => setOnTopic(e.target.value)}
              placeholder="what belongs here"
            />
          </label>
          <label>
            off-topic{' '}
            <span className="hint">
              ({codePoints(offTopic)}/{MAX_OFF_TOPIC})
            </span>
            <input
              aria-label="off-topic"
              value={offTopic}
              onChange={(e) => setOffTopic(e.target.value)}
              placeholder="what does not belong"
            />
          </label>
          <label>
            rules{' '}
            <span className="hint">
              ({codePoints(rules)}/{MAX_RULES})
            </span>
            <textarea
              aria-label="rules"
              value={rules}
              onChange={(e) => setRules(e.target.value)}
              placeholder="the full community rules"
              rows={4}
            />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? 'saving…' : 'save guidance'}
          </button>
        </form>
      ) : (
        hasGuidance && (
          <div className="guidance-readonly">
            {onTopic && (
              <p className="guidance-line">
                <strong>on-topic:</strong> {onTopic}
              </p>
            )}
            {offTopic && (
              <p className="guidance-line">
                <strong>off-topic:</strong> {offTopic}
              </p>
            )}
            {rules && (
              <details className="guidance-rules">
                <summary>rules</summary>
                <p>{rules}</p>
              </details>
            )}
          </div>
        )
      )}
      {canToggleLock && (
        <p className="guidance-lock">
          <label>
            <input
              type="checkbox"
              checked={guidanceLocked}
              disabled={busy}
              onChange={(e) => void save(e.target.checked)}
            />{' '}
            lock guidance — while locked, only you can edit these fields
            (moderators are refused)
          </label>
        </p>
      )}
      {status && <div className="message">{status}</div>}
    </section>
  )
}
