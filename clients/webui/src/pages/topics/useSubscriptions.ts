import { useCallback, useEffect, useRef, useState } from 'react'
import { APIError, api, currentDID } from '../../api'
import type { Topic, TopicRank } from '../../types'

// Subscriptions and ranks for the topics list (vibe-topics #152: grouped
// out of TopicsPage).
export function useSubscriptions(
  setMessage: (m: string | null) => void,
  onSubscriptionsChanged: () => void,
  search: string,
  parentUri: string | null,
  runSearch: (raw: string, parent?: string | null) => Promise<void>,
) {
  const [subscriptions, setSubscriptions] = useState<string[]>([])
  const [ranks, setRanks] = useState<Record<string, number>>({})
  // known: subscription record URIs this page wrote itself, by topic URI
  // (#64 R1 W30). The index learns them a moment later, so unsubscribe
  // uses them instead of asking the index, and a refresh keeps them.
  const known = useRef<Map<string, string>>(new Map())

  const refreshSubscribed = useCallback(async () => {
    const did = currentDID()
    if (!did) return
    try {
      const res = await api<{ subscriptions: { topicUri: string }[] }>(
        `/api/v1/subscriptions?did=${encodeURIComponent(did)}`,
      )
      const indexed = (res.subscriptions || []).map((s) => s.topicUri)
      // Once the index lists a subscription it's authoritative again, so
      // an unsubscribe made in another tab isn't masked here (#64 R2 W31).
      for (const u of indexed) known.current.delete(u)
      setSubscriptions([...indexed, ...[...known.current.keys()].filter((u) => !indexed.includes(u))])
    } catch {
      // unauthenticated
    }
  }, [])

  const refreshRanks = useCallback(async () => {
    try {
      const res = await api<{ ranks: TopicRank[] }>('/api/v1/ranks/topics')
      const map: Record<string, number> = {}
      for (const r of res.ranks || []) map[r.topicUri] = r.rank
      setRanks(map)
    } catch {
      // no ranks yet
    }
  }, [])

  useEffect(() => {
    void refreshSubscribed()
    void refreshRanks()
  }, [refreshSubscribed, refreshRanks])

  async function handleSubscribe(topic: Topic) {
    try {
      const res = await api<{ subscriptionUri?: string }>('/api/v1/subscriptions', {
        method: 'POST',
        body: JSON.stringify({ topicUri: topic.uri }),
      })
      if (res?.subscriptionUri) known.current.set(topic.uri, res.subscriptionUri)
      setSubscriptions((s) => (s.includes(topic.uri) ? s : [...s, topic.uri]))
      onSubscriptionsChanged()
      void runSearch(search, parentUri)
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'subscribe failed')
    }
  }

  async function handleUnsubscribe(topic: Topic) {
    try {
      let uri = known.current.get(topic.uri)
      if (!uri) {
        const did = currentDID()
        const check = await api<{ subscribed: boolean; subscriptionUri: string }>(
          `/api/v1/subscriptions/check?did=${encodeURIComponent(did || '')}&topicUri=${encodeURIComponent(topic.uri)}`,
        )
        if (check.subscribed) uri = check.subscriptionUri
      }
      if (!uri) {
        setMessage(`you aren't subscribed to ${topic.name}`)
        setSubscriptions((s) => s.filter((u) => u !== topic.uri))
        return
      }
      await api('/api/v1/subscriptions', {
        method: 'DELETE',
        body: JSON.stringify({ uri }),
      })
      known.current.delete(topic.uri)
      setSubscriptions((s) => s.filter((u) => u !== topic.uri))
      onSubscriptionsChanged()
      void runSearch(search, parentUri)
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'unsubscribe failed')
    }
  }

  // swapRanks persists a rank swap as two sequential writes; the refresh
  // comes only from the server response (no optimistic+refetch double
  // write). displayRank seeds an explicit rank from the topic's current
  // display position for topics with no override yet — otherwise an
  // unranked topic's effective rank (base 100) could overwrite a real
  // rank with 100, a silent no-op. Used by both the arrows and DnD.
  const swapRanks = async (from: Topic, to: Topic, fromPos: number, toPos: number) => {
    if (from.uri === to.uri) return
    const displayRank = (t: Topic, pos: number) => ranks[t.uri] ?? pos + 1
    try {
      await api('/api/v1/ranks/topics', {
        method: 'PUT',
        body: JSON.stringify({ topicUri: from.uri, rank: displayRank(to, toPos) }),
      })
      await api('/api/v1/ranks/topics', {
        method: 'PUT',
        body: JSON.stringify({ topicUri: to.uri, rank: displayRank(from, fromPos) }),
      })
      await refreshRanks()
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'rank failed')
    }
  }

  // markSubscribed records a subscription the server just wrote, such as
  // the creator's own on a new topic (vibe-topics #174). The index learns
  // it a moment later, so a refresh right now could still miss it.
  const markSubscribed = useCallback(
    (topicUri: string, subscriptionUri: string) => {
      known.current.set(topicUri, subscriptionUri)
      setSubscriptions((s) => (s.includes(topicUri) ? s : [...s, topicUri]))
      onSubscriptionsChanged()
    },
    [onSubscriptionsChanged],
  )

  return { subscriptions, ranks, refreshSubscribed, markSubscribed, handleSubscribe, handleUnsubscribe, swapRanks }
}
