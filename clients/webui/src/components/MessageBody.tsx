import { useState, type ReactNode } from 'react'
import type { TopicMessage } from '../types'
import { AuthorAvatar, AuthorName, MentionChips, PostTime } from './common'
import { MediaAttachment } from './MediaAttachment'
import { PostHeader } from './PostHeader'

// MessageBody is a post's content as every list shows it: author, time,
// topic, subject, text, mention chips and hashtag chips. The stream and
// the post page share it, so a card change happens once (#43 review R1
// F5). Callers wrap it in their own <li> and add the reaction bar and
// thread below.
export function MessageBody({ msg, avatar, onOpenProfile, onNotFound }: {
  msg: TopicMessage
  avatar?: string
  onOpenProfile: (did: string) => void
  onNotFound: (m: string) => void
}) {
  return (
    <BlockedCollapse blocked={msg.authorBlocked}>
      <div className="msg-meta">
        <AuthorAvatar name={msg.authorName} avatar={avatar} />
        <AuthorName name={msg.authorName} did={msg.authorDid} onOpen={onOpenProfile} />
        <PostTime createdAt={msg.createdAt} />
        <span className="topic-ref"> in {msg.topicName}</span>
        {msg.boosted && <span className="boost-ref"> · from your connections</span>}
      </div>
      {msg.deleted ? (
        <p className="deleted-post">[deleted]</p>
      ) : (
        <>
          <PostHeader subject={msg.subject} url={msg.url} />
          <p className="msg-content">{msg.content}</p>
          <MediaAttachment media={msg.media} />
        </>
      )}
      {!msg.deleted && msg.mentions && msg.mentions.length > 0 && (
        <MentionChips mentions={msg.mentions} onNotFound={onNotFound} />
      )}
      {!msg.deleted && msg.hashtags && msg.hashtags.length > 0 && (
        <div className="tag-preview">
          {msg.hashtags.map((h) => (
            <a
              key={h}
              className="tag-chip tag-link"
              href="#"
              onClick={(e) => {
                e.preventDefault()
                window.dispatchEvent(
                  new CustomEvent('topics-filter', {
                    detail: { kind: 'hashtag', value: h },
                  }),
                )
              }}
            >
              #{h}
            </a>
          ))}
        </div>
      )}
    </BlockedCollapse>
  )
}

// BlockedCollapse hides a post or reply by someone the viewer blocked
// until asked (vibe-topics #161). Such posts only reach the viewer in a
// topic they moderate, so every renderer wraps the author and body in it
// and keeps the moderation actions (delete, reactions, thread) outside.
export function BlockedCollapse({ blocked, children }: { blocked?: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(false)
  if (!blocked || shown) return <>{children}</>
  return (
    <p className="blocked-post">
      <span className="hint">post by someone you blocked</span>{' '}
      <button type="button" className="link-button" onClick={() => setShown(true)}>
        show
      </button>
    </p>
  )
}
