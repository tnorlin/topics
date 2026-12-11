import { currentDID } from '../../api'
import type { Topic, TopicMessage } from '../../types'
import { AuthorAvatar, AuthorName, PanelModal, PostTime, ReactionBar, VoteButton } from '../../components/common'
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
        <button type="submit">post</button>
      </form>
      <ul className="messages">
        {messages.map((m) => (
          <li key={m.uri} className="msg">
            <BlockedCollapse blocked={m.authorBlocked}>
              <AuthorAvatar name={m.authorName} avatar={authorAvatars[m.authorDid]} />
              <AuthorName name={m.authorName} did={m.authorDid} onOpen={onOpenProfile} />
              <PostTime createdAt={m.createdAt} />
              {m.deleted ? (
                <p className="deleted-post">[deleted]</p>
              ) : (
                <>
                  <PostHeader subject={m.subject} url={m.url} />
                  <p>{m.content}</p>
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
            {!m.deleted && currentDID() && (currentDID() === m.authorDid || currentDID() === openTopic.creator || moderators.includes(currentDID() || '')) && (
              <button
                type="button"
                className="secondary msg-delete"
                disabled={deleteBusy}
                onClick={() => void onDeleteMessage(m)}
              >
                delete
              </button>
            )}
            {m.inNews ? (
              <VoteButton msg={m} onToggled={(voted) => onReload(m, { voted })} onError={setMessage} />
            ) : (
              <ReactionBar msg={m} onToggled={(next) => onReload(m, next)} onError={setMessage} />
            )}
            <ThreadBlock
              msg={m}
              avatars={authorAvatars}
              canModerate={!!currentDID() && (currentDID() === openTopic.creator || moderators.includes(currentDID() || ''))}
              onOpenProfile={onOpenProfile}
              onReplied={(count) =>
                setMessages((prev) => prev.map((x) => (x.uri === m.uri ? { ...x, replyCount: count } : x)))
              }
              onError={setMessage}
            />
          </li>
        ))}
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
