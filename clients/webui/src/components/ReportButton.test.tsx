import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { TopicMessage } from '../types'

// ReportButton call-site gates (webui#122 R1 F3): the button must be
// absent on the caller's own post and on a tombstone at a REAL call
// site, not only in the canReport unit tests. ReplyItem (ThreadBlock's
// reply row) is the lightest real site that renders ReportButton.
const ME = 'did:plc:me'

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => ME,
    getToken: () => 'tok',
    api: vi.fn(async (path: string) => {
      if (path.startsWith('/api/v1/messages')) return { messages: [] }
      return {}
    }),
  }
})

const { ReplyItem } = await import('./ThreadBlock')

function msg(over: Partial<TopicMessage>): TopicMessage {
  return {
    uri: 'at://did:plc:author/eu.topicsapp.post/p1',
    cid: 'c',
    topicUri: 'at://did:plc:creator/eu.topicsapp.topic/t',
    topicName: 'club',
    authorDid: 'did:plc:author',
    authorName: 'Alice',
    subject: '',
    content: 'hello',
    hashtags: [],
    createdAt: '1798657098280005',
    ...over,
  }
}

function renderReply(r: TopicMessage, deleted = false) {
  return render(
    <ul>
      <ReplyItem
        r={r}
        avatars={{}}
        deleted={deleted}
        highlight={false}
        highlightRef={{ current: null }}
        canDelete={false}
        deleting={false}
        inNews={false}
        canModerate={false}
        onOpenProfile={() => {}}
        onError={() => {}}
        onDelete={() => {}}
        onVote={() => {}}
        onReaction={() => {}}
        onChildCount={() => {}}
        onHidden={() => {}}
      />
    </ul>,
  )
}

beforeEach(() => cleanup())

describe('ReportButton call-site gates (ReplyItem)', () => {
  it('shows the report button on someone else\'s live reply', () => {
    renderReply(msg({}))
    expect(screen.getByRole('button', { name: 'report this post or its author' })).toBeTruthy()
  })

  it('hides it on the caller\'s own reply', () => {
    renderReply(msg({ authorDid: ME }))
    expect(screen.queryByRole('button', { name: 'report this post or its author' })).toBeNull()
  })

  it('hides it on a tombstone', () => {
    renderReply(msg({}), true)
    expect(screen.queryByRole('button', { name: 'report this post or its author' })).toBeNull()
  })
})
