import { useEffect, useRef, useState } from 'react'
import { APIError, api, currentDID, currentHandle } from '../api'
import type { Topic, TopicMessage, TopicRank } from '../types'
import { byRankThenName, extractHashtags, extractMentions, topicFromWire } from '../lib/topics'
import { MentionChips } from './common'

// selectAll selects an input's whole value. setSelectionRange rather than
// select(), which iOS Safari ignores from focus and click handlers (#63
// R1 note).
function selectAll(el: HTMLInputElement) {
  el.setSelectionRange(0, el.value.length)
}

// One-line input at the top of the stream; focusing expands it into the full
// post form. The topic field is a text input with autocomplete over available
// topics; when the user has no subscriptions it explains that subscribing is
// required before posting, instead of showing a picker that cannot succeed.
export function StreamComposer({
  onPosted,
  setMessage,
  onOptimistic,
  onSettled,
}: {
  onPosted: (awaitUri?: string) => Promise<void>
  setMessage: (m: string | null) => void
  onOptimistic: (m: TopicMessage, done: () => void) => void
  onSettled: (uri: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [subject, setSubject] = useState('')
  const [content, setContent] = useState('')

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
        setTopics((topicRes.topics || []).map(topicFromWire))
        setSubscribedUris((subRes.subscriptions || []).map((s) => s.topicUri))
        const rankMap: Record<string, number> = {}
        for (const r of rankRes.ranks || []) rankMap[r.topicUri] = r.rank
        setRanks(rankMap)
      } catch {
        // composer stays disabled-ish; messages surface on use
      }
    })()
  }, [])

  // pre-select the top-ranked topic on expand
  useEffect(() => {
    if (expanded && !selected && orderedTopics.length > 0) {
      setSelected(orderedTopics[0])
      setTopicInput(orderedTopics[0].name)
    }
  }, [expanded]) // eslint-disable-line react-hooks/exhaustive-deps

  function pickTopic(t: Topic) {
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
        }),
      })
      localStorage.setItem('vibe.lastTopic', selected.uri)
      setSubject('')
      setContent('')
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
      <div className="composer-row">
        <div className="topic-picker">
          <input
            placeholder="topic (type to search…)"
            value={topicInput}
            onChange={(e) => {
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
