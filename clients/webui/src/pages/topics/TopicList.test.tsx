import { describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { Topic } from '../../types'

// vibe-topics #91 step 4 slice C (webui#116 R1 n3): the topic list shows
// an "archived" badge on archived topics so members see the read-only
// state before trying to post; live topics get no badge.

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return { ...real, currentDID: () => 'did:plc:me' }
})

const { TopicList } = await import('./TopicList')

const base = {
  cid: 'c',
  description: '',
  creator: 'did:plc:me',
  createdAt: '1',
  subscriberCount: 1,
} as const

const archived = { ...base, uri: 'at://did:plc:me/eu.topicsapp.topic/a', name: 'alpha', archived: true, archivedAt: '1766430000000000' } as unknown as Topic
const live = { ...base, uri: 'at://did:plc:me/eu.topicsapp.topic/b', name: 'beta', archived: false, archivedAt: '0' } as unknown as Topic

function list(results: Topic[]) {
  return (
    <TopicList
      results={results}
      searching={false}
      searchError={false}
      uuidSuggestion={null}
      onUuidHint={() => {}}
      ranks={{}}
      subscriptions={[]}
      inviteInfo={{}}
      focusOnMount={() => {}}
      inviteFocusUri={{ current: null }}
      parentByUri={new Map()}
      onDrillDown={() => {}}
      onOpenSettings={() => {}}
      onSubscribe={() => {}}
      onUnsubscribe={() => {}}
      onAdminRequests={() => {}}
      onInviteLoad={() => {}}
      onGenerateInvite={() => {}}
      onInvitePerson={() => {}}
      invitePersonBusy={{}}
      swapRanks={() => {}}
    />
  )
}

describe('TopicList archived badge', () => {
  it('shows the badge on an archived topic only', () => {
    cleanup()
    render(list([archived, live]))
    // Exactly one badge — the archived topic's; the live topic has none.
    expect(screen.getAllByText('archived')).toHaveLength(1)
    expect(screen.getByText('alpha')).toBeTruthy()
    expect(screen.getByText('beta')).toBeTruthy()
  })
})
