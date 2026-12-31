import { useEffect, useMemo, useRef, useState } from 'react'
import { APIError, api, currentDID, deleteMessage } from '../api'
import type { AuthorAvatars, TopicMessage } from '../types'
import { pollReaction } from '../lib/reactions'
import { pollVote } from '../lib/votes'
import { HIDES_CHANGED } from '../lib/hides'
import { canReport } from '../lib/reports'
import { AuthorAvatar, AuthorName, HideButton, PostTime, ReactionBar, ReportButton, VoteButton } from './common'
import { BlockedCollapse } from './MessageBody'

// Cadence for re-fetching an expanded thread (vibe-topics #180); matches
// the stream's 12 s poll.
const THREAD_POLL_MS = 12_000

// ReplyItem renders one comment in a thread (vibe-topics #215): its header
// carries a fold toggle that collapses the whole subtree, the body gets a
// vote button (news) or reaction bar (elsewhere), and a nested ThreadBlock
// gives the comment its own "N replies" toggle and reply composer — so any
// comment can be answered, at any depth.
export function ReplyItem({
  r,
  avatars,
  deleted,
  highlight,
  highlightRef,
  canDelete,
  deleting,
  inNews,
  canModerate,
  onOpenProfile,
  onError,
  onDelete,
  onVote,
  onReaction,
  onChildCount,
  onHidden,
}: {
  r: TopicMessage
  avatars: Record<string, string>
  deleted: boolean
  highlight: boolean
  highlightRef: React.Ref<HTMLLIElement>
  canDelete: boolean
  deleting: boolean
  inNews: boolean
  canModerate: boolean
  onOpenProfile: (did: string) => void
  onError: (m: string) => void
  onDelete: () => void
  onVote: (voted: boolean) => void
  onReaction: (emoji: string) => void
  // onHidden drops the reply from the list after a personal hide (#171).
  onHidden: (uri: string) => void
  // onChildCount reports this comment's own reply count (its nested
  // ThreadBlock saw the whole thread), so the parent list can keep the
  // fold toggle's count fresh.
  onChildCount: (count: number) => void
}) {
  const [folded, setFolded] = useState(false)
  const count = r.replyCount ?? 0
  return (
    <li
      ref={highlight ? highlightRef : undefined}
      className={`thread-reply${highlight ? ' highlighted' : ''}${folded ? ' folded' : ''}`}
    >
      <div className="thread-reply-head">
        <button
          type="button"
          className="fold-toggle"
          onClick={() => setFolded((f) => !f)}
          aria-expanded={!folded}
          aria-label={folded ? `unfold thread, ${count} ${count === 1 ? 'reply' : 'replies'}` : 'fold thread'}
          title={folded ? 'unfold' : 'fold'}
        >
          {folded ? '[+]' : '[−]'}
        </button>
        {/* One BlockedCollapse for meta AND body, so a blocked author's
            reply shows a single collapse hint (#161). The fold and delete
            actions stay outside it, like every other moderation action. */}
        <BlockedCollapse blocked={r.authorBlocked}>
          <span className="thread-reply-meta">
            <AuthorAvatar name={r.authorName} avatar={avatars[r.authorDid]} />
            <AuthorName name={r.authorName} did={r.authorDid} onOpen={onOpenProfile} />
            <PostTime createdAt={r.createdAt} />
          </span>
          {!folded && (
            <div className="thread-reply-body">
              {deleted ? <p className="deleted-post">[deleted]</p> : <p className="msg-content">{r.content}</p>}
              {!deleted && (inNews ? (
                <VoteButton msg={r} onToggled={onVote} onError={onError} />
              ) : (
                <ReactionBar msg={r} onToggled={onReaction} onError={onError} />
              ))}
            </div>
          )}
        </BlockedCollapse>
        {canDelete && (
          <button
            type="button"
            className="secondary msg-delete"
            disabled={deleting}
            // The label mustn't name an author the collapse hides
            // (#68 R1 W36), nor read "by [deleted]".
            aria-label={r.authorBlocked || !r.authorName ? 'delete this reply' : `delete reply by ${r.authorName}`}
            onClick={onDelete}
          >
            {deleting ? 'deleting…' : 'delete'}
          </button>
        )}
        {/* Personal hide (vibe-topics #171): hides only this reply, never
            the caller's own; undo in settings → "hidden posts". */}
        {!!currentDID() && currentDID() !== r.authorDid && !deleted && (
          <HideButton uri={r.uri} onHidden={onHidden} onError={onError} />
        )}
        {/* Report (vibe-topics #42 slice 3), same gates as hide; the
            deleted prop can differ from r.deleted (tombstone fold), so
            it stays an explicit check on top of canReport. */}
        {!deleted && canReport(r, currentDID()) && <ReportButton msg={r} />}
      </div>
      {folded && count > 0 && (
        <span className="hint fold-hint">
          folded · {count} {count === 1 ? 'reply' : 'replies'}
        </span>
      )}
      {/* The nested thread stays mounted while folded (hidden), so its
          expanded state and loaded pages survive an unfold. */}
      <div className="thread-subtree" hidden={folded}>
        <ThreadBlock
          msg={r}
          avatars={avatars}
          onReplied={onChildCount}
          onError={onError}
          onOpenProfile={onOpenProfile}
          canModerate={canModerate}
          paused={folded}
        />
      </div>
    </li>
  )
}

// ThreadBlock renders a message's inline thread: the "N replies" toggle,
// the expanded replies (fetched via the parentUri filter, oldest first,
// paged by cursor), and a small reply composer.
export function ThreadBlock({
  msg,
  avatars,
  onReplied,
  onError,
  onOpenProfile,
  initiallyExpanded = false,
  highlightUri,
  scrollToHighlight = true,
  canModerate = false,
  paused = false,
}: {
  msg: TopicMessage
  avatars: Record<string, string>
  onReplied: (count: number) => void
  onError: (m: string) => void
  onOpenProfile: (did: string) => void
  // Deep links (vibe-topics #58): open the thread on mount, and
  // highlight and scroll to one reply once it's loaded.
  initiallyExpanded?: boolean
  highlightUri?: string
  // Scroll the highlighted reply into view once it's first rendered.
  // The post page passes false because it already shows the reply on
  // its own card (#43 review R1 F6).
  scrollToHighlight?: boolean
  // canModerate: the viewer is the topic's creator or an appointed
  // moderator, so they may delete any reply (vibe-topics #176). Only the
  // topic panel knows that; elsewhere a reply's author can still delete
  // their own.
  canModerate?: boolean
  // paused (vibe-topics #215, webui#98 R1 m3): a folded ancestor passes
  // this so the subtree's poll stops firing while hidden; unpausing runs
  // one refresh.
  paused?: boolean
}) {
  const [expanded, setExpanded] = useState(initiallyExpanded)
  const [replies, setReplies] = useState<TopicMessage[]>([])
  const [threadAvatars, setThreadAvatars] = useState<Record<string, string>>({})
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [posting, setPosting] = useState(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [replying, setReplying] = useState(false)
  const [replyContent, setReplyContent] = useState('')
  const seq = useRef(0)
  // deletedHere: replies deleted from this thread. The index tombstones
  // them a moment later, so a refetch or poll in between would show them
  // again; they render as [deleted] until then.
  const [deletedHere, setDeletedHere] = useState<Set<string>>(new Set())
  // hiddenHere: replies hidden for the caller only (#171); the server
  // filter drops them on the next fetch too.
  const [hiddenHere, setHiddenHere] = useState<Set<string>>(new Set())
  const [deleting, setDeleting] = useState<string | null>(null)
  // pollThread keeps its own sequence: a tick must never invalidate an
  // in-flight loadThread (show more / post-reply loop), or loadThread's
  // finally would never clear `loading` (#67 review R1 W34).
  const pollSeq = useRef(0)
  // Mirrors of loading/posting for the interval callback (its closure
  // would see stale state), plus "the reader paged past page 1" so the
  // poll doesn't rewind the cursor (W33).
  const loadingRef = useRef(false)
  const postingRef = useRef(false)
  const pagedRef = useRef(false)
  // pausedRef mirrors paused for the interval callback (its closure would
  // see stale state).
  const pausedRef = useRef(paused)
  useEffect(() => {
    pausedRef.current = paused
  }, [paused])
  // Derived via useMemo so parent-feed refreshes propagate without
  // rebuilding the map on every unrelated render (e.g. keystrokes).
  const avatarMap = useMemo(
    () => ({ ...avatars, ...threadAvatars }),
    [avatars, threadAvatars],
  )

  async function loadThread(append: boolean, awaitToggle?: { uri: string; voted?: boolean; emoji?: string }) {
    const cur = ++seq.current
    setLoading(true)
    loadingRef.current = true
    try {
      const cursorParam = append && nextCursor ? `&cursor=${encodeURIComponent(nextCursor)}` : ''
      const fetchPage = async (): Promise<AuthorAvatars> =>
        api<AuthorAvatars>(
          `/api/v1/messages?topicUri=${encodeURIComponent(msg.topicUri)}&parentUri=${encodeURIComponent(msg.uri)}&limit=50${cursorParam}`,
        )
      let res = await fetchPage()
      // Same firehose hop as votes/reactions on the main lists (#168 R2-1,
      // #177): poll until the toggled reply's state settles.
      if (awaitToggle && !append) {
        const fetchMessages = async () => ({ messages: (await fetchPage()).messages })
        const page = awaitToggle.emoji !== undefined
          ? await pollReaction(fetchMessages, awaitToggle.uri, awaitToggle.emoji, { firstPage: { messages: res.messages } })
          : await pollVote(fetchMessages, awaitToggle.uri, !!awaitToggle.voted, { firstPage: { messages: res.messages } })
        res = { ...res, messages: page.messages }
      }
      if (cur !== seq.current) return
      const fetched = res.messages || []
      setReplies((prev) =>
        append
          ? // Safety net for #67 R1 W33: never append a URI already listed.
            [...prev, ...fetched.filter((f) => !prev.some((p) => p.uri === f.uri))]
          : fetched,
      )
      if (append && fetched.length > 0) pagedRef.current = true
      if (!append) pagedRef.current = false
      setThreadAvatars((prev) => ({ ...prev, ...(res.authorAvatars || {}) }))
      setNextCursor(res.cursor || null)
      setLoaded(true)
      // Converge the parent's count only when the reload saw the
      // ENTIRE thread (no next cursor): a partial first page must not
      // lower the count on threads longer than one page — the parent
      // may already know more replies exist.
      if (!append && !res.cursor) onReplied(fetched.length)
      return fetched
    } catch (e) {
      if (cur !== seq.current) return
      onError(e instanceof APIError ? e.message : 'failed to load replies')
    } finally {
      if (cur === seq.current) {
        setLoading(false)
        loadingRef.current = false
      }
    }
  }

  // Deep-link mount: load the thread the toggle would have loaded.
  useEffect(() => {
    if (initiallyExpanded) void loadThread(false)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // vibe-topics #171: only an UNHIDE re-reads the thread — a hide is dropped
  // locally via onHidden, and refetching on every hide would fan out into
  // a refetch per open thread (webui#111 R2 mi7). On unhide, clear the
  // local set and reload if expanded so the server-side filter (which
  // agrees) is the source of truth again.
  useEffect(() => {
    const onHides = (e: Event) => {
      const d = (e as CustomEvent<{ hidden?: boolean }>).detail
      if (d?.hidden !== false) return
      setHiddenHere(new Set())
      if (expanded) void loadThread(false)
    }
    window.addEventListener(HIDES_CHANGED, onHides)
    return () => window.removeEventListener(HIDES_CHANGED, onHides)
  }, [expanded]) // eslint-disable-line react-hooks/exhaustive-deps

  // vibe-topics #180: while expanded, poll for incoming replies. The
  // stream's poll only counts new top-level posts and never re-reads an
  // open thread, so without this a new reply (e.g. one that also fired a
  // mention notification) is invisible until reload. Best-effort: a
  // failed poll keeps the current list, and its own seq guard drops
  // anything but the latest tick. Merged by URI so "show more" pages
  // survive, and it never rewinds the cursor once the reader paged
  // (#67 review R1 W33).
  async function pollThread() {
    const cur = ++pollSeq.current
    try {
      const res = await api<AuthorAvatars>(
        `/api/v1/messages?topicUri=${encodeURIComponent(msg.topicUri)}&parentUri=${encodeURIComponent(msg.uri)}&limit=50`,
      )
      if (cur !== pollSeq.current) return
      const fetched = res.messages || []
      setReplies((prev) => {
        const byUri = new Map(prev.map((p) => [p.uri, p]))
        const added: TopicMessage[] = []
        for (const f of fetched) {
          if (byUri.has(f.uri)) byUri.set(f.uri, f)
          else added.push(f)
        }
        return [...prev.map((p) => byUri.get(p.uri) ?? p), ...added]
      })
      setThreadAvatars((prev) => ({ ...prev, ...(res.authorAvatars || {}) }))
      // Only a one-page thread may move the cursor; once the reader has
      // paged, page 1's cursor would rewind "show more replies".
      if (!pagedRef.current) setNextCursor(res.cursor || null)
      // Same convergence rule as loadThread: only a full thread (no
      // cursor) may set the parent's count.
      if (!res.cursor) onReplied(fetched.length)
    } catch {
      // keep the current list
    }
  }
  useEffect(() => {
    if (!expanded) return
    const t = window.setInterval(() => {
      // Skip while a loadThread/post-reply fetch is in flight (W34), while
      // a folded ancestor has paused this subtree (webui#98 R1 m3), and in
      // hidden tabs — the stream poll gates on visibility the same way.
      if (loadingRef.current || postingRef.current || pausedRef.current) return
      if (document.visibilityState !== 'visible') return
      void pollThread()
    }, THREAD_POLL_MS)
    return () => window.clearInterval(t)
  }, [expanded, msg.uri, msg.topicUri]) // eslint-disable-line react-hooks/exhaustive-deps

  // Unpausing an expanded, loaded thread runs one refresh, so unfolding a
  // folded comment picks up replies that arrived while it was hidden.
  const wasPaused = useRef(paused)
  useEffect(() => {
    if (wasPaused.current && !paused && expanded && loaded) void pollThread()
    wasPaused.current = paused
  }, [paused, expanded, loaded]) // eslint-disable-line react-hooks/exhaustive-deps

  // Scroll the highlighted reply into view the first time it renders,
  // and never again: "more" pages and the post-reply poll loop also
  // change replies, and must not pull the reader back (#43 review R1
  // F1). It's only found on loaded pages (50 replies each).
  const highlighted = useRef<HTMLLIElement>(null)
  const didScroll = useRef(false)
  useEffect(() => {
    if (!scrollToHighlight || didScroll.current || !highlighted.current) return
    didScroll.current = true
    highlighted.current.scrollIntoView({ block: 'center' })
  }, [replies, highlightUri, scrollToHighlight])

  function toggle() {
    const next = !expanded
    setExpanded(next)
    if (next && !loaded && !loading) void loadThread(false)
  }

  async function submitReply(e: React.FormEvent) {
    e.preventDefault()
    if (!replyContent.trim() || posting) return
    setPosting(true)
    postingRef.current = true
    try {
      // The POST returns once the PDS write commits; the reply reaches
      // the derived index seconds later via the firehose. Poll the
      // thread until the reply appears (bounded) so the user sees it
      // land instead of a stale empty thread until manual refresh.
      // The loop drives off loadThread's RETURN VALUE — component
      // state (replies) is a stale closure here, and seq guards
      // async-result landing, not this loop.
      const res = await api<{ message: { uri: string } }>('/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          topicUri: msg.topicUri,
          content: replyContent.trim(),
          replyTo: msg.uri,
        }),
      })
      setReplyContent('')
      setReplying(false)
      const replyUri = res.message?.uri
      const deadline = Date.now() + 15_000
      for (;;) {
        const fetched = await loadThread(false)
        if (replyUri) {
          if (fetched?.some((r) => r.uri === replyUri)) break
        } else {
          // No URI in the POST response (unexpected shape): give the
          // firehose one poll interval, then stop — a manual refresh
          // always reflects the server.
          await new Promise((r2) => setTimeout(r2, 1500))
          await loadThread(false)
          break
        }
        if (Date.now() > deadline) break
        await new Promise((r2) => setTimeout(r2, 1500))
      }
    } catch (e2) {
      onError(e2 instanceof APIError ? e2.message : 'reply failed')
    } finally {
      // Unconditional: the seq guard here would strand posting=true
      // if a loadThread bumped the counter mid-reply (stuck form).
      setPosting(false)
      postingRef.current = false
    }
  }

  async function deleteReply(r: TopicMessage) {
    if (deleting) return
    setDeleting(r.uri)
    try {
      await deleteMessage(r.uri)
      setDeletedHere((s) => new Set(s).add(r.uri))
    } catch (e2) {
      onError(e2 instanceof APIError ? e2.message : 'delete failed')
    } finally {
      setDeleting(null)
    }
  }

  const me = currentDID()
  const count = msg.replyCount ?? 0
  // #171: replies hidden locally are not rendered and do not count toward
  // the fold label until the next fetch confirms the server-side filter.
  const visibleReplies = replies.filter((r) => !hiddenHere.has(r.uri))
  const visibleCount = Math.max(0, count - hiddenHere.size)
  return (
    <div className="thread">
      {visibleCount > 0 && (
        <button type="button" className="thread-toggle" onClick={toggle} aria-expanded={expanded}>
          {expanded ? 'hide' : `${visibleCount}`} {visibleCount === 1 ? 'reply' : 'replies'}
        </button>
      )}
      {!replying && (
        <button type="button" className="thread-toggle reply-action" onClick={() => setReplying(true)}>
          reply
        </button>
      )}
      {replying && (
        <form className="thread-reply-form" onSubmit={submitReply}>
          <textarea
            placeholder={`reply to ${msg.authorName || '[deleted]'}…`}
            value={replyContent}
            onChange={(e) => setReplyContent(e.target.value)}
            autoFocus
          />
          <button type="submit" disabled={posting || !replyContent.trim()}>
            {posting ? 'posting…' : 'post reply'}
          </button>
          <button type="button" className="secondary" onClick={() => setReplying(false)} disabled={posting}>
            cancel
          </button>
        </form>
      )}
      {expanded && loading && visibleReplies.length === 0 && <p className="hint">loading replies…</p>}
      {expanded && loaded && visibleReplies.length === 0 && <p className="hint">no replies yet</p>}
      {expanded && (
        <ul className="thread-replies">
          {visibleReplies.map((r) => {
            const deleted = r.deleted || deletedHere.has(r.uri)
            return (
              <ReplyItem
                key={r.uri}
                r={r}
                avatars={avatarMap}
                deleted={deleted}
                highlight={r.uri === highlightUri}
                highlightRef={highlighted}
                // In news or its subtopics (#220) only the author's
                // self-delete is hidden; a moderator's delete stays
                // (webui#100 R1 M1) — that is the moderation/tombstone path.
                canDelete={!deleted && !!me && (canModerate || (me === r.authorDid && !msg.inNews))}
                deleting={deleting === r.uri}
                inNews={!!msg.inNews}
                canModerate={canModerate}
                onOpenProfile={onOpenProfile}
                onError={onError}
                onDelete={() => void deleteReply(r)}
                onVote={(voted) => void loadThread(false, { uri: r.uri, voted })}
                onReaction={(emoji) => void loadThread(false, { uri: r.uri, emoji })}
                onChildCount={(count) =>
                  setReplies((prev) => prev.map((x) => (x.uri === r.uri ? { ...x, replyCount: count } : x)))
                }
                onHidden={(uri) => setHiddenHere((prev) => new Set(prev).add(uri))}
              />
            )
          })}
        </ul>
      )}
      {expanded && nextCursor && (
        <button
          type="button"
          className="thread-toggle"
          onClick={() => void loadThread(true)}
          disabled={loading}
          aria-busy={loading}
        >
          {loading ? 'loading…' : 'show more replies'}
        </button>
      )}
    </div>
  )
}
