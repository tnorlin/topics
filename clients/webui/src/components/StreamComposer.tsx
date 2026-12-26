import { useEffect, useRef, useState } from 'react'
import { APIError, api, currentDID, currentHandle } from '../api'
import type { MediaRef, Topic, TopicMessage, TopicRank } from '../types'
import { byRankThenName, extractHashtags, extractMentions, topicFromWire } from '../lib/topics'
import { MentionChips } from './common'
import { MediaPicker } from './MediaPicker'

// selectAll selects an input's whole value. setSelectionRange rather than
// select(), which iOS Safari ignores from focus and click handlers (#63
// R1 note).
function selectAll(el: HTMLInputElement) {
  el.setSelectionRange(0, el.value.length)
}

// resolvePrefill (#217): the topic to preselect on expand — the open topic
// first, always. With a URI (the ?topic= link carries it exactly because
// names are unique only per parent, #193 W53), match by URI or preselect a
// synthetic entry for it (the server validates at post time) — NEVER fall
// back to a name match, which could pick a same-named topic elsewhere
// (webui#98 R4 M5). Without a URI, match by name. Only then the last used
// topic, else null (the caller falls back to the top-ranked one); the open
// topic must also outrank last-used (webui#98 R3 M4).
function resolvePrefill(
  prefillTopic: { uri?: string; name: string } | undefined,
  list: Topic[],
): Topic | null {
  const want = prefillTopic
  let pre: Topic | undefined
  if (want?.uri) {
    pre =
      list.find((t) => t.uri === want.uri) ??
      { uri: want.uri, cid: '', name: want.name, description: '', creator: '', createdAt: '', subscriberCount: 0 }
  } else if (want?.name) {
    pre = list.find((t) => t.name.toLowerCase() === want.name.toLowerCase())
  }
  if (pre) return pre
  const last = localStorage.getItem('topics.lastTopic')
  return (last && list.find((t) => t.uri === last)) || null
}

// One-line input at the top of the stream; focusing expands it into the full
// post form. The topic field is a text input with autocomplete over available
// topics; when the user has no subscriptions it explains that subscribing is
// required before posting, instead of showing a picker that cannot succeed.
// prefillTopic (vibe-topics #217): the topic currently open (e.g. the
// stream's ?topic= filter, possibly a subtopic) — the form preselects it
// instead of the top-ranked topic.
export function StreamComposer({
  onPosted,
  setMessage,
  onOptimistic,
  onSettled,
  prefillTopic,
}: {
  onPosted: (awaitUri?: string) => Promise<void>
  setMessage: (m: string | null) => void
  onOptimistic: (m: TopicMessage, done: () => void) => void
  onSettled: (uri: string) => void
  prefillTopic?: { uri?: string; name: string }
}) {
  const [expanded, setExpanded] = useState(false)
  const [subject, setSubject] = useState('')
  const [url, setUrl] = useState('')
  const [content, setContent] = useState('')
  // #228: media references attached via the picker (hosted on the author's
  // own host; the platform never proxies them).
  const [media, setMedia] = useState<MediaRef[]>([])

  const [topics, setTopics] = useState<Topic[]>([])
  const [subscribedUris, setSubscribedUris] = useState<string[]>([])
  const [topicInput, setTopicInput] = useState('')
  const [selected, setSelected] = useState<Topic | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [ranks, setRanks] = useState<Record<string, number>>({})
  // focusClick: the click that focused the topic field. That click
  // selects the whole name, so typing replaces the preselected topic
  // instead of inserting before it; later clicks place the caret.
  const focusClick = useRef(false)
  // #217: the prefill is resolved from the CURRENT prefillTopic (webui#98
  // R1 M1), so a filter change after mount re-preselects. manualPick marks
  // a hand-picked/typed topic, which a filter change must not clear.
  const prefillKey = prefillTopic ? (prefillTopic.uri ?? `name:${prefillTopic.name}`) : ''
  const manualPick = useRef(false)
  const lastPrefillKey = useRef(prefillKey)

  // subscribed topics first, then the rest, each group by rank then name
  const bySub = (a: Topic, b: Topic) => {
    const sa = subscribedUris.includes(a.uri) ? 0 : 1
    const sb = subscribedUris.includes(b.uri) ? 0 : 1
    if (sa !== sb) return sa - sb
    return byRankThenName(ranks)(a, b)
  }
  const orderedTopics = [
    ...topics.filter((t) => subscribedUris.includes(t.uri)),
    ...topics.filter((t) => !subscribedUris.includes(t.uri)),
  ].sort(bySub)
  const matches = orderedTopics.filter((t) =>
    t.name.toLowerCase().includes(topicInput.toLowerCase()),
  )
  const hashtags = extractHashtags(content)
  const mentions = extractMentions(content)
  const hasSubscriptions = subscribedUris.length > 0

  useEffect(() => {
    void (async () => {
      const did = currentDID()
      try {
        const [topicRes, subRes, rankRes] = await Promise.all([
          api<{ topics: Topic[] }>('/api/v1/topics?limit=100'),
          api<{ subscriptions: { topicUri: string }[] }>(
            `/api/v1/subscriptions?did=${encodeURIComponent(did || '')}`,
          ),
          api<{ ranks: TopicRank[] }>('/api/v1/ranks/topics').catch(() => ({ ranks: [] as TopicRank[] })),
        ])
        const list = (topicRes.topics || []).map(topicFromWire)
        setTopics(list)
        setSubscribedUris((subRes.subscriptions || []).map((s) => s.topicUri))
        const rankMap: Record<string, number> = {}
        for (const r of rankRes.ranks || []) rankMap[r.topicUri] = r.rank
        setRanks(rankMap)
      } catch {
        // composer stays disabled-ish; messages surface on use
      }
    })()
  }, [])

  // #217: the open topic (the prefill prop) changed after mount, e.g. the
  // stream filter moved from ?topic=family to ?topic=news. Drop an
  // AUTOMATIC selection so the next expand re-resolves against the new
  // prefill; a topic picked by hand survives (webui#98 R1 M1).
  useEffect(() => {
    if (prefillKey === lastPrefillKey.current) return
    lastPrefillKey.current = prefillKey
    if (!manualPick.current) {
      setSelected(null)
      setTopicInput('')
    }
  }, [prefillKey])

  // Pre-select the prefill/last-used topic on expand, else the top-ranked
  // one. Re-runs when the topic list lands or the prefill changes. The
  // topicInput guard keeps a fast typist's manual entry from being
  // overwritten when the list arrives late (webui#98 R1 n2).
  useEffect(() => {
    // manualPick bails too: clearing the field by hand (backspace/cut)
    // must not refill it at once (webui#98 R2 M3).
    if (!expanded || selected || manualPick.current || topicInput !== '' || orderedTopics.length === 0) return
    const t = resolvePrefill(prefillTopic, topics) ?? orderedTopics[0]
    setSelected(t)
    setTopicInput(t.name)
    // selected/topicInput are deps so the effect re-runs after a prefill
    // change clears the automatic selection (webui#98 R1 M1).
  }, [expanded, topics, prefillKey, selected, topicInput]) // eslint-disable-line react-hooks/exhaustive-deps

  function pickTopic(t: Topic) {
    manualPick.current = true
    setSelected(t)
    setTopicInput(t.name)
    setPickerOpen(false)
  }

  async function handlePost(e: React.FormEvent) {
    e.preventDefault()
    if (!hasSubscriptions) {
      setMessage('subscribe to a topic first — then you can post to it')
      return
    }
    if (!selected) {
      setMessage('pick a topic to post in')
      return
    }
    if (!subject.trim() && !content.trim()) return
    // #216: the optional link URL — trimmed here; the server validates
    // (http/https, length-capped) and rejects a bad value.
    const postUrl = url.trim()
    const optimistic: TopicMessage = {
      uri: 'pending-' + Date.now(),
      cid: '',
      topicUri: selected.uri,
      topicName: selected.name,
      authorDid: currentDID() || '',
      // Render the caller's own handle on the optimistic post so it
      // doesn't flash a placeholder name/avatar before the refresh.
      authorName: currentHandle() || '',
      subject: subject.trim(),
      content: content.trim(),
      url: postUrl || undefined,
      media: media.length > 0 ? media : undefined,
      hashtags: extractHashtags(content),
      createdAt: new Date().toISOString(),
    }
    let released = false
    onOptimistic(optimistic, () => {
      released = true
    })
    try {
      await api('/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          topicUri: selected.uri,
          subject: subject.trim(),
          content: content.trim(),
          ...(postUrl ? { url: postUrl } : {}),
          ...(media.length > 0 ? { media } : {}),
        }),
      })
      localStorage.setItem('topics.lastTopic', selected.uri)
      setSubject('')
      setUrl('')
      setContent('')
      setMedia([])
      // The next post follows the open topic again, not the topic this
      // post happened to use (webui#98 R2 m4): reset the manual-pick
      // flag and clear the selection so the next expand re-resolves the
      // prefill (the last-used fallback still wins without an open topic).
      manualPick.current = false
      setSelected(null)
      setTopicInput('')
      setExpanded(false)
      await onPosted(optimistic.uri)
    } catch (e2) {
      setMessage(e2 instanceof APIError ? e2.message : 'post failed')
    } finally {
      if (released) onSettled(optimistic.uri)
      else setTimeout(() => onSettled(optimistic.uri), 5000)
    }
  }

  if (!expanded) {
    return (
      <input
        className="composer-teaser"
        placeholder={
          hasSubscriptions ? 'write a post…' : 'subscribe to a topic to start posting…'
        }
        onFocus={() => setExpanded(true)}
        readOnly={!hasSubscriptions && topics.length > 0}
      />
    )
  }
  return (
    <form className="message-form composer-popup" onSubmit={handlePost}>
      {!hasSubscriptions && (
        <div className="message">
          you have no topic subscriptions yet — subscribe to a topic in the topics page
          to start posting
        </div>
      )}
      <input
        placeholder="subject"
        value={subject}
        onChange={(e) => setSubject(e.target.value)}
        autoFocus
      />
      <input
        placeholder="link url (optional) — https://…"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        inputMode="url"
      />
      <textarea
        placeholder="content — use #hashtags to make it searchable"
        value={content}
        onChange={(e) => setContent(e.target.value)}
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
      {mentions.length > 0 && <MentionChips mentions={mentions} />}
      <MediaPicker media={media} onChange={setMedia} onLinkUrl={(u) => setUrl(u)} />
      <div className="composer-row">
        <div className="topic-picker">
          <input
            placeholder="topic (type to search…)"
            value={topicInput}
            onChange={(e) => {
              manualPick.current = true
              setTopicInput(e.target.value)
              setSelected(null)
              setPickerOpen(true)
            }}
            onMouseDown={(e) => {
              focusClick.current = document.activeElement !== e.currentTarget
            }}
            onFocus={(e) => {
              setPickerOpen(true)
              selectAll(e.currentTarget)
            }}
            onClick={(e) => {
              // The mouseup of the focusing click collapses the selection
              // to a caret, so select once more after it; a drag that
              // selected part of the name is kept (#63 R1 W29).
              const el = e.currentTarget
              if (focusClick.current && el.selectionStart === el.selectionEnd) selectAll(el)
              focusClick.current = false
            }}
          />
          {pickerOpen && (
            <ul className="topic-options">
              {matches.map((t) => (
                <li key={t.uri}>
                  <button type="button" onClick={() => pickTopic(t)}>
                    {t.name}
                    {!subscribedUris.includes(t.uri) && (
                      <span className="opt-desc"> (not subscribed)</span>
                    )}
                    {t.description && <span className="opt-desc"> — {t.description}</span>}
                  </button>
                </li>
              ))}
              {matches.length === 0 && <li className="empty">no matching topics</li>}
            </ul>
          )}
        </div>
        <span className="spacer" />
        <button type="button" className="secondary" onClick={() => setExpanded(false)}>
          cancel
        </button>
        <button type="submit" disabled={!selected}>
          post
        </button>
      </div>
      {selected && (
        <p className="hint">posting to {selected.name}</p>
      )}
    </form>
  )
}
