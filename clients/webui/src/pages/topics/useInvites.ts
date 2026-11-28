import { useCallback, useRef, useState } from 'react'
import { APIError, api, currentDID } from '../../api'
import type { Topic, TopicInviteInfo } from '../../types'

// Invite state for the topics list (vibe-topics #152: grouped out of
// TopicsPage). loadInviteInfo fetches one topic's invite state when a member
// asks for it ("invite…"), never for a result page, so a search costs no
// invite requests (#48 review R1 F1, owner: no batch endpoint). Codes
// reach invitees from the inviter (a notification later); this is only
// the inviter's view. Entries merge by URI, so a late answer can't
// overwrite another topic, and it applies only while its entry is still
// loading, so it can't overwrite a code generated meanwhile.
//
// "Can't invite" is the server's 200 with canGenerate: false. A thrown
// error is a real failure (an expired session, a rollout, the network),
// so the button comes back and the reason is shown (#48 review R2 F9).
// focusOnMount moves focus to an invite result when it replaces the
// button that had it. Stable, so it runs once per mounted element.
// Only the row whose "invite…" was just clicked takes focus: invite
// info stays cached across searches, so a loaded row that re-enters
// the results while the user types must not pull focus out of the
// search box. And it only takes focus that was lost: when the focused
// button unmounts, focus falls to <body>. If the user moved on while
// the lookup ran (into the search box, say), focus stays there
// (#48 review R3 F14).
export function useInvites(setMessage: (m: string | null) => void) {
  const [inviteInfo, setInviteInfo] = useState<Record<string, TopicInviteInfo>>({})
  const inviteFocusUri = useRef<string | null>(null)
  const focusOnMount = useCallback((el: HTMLElement | null) => {
    if (!el || el.dataset.inviteUri !== inviteFocusUri.current) return
    inviteFocusUri.current = null
    const active = document.activeElement
    if (active && active !== document.body) return
    el.focus()
  }, [])
  const loadInviteInfo = useCallback(
    async (uri: string) => {
      if (!currentDID()) return
      setInviteInfo((m) => ({ ...m, [uri]: { canGenerate: false, code: '', codeExpiresAt: '', loading: true } }))
      let info: TopicInviteInfo
      try {
        const res = await api<TopicInviteInfo>(`/api/v1/invites/topic?topicUri=${encodeURIComponent(uri)}`)
        info = {
          canGenerate: !!res.canGenerate,
          settings: res.settings,
          code: res.code || '',
          codeExpiresAt: res.codeExpiresAt || '',
        }
      } catch (e) {
        setInviteInfo((m) => {
          if (!m[uri]?.loading) return m
          const rest = { ...m }
          delete rest[uri]
          return rest
        })
        if (inviteFocusUri.current === uri) inviteFocusUri.current = null
        setMessage(e instanceof APIError ? e.message : 'could not load invite info')
        return
      }
      setInviteInfo((m) => (m[uri]?.loading ? { ...m, [uri]: info } : m))
    },
    [setMessage],
  )

  async function handleGenerateInvite(topic: Topic) {
    try {
      const res = await api<{ code: string; expiresAt: string }>('/api/v1/invites', {
        method: 'POST',
        body: JSON.stringify({ topicUri: topic.uri }),
      })
      setInviteInfo((m) => ({
        ...m,
        [topic.uri]: {
          ...(m[topic.uri] || { canGenerate: true, code: '', codeExpiresAt: '' }),
          canGenerate: true,
          code: res.code,
          codeExpiresAt: res.expiresAt,
          // A fresh code settles the entry: a load still in flight must
          // not overwrite it (#48 review R2 F12).
          loading: false,
        },
      }))
      setMessage(`invitation code for ${topic.name}: ${res.code} (valid 7 days)`)
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'invite failed')
    }
  }

  return { inviteInfo, inviteFocusUri, focusOnMount, loadInviteInfo, handleGenerateInvite }
}
