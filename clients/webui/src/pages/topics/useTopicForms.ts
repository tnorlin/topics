import { useCallback, useEffect, useRef, useState } from 'react'
import { APIError, api } from '../../api'
import type { Topic, TopicLevel } from '../../types'
import { topicFromWire } from '../../lib/topics'
import { type AudienceMode, createTopicAudience } from '../../lib/audience'

// Create-subtopic, join-by-code and hidden-topic preview/apply state
// (vibe-topics #152: grouped out of TopicsPage).
export function useTopicForms(
  setMessage: (m: string | null) => void,
  parentUri: string | null,
  systemTopics: Topic[],
  parentByUri: Map<string, Topic>,
  search: string,
  runSearch: (raw: string, parent?: string | null) => Promise<void>,
  refreshSubscribed: () => Promise<void>,
  markSubscribed: (topicUri: string, subscriptionUri: string) => void,
) {
  const [newTopicParent, setNewTopicParent] = useState('')
  const [newTopicName, setNewTopicName] = useState('')
  const [newTopicDesc, setNewTopicDesc] = useState('')
  const [visMode, setVisMode] = useState<AudienceMode>('')
  const [visRoles, setVisRoles] = useState<string[]>([])
  const [level] = useState<TopicLevel>('public')
  const [inviteRights] = useState<'ALL' | 'NONE' | 'SELECTED'>('ALL')
  const [inviteDids] = useState('')
  const [joinCode, setJoinCode] = useState('')
  const [previewTopic, setPreviewTopic] = useState<Topic | null>(null)
  const [previewUuid, setPreviewUuid] = useState('')
  const [previewCode, setPreviewCode] = useState('')
  const [appliedUuid, setAppliedUuid] = useState('')
  const [appliedCode, setAppliedCode] = useState('')
  const [applyNote, setApplyNote] = useState('')
  const [previewBusy, setPreviewBusy] = useState(false)
  const [applyBusy, setApplyBusy] = useState(false)

  // #54: auto-fill the hidden-topic form's topic id from a uuid dead-end
  // search. W42: only an empty field or our own previous auto-fill is
  // replaced — never a value the user typed there (a re-run search after
  // create/join/subscribe must not wipe it). W44: the hint button uses
  // fillPreviewUuid with the search-time uuid.
  const lastAutoPreviewUuid = useRef('')
  const applyUuidSuggestion = useCallback((suggestion: string | null) => {
    if (!suggestion) return
    setPreviewUuid((cur) => {
      if (cur === '' || cur === lastAutoPreviewUuid.current) {
        lastAutoPreviewUuid.current = suggestion
        return suggestion
      }
      return cur
    })
  }, [])
  const fillPreviewUuid = useCallback((v: string) => {
    lastAutoPreviewUuid.current = v
    setPreviewUuid(v)
  }, [])

  // Parent select sync: inside a drill-down the parent is fixed to it;
  // at root it defaults to the first system topic.
  useEffect(() => {
    if (parentUri) setNewTopicParent(parentUri)
    else if (!newTopicParent && systemTopics.length > 0) setNewTopicParent(systemTopics[0].uri)
  }, [parentUri, systemTopics, newTopicParent])

  function toggleVisRole(role: string) {
    setVisRoles((rs) => (rs.includes(role) ? rs.filter((r) => r !== role) : [...rs, role]))
  }

  // The create form's effective parent: the drill-down target when
  // inside one, otherwise the select's choice. Guarded before submit so
  // an empty/stale parent fails fast with a clear message instead of a
  // service-rejected root creation.
  const selectedParentUri = parentUri || newTopicParent
  const selectedParent = parentByUri.get(selectedParentUri)
  async function handleCreateTopic(e: React.FormEvent) {
    e.preventDefault()
    if (!newTopicName.trim()) return
    if (!selectedParentUri || !systemTopics.some((p) => p.uri === selectedParentUri)) {
      setMessage('select a system topic to create the subtopic in')
      return
    }
    const audience = createTopicAudience(visMode, visRoles, selectedParent?.visibility)
    if ('error' in audience) {
      setMessage(audience.error)
      return
    }
    const { visibility } = audience
    const needsInvite = level === 'invited' || level === 'hidden'
    const selectedDids =
      inviteRights === 'SELECTED'
        ? inviteDids.split(/[\s,]+/).map((d) => d.trim()).filter(Boolean)
        : []
    try {
      const created = await api<{ topic?: { uri?: string }; subscriptionUri?: string }>('/api/v1/topics', {
        method: 'POST',
        body: JSON.stringify({
          name: newTopicName.trim(),
          description: newTopicDesc.trim(),
          // Subtopics only (owner decision): regular users create within
          // a system topic; root creation is reserved for the seeder.
          parentUri: selectedParentUri,
          visibility,
          level: level === 'public' ? 'LEVEL_PUBLIC'
            : level === 'members' ? 'LEVEL_MEMBERS'
            : level === 'invited' ? 'LEVEL_INVITED'
            : 'LEVEL_HIDDEN',
          ...(needsInvite
            ? {
                inviteRights:
                  inviteRights === 'ALL' ? 'INVITE_RIGHTS_ALL'
                    : inviteRights === 'NONE' ? 'INVITE_RIGHTS_NONE'
                    : 'INVITE_RIGHTS_SELECTED',
                ...(inviteRights === 'SELECTED' ? { inviteSelectedDids: selectedDids } : {}),
              }
            : {}),
        }),
      })
      setNewTopicName('')
      setNewTopicDesc('')
      setVisMode('')
      setVisRoles([])
      // The server subscribes the creator (vibe-topics #174); an empty
      // subscriptionUri means that write failed and the topic exists
      // without it.
      const topicUri = created?.topic?.uri
      if (topicUri && created?.subscriptionUri) {
        markSubscribed(topicUri, created.subscriptionUri)
        setMessage('topic created, and you are subscribed to it')
      } else {
        setMessage('topic created; subscribe to it to see its posts in your stream')
      }
      void runSearch(search, parentUri)
    } catch (e2) {
      setMessage(e2 instanceof APIError ? e2.message : 'create failed')
    }
  }

  async function handleJoinByCode(e: React.FormEvent) {
    e.preventDefault()
    if (!joinCode.trim()) return
    try {
      const res = await api<{ topic: Topic }>('/api/v1/invites/join', {
        method: 'POST',
        body: JSON.stringify({ code: joinCode.trim() }),
      })
      setJoinCode('')
      setMessage(`joined topic: ${res.topic?.name || 'topic'}`)
      void refreshSubscribed()
      void runSearch(search, parentUri)
    } catch (e2) {
      setMessage(e2 instanceof APIError ? e2.message : 'join failed')
    }
  }

  // Hidden-topic flow (issue #9): preview requires UUID + invitation code;
  // outsiders apply; the topic administrator approves.
  async function handlePreviewByCode(e: React.FormEvent) {
    e.preventDefault()
    if (previewBusy) return
    const uuid = previewUuid.trim()
    const code = previewCode.trim()
    if (!uuid || !code) {
      setMessage('enter topic id and invitation code')
      return
    }
    setPreviewBusy(true)
    try {
      const res = await api<{ topic: Topic }>('/api/v1/invites/preview', {
        method: 'POST',
        body: JSON.stringify({ uuid, code }),
      })
      const topic = res.topic ? topicFromWire(res.topic) : null
      setPreviewTopic(topic)
      if (topic) {
        // Capture the pair that produced this preview so a later apply
        // cannot target a different topic than the one shown.
        setAppliedUuid(uuid)
        setAppliedCode(code)
      }
    } catch (e2) {
      setPreviewTopic(null)
      setMessage(e2 instanceof APIError ? e2.message : 'topic not found')
    } finally {
      setPreviewBusy(false)
    }
  }

  async function handleApplyToTopic(e: React.FormEvent) {
    e.preventDefault()
    if (!previewTopic || applyBusy) return
    setApplyBusy(true)
    try {
      await api('/api/v1/invites/apply', {
        method: 'POST',
        body: JSON.stringify({ uuid: appliedUuid, code: appliedCode, note: applyNote.trim() }),
      })
      setPreviewTopic(null)
      setApplyNote('')
      setMessage('application submitted — the topic administrator will review it')
    } catch (e2) {
      setMessage(e2 instanceof APIError ? e2.message : 'apply failed')
    } finally {
      setApplyBusy(false)
    }
  }

  return {
    newTopicParent,
    setNewTopicParent,
    newTopicName,
    setNewTopicName,
    newTopicDesc,
    setNewTopicDesc,
    visMode,
    setVisMode,
    visRoles,
    toggleVisRole,
    selectedParent,
    handleCreateTopic,
    joinCode,
    setJoinCode,
    handleJoinByCode,
    previewUuid,
    setPreviewUuid,
    applyUuidSuggestion,
    fillPreviewUuid,
    previewCode,
    setPreviewCode,
    previewBusy,
    handlePreviewByCode,
    previewTopic,
    setPreviewTopic,
    applyNote,
    setApplyNote,
    applyBusy,
    handleApplyToTopic,
  }
}
