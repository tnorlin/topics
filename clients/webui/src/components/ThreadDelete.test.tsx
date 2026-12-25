import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

// vibe-topics #176: replies in a thread can be deleted by their author,
// and in the topic panel by the topic's creator or an appointed
// moderator (canModerate). A deleted reply stays [deleted] when the
// thread's poll refetches it before the index has the tombstone.
const msg = {
  uri: 'at://did:plc:owner/eu.topicsapp.post/parent', cid: 'cp', topicUri: 'at://did:plc:owner/eu.topicsapp.topic/t',
  topicName: 't', authorDid: 'did:plc:owner', authorName: 'Owner', subject: '', content: 'parent post',
  hashtags: [], replyCount: 2, createdAt: '1',
}
const theirs = { uri: 'at://did:plc:x/eu.topicsapp.post/r0', cid: 'c0', topicUri: msg.topicUri, topicName: 't', authorDid: 'did:plc:x', authorName: 'Xena', subject: '', content: 'their reply', hashtags: [], createdAt: '2' }
const mine = { uri: 'at://did:plc:me/eu.topicsapp.post/r1', cid: 'c1', topicUri: msg.topicUri, topicName: 't', authorDid: 'did:plc:me', authorName: 'Me', subject: '', content: 'my reply', hashtags: [], createdAt: '3' }
let replies: unknown[] = []
const deletes: string[] = []
const errors: string[] = []

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => 'did:plc:me',
    deleteMessage: vi.fn(async (uri: string) => {
      deletes.push(uri)
      return {}
    }),
    api: vi.fn(async (path: string) => {
      // The index hasn't seen the delete: replies come back undeleted.
      if (path.startsWith('/api/v1/messages?')) return { messages: replies, cursor: '' }
      return {}
    }),
  }
})

const { ThreadBlock } = await import('./ThreadBlock')

beforeEach(() => {
  vi.useFakeTimers()
  replies = [theirs, mine]
  deletes.length = 0
  errors.length = 0
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function renderThread(canModerate: boolean) {
  render(
    <ThreadBlock
      msg={msg as never}
      avatars={{}}
      onReplied={() => {}}
      onError={(m) => errors.push(m)}
      onOpenProfile={() => {}}
      initiallyExpanded
      canModerate={canModerate}
    />,
  )
  await flush()
  expect(screen.getByText('their reply')).toBeTruthy()
}

describe('deleting a reply', () => {
  it('is offered to the reply author only, outside the topic panel', async () => {
    await renderThread(false)
    expect(screen.getByRole('button', { name: 'delete reply by Me' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'delete reply by Xena' })).toBeNull()
  })

  it('is offered on every reply to the topic creator or a moderator', async () => {
    await renderThread(true)
    expect(screen.getByRole('button', { name: 'delete reply by Me' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'delete reply by Xena' })).toBeTruthy()
  })

  it('deletes, shows [deleted], and keeps it through a poll before the index catches up', async () => {
    await renderThread(true)
    fireEvent.click(screen.getByRole('button', { name: 'delete reply by Xena' }))
    await flush()
    expect(deletes).toEqual([theirs.uri])
    expect(screen.queryByText('their reply')).toBeNull()
    expect(screen.getByText('[deleted]')).toBeTruthy()
    // The 12 s thread poll refetches the reply undeleted.
    await flush(12_000)
    expect(screen.queryByText('their reply')).toBeNull()
    expect(screen.queryByRole('button', { name: 'delete reply by Xena' })).toBeNull()
    expect(screen.getByText('my reply')).toBeTruthy()
    expect(errors).toEqual([])
  })
})

// vibe-topics #220 + webui#100 R1 M1: in news or its subtopics (inNews) the
// author's self-delete is hidden, but a moderator's delete stays — that is
// the moderation/tombstone path.
describe('delete in news (#220)', () => {
  const renderNews = (canModerate: boolean) =>
    render(
      <ThreadBlock
        msg={{ ...msg, inNews: true } as never}
        avatars={{}}
        onReplied={() => {}}
        onError={() => {}}
        onOpenProfile={() => {}}
        initiallyExpanded
        canModerate={canModerate}
      />,
    )

  it('hides the author\'s self-delete in news', async () => {
    await renderNews(false)
    await flush()
    expect(screen.getByText('my reply')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /delete/ })).toBeNull()
  })

  it('still offers delete to a moderator in news', async () => {
    await renderNews(true)
    await flush()
    expect(screen.getByRole('button', { name: 'delete reply by Me' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'delete reply by Xena' })).toBeTruthy()
  })
})

// #68 R1 W36: a moderator sees a blocked author's reply collapsed; its
// delete button must not announce the name the collapse hides.
describe('the delete label', () => {
  it("doesn't name a blocked author, or a missing one", async () => {
    replies = [{ ...theirs, authorName: 'Mallory', authorBlocked: true }, { ...mine, uri: mine.uri + 'x', authorName: '' }]
    render(
      <ThreadBlock msg={msg as never} avatars={{}} onReplied={() => {}} onError={() => {}} onOpenProfile={() => {}} initiallyExpanded canModerate />,
    )
    await flush()
    expect(screen.getByText('post by someone you blocked')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'delete this reply' })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /Mallory/ })).toBeNull()
  })
})
