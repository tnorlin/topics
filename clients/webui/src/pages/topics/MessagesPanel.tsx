import { currentDID } from '../../api'
import { canReport } from '../../lib/reports'
import type { MediaRef, Topic, TopicMessage } from '../../types'
import { AuthorAvatar, AuthorName, HideButton, PanelModal, PostTime, ReactionBar, ReportButton, VoteButton } from '../../components/common'
import { MediaPicker } from '../../components/MediaPicker'
import { PostHeader } from '../../components/PostHeader'
import { ThreadBlock } from '../../components/ThreadBlock'
import { BlockedCollapse } from '../../components/MessageBody'

// The open-topic messages panel: composer first, then the list (the list
// runs to the bottom of the window, so a form after it would sit below
// every loaded post — #50 review R1 F1). Moved out of TopicsPage (#152).
export function MessagesPanel({
  openTopic,
  onClose,
  messagesHeading,
  postSubject,
  setPostSubject,
  postUrl,
  setPostUrl,
  postContent,
  setPostContent,
  postMedia,
  setPostMedia,
  hashtags,
  onPost,
  messages,
  setMessages,
  authorAvatars,
  onOpenProfile,
  deleteBusy,
  moderators,
  onDeleteMessage,
  onReload,
  nextCursor,
  moreBusy,
  onShowMore,
  setMessage,
}: {
  openTopic: Topic
  onClose: () => void
  messagesHeading: React.RefObject<HTMLHeadingElement>
  postSubject: string
  setPostSubject: (v: string) => void
  postUrl: string
  setPostUrl: (v: string) => void
  postContent: string
  setPostContent: (v: string) => void
  postMedia: MediaRef[]
  setPostMedia: (v: MediaRef[]) => void
  hashtags: string[]
  onPost: (e: React.FormEvent, topic: Topic) => void
  messages: TopicMessage[]
  setMessages: React.Dispatch<React.SetStateAction<TopicMessage[]>>
  authorAvatars: Record<string, string>
  onOpenProfile: (did: string) => void
  deleteBusy: boolean
  // moderators: the topic's appointed moderators; they and the creator
  // can delete any post (vibe-topics #87, #174).
  moderators: string[]
  onDeleteMessage: (m: TopicMessage) => void
  // onReload re-fetches the panel after a reaction/vote toggle, polling
  // until the toggled post reflects it (vibe-topics #177, #168). The
  // second arg is the reaction emoji ('' = removed) or a vote marker.
  onReload: (m: TopicMessage, next?: string | { voted: boolean }) => void
  nextCursor: string | null
  moreBusy: boolean
  onShowMore: () => void
  setMessage: (m: string | null) => void
}) {
  return (
    <PanelModal title={openTopic.name} onClose={onClose} headingRef={messagesHeading}>
      {/* Community guidance (vibe-topics #242 slice 3): a one-two line
          on-topic/off-topic heading plus an expandable rules affordance,
          shown when any guidance field is set. Public metadata — visible
          to everyone who can see the topic, not just members. */}
      {(openTopic.onTopic || openTopic.offTopic || openTopic.rules) && (
        <div className="topic-guidance">
          {openTopic.onTopic && (
            <p className="guidance-line">
              <strong>on-topic:</strong> {openTopic.onTopic}
            </p>
          )}
          {openTopic.offTopic && (
            <p className="guidance-line">
              <strong>off-topic:</strong> {openTopic.offTopic}
            </p>
          )}
          {openTopic.rules && (
            <details className="guidance-rules">
              <summary>rules</summary>
              <p>{openTopic.rules}</p>
            </details>
          )}
        </div>
      )}
      <form className="message-form" onSubmit={(e) => void onPost(e, openTopic)}>
        <input
          placeholder="subject"
          value={postSubject}
          onChange={(e) => setPostSubject(e.target.value)}
        />
        <input
          placeholder="link url (optional) — https://…"
          value={postUrl}
          onChange={(e) => setPostUrl(e.target.value)}
          inputMode="url"
        />
        <textarea
          placeholder="content — use #hashtags to make it searchable"
          value={postContent}
          onChange={(e) => setPostContent(e.target.value)}
        />
        {hashtags.length > 0 && (
          <div className="tag-preview">
            {hashtags.map((h) => (
              <span key={h} className="tag-chip">
                #{h}
              </span>
            ))}
          </div>
        )}
        <MediaPicker
          media={postMedia}
          onChange={setPostMedia}
          onLinkUrl={(u) => setPostUrl(u)}
        />
        <button type="submit">post</button>
      </form>
      <ul className="messages">
        {messages.map((m) => {
          const me = currentDID()
          const isMod = !!me && (me === openTopic.creator || moderators.includes(me || ''))
          return (
          <li key={m.uri} className="msg">
            <BlockedCollapse blocked={m.authorBlocked}>
              <div className="msg-meta">
                <AuthorAvatar name={m.authorName} avatar={authorAvatars[m.authorDid]} />
                <AuthorName name={m.authorName} did={m.authorDid} onOpen={onOpenProfile} />
                <PostTime createdAt={m.createdAt} />
              </div>
              {m.deleted ? (
                <p className="deleted-post">[deleted]</p>
              ) : (
                <>
                  <PostHeader subject={m.subject} url={m.url} />
                  <p className="msg-content">{m.content}</p>
                  {m.hashtags && m.hashtags.length > 0 && (
                    <div className="tag-preview">
                      {m.hashtags.map((h) => (
                        <span key={h} className="tag-chip">
                          #{h}
                        </span>
                      ))}
                    </div>
                  )}
                </>
              )}
            </BlockedCollapse>
            <div className="msg-actions">
              {/* In news or its subtopics (inNews) only the author's
                  self-delete is hidden (vibe-topics #220, webui#100 R1 M1);
                  the creator/moderator delete stays — that is the
                  moderation/tombstone path. */}
              {!m.deleted && me && (isMod || (me === m.authorDid && !m.inNews)) && (
                <button
                  type="button"
                  className="secondary msg-delete"
                  disabled={deleteBusy}
                  onClick={() => void onDeleteMessage(m)}
                >
                  delete
                </button>
              )}
              {/* Personal hide (vibe-topics #171), never on the caller's
                  own post; undo in settings → "hidden posts". */}
              {!m.deleted && me && me !== m.authorDid && (
                <HideButton
                  uri={m.uri}
                  onHidden={(uri) => setMessages((prev) => prev.filter((p) => p.uri !== uri))}
                  onError={setMessage}
                />
              )}
              {/* Report (vibe-topics #42 slice 3): same gates as hide —
                  never the caller's own post; the dialog offers the post
                  or its author as the target. */}
              {canReport(m, me) && <ReportButton msg={m} />}
              {m.inNews ? (
                <VoteButton msg={m} onToggled={(voted) => onReload(m, { voted })} onError={setMessage} />
              ) : (
                <ReactionBar msg={m} onToggled={(next) => onReload(m, next)} onError={setMessage} />
              )}
            </div>
            <ThreadBlock
              msg={m}
              avatars={authorAvatars}
              canModerate={isMod}
              onOpenProfile={onOpenProfile}
              onReplied={(count) =>
                setMessages((prev) => prev.map((x) => (x.uri === m.uri ? { ...x, replyCount: count } : x)))
              }
              onError={setMessage}
            />
          </li>
          )
        })}
        {messages.length === 0 && <li className="empty">no messages yet</li>}
      </ul>
      {nextCursor && (
        <button
          className="new-posts show-more"
          onClick={onShowMore}
          disabled={moreBusy}
          aria-busy={moreBusy}
        >
          {moreBusy ? 'loading…' : 'show more messages'}
        </button>
      )}
    </PanelModal>
  )
}
