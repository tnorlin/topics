import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { APIError, api, deleteMessage } from '../../api'
import type { AuthorAvatars, MediaRef, Topic, TopicMessage } from '../../types'
import { extractHashtags } from '../../lib/topics'
import { pollReaction } from '../../lib/reactions'
import { pollVote } from '../../lib/votes'
import { HIDES_CHANGED } from '../../lib/hides'

// The open-topic messages panel state (vibe-topics #152: grouped out of
// TopicsPage): which topic is open, its messages and pagination, the
// panel composer, and message deletion.
export function useMessagesPanel(setMessage: (m: string | null) => void) {
  const [openTopic, setOpenTopic] = useState<Topic | null>(null)
  const messagesHeading = useRef<HTMLHeadingElement>(null)
  // vibe-topics #92: opening a topic's messages from deep in a long list
  // renders the panel far below the viewport; bring its heading into view
  // (html's scroll-padding-top keeps it below the sticky header) and focus
  // it for screen readers. Runs when the open topic changes, so switching
  // topics scrolls again.
  useLayoutEffect(() => {
    if (!openTopic) return
    const h = messagesHeading.current
    if (!h) return
    h.scrollIntoView({ block: 'start' })
    h.focus({ preventScroll: true })
  }, [openTopic])
  const [messages, setMessages] = useState<TopicMessage[]>([])
  const [authorAvatars, setAuthorAvatars] = useState<Record<string, string>>({})
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [moreBusy, setMoreBusy] = useState(false)
  const messagesSeq = useRef(0)
  const [postSubject, setPostSubject] = useState('')
  const [postUrl, setPostUrl] = useState('')
  const [postContent, setPostContent] = useState('')
  // #228: media references attached via the picker (author-hosted, never proxied).
  const [postMedia, setPostMedia] = useState<MediaRef[]>([])
  const [deleteBusy, setDeleteBusy] = useState(false)
  // moderators: the open topic's appointed moderators (vibe-topics #87),
  // so they get the delete action the creator has (#174).
  const [moderators, setModerators] = useState<string[]>([])
  // #66 R2 W35: "same topic" (openTopic matches) doesn't mean a page of it
  // ever landed — a failed first load or a dropped double-click response
  // takes the merge path with an empty list and would lose the cursor.
  // This ref records the topic whose page last committed; the merge path
  // is only taken when it matches.
  const loadedTopicUri = useRef('')

  async function openTopicMessages(topic: Topic, awaitReaction?: { uri: string; emoji: string }, awaitVote?: { uri: string; voted: boolean }) {
    const sameTopic = topic.uri === openTopic?.uri
    // Merge only when a page of THIS topic actually committed (W35).
    const canMerge = sameTopic && loadedTopicUri.current === topic.uri
    setOpenTopic(topic)
    // vibe-topics #179: a reload of the SAME topic (a reaction toggle, a
    // new post) must not blank the panel while the fetch (and the reaction
    // settle poll, up to ~2 s) is in flight — keep the current messages,
    // avatars and cursor until the fresh page commits below. Only switching
    // to a different topic clears up front, so a stale cursor from a
    // previous topic can never leak into this one's "show more posts"
    // (e.g. when the fetch fails or is slow).
    if (!sameTopic) {
      setMessages([])
      setAuthorAvatars({})
      setNextCursor(null)
      loadedTopicUri.current = ''
    }
    setMoreBusy(false)
    // Stale-response guard: only the latest open applies its result, so
    // rapidly switching topics cannot paint one topic's messages onto
    // another's panel.
    const seq = ++messagesSeq.current
    // Reloads (a reaction toggle, a new post) reopen the same topic; keep
    // its moderators meanwhile so delete doesn't flicker.
    if (!sameTopic) setModerators([])
    void api<{ moderators?: { did: string }[] }>(
      `/api/v1/moderators?topicUri=${encodeURIComponent(topic.uri)}`,
    )
      .then((res) => {
        if (seq === messagesSeq.current) setModerators((res.moderators || []).map((m) => m.did))
      })
      .catch(() => {
        // Without the list only the author and the creator get delete;
        // the server decides either way.
      })
    const fetchPage = () =>
      api<AuthorAvatars>(`/api/v1/messages?topicUri=${encodeURIComponent(topic.uri)}&limit=50`)
    try {
      let res = await fetchPage()
      let patch: TopicMessage | null = null
      // Reaction toggles land in the index one firehose hop after the PUT
      // returned (vibe-topics #177): poll briefly until the toggled post
      // reflects the toggle instead of showing the stale chip until reload.
      if (awaitReaction) {
        if ((res.messages || []).some((m) => m.uri === awaitReaction.uri)) {
          res = await pollReaction(fetchPage, awaitReaction.uri, awaitReaction.emoji, { firstPage: res })
        } else {
          // #66 R1 W32: the reacted post is below page 1 (loaded via
          // "show more"), so page 1 never contains it — poll the item
          // endpoint for it and patch it in place instead. If the item
          // vanishes mid-poll (deleted, author blocked → 404), swallow it:
          // the page-1 merge below still applies.
          const fetchItem = async () => ({
            messages: [
              (await api<{ message: TopicMessage }>(`/api/v1/messages/item?uri=${encodeURIComponent(awaitReaction.uri)}`)).message,
            ],
          })
          try {
            patch = (await pollReaction(fetchItem, awaitReaction.uri, awaitReaction.emoji)).messages?.[0] ?? null
          } catch {
            patch = null
          }
        }
        if (seq !== messagesSeq.current) return
      }
      // Same hop for votes (vibe-topics #168, R2-1).
      if (awaitVote) {
        if ((res.messages || []).some((m) => m.uri === awaitVote.uri)) {
          res = await pollVote(fetchPage, awaitVote.uri, awaitVote.voted, { firstPage: res })
        } else {
          const fetchItem = async () => ({
            messages: [
              (await api<{ message: TopicMessage }>(`/api/v1/messages/item?uri=${encodeURIComponent(awaitVote.uri)}`)).message,
            ],
          })
          try {
            patch = (await pollVote(fetchItem, awaitVote.uri, awaitVote.voted)).messages?.[0] ?? null
          } catch {
            patch = null
          }
        }
        if (seq !== messagesSeq.current) return
      }
      if (seq !== messagesSeq.current) return
      const page = res.messages || []
      if (canMerge) {
        // Merge by URI (W32): new posts prepend, posts already listed
        // update in place (the reaction), paged-in posts stay, and the
        // cursor is kept so "show more" continues where the reader is.
        setMessages((prev) => {
          const byUri = new Map(prev.map((p) => [p.uri, p]))
          const fresh: TopicMessage[] = []
          for (const m of page) {
            if (byUri.has(m.uri)) byUri.set(m.uri, m)
            else fresh.push(m)
          }
          if (patch) byUri.set(patch.uri, patch)
          return [...fresh, ...prev.map((p) => byUri.get(p.uri) ?? p)]
        })
        setAuthorAvatars((prev) => ({ ...prev, ...(res.authorAvatars || {}) }))
      } else {
        setMessages(page)
        setAuthorAvatars(res.authorAvatars || {})
        setNextCursor(res.cursor || null)
      }
      loadedTopicUri.current = topic.uri
    } catch (e) {
      if (seq !== messagesSeq.current) return
      setMessage(e instanceof APIError ? e.message : 'failed to load messages')
    }
  }

  async function showMoreMessages() {
    if (moreBusy || !openTopic || !nextCursor) return
    const topic = openTopic
    const cursor = nextCursor
    const seq = messagesSeq.current
    setMoreBusy(true)
    try {
      const res = await api<AuthorAvatars>(
        `/api/v1/messages?topicUri=${encodeURIComponent(topic.uri)}&limit=50&cursor=${encodeURIComponent(cursor)}`,
      )
      if (seq !== messagesSeq.current) return
      setMessages((prev) => [...prev, ...(res.messages || [])])
      setAuthorAvatars((prev) => ({ ...prev, ...(res.authorAvatars || {}) }))
      setNextCursor(res.cursor || null)
    } catch (e) {
      if (seq !== messagesSeq.current) return
      setMessage(e instanceof APIError ? e.message : 'failed to load more messages')
    } finally {
      setMoreBusy(false)
    }
  }

  // Delete a post (vibe-topics #91): the author, or the topic's
  // administrator, may delete. The server keeps a tombstone, so mark the
  // message deleted locally right away — the card renders [deleted].
  async function handleDeleteMessage(m: TopicMessage) {
    try {
      setDeleteBusy(true)
      await deleteMessage(m.uri)
      setMessages((prev) => prev.map((x) => (x.uri === m.uri ? { ...x, deleted: true } : x)))
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'delete failed')
    } finally {
      setDeleteBusy(false)
    }
  }

  async function handlePost(e: React.FormEvent, topic: Topic) {
    e.preventDefault()
    if (!postSubject.trim() && !postContent.trim()) return
    // #216: the optional link URL — the server validates and rejects a
    // bad value; send the key only when set.
    const url = postUrl.trim()
    try {
      await api('/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          topicUri: topic.uri,
          subject: postSubject.trim(),
          content: postContent.trim(),
          ...(url ? { url } : {}),
          ...(postMedia.length > 0 ? { media: postMedia } : {}),
        }),
      })
      setPostSubject('')
      setPostUrl('')
      setPostContent('')
      setPostMedia([])
      if (openTopic) void openTopicMessages(openTopic)
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'post failed')
    }
  }

  // vibe-topics #171: only an UNHIDE re-reads the open topic's messages.
  // A hide is dropped locally by the panel's onHidden; refetching on hide
  // would fan out into a refetch of everything open (webui#111 R2 m2/mi7).
  useEffect(() => {
    const onHides = (e: Event) => {
      const d = (e as CustomEvent<{ hidden?: boolean }>).detail
      if (d?.hidden !== false) return
      if (openTopic) void openTopicMessages(openTopic)
    }
    window.addEventListener(HIDES_CHANGED, onHides)
    return () => window.removeEventListener(HIDES_CHANGED, onHides)
  }, [openTopic]) // eslint-disable-line react-hooks/exhaustive-deps

  const hashtags = extractHashtags(postContent)

  return {
    moderators,
    openTopic,
    setOpenTopic,
    messagesHeading,
    messages,
    setMessages,
    authorAvatars,
    nextCursor,
    moreBusy,
    postSubject,
    setPostSubject,
    postUrl,
    setPostUrl,
    postContent,
    setPostContent,
    postMedia,
    setPostMedia,
    deleteBusy,
    hashtags,
    openTopicMessages,
    showMoreMessages,
    handleDeleteMessage,
    handlePost,
  }
}
