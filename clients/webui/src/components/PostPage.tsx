import { useEffect, useMemo, useRef, useState } from 'react'
import { APIError, api, currentDID } from '../api'
import type { MessageItemResponse, PostLink, TopicMessage } from '../types'
import { pollReaction } from '../lib/reactions'
import { pollVote } from '../lib/votes'
import { HIDES_CHANGED } from '../lib/hides'
import { canReport } from '../lib/reports'
import { MessageBody } from './MessageBody'
import { HideButton, ReactionBar, ReportButton, VoteButton } from './common'
import { ThreadBlock } from './ThreadBlock'

type Fetched =
  | { status: 'ok'; msg: TopicMessage; avatars: Record<string, string> }
  | { status: 'gone' | 'failed' }

// LinkPage is fetchLink's result shaped for pollReaction (#177).
type LinkPage = { pair: [Fetched, Fetched | null]; messages: TopicMessage[] }

async function fetchItem(uri: string): Promise<Fetched> {
  try {
    const res = await api<MessageItemResponse>(`/api/v1/messages/item?uri=${encodeURIComponent(uri)}`)
    return { status: 'ok', msg: res.message, avatars: res.authorAvatars || {} }
  } catch (e) {
    return { status: e instanceof APIError && e.status === 404 ? 'gone' : 'failed' }
  }
}

// fetchLink fetches a link's anchor (the parent of a reply, else the
// post) and, for a reply, the reply itself. The two settle independently,
// so the reply still shows when its parent is gone (#43 review R1 F4).
function fetchLink(link: PostLink): Promise<[Fetched, Fetched | null]> {
  return Promise.all([
    fetchItem(link.parentUri || link.postUri),
    link.parentUri ? fetchItem(link.postUri) : Promise.resolve(null),
  ])
}

// PostPage opens one post from a deep link, such as a notification
// (vibe-topics #58). The server enforces topic visibility (GET
// /api/v1/messages/item), and a post the reader may not see reads as
// gone. App mounts one PostPage per link (key = postUri), so state never
// leaks from the previous link (#43 review R1 F2).
//   - Top-level post: the post itself, highlighted.
//   - Reply: the parent; the reply on its own card right under it, so a
//     reply deep in a long thread shows at once (topics-api#63 client
//     flow); then the parent's thread, loaded lazily with the reply
//     outlined but not scrolled to (the card already shows it, F6).
//   - Reply whose parent is gone (a mention or reaction in a reply can
//     outlive the parent): the reply alone, with a "gone" hint (F4). If
//     the parent merely failed to load, the hint says so and offers a
//     retry instead (R2 F9).
//   - Nothing to show: "no longer available" when gone, or an error with
//     a retry, never an endless "loading…" (F3).
export function PostPage({ link, onBack, onOpenProfile, setMessage }: {
  link: PostLink
  onBack: () => void
  onOpenProfile: (did: string) => void
  setMessage: (m: string) => void
}) {
  const isReply = !!link.parentUri
  const [anchor, setAnchor] = useState<Fetched | null>(null)
  const [target, setTarget] = useState<Fetched | null>(null)
  const back = useRef<HTMLButtonElement>(null)
  const seq = useRef(0)

  // The notification popup that opened this page unmounts with the
  // focused link; take focus here instead of losing it to <body> (F7).
  useEffect(() => {
    back.current?.focus()
  }, [])

  // load blanks the page first (initial load and retry); a reaction-toggle
  // reload keeps what's shown and only replaces parts that loaded. With
  // awaitReaction it polls until the index reflects the toggle (vibe-topics
  // #177): the write lands one firehose hop after the PUT returned, so a
  // single fetch can show the stale chip until a full reload.
  async function load(blank: boolean, awaitReaction?: { uri: string; emoji: string }, awaitVote?: { uri: string; voted: boolean }) {
    const mine = ++seq.current
    if (blank) {
      setAnchor(null)
      setTarget(null)
    }
    const fetchPage = async (): Promise<LinkPage> => {
      const p = await fetchLink(link)
      return {
        pair: p,
        messages: p
          .filter((f): f is Extract<Fetched, { status: 'ok' }> => !!f && f.status === 'ok')
          .map((f) => f.msg),
      }
    }
    let page: LinkPage
    if (awaitReaction) {
      page = await pollReaction(fetchPage, awaitReaction.uri, awaitReaction.emoji)
    } else if (awaitVote) {
      page = await pollVote(fetchPage, awaitVote.uri, awaitVote.voted)
    } else {
      page = await fetchPage()
    }
    if (seq.current !== mine) return
    const [a, t] = page.pair
    if (blank || a.status === 'ok') setAnchor(a)
    if (blank || t?.status === 'ok') setTarget(t)
  }
  const retry = () => void load(true)

  useEffect(() => {
    void load(true)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // #171 (webui#111 R2 mi6): an unhide anywhere (the undo toast, settings)
  // reloads this page, so undoing a hide here brings the post back
  // instead of leaving "no longer available" until a manual reload.
  useEffect(() => {
    const onHides = (e: Event) => {
      const d = (e as CustomEvent<{ hidden?: boolean }>).detail
      if (d?.hidden !== false) return
      void load(false)
    }
    window.addEventListener(HIDES_CHANGED, onHides)
    return () => window.removeEventListener(HIDES_CHANGED, onHides)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const anchorMsg = anchor?.status === 'ok' ? anchor.msg : null
  const targetMsg = target?.status === 'ok' ? target.msg : null
  const anchorAvatars = anchor?.status === 'ok' ? anchor.avatars : undefined
  const targetAvatars = target?.status === 'ok' ? target.avatars : undefined
  // Memoized so ThreadBlock's merged map isn't rebuilt on every render
  // (R2 F10).
  const avatars = useMemo(
    () => ({ ...(anchorAvatars || {}), ...(targetAvatars || {}) }),
    [anchorAvatars, targetAvatars],
  )
  const loading = !anchor || (isReply && !target)
  const nothing = !loading && !anchorMsg && !targetMsg
  const failed = nothing && (anchor?.status === 'failed' || target?.status === 'failed')

  function targetCard(msg: TopicMessage) {
    return (
      <li className="msg highlighted">
        <MessageBody msg={msg} avatar={avatars[msg.authorDid]} onOpenProfile={onOpenProfile} onNotFound={setMessage} />
        <div className="msg-actions">
          {!msg.deleted && msg.inNews ? (
            <VoteButton msg={msg} onToggled={(voted) => void load(false, undefined, { uri: msg.uri, voted })} onError={setMessage} />
          ) : !msg.deleted ? (
            <ReactionBar
              msg={msg}
              onToggled={(next) => void load(false, { uri: msg.uri, emoji: next })}
              onError={setMessage}
            />
          ) : null}
          {/* #171: hide from the target card too — never on one's own post
              (the service rejects self-hide) or logged out; the server 404s
              a hidden post, so reload turns the page into "no longer
              available". */}
          {!msg.deleted && currentDID() && currentDID() !== msg.authorDid && (
            <HideButton uri={msg.uri} onHidden={() => void load(false)} onError={setMessage} />
          )}
          {/* Report (vibe-topics #42 slice 3), same gates as hide. */}
          {canReport(msg, currentDID()) && <ReportButton msg={msg} />}
        </div>
      </li>
    )
  }

  const retryButton = (
    <button type="button" className="secondary" onClick={retry}>
      retry
    </button>
  )

  return (
    <div className="post-page">
      <button type="button" ref={back} className="secondary" onClick={onBack}>
        back
      </button>
      {loading && <p className="hint">loading…</p>}
      {failed && <div className="empty">couldn't load this post {retryButton}</div>}
      {nothing && !failed && <div className="empty">this post is no longer available</div>}
      {!loading && anchorMsg && (
        <ul className="messages">
          <li className={`msg${isReply ? '' : ' highlighted'}`}>
            <MessageBody msg={anchorMsg} avatar={avatars[anchorMsg.authorDid]} onOpenProfile={onOpenProfile} onNotFound={setMessage} />
            <div className="msg-actions">
              {!anchorMsg.deleted && anchorMsg.inNews ? (
                <VoteButton msg={anchorMsg} onToggled={(voted) => void load(false, undefined, { uri: anchorMsg.uri, voted })} onError={setMessage} />
              ) : !anchorMsg.deleted ? (
                <ReactionBar
                  msg={anchorMsg}
                  onToggled={(next) => void load(false, { uri: anchorMsg.uri, emoji: next })}
                  onError={setMessage}
                />
              ) : null}
              {!anchorMsg.deleted && currentDID() && currentDID() !== anchorMsg.authorDid && (
                <HideButton uri={anchorMsg.uri} onHidden={() => void load(false)} onError={setMessage} />
              )}
              {canReport(anchorMsg, currentDID()) && <ReportButton msg={anchorMsg} />}
            </div>
            {targetMsg && <ul className="messages deep-link-reply">{targetCard(targetMsg)}</ul>}
            <ThreadBlock
              msg={anchorMsg}
              avatars={avatars}
              onOpenProfile={onOpenProfile}
              onReplied={(count) =>
                setAnchor((a) => (a?.status === 'ok' ? { ...a, msg: { ...a.msg, replyCount: count } } : a))
              }
              onError={setMessage}
              initiallyExpanded={isReply}
              highlightUri={isReply ? link.postUri : undefined}
              scrollToHighlight={!targetMsg}
            />
          </li>
        </ul>
      )}
      {!loading && !anchorMsg && targetMsg && (
        <>
          {anchor?.status === 'gone' ? (
            <p className="hint">the post this replied to is no longer available</p>
          ) : (
            <p className="hint">couldn't load the post this replied to {retryButton}</p>
          )}
          <ul className="messages">{targetCard(targetMsg)}</ul>
        </>
      )}
    </div>
  )
}
