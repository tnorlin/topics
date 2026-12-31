import { useCallback, useEffect, useRef, useState } from 'react'
import { APIError, api, currentDID, deleteMessage } from '../api'
import type { AuthorAvatars, TopicMessage } from '../types'
import { MessageBody } from '../components/MessageBody'
import { HideButton, ReactionBar, ReportButton, VoteButton, parseAPITime } from '../components/common'
import { canReport } from '../lib/reports'
import { ThreadBlock } from '../components/ThreadBlock'
import { StreamComposer } from '../components/StreamComposer'
import { useLocation, useNavigate } from '../lib/router'
import { pollReaction } from '../lib/reactions'
import { pollVote } from '../lib/votes'
import { HIDES_CHANGED } from '../lib/hides'
import { subscribedTopicUri } from '../lib/topics'

export interface StreamFilter {
  kind: 'topic' | 'hashtag'
  value: string // topic name or hashtag (no prefixes)
  uri?: string // topic URI, carried by the ?topic= link for an exact match (#193 W53)
}

// streamFilterFromSearch reads the stream filter off the URL query
// (/?topic=… or /?hashtag=…), so a filtered stream is linkable (#152).
export function streamFilterFromSearch(search: string): StreamFilter | null {
  const p = new URLSearchParams(search)
  const topic = p.get('topic')
  if (topic) return { kind: 'topic', value: topic, uri: p.get('uri') ?? undefined }
  const hashtag = p.get('hashtag')
  if (hashtag) return { kind: 'hashtag', value: hashtag }
  return null
}

// countNewPosts counts the posts in fresh that aren't loaded and are newer
// than every loaded post, so a reorder (a topic rank change, or a boost
// starting or running out) isn't announced as new posts.
// createdAt is the API's unix-microsecond string, so it goes through
// parseAPITime; Date.parse reads it as NaN (#62 R3 W28).
export function countNewPosts(loaded: TopicMessage[], fresh: TopicMessage[]): number {
  const at = (m: TopicMessage) => parseAPITime(m.createdAt)?.getTime() ?? 0
  const seen = new Set(loaded.map((p) => p.uri))
  const newest = loaded.reduce((max, p) => Math.max(max, at(p)), 0)
  return fresh.filter((m) => !seen.has(m.uri) && at(m) > newest).length
}

// ---------- Stream (landing, /) ----------

export function StreamPage({
  setMessage,
  onOpenProfile,
}: {
  setMessage: (m: string | null) => void
  onOpenProfile: (did: string) => void
}) {
  const { search } = useLocation()
  const navigate = useNavigate()
  const filter = streamFilterFromSearch(search)
  const [posts, setPosts] = useState<TopicMessage[]>([])
  const [authorAvatars, setAuthorAvatars] = useState<Record<string, string>>({})
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [moreBusy, setMoreBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [newCount, setNewCount] = useState(0)
  // postsRef mirrors posts for the poll, which counts only posts that
  // aren't loaded and are newer than the newest loaded one. Comparing
  // the top URI alone counted a reorder as new posts, and the boost
  // reorders the top without a new post (vibe-topics #162, service#105
  // R1 note).
  const postsRef = useRef<TopicMessage[] | null>(null)
  useEffect(() => {
    if (loaded) postsRef.current = posts
  }, [posts, loaded])
  // refreshSeq guards refresh's commit: the awaitUri/reaction polls can
  // overlap a newer refresh (rapid double-toggle, a post-poll overlapping a
  // toggle poll), and without the guard the older poll could repaint a page
  // fetched before the newer toggle settled (webui#65 R1 F1). Like the seq
  // guards in PostPage.load and useMessagesPanel.openTopicMessages.
  const refreshSeq = useRef(0)

  // Delete own post (vibe-topics #91): the server keeps a tombstone, so
  // mark it deleted locally right away — the card renders [deleted].
  async function handleDeleteMessage(m: TopicMessage) {
    try {
      await deleteMessage(m.uri)
      setPosts((prev) => prev.map((p) => (p.uri === m.uri ? { ...p, deleted: true } : p)))
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'delete failed')
    }
  }

  // The topic filter is applied server-side via topic_uri (#193): the
  // filtered stream pages within the topic, so the topic's posts are not
  // buried by the volume of other subscribed topics. The link carries the
  // URI (uri param); a bare ?topic=name is resolved via the subscriptions
  // lookup, cached per filter so a stale in-flight lookup for a previous
  // filter can't win (webui#72 R1 W54).
  const topicUriRef = useRef<{ key: string; uri: string | null } | undefined>(undefined)
  const filterTopicUri = useCallback(async (): Promise<string | null> => {
    if (filter?.kind !== 'topic') return null
    const key = `${filter.value}${filter.uri ?? ''}`
    if (topicUriRef.current?.key === key) return topicUriRef.current.uri
    const uri = filter.uri ?? (await subscribedTopicUri(filter.value))
    topicUriRef.current = { key, uri }
    return uri
  }, [filter?.kind, filter?.value, filter?.uri])
  const streamPath = (limit: number, cursor: string | null, uri: string | null) =>
    `/api/v1/stream?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}${uri ? `&topic_uri=${encodeURIComponent(uri)}` : ''}`

  // The cursor chain of every page loaded so far (page 1 = null), so an
  // unhide can refetch exactly the loaded pages instead of collapsing the
  // feed to page 1 (webui#111 R2 m2).
  const cursorsRef = useRef<(string | null)[]>([null])

  const load = useCallback(async () => {
    try {
      if (filter?.kind === 'hashtag') {
        const res = await api<AuthorAvatars>(
          `/api/v1/messages/search?hashtag=${encodeURIComponent(filter.value)}&limit=50`,
        )
        setPosts(res.messages || [])
        setAuthorAvatars(res.authorAvatars || {})
        setNextCursor(res.cursor || null)
      } else {
        const res = await api<AuthorAvatars>(streamPath(50, null, await filterTopicUri()))
        setPosts(res.messages || [])
        setAuthorAvatars(res.authorAvatars || {})
        setNextCursor(res.cursor || null)
      }
      setNewCount(0)
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'stream failed')
    } finally {
      setLoaded(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter?.kind, filter?.value, setMessage])

  useEffect(() => {
    setLoaded(false)
    cursorsRef.current = [null]
    void load()
  }, [load])

  // vibe-topics #171: only an UNHIDE re-reads the stream. A hide is dropped
  // locally by the hiding component (onHidden); refetching on hide would
  // reset the feed to page 1 and drop everything "show more posts" loaded.
  useEffect(() => {
    const onHides = (e: Event) => {
      const d = (e as CustomEvent<{ hidden?: boolean }>).detail
      if (d?.hidden !== false) return
      void (async () => {
        try {
          // The service filters hidden posts BEFORE paginating, so after an
          // unhide the page boundaries move. Replaying the cursors the pages
          // were originally fetched with can then skip a post (webui#111
          // R3 mi8) — walk forward with each response's FRESH cursor
          // instead. Load at least as many pages as before, and keep going
          // until the post that was last in the loaded list is back, so an
          // unhide doesn't push it off the end (R5 n7) — but cap the walk at
          // pageCount + 1 pages: one unhide shifts the window by one post, and
          // if the old last post is gone entirely (deleted, hidden in
          // another tab, moderated) an uncapped loop would page through the
          // whole stream one request at a time (webui#111 R7 m3).
          const pageCount = cursorsRef.current.length
          const maxPages = pageCount + 1
          const loadedPosts = postsRef.current || []
          const lastUri = loadedPosts.length > 0 ? loadedPosts[loadedPosts.length - 1].uri : null
          const seen = new Set<string>()
          const all: TopicMessage[] = []
          const chain: (string | null)[] = [null]
          let cursor: string | null = null
          let next: string | null = null
          for (let i = 0; ; i++) {
            if (i > 0) {
              if (!cursor) break
              chain.push(cursor)
            }
            const res: AuthorAvatars = await api<AuthorAvatars>(
              filter?.kind === 'hashtag'
                ? `/api/v1/messages/search?hashtag=${encodeURIComponent(filter.value)}&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
                : streamPath(50, cursor, await filterTopicUri()),
            )
            for (const m of res.messages || []) {
              if (!seen.has(m.uri)) {
                seen.add(m.uri)
                all.push(m)
              }
            }
            setAuthorAvatars((prev) => ({ ...prev, ...(res.authorAvatars || {}) }))
            next = res.cursor || null
            cursor = next
            if (i + 1 >= maxPages) break // R7 m3: never page past pageCount + 1
            if (i + 1 >= pageCount && (!lastUri || seen.has(lastUri))) break
            if (!cursor) break
          }
          setPosts(all)
          setNextCursor(next)
          cursorsRef.current = chain
        } catch (err) {
          setMessage(err instanceof APIError ? err.message : 'stream failed')
        }
      })()
    }
    window.addEventListener(HIDES_CHANGED, onHides)
    return () => window.removeEventListener(HIDES_CHANGED, onHides)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter?.kind, filter?.value, setMessage])

  const [optimistic, setOptimistic] = useState<TopicMessage[]>([])
  const refresh = useCallback(async (awaitUri?: string, awaitReaction?: { uri: string; emoji: string }, awaitVote?: { uri: string; voted: boolean }) => {
    const seq = ++refreshSeq.current
    const fetchPosts = async () => {
      const res = await api<AuthorAvatars>(streamPath(50, null, await filterTopicUri()))
      // Keep the avatar map in sync with the refreshed posts so authors
      // new to the page render with their avatars, not the placeholder.
      setAuthorAvatars(res.authorAvatars || {})
      return { messages: res.messages || [], cursor: res.cursor || null }
    }
    try {
      let page = await fetchPosts()
      // Eventual consistency: the index may lag our own write by one
      // firehose hop. If the caller expects a specific new post, retry
      // briefly until it appears.
      if (awaitUri) {
        for (let attempt = 0; attempt < 5 && !page.messages.some((m) => m.uri === awaitUri); attempt++) {
          await new Promise((r) => setTimeout(r, 150))
          page = await fetchPosts()
        }
      }
      // Same hop, for reactions (vibe-topics #177): a reaction write lands
      // in the index after the PUT returned, so poll briefly until the
      // toggled post reflects it instead of showing the stale chip until a
      // full reload.
      if (awaitReaction) {
        page = await pollReaction(fetchPosts, awaitReaction.uri, awaitReaction.emoji, { firstPage: page })
      }
      // Same hop for votes (vibe-topics #168, R2-1).
      if (awaitVote) {
        page = await pollVote(fetchPosts, awaitVote.uri, awaitVote.voted, { firstPage: page })
      }
      // Only the latest refresh commits — an overlapping older poll must
      // not repaint a page from before a newer toggle settled (R1 F1).
      if (seq !== refreshSeq.current) return
      setPosts(page.messages)
      setNewCount(0)
      // Refresh collapses the feed back to page 1; keep the cursor from
      // this fetch so "show more posts" still works afterwards.
      setNextCursor(page.cursor)
      cursorsRef.current = [null]
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'stream failed')
    }
  }, [setMessage, filterTopicUri])

  // showMore fetches the next page with the stored cursor and appends.
  const showMore = useCallback(async () => {
    if (moreBusy) return
    const cursor = nextCursor
    if (!cursor) return
    setMoreBusy(true)
    try {
      const path = filter?.kind === 'hashtag'
        ? `/api/v1/messages/search?hashtag=${encodeURIComponent(filter.value)}&limit=50&cursor=${encodeURIComponent(cursor)}`
        : streamPath(50, cursor, await filterTopicUri())
      const res = await api<AuthorAvatars>(path)
      // Skip posts already listed: the list is keyed by uri, and a post
      // can reach a later page again, e.g. when the first page was
      // re-read by the poll or a refresh (#62 R1 W26).
      setPosts((prev) => {
        const seen = new Set(prev.map((p) => p.uri))
        return [...prev, ...(res.messages || []).filter((m) => !seen.has(m.uri))]
      })
      setAuthorAvatars((prev) => ({ ...prev, ...(res.authorAvatars || {}) }))
      setNextCursor(res.cursor || null)
      // Remember the cursor this page was fetched with, so an unhide
      // refetches every loaded page (R2 m2).
      cursorsRef.current = [...cursorsRef.current, cursor]
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'failed to load more posts')
    } finally {
      setMoreBusy(false)
    }
  }, [moreBusy, nextCursor, filter?.kind, filter?.value, filterTopicUri, setMessage])

  // visibility-aware poll, only for the unfiltered stream
  useEffect(() => {
    if (filter) return
    let cancelled = false
    const check = async () => {
      try {
        const res = await api<{ messages: TopicMessage[] }>('/api/v1/stream?limit=10')
        const loadedPosts = postsRef.current
        if (!loadedPosts) return
        setNewCount(countNewPosts(loadedPosts, res.messages || []))
      } catch {
        // silent
      }
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void check()
    }
    const timer = window.setInterval(() => {
      if (!cancelled && document.visibilityState === 'visible') void check()
    }, 12000)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [filter])

  const topicFilter = filter?.kind === 'topic' ? filter.value : null
  const allPosts = [...optimistic, ...posts.filter((p) => !p.uri.startsWith('pending-'))]
  const visiblePosts = topicFilter
    ? allPosts.filter((p) => p.topicName?.toLowerCase() === topicFilter.toLowerCase())
    : posts

  return (
    <div>
      {filter ? (
        <div className="filter-bar">
          <h2>
            {filter.kind === 'topic' ? 'topic: ' : 'hashtag: '}
            {filter.value}
          </h2>
          <button className="secondary small" onClick={() => navigate('/')}>
            clear filter
          </button>
        </div>
      ) : (
        <h2>stream</h2>
      )}
      <StreamComposer
        onPosted={refresh}
        setMessage={setMessage}
        onOptimistic={(m, done) => {
          setOptimistic((prev) => [m, ...prev])
          done()
        }}
        onSettled={(uri) => setOptimistic((prev) => prev.filter((x) => x.uri !== uri))}
        // #217: with a topic filter open (?topic=…&uri=…, possibly a
        // subtopic), the composer preselects that topic.
        prefillTopic={filter?.kind === 'topic' ? { uri: filter.uri, name: filter.value } : undefined}
      />
      <p className="hint">posts from your subscribed topics, ordered by your topic rank, then recent posts from your connections, then recency</p>
      {newCount > 0 && !filter && (
        <button className="new-posts" onClick={() => void refresh()}>
          {newCount} new post{newCount > 1 ? 's' : ''} — click to refresh
        </button>
      )}
      {!loaded && <div className="empty">loading…</div>}
      {loaded && visiblePosts.length === 0 && (
        <div className="empty">
          {filter
            ? `no posts for this ${filter.kind} yet`
            : 'nothing here yet — subscribe to topics in the topics page'}
        </div>
      )}
      <ul className="messages">
        {visiblePosts.map((m) => (
          <li key={m.uri} className="msg">
            <MessageBody msg={m} avatar={authorAvatars[m.authorDid]} onOpenProfile={onOpenProfile} onNotFound={setMessage} />
            <div className="msg-actions">
              {/* No delete in news or its subtopics (vibe-topics #220):
                  inNews is server-computed and true there. */}
              {currentDID() === m.authorDid && !m.deleted && !m.inNews && (
                <button type="button" className="secondary msg-delete" onClick={() => void handleDeleteMessage(m)}>
                  delete
                </button>
              )}
              {/* Hide is personal (vibe-topics #171): the post leaves
                  this list right away and stays hidden on the next fetch;
                  undo in settings → "hidden posts". */}
              {currentDID() && currentDID() !== m.authorDid && !m.deleted && (
                <HideButton
                  uri={m.uri}
                  onHidden={(uri) => setPosts((prev) => prev.filter((p) => p.uri !== uri))}
                  onError={setMessage}
                />
              )}
              {/* Report (vibe-topics #42 slice 3), same gates as hide. */}
              {canReport(m, currentDID()) && <ReportButton msg={m} />}
              {m.inNews ? (
                <VoteButton msg={m} onToggled={(voted) => void refresh(undefined, undefined, { uri: m.uri, voted })} onError={setMessage} />
              ) : (
                <ReactionBar
                  msg={m}
                  onToggled={(next) => void refresh(undefined, { uri: m.uri, emoji: next })}
                  onError={setMessage}
                />
              )}
            </div>
            <ThreadBlock
              msg={m}
              avatars={authorAvatars}
              onOpenProfile={onOpenProfile}
              onReplied={(count) =>
                setPosts((prev) => prev.map((p) => (p.uri === m.uri ? { ...p, replyCount: count } : p)))
              }
              onError={setMessage}
            />
          </li>
        ))}
      </ul>
      {loaded && nextCursor && (
        <button
          className="new-posts show-more"
          onClick={() => void showMore()}
          disabled={moreBusy}
          aria-busy={moreBusy}
        >
          {moreBusy ? 'loading…' : 'show more posts'}
        </button>
      )}
    </div>
  )
}
