import { useState } from 'react'
import { REACTION_EMOJIS } from '../lib/topics'
import { api, APIError, currentDID } from '../api'
import { hideMessage } from '../lib/hides'
import { ReportDialog } from './ReportDialog'
import type { TopicMessage } from '../types'
import { SOURCE_URL, WEBUI_VERSION } from '../lib/source'
import { TRUST_URL, useInstanceNotice } from '../lib/instance'


// HideButton hides a post for the caller only (vibe-topics #171) and calls
// onHidden so the list drops it right away; undo lives in settings →
// "hidden posts". The author is never told.
export function HideButton({
  uri,
  onHidden,
  onError,
}: {
  uri: string
  onHidden: (uri: string) => void
  onError: (m: string) => void
}) {
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      className="secondary msg-hide"
      disabled={busy}
      aria-label="hide this post"
      title="hide this post from your view only"
      onClick={async () => {
        setBusy(true)
        try {
          await hideMessage(uri)
          onHidden(uri)
        } catch (e) {
          onError(e instanceof APIError ? e.message : 'could not hide the post')
        }
        setBusy(false)
      }}
    >
      {busy ? 'hiding…' : 'hide'}
    </button>
  )
}

// ReportButton opens the report dialog for a post (vibe-topics #42,
// slice 3): the reporter picks the post or its author, a reason category
// and an optional note. Rendered next to HideButton under the same gates
// (not the caller's own post, not deleted) — a report needs a topic
// context, which TopicMessage always carries.
export function ReportButton({ msg }: { msg: TopicMessage }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className="secondary msg-report"
        aria-label="report this post or its author"
        title="report this post or its author to the topic's moderators"
        onClick={() => setOpen(true)}
      >
        report
      </button>
      {open && (
        <ReportDialog
          topicUri={msg.topicUri}
          topicName={msg.topicName}
          postUri={msg.uri}
          authorDid={msg.authorDid}
          authorName={msg.authorName}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

// PirateSkull is the placeholder avatar for removed accounts.
export function PirateSkull({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 2a8 8 0 0 0-8 8c0 2.5 1.2 4.7 3 6.1V19a2 2 0 0 0 2 2h.5a1.5 1.5 0 0 0 1.5-1.5 1.5 1.5 0 0 1 3 0A1.5 1.5 0 0 0 15.5 21H17a2 2 0 0 0 2-2v-2.9c1.8-1.4 3-3.6 3-6.1a8 8 0 0 0-8-8Zm-3.5 9.5a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Zm7 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3ZM12 15.5l-1.2-1.8h2.4L12 15.5Z"
      />
    </svg>
  )
}

// AuthorAvatar renders the author's picture, the pirate-skull placeholder
// for removed accounts (empty or "[deleted]" name — matching how the name
// text renders), or a neutral initial for missing avatars.
export function AuthorAvatar({ name, avatar }: { name: string; avatar?: string }) {
  const removed = !name || name === '[deleted]'
  if (removed) return <PirateSkull className="avatar-thumb deleted" />
  if (avatar && /^data:image\//.test(avatar)) {
    return <img src={avatar} alt="" className="avatar-thumb" loading="lazy" decoding="async" />
  }
  return <span className="avatar-thumb placeholder">{name.trim().charAt(0).toUpperCase() || '?'}</span>
}


// PanelModal: the shared messages-panel scaffold (header + close button)
// used by the topic messages, preview, admin requests, and settings panels.
export function PanelModal({
  title,
  onClose,
  className,
  headingRef,
  children,
}: {
  title: React.ReactNode
  onClose: () => void
  className?: string
  // headingRef lets the page scroll the panel's heading into view when the
  // panel opens (vibe-topics #92); the heading is focusable so the scroll
  // also lands for screen-reader users.
  headingRef?: React.Ref<HTMLHeadingElement>
  children: React.ReactNode
}) {
  return (
    <div className={className ? `messages-panel ${className}` : 'messages-panel'}>
      <div className="panel-header">
        <h2 ref={headingRef} tabIndex={-1}>{title}</h2>
        <button className="secondary" onClick={onClose}>
          close
        </button>
      </div>
      {children}
    </div>
  )
}


export function ReactionBar({
  msg,
  onToggled,
  onError,
}: {
  msg: TopicMessage
  // onToggled receives the reaction state AFTER the toggle ('' = removed):
  // callers re-fetch and poll until the index reflects it (vibe-topics
  // #177) — the write lands one firehose hop after the PDS commit.
  onToggled: (nextEmoji: string) => void
  onError: (m: string) => void
}) {
  const [busy, setBusy] = useState(false)
  async function toggle(emoji: string) {
    if (busy) return
    setBusy(true)
    try {
      const next = msg.myReaction === emoji ? '' : emoji
      await api('/api/v1/reactions', {
        method: 'PUT',
        body: JSON.stringify({ messageUri: msg.uri, emoji: next }),
      })
      onToggled(next)
    } catch (e) {
      onError(e instanceof APIError ? e.message : 'could not save reaction')
    } finally {
      setBusy(false)
    }
  }
  const counts = msg.reactions || {}
  // Only reactions that have been selected render as chips; the picker
  // opens from the dedicated "+" chip (hover OR click — click matters on
  // touch devices where :hover/:focus-visible never fire), not from
  // whole-post hover — so it can never appear over the reply button.
  const [open, setOpen] = useState(false)
  const selected = REACTION_EMOJIS.filter((e) => (counts[e] || 0) > 0 || msg.myReaction === e)
  const unselected = REACTION_EMOJIS.filter((e) => !selected.includes(e))
  return (
    <div className={`reaction-bar${open ? ' picker-open' : ''}`}>
      {selected.map((e) => {
        const count = counts[e] || 0
        const mine = msg.myReaction === e
        return (
          <button
            key={e}
            type="button"
            className={`reaction-chip${mine ? ' mine' : ''}`}
            onClick={() => void toggle(e)}
            disabled={busy}
            aria-pressed={mine}
            title={mine ? 'click to remove your reaction' : 'react'}
          >
            {e}
            {count > 0 && <span className="reaction-count">{count}</span>}
          </button>
        )
      })}
      <button
        type="button"
        className="reaction-add"
        aria-label="add reaction"
        aria-haspopup="true"
        aria-expanded={open}
        disabled={busy || unselected.length === 0}
        title="add reaction"
        onClick={() => setOpen((o) => !o)}
      >
        +
      </button>
      <span className="reaction-picker" role="group" aria-label="add reaction">
        {unselected.map((e) => (
          <button
            key={e}
            type="button"
            className="reaction-chip picker"
            onClick={() => { void toggle(e); setOpen(false) }}
            disabled={busy}
            aria-label={`react ${e}`}
            tabIndex={open ? 0 : -1}
          >
            {e}
          </button>
        ))}
      </span>
    </div>
  )
}

// VoteButton is the upvote control for news posts and thread comments
// (vibe-topics #168): one vote per user per post, retractable. Shows the
// raw point count. onToggled receives the new vote state so callers can
// re-fetch and poll until the index reflects it.
export function VoteButton({
  msg,
  onToggled,
  onError,
}: {
  msg: TopicMessage
  onToggled: (voted: boolean) => void
  onError: (m: string) => void
}) {
  const [busy, setBusy] = useState(false)
  async function toggle() {
    if (busy) return
    setBusy(true)
    try {
      const next = !msg.myVote
      await api('/api/v1/votes', {
        method: 'PUT',
        body: JSON.stringify({ messageUri: msg.uri, upvote: next }),
      })
      onToggled(next)
    } catch (e) {
      onError(e instanceof APIError ? e.message : 'could not save vote')
    } finally {
      setBusy(false)
    }
  }
  const points = msg.points || 0
  const mine = !!msg.myVote
  // A user can't vote on their own post (vibe-topics #168): show the
  // count read-only, no button.
  if (msg.authorDid === currentDID()) {
    return points > 0 ? <span className="vote-count-readonly">{points}</span> : null
  }
  return (
    <button
      type="button"
      className={`vote-button${mine ? ' mine' : ''}`}
      onClick={() => void toggle()}
      disabled={busy}
      aria-pressed={mine}
      title={mine ? 'click to retract your upvote' : 'upvote'}
    >
      <svg viewBox="0 0 24 24" className="vote-arrow" aria-hidden="true">
        <path fill="currentColor" d="M12 4l7 8h-4v8h-6v-8H5z" />
      </svg>
      {points > 0 && <span className="vote-count">{points}</span>}
    </button>
  )
}

// AuthorName renders a message author as a clickable name that opens
// the author's profile page. Deleted authors (no DID) render as static
// text — there is no profile to visit.
export function AuthorName({ name, did, onOpen }: {
  name?: string
  did?: string
  onOpen: (did: string) => void
}) {
  if (!did) return <span className="author">{name || '[deleted]'}</span>
  return (
    <button
      type="button"
      className="author author-link"
      title={`view ${name || 'profile'}`}
      onClick={() => onOpen(did)}
    >
      {name || '[deleted]'}
    </button>
  )
}

// API timestamps are protojson int64: a JSON *string* of unix
// microseconds. Hoisted so the check is not re-created per render.
const MICROS_RE = /^\d+$/

// parseAPITime converts an API timestamp to a Date. Numeric strings are
// unix microseconds and divide to milliseconds (the same convention as
// the invite-expiry rendering); ISO strings still parse; garbage →
// null. Zero (the codec's rendering of a missing value — it is on the
// wire in some response shapes) maps to null rather than epoch 1970:
// an absent timestamp should render nothing, not a nonsense date.
// Number() precision holds to ~year 2255 in micros — beyond any
// realistic timestamp.
export function parseAPITime(v?: string): Date | null {
  if (!v) return null
  if (MICROS_RE.test(v)) {
    const ms = Number(v) / 1000
    return ms > 0 ? new Date(ms) : null
  }
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

// PostTime shows how old a post is: "now" up to 60s, "n minutes ago"
// up to 60m, "n hours ago" until the start of the current day, then the
// bare date. Hovering reveals the full local timestamp YYYY-MM-DD HH:mm.
export function PostTime({ createdAt }: { createdAt?: string }) {
  const t = parseAPITime(createdAt)
  if (!t) return null
  const now = new Date()
  const seconds = Math.floor((now.getTime() - t.getTime()) / 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  const sameDay =
    t.getFullYear() === now.getFullYear() &&
    t.getMonth() === now.getMonth() &&
    t.getDate() === now.getDate()
  let label: string
  if (seconds < 60) label = 'now'
  else if (seconds < 3600) {
    const mins = Math.floor(seconds / 60)
    label = `${mins} minute${mins === 1 ? '' : 's'} ago`
  } else if (sameDay) {
    const hours = Math.floor(seconds / 3600)
    label = `${hours} hour${hours === 1 ? '' : 's'} ago`
  } else label = ymd(t)
  return (
    <time className="post-time" dateTime={t.toISOString()} title={`${ymd(t)} ${pad(t.getHours())}:${pad(t.getMinutes())}`}>
      {label}
    </time>
  )
}

// ViewProfilePage shows another user's public profile full-page (the
// profile card remains for mention-chip quick views).

export function MentionChips({
  mentions,
  onNotFound,
}: {
  mentions: string[]
  onNotFound?: (msg: string) => void
}) {
  return (
    <div className="tag-preview">
      {mentions.map((h) => (
        <button
          key={h}
          type="button"
          className="tag-chip mention-link"
          onClick={() => void lookupProfileByHandle(h, onNotFound)}
        >
          @{h}
        </button>
      ))}
    </div>
  )
}

export const OPEN_PROFILE_EVENT = 'topics-open-profile'

export function openProfileCard(did: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_PROFILE_EVENT, { detail: { did } }))
}

export async function lookupProfileByHandle(handle: string, onNotFound?: (msg: string) => void): Promise<void> {
  try {
    const res = await api<{ profile?: { did: string } }>(
      `/api/v1/profiles/handle/${encodeURIComponent(handle)}`,
    )
    const did = res.profile?.did
    if (did) openProfileCard(did)
    else if (onNotFound) onNotFound(`user @${handle} not found`)
  } catch {
    if (onNotFound) onNotFound(`user @${handle} not found`)
  }
}

// InstanceNotice is the per-instance trust-model notice (vibe-topics #148),
// shown on the auth pages and the password-change form when the instance
// sets INSTANCE_NOTICE. The notice text is rendered as text (never markup),
// with a link to the full explanation in the public repo. Renders nothing
// while loading or when the instance has no notice. role="note", not
// "alert": a fixed notice should not be announced as a live region on every
// page mount (#90 review R1 nit).
export function InstanceNotice() {
  const notice = useInstanceNotice()
  if (!notice) return null
  return (
    <div className="instance-notice" role="note">
      {notice}{' '}
      <a href={TRUST_URL} target="_blank" rel="noopener noreferrer">
        full explanation
      </a>
    </div>
  )
}

// SourceLink points at the published source of the running webui release
// (AGPL-3.0-or-later, vibe-topics #200). It opens in a new tab.
export function SourceLink({ className, role }: { className?: string; role?: string }) {
  return (
    <a className={className ?? 'source-link'} role={role} href={SOURCE_URL} target="_blank" rel="noopener noreferrer">
      source code (AGPL-3.0), v{WEBUI_VERSION}
    </a>
  )
}
