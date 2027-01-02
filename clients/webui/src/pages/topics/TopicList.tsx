import { useState } from 'react'
import { currentDID } from '../../api'
import type { Topic, TopicInviteInfo } from '../../types'
import { byRankThenName } from '../../lib/topics'
import { describeAudience } from '../../lib/audience'

// InvitePersonForm is the "invite a person" input (vibe-topics #77):
// instead of generating a code to pass on by hand, the inviter targets
// a specific person by handle or DID. The server creates a DID-bound
// invitation and fires a topic_invite notification — no code is
// exposed. Local input state per topic row; the busy flag comes from
// the parent hook so concurrent invites to different topics don't
// block each other.
function InvitePersonForm({
  topic,
  busy,
  onInvitePerson,
}: {
  topic: Topic
  busy: boolean
  onInvitePerson: (t: Topic, target: string) => void
}) {
  const [target, setTarget] = useState('')
  const submit = () => {
    const trimmed = target.trim()
    if (!trimmed || busy) return
    onInvitePerson(topic, trimmed)
    setTarget('')
  }
  return (
    <span className="invite-person-form">
      <input
        type="text"
        value={target}
        placeholder="handle or DID"
        aria-label={`invite a person to ${topic.name}`}
        disabled={busy}
        onChange={(e) => setTarget(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            submit()
          }
        }}
      />
      <button
        type="button"
        className="secondary"
        aria-label={`send invitation to ${target || 'person'} for ${topic.name}`}
        disabled={busy || !target.trim()}
        onClick={submit}
      >
        {busy ? 'sending…' : 'invite person'}
      </button>
    </span>
  )
}

// The topics list with invite rows, rank arrows and drag-and-drop reorder
// (vibe-topics #152: moved out of TopicsPage). Purely presentational plus
// callbacks.
export function TopicList({
  results,
  ranks,
  subscriptions,
  inviteInfo,
  focusOnMount,
  inviteFocusUri,
  parentByUri,
  onDrillDown,
  onOpenSettings,
  onSubscribe,
  onUnsubscribe,
  onAdminRequests,
  onInviteLoad,
  onGenerateInvite,
  onInvitePerson,
  invitePersonBusy,
  swapRanks,
  searching,
  searchError,
  uuidSuggestion,
  onUuidHint,
}: {
  results: Topic[]
  searching: boolean
  // #54: searchError — the last search failed; uuidSuggestion — the topic
  // uuid from the last empty root uuid search (drives the invitation-code
  // hint); onUuidHint — the hint button's action.
  searchError: boolean
  uuidSuggestion: string | null
  onUuidHint: () => void
  ranks: Record<string, number>
  subscriptions: string[]
  inviteInfo: Record<string, TopicInviteInfo>
  focusOnMount: (el: HTMLElement | null) => void
  inviteFocusUri: React.MutableRefObject<string | null>
  parentByUri: Map<string, Topic>
  onDrillDown: (uri: string) => void
  onOpenSettings: (t: Topic, e?: React.MouseEvent<HTMLAnchorElement>) => void
  onSubscribe: (t: Topic) => void
  onUnsubscribe: (t: Topic) => void
  onAdminRequests: (t: Topic) => void
  onInviteLoad: (uri: string) => void
  onGenerateInvite: (t: Topic) => void
  // #77: direct person-to-person invitation — target a handle or DID.
  onInvitePerson: (t: Topic, target: string) => void
  invitePersonBusy: Record<string, boolean>
  swapRanks: (from: Topic, to: Topic, fromPos: number, toPos: number) => void
}) {
  return (
    <ul className="topics">
      {[...results].sort(byRankThenName(ranks)).map((t, i, sorted) => {
        const ownAudience = describeAudience(t.visibility)
        const parent = t.parentUri ? parentByUri.get(t.parentUri) : undefined
        const viaAudience = describeAudience(parent?.visibility)
        const invite = inviteInfo[t.uri]
        const subscribed = subscriptions.includes(t.uri)
        const moveRank = (dir: -1 | 1) => {
          const other = sorted[i + dir]
          if (!other) return
          void swapRanks(t, other, i, i + dir)
        }
        return (
          <li
            key={t.uri}
            className="topic"
            draggable
            onDragStart={(e) => e.dataTransfer.setData('text/plain', t.uri)}
            onDragOver={(e) => {
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              e.currentTarget.classList.add('drag-over')
            }}
            onDragLeave={(e) => e.currentTarget.classList.remove('drag-over')}
            onDragEnd={(e) => e.currentTarget.classList.remove('drag-over')}
            onDrop={(e) => {
              e.currentTarget.classList.remove('drag-over')
              e.preventDefault()
              const fromUri = e.dataTransfer.getData('text/plain')
              const fromIdx = sorted.findIndex((x) => x.uri === fromUri)
              if (fromIdx >= 0) void swapRanks(sorted[fromIdx], t, fromIdx, i)
            }}
          >
            <div>
              <strong>
                <a
                  href="#"
                  onClick={(e) => {
                    e.preventDefault()
                    void onOpenSettings(t, e)
                  }}
                  title="topic settings"
                  aria-label={`topic settings for ${t.name}`}
                >
                  {t.name}
                </a>
              </strong>
              {t.isSystem && (
                <>
                  <span className="sys-badge">system</span>
                  <button
                    type="button"
                    className="subtopic-link"
                    onClick={() => onDrillDown(t.uri)}
                  >
                    subtopics
                  </button>
                </>
              )}
              {t.level && t.level !== 'public' && (
                <span className="sys-badge level-badge">{t.level}</span>
              )}
              {/* #91 step 4: an archived topic is read-only; the badge
                  tells members before they try to post (the server
                  refuses anyway). */}
              {t.archived && <span className="sys-badge">archived</span>}
              <span className="count">{t.subscriberCount} subscribers</span>
              {t.description && <p>{t.description}</p>}
              {ownAudience && <p className="vis-note">{ownAudience}</p>}
              {parent && viaAudience && <p className="vis-note">via {parent.name}: {viaAudience}</p>}
              <div className="rank-row">
                <button
                  type="button"
                  className="arrow"
                  aria-label={`move ${t.name} up`}
                  disabled={i === 0}
                  onClick={() => moveRank(-1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="arrow"
                  aria-label={`move ${t.name} down`}
                  disabled={i === sorted.length - 1}
                  onClick={() => moveRank(1)}
                >
                  ↓
                </button>
              </div>
              {/* Only members and the creator can invite (the server's
                  canGenerateInvite), so nobody else gets a control that
                  can never succeed; leaving the topic hides it too
                  (#48 review R2 F10). The row is a live region, the
                  button keeps focus while loading, and the result takes
                  focus when it appears (R2 F11). */}
              {(t.level === 'invited' || t.level === 'hidden') &&
                (subscribed || (!!t.creator && t.creator === currentDID())) && (
                <div className="invite-row" aria-live="polite">
                  {!invite || invite.loading ? (
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`invite to ${t.name}`}
                      aria-busy={invite?.loading || undefined}
                      aria-disabled={invite?.loading || undefined}
                      onClick={() => {
                        if (invite?.loading) return
                        inviteFocusUri.current = t.uri
                        void onInviteLoad(t.uri)
                      }}
                    >
                      {invite?.loading ? 'loading…' : 'invite…'}
                    </button>
                  ) : !invite.canGenerate ? (
                    <span className="invite-code" tabIndex={-1} data-invite-uri={t.uri} ref={focusOnMount}>
                      you can't invite to this topic
                    </span>
                  ) : (
                    <>
                      {invite.code ? (
                        <span className="invite-code">
                          invite code: <code>{invite.code}</code>
                          {invite.codeExpiresAt &&
                            ` (expires ${new Date(Number(invite.codeExpiresAt) / 1000).toLocaleString()})`}
                        </span>
                      ) : (
                        <span className="invite-code">no active invite code</span>
                      )}
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`generate an invite code for ${t.name}`}
                        data-invite-uri={t.uri}
                        ref={focusOnMount}
                        onClick={() => void onGenerateInvite(t)}
                      >
                        generate code
                      </button>
                      {/* #77: direct person-to-person invitation — the
                          invitee gets a notification with a join action,
                          no code to pass on by hand. */}
                      <InvitePersonForm
                        topic={t}
                        busy={!!invitePersonBusy[t.uri]}
                        onInvitePerson={onInvitePerson}
                      />
                    </>
                  )}
                </div>
              )}
            </div>
            {subscribed ? (
              <>
                {/* #87 slice 3: the creator cannot unsubscribe from their
                    own topic (the server answers 409) — point at the
                    handover control in topic settings instead. */}
                {t.creator && t.creator === currentDID() ? (
                  <button
                    className="secondary"
                    onClick={(e) => {
                      e.preventDefault()
                      void onOpenSettings(t)
                    }}
                  >
                    hand over ownership to unsubscribe
                  </button>
                ) : (
                  <button className="secondary" onClick={() => void onUnsubscribe(t)}>
                    unsubscribe
                  </button>
                )}
                <a
                  href="#"
                  className="settings-link"
                  onClick={(e) => {
                    e.preventDefault()
                    void onOpenSettings(t)
                  }}
                >
                  topic settings
                </a>
                {(t.level === 'invited' || t.level === 'hidden') && t.creator === currentDID() && (
                  <a
                    href="#"
                    className="settings-link"
                    onClick={(e) => {
                      e.preventDefault()
                      void onAdminRequests(t)
                    }}
                  >
                    applications
                  </a>
                )}
              </>
            ) : (
              <>
                {!!t.creator && t.creator === currentDID() && (
                  <p className="hint">you created this topic but aren't subscribed, so its posts aren't in your stream</p>
                )}
                <button onClick={() => void onSubscribe(t)}>subscribe</button>
              </>
            )}
          </li>
        )
      })}
      {results.length === 0 && !searching && (
        searchError ? (
          <li className="empty">search failed — try again</li>
        ) : (
          <li className="empty">
            no topics found
            {uuidSuggestion && (
              <>
                {' '}— have an invitation code? use the{' '}
                <button type="button" className="link-button" onClick={onUuidHint}>
                  hidden topic
                </button>{' '}
                form below
              </>
            )}
          </li>
        )
      )}
    </ul>
  )
}
