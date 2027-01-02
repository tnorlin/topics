import { useEffect, useRef, useState } from 'react'
import { api, APIError, getToken, reviewRegistration } from '../api'
import { AuthorName, PostTime } from './common'
import type { AcceptTopicInviteRequest, AcceptTopicInviteResponse, NotificationEvent, NotificationListResponse, PostLink } from '../types'
import { buttonState, connect, getConnectionState, ignore, USER_ROLE, type ConnectionState } from '../lib/connections'
import { blockUser, confirmBlock } from '../lib/blocks'
// The header poll cadence: until SSE (#20) justifies a push, one page
// per interval carries both the list and the badge (unreadCount) in a
// single request — the pairing the backend built the response for.
const POLL_MS = 30_000
const BACKOFF_MS = 5 * 60_000
const PAGE_SIZE = 20

// eventText renders the human line for a kind. Unknown kinds fall
// through to a sane generic rather than breaking the popup.
function eventText(kind: string, name?: string): string {
  switch (kind) {
    case 'reply': return 'replied to your post'
    case 'reaction': return 'reacted to your post'
    case 'mention': return 'mentioned you'
    // vibe-topics #154: a request waiting for an answer, and a
    // connection both sides made.
    case 'connection_request': return 'wants to connect'
    case 'contact': return 'is now connected with you'
    // vibe-topics #145: a registration waiting for the approver's
    // decision. name is the registrant's handle (service stores it with
    // the notification); fall back to the DID if it's missing.
    case 'registration': return `@${name || 'unknown'} registered — waiting for your approval`
    // vibe-topics #77: a member invited the recipient to a topic.
    // Rendered by TopicInviteRow which names the topic and offers join.
    case 'topic_invite': return 'invited you to a topic'
    default: return 'interacted with you'
  }
}

// Handover notifications name the topic and link to its stream
// (webui#113 R1 mi4/n3): subjectUri is the topic URI, resolved to a name
// once per URI and cached. Until the name resolves the row is plain text.
const topicNameCache = new Map<string, string>()

async function topicNameOf(uri: string): Promise<string> {
  const cached = topicNameCache.get(uri)
  if (cached) return cached
  try {
    const res = await api<{ topic?: { name?: string } }>(`/api/v1/topics/item?uri=${encodeURIComponent(uri)}`)
    const name = res.topic?.name ?? uri
    topicNameCache.set(uri, name)
    return name
  } catch {
    return uri
  }
}

function HandoverRow({ n, onOpenTopic }: { n: NotificationEvent; onOpenTopic?: (uri: string, name: string) => void }) {
  const [name, setName] = useState<string | null>(topicNameCache.get(n.subjectUri) ?? null)
  useEffect(() => {
    if (name !== null) return
    let dead = false
    void topicNameOf(n.subjectUri).then((nm) => { if (!dead) setName(nm) })
    return () => { dead = true }
  }, [n.subjectUri, name])
  const label = n.kind === 'handover_offer'
    ? `offered you ownership of ${name ?? 'a topic'}`
    : `accepted ownership of ${name ?? 'a topic'} you handed over`
  if (name === null || !onOpenTopic) return <span className="notif-text">{label}</span>
  return (
    <button
      type="button"
      className="notif-text notif-link"
      onClick={() => onOpenTopic(n.subjectUri, name)}
    >
      {label}
    </button>
  )
}

// ModerationNoticeRow renders a #42 slice-4 moderation_notice (api#165): a
// report-driven moderation action (ResolveReport's WARN/DELETE_POST/
// RESTRICT/BLOCK) against the recipient, delivered late by the service
// (created_at is the delivery time) and category-only — reason carries the
// report category, never the reporter's identity or note, so the reporter
// cannot be inferred from timing or content. subjectUri is the topic URI
// (no postUri: the subject is not a post); the row links to the topic
// stream like the handover rows.
function ModerationNoticeRow({ n, onOpenTopic }: { n: NotificationEvent; onOpenTopic?: (uri: string, name: string) => void }) {
  const [name, setName] = useState<string | null>(topicNameCache.get(n.subjectUri) ?? null)
  useEffect(() => {
    if (name !== null) return
    let dead = false
    void topicNameOf(n.subjectUri).then((nm) => { if (!dead) setName(nm) })
    return () => { dead = true }
  }, [n.subjectUri, name])
  const label = `took a moderation action in ${name ?? 'a topic'} — category: ${n.reason || 'unknown'}`
  if (name === null || !onOpenTopic) return <span className="notif-text">{label}</span>
  return (
    <button
      type="button"
      className="notif-text notif-link"
      onClick={() => onOpenTopic(n.subjectUri, name)}
    >
      {label}
    </button>
  )
}

// TopicInviteRow renders a #77 topic_invite notification: a member
// invited the recipient to an invited/hidden topic by targeting them
// directly. subjectUri is the topic URI (resolved to a name like the
// handover rows). The "join" button calls AcceptTopicInvite — the
// invitation is bound to the recipient's DID, no code involved. After
// joining, the row shows "joined" and the next poll drops it (the
// invitation is no longer pending).
function TopicInviteRow({
  n,
  onOpenTopic,
  onJoin,
  joinState,
}: {
  n: NotificationEvent
  onOpenTopic?: (uri: string, name: string) => void
  onJoin: (topicUri: string) => void
  // #77 R1 F4: 'joining' shows "joining…" (not premature "joined");
  // 'joined' shows the success label; undefined shows the join button.
  joinState?: 'joining' | 'joined' | 'already handled'
}) {
  const [name, setName] = useState<string | null>(topicNameCache.get(n.subjectUri) ?? null)
  useEffect(() => {
    if (name !== null) return
    let dead = false
    void topicNameOf(n.subjectUri).then((nm) => { if (!dead) setName(nm) })
    return () => { dead = true }
  }, [n.subjectUri, name])
  const label = `invited you to ${name ?? 'a topic'}`
  return (
    <>
      {name === null || !onOpenTopic ? (
        <span className="notif-text">{label}</span>
      ) : (
        <button
          type="button"
          className="notif-text notif-link"
          onClick={() => onOpenTopic(n.subjectUri, name)}
        >
          {label}
        </button>
      )}
      {joinState === 'joining' ? (
        <span className="notif-text notif-answer">joining…</span>
      ) : joinState === 'joined' || joinState === 'already handled' ? (
        <span className="notif-text notif-answer">{joinState}</span>
      ) : (
        <span className="notif-actions">
          <button
            type="button"
            aria-label={`join ${name ?? 'the topic'}`}
            onClick={() => onJoin(n.subjectUri)}
          >
            join
          </button>
        </span>
      )}
    </>
  )
}

// NotificationsMenu is the header's notifications affordance: a blue
// dot while unreadCount > 0, and an anchored popup listing the latest
// events (vibe-topics #40). Opening the popup marks everything seen
// (PUT /api/v1/notifications/seen — the per-user marker advances to
// now, so the dot clears). Dismissal mirrors the settings menu:
// click outside or Escape; Escape restores focus to the toggle.
export function NotificationsMenu({ onOpenProfile, onOpenProfilePage, onOpenPost, onOpenRegistrations, onOpenTopic, onError, onJoined }: {
  onOpenProfile: (did: string) => void
  // Opens a profile page, where connection notifications link (#154).
  onOpenProfilePage: (did: string) => void
  // Opens the post a notification links to (vibe-topics #58).
  onOpenPost: (link: PostLink) => void
  // Opens the pending-registrations backlog, where registration
  // notifications link (#145) — the decision UI with the registration
  // info lives there, not on the bare notification row.
  onOpenRegistrations?: () => void
  // Opens a topic's stream, where handover notifications link (#87
  // slice 3 R1 mi4): the accept banner lives in that topic's settings.
  onOpenTopic?: (uri: string, name: string) => void
  // Shows a failed action, as the rest of the app does (#60 R1 W21).
  onError?: (msg: string) => void
  // #77 R1 F3: fired after a successful topic-invite accept so the
  // parent can refresh local subscription state without a full reload.
  onJoined?: (res: AcceptTopicInviteResponse) => void
}) {
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<NotificationEvent[]>([])
  const [unread, setUnread] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  // seq guards response application: only the newest in-flight load
  // applies its result. Without it, a slow poll resolving after the
  // popup-open load would re-light the dot with the stale pre-PUT
  // unreadCount (R1 race finding).
  const seq = useRef(0)
  // openRef mirrors open for the interval callback — the effect's deps
  // are [] (poll lifecycle = mount/unmount), so a bare `open` closure
  // would freeze at the first render and the "paused while the popup
  // is open" gate would silently never hold (R1 stale-closure finding).
  const openRef = useRef(false)
  useEffect(() => { openRef.current = open }, [open])
  // Backoff: during the notifications backend's rollout window the
  // deployed image 404s — a flat 30s retry from every open tab is
  // waste. Consecutive failures stretch the delay; success resets it.
  const failStreak = useRef(0)

  async function load(markSeen: boolean) {
    const mine = ++seq.current
    try {
      const res = await api<NotificationListResponse>(`/api/v1/notifications?limit=${PAGE_SIZE}`)
      if (seq.current !== mine) return
      const list = res.notifications ?? []
      setItems(list)
      // #172: rows that carry pendingRoles need no per-row state read; only
      // rows from an older service (field absent) fall back to it.
      if (markSeen && list.some((n) => n.kind === 'connection_request' && !n.pendingRoles)) void loadRequestStates(list)
      // unreadCount is protojson int64 — a JSON string on the wire.
      // Coerce here (the one boundary) so every comparison downstream
      // is numeric; "5" > 0 worked by coercion luck, but "1" === 1
      // never would.
      setUnread(markSeen ? 0 : Number(res.unreadCount ?? 0))
      setLoaded(true)
      failStreak.current = 0
      if (markSeen) void api('/api/v1/notifications/seen', { method: 'PUT' }).catch(() => {})
    } catch {
      if (seq.current !== mine) return
      // Best-effort poll: a failed fetch keeps the previous list, and
      // a never-loaded state renders as empty rather than an eternal
      // spinner — e.g. while the notifications backend's release is
      // still rolling out (404 from the previous service image).
      failStreak.current++
      setLoaded(true)
    }
  }

  useEffect(() => {
    if (!getToken()) return
    // setTimeout chain (not setInterval): the delay adapts to the
    // failure streak, and the loop stops cleanly on unmount.
    let timer = 0
    const tick = () => {
      if (!document.hidden && !openRef.current) void load(false)
      const delay = failStreak.current >= 3 ? BACKOFF_MS : POLL_MS
      timer = window.setTimeout(tick, delay)
    }
    timer = window.setTimeout(tick, POLL_MS)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Dismissal: click outside or Escape — the same contract as the
  // settings menu (hover-gated menus are hostile to touch).
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.('.notif-menu')) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        btn.current?.focus()
      }
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  // answered holds the requests answered from this popup, so their
  // buttons go away at once; the next load drops the row server-side.
  const [answered, setAnswered] = useState<Record<string, string>>({})
  // requestStates is the pair state behind each request row — the fallback
  // for rows from an older service that carries no pendingRoles (#172),
  // read when the popup opens. A connection_request fires for a pending
  // role in any circle, but Connect back and Ignore act on the user circle
  // only, so they show only where the user circle is what's pending
  // (#60 R1 W20); other rows just link to the profile.
  const [requestStates, setRequestStates] = useState<Record<string, ConnectionState>>({})

  // requestPendingInUserCircle decides whether a request row offers the
  // connect-back/ignore/block actions: from the row's own pendingRoles
  // when the service sends them (#172), else from the fetched pair state.
  function requestPendingInUserCircle(n: NotificationEvent): boolean {
    // An absent pendingRoles means an older service (protojson also omits an
    // empty list) — sound only because the contract guarantees pending_roles
    // is non-empty on connection_request rows (api v0.41.0).
    if (n.pendingRoles) return n.pendingRoles.includes(USER_ROLE)
    const st = requestStates[n.actorDid]
    return !!st && buttonState(st) === 'incoming'
  }

  async function loadRequestStates(list: NotificationEvent[]) {
    const dids = [...new Set(list.filter((n) => n.kind === 'connection_request').map((n) => n.actorDid))]
    const results = await Promise.allSettled(dids.map((d) => getConnectionState(d)))
    const next: Record<string, ConnectionState> = {}
    results.forEach((r) => {
      if (r.status === 'fulfilled') next[r.value.did] = r.value
    })
    setRequestStates(next)
  }

  // answerRequest is Connect back (declare the user circle, keeping the
  // viewer's other circles), Ignore (decline it) or Block (#161: both
  // users hidden from each other), right from the notification (owner
  // decision 2026-11-11). The requester isn't told about either refusal.
  // answerRegistration decides a pending registration right from the
  // notification (vibe-topics #145): the notification's actorDid is the
  // registrant's DID. Reject needs a confirmation — a second review is 409,
  // so it can't be undone. A 409/404 answer (another approver decided
  // first, or the registration expired) is not an error: the row shows
  // "already handled" and drops out. The row clears on the next poll once
  // the PDS's #registration_reviewed event deleted it server-side.
  async function answerRegistration(did: string, decision: 'approve' | 'reject', label: string) {
    if (decision === 'reject' && !window.confirm(`reject @${label}? the handle stays blocked until it expires`)) return
    setAnswered((a) => ({ ...a, [did]: decision === 'approve' ? 'approved' : 'rejected' }))
    try {
      await reviewRegistration(did, decision)
    } catch (err) {
      if (err instanceof APIError && (err.status === 409 || err.status === 404)) {
        setAnswered((a) => ({ ...a, [did]: 'already handled' }))
        return
      }
      onError?.(err instanceof APIError ? err.message : 'something went wrong; try again')
      setAnswered((a) => {
        const next = { ...a }
        delete next[did]
        return next
      })
    }
  }

  async function answerRequest(did: string, how: 'accept' | 'ignore' | 'block', name: string) {
    if (how === 'block' && !confirmBlock(name)) return
    setAnswered((a) => ({ ...a, [did]: how === 'accept' ? 'connected' : how === 'ignore' ? 'ignored' : 'blocked' }))
    try {
      if (how === 'accept') {
        // connect keeps the caller's other circles, so it needs the full pair
        // state — fetched lazily here (one read per accepted request, not
        // one per row on popup open, #172).
        await connect(requestStates[did] ?? (await getConnectionState(did)))
      } else if (how === 'ignore') await ignore(did)
      else await blockUser(did)
    } catch (err) {
      onError?.(err instanceof APIError ? err.message : 'something went wrong; try again')
      setAnswered((a) => {
        const next = { ...a }
        delete next[did]
        return next
      })
    }
  }

  // answerInvite accepts a topic invitation (vibe-topics #77): the
  // "join" button on a topic_invite notification. The invitation is
  // bound to the caller's DID — no code. A 404 (already accepted,
  // expired, or never invited) is not an error: the row shows "already
  // handled" and drops out on the next poll. On success the row shows
  // "joined" immediately, onJoined fires so the parent can refresh
  // local subscription state (R1 F3), and the next poll drops the row
  // server-side.
  async function answerInvite(topicUri: string) {
    setAnswered((a) => ({ ...a, [topicUri]: 'joining' }))
    try {
      const body: AcceptTopicInviteRequest = { topicUri }
      const res = await api<AcceptTopicInviteResponse>('/api/v1/invites/accept', {
        method: 'POST',
        body: JSON.stringify(body),
      })
      setAnswered((a) => ({ ...a, [topicUri]: 'joined' }))
      onJoined?.(res)
    } catch (err) {
      if (err instanceof APIError && (err.status === 404 || err.status === 409)) {
        setAnswered((a) => ({ ...a, [topicUri]: 'already handled' }))
        return
      }
      onError?.(err instanceof APIError ? err.message : 'something went wrong; try again')
      setAnswered((a) => {
        const next = { ...a }
        delete next[topicUri]
        return next
      })
    }
  }

  function toggle() {
    const next = !open
    setOpen(next)
    if (next) void load(true)
  }

  return (
    <div className="notif-menu">
      <button
        type="button"
        ref={btn}
        className="notif-bell"
        title="notifications"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={unread > 0 ? `notifications (${unread} new)` : 'notifications'}
        onClick={toggle}
      >
        alerts
        {unread > 0 && <span className="notif-dot" aria-hidden="true" />}
      </button>
      {/* Live announcement: the dot itself is aria-hidden, so screen
          readers otherwise learn nothing when unreadCount changes. */}
      <span className="sr-only" aria-live="polite">
        {unread > 0 ? `${unread} new notification${unread === 1 ? '' : 's'}` : ''}
      </span>
      {open && (
        <div className="notif-popup" role="dialog" aria-label="notifications">
          {loaded && items.length === 0 && <p className="hint">no notifications yet</p>}
          {!loaded && <p className="hint">loading…</p>}
          {items.filter((n) => !(n.kind === 'registration' && answered[n.actorDid])).map((n) => {
            const postUri = n.postUri ?? ''
            return (
            <div key={n.uri} className="notif-row">
              {n.kind !== 'registration' && (
                <AuthorName name={n.actorName} did={n.actorDid} onOpen={onOpenProfile} />
              )}
              {n.kind === 'handover_offer' || n.kind === 'handover_accepted' ? (
                // Handover events name the topic and link to its stream;
                // subjectUri is the topic URI, not a post (#87 slice 3).
                <HandoverRow n={n} onOpenTopic={onOpenTopic} />
              ) : n.kind === 'moderation_notice' ? (
                // #42 slice 4: delayed, category-only notice of a
                // report-driven moderation action; links to the topic.
                <ModerationNoticeRow n={n} onOpenTopic={onOpenTopic} />
              ) : n.kind === 'topic_invite' ? (
                // #77: direct person-to-person invitation; the join
                // button accepts the server-side invitation (no code).
                <TopicInviteRow
                  n={n}
                  onOpenTopic={onOpenTopic}
                  onJoin={(uri) => void answerInvite(uri)}
                  joinState={answered[n.subjectUri] as 'joining' | 'joined' | 'already handled' | undefined}
                />
              ) : postUri ? (
                // A button, not href="#": no bare-# new tab, and the post
                // page takes focus when this popup unmounts (#43 R1 F7).
                <button
                  type="button"
                  className="notif-text notif-link"
                  onClick={() => {
                    setOpen(false)
                    onOpenPost({ postUri, parentUri: n.parentUri || undefined })
                  }}
                >
                  {eventText(n.kind)}
                </button>
              ) : n.kind === 'registration' ? (
                // Registration review (#145, webui#92 R1 M1): NO AuthorName —
                // a pending account has no profile to open. The text links
                // to the backlog page, where the handle, email and message
                // are shown next to the decision.
                <button
                  type="button"
                  className="notif-text notif-link"
                  onClick={() => {
                    setOpen(false)
                    onOpenRegistrations?.()
                  }}
                >
                  {eventText(n.kind, n.actorName || n.actorDid)}
                </button>
              ) : n.kind === 'contact' || n.kind === 'connection_request' ? (
                // Connection events link to the person's profile page;
                // subjectUri is their DID (#154).
                <button
                  type="button"
                  className="notif-text notif-link"
                  onClick={() => {
                    setOpen(false)
                    onOpenProfilePage(n.actorDid)
                  }}
                >
                  {eventText(n.kind)}
                </button>
              ) : (
                <span className="notif-text">{eventText(n.kind)}</span>
              )}
              <PostTime createdAt={n.createdAt} />
              {n.kind === 'registration' && !answered[n.actorDid] && (
                <span className="notif-actions">
                  <button
                    type="button"
                    aria-label={`approve the registration of ${n.actorName || n.actorDid}`}
                    onClick={() => void answerRegistration(n.actorDid, 'approve', n.actorName || n.actorDid)}
                  >
                    accept
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    aria-label={`reject the registration of ${n.actorName || n.actorDid}`}
                    onClick={() => void answerRegistration(n.actorDid, 'reject', n.actorName || n.actorDid)}
                  >
                    reject
                  </button>
                </span>
              )}
              {n.kind === 'connection_request' && (
                answered[n.actorDid] ? (
                  <span className="notif-text notif-answer">{answered[n.actorDid]}</span>
                ) : requestPendingInUserCircle(n) && (
                  <span className="notif-actions">
                    <button
                      type="button"
                      aria-label={`connect back with ${n.actorName || 'them'}`}
                      onClick={() => void answerRequest(n.actorDid, 'accept', n.actorName)}
                    >
                      connect back
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`ignore the request from ${n.actorName || 'them'}`}
                      onClick={() => void answerRequest(n.actorDid, 'ignore', n.actorName)}
                    >
                      ignore
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`block ${n.actorName || 'them'}`}
                      onClick={() => void answerRequest(n.actorDid, 'block', n.actorName)}
                    >
                      block
                    </button>
                  </span>
                )
              )}
            </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
