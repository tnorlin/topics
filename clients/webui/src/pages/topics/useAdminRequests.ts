import { useState } from 'react'
import { APIError, api } from '../../api'
import type { Topic } from '../../types'

// The join-applications admin dialog state (vibe-topics #152: grouped out
// of TopicsPage).
export function useAdminRequests(setMessage: (m: string | null) => void) {
  const [joinRequests, setJoinRequests] = useState<{ uri: string; applicantHandle: string; note: string }[]>([])
  const [adminTopic, setAdminTopic] = useState<Topic | null>(null)
  const [decideBusy, setDecideBusy] = useState(false)

  async function openAdminRequests(topic: Topic) {
    setAdminTopic(topic)
    try {
      const res = await api<{ requests: { uri: string; applicantHandle: string; note: string }[] }>(
        `/api/v1/invites/requests?topicUri=${encodeURIComponent(topic.uri)}`,
      )
      setJoinRequests(res.requests || [])
    } catch (e2) {
      setJoinRequests([])
      setAdminTopic(null)
      setMessage(e2 instanceof APIError ? e2.message : 'failed to load applications')
    }
  }

  async function handleDecideJoinRequest(uri: string, approve: boolean) {
    if (decideBusy) return
    setDecideBusy(true)
    try {
      await api('/api/v1/invites/requests', {
        method: 'PUT',
        body: JSON.stringify({ requestUri: uri, approve }),
      })
      if (adminTopic) void openAdminRequests(adminTopic)
      setMessage(approve ? 'application approved' : 'application rejected')
    } catch (e2) {
      setMessage(e2 instanceof APIError ? e2.message : 'decide failed')
    } finally {
      setDecideBusy(false)
    }
  }

  return { adminTopic, setAdminTopic, joinRequests, decideBusy, openAdminRequests, handleDecideJoinRequest }
}
