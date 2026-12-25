import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

// vibe-topics #179 + #66 R1 W32: a reload of the SAME topic (reaction toggle,
// new post) must keep the current messages while the settle poll is in
// flight, then merge the fresh page by URI — never shrink the list back to
// page 1 — and a reaction on a post below page 1 is patched in place via
// the item endpoint. Only switching topics clears the panel up front.
const topicA = { uri: 'at://did:plc:owner/eu.topicsapp.topic/a', cid: 'ca', name: 'a', description: '', creator: 'did:plc:owner', createdAt: '1', subscriberCount: 0 }
const topicB = { uri: 'at://did:plc:owner/eu.topicsapp.topic/b', cid: 'cb', name: 'b', description: '', creator: 'did:plc:owner', createdAt: '1', subscriberCount: 0 }
const postA = { uri: 'at://did:plc:x/eu.topicsapp.post/1', cid: 'c1', topicUri: topicA.uri, topicName: 'a', authorDid: 'did:plc:x', authorName: 'Xena', subject: '', content: 'a post', hashtags: [], myReaction: '', createdAt: '1' }
const postB = { uri: 'at://did:plc:x/eu.topicsapp.post/2', cid: 'c2', topicUri: topicB.uri, topicName: 'b', authorDid: 'did:plc:x', authorName: 'Xena', subject: '', content: 'b post', hashtags: [], myReaction: '', createdAt: '2' }
const paged = { uri: 'at://did:plc:y/eu.topicsapp.post/3', cid: 'c3', topicUri: topicA.uri, topicName: 'a', authorDid: 'did:plc:y', authorName: 'Yuri', subject: '', content: 'paged post', hashtags: [], myReaction: '', createdAt: '0' }
const postNew = { uri: 'at://did:plc:z/eu.topicsapp.post/4', cid: 'c4', topicUri: topicA.uri, topicName: 'a', authorDid: 'did:plc:z', authorName: 'Zed', subject: '', content: 'fresh post', hashtags: [], myReaction: '', createdAt: '3' }

type Page = { messages: unknown[]; authorAvatars?: Record<string, string>; cursor?: string }
// Cursor-aware mock like the server: no-cursor fetches consume a per-topic
// queue of first pages, cursor fetches resolve from a map, item fetches
// consume a per-URI queue.
let firstPages: Record<string, Page[]> = {}
let cursorPages: Record<string, Page> = {}
let itemPages: Record<string, unknown[]> = {}
let failFirst: Record<string, number> = {}
const setMessage = vi.fn()

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return {
    ...real,
    api: vi.fn(async (path: string) => {
      if (path.startsWith('/api/v1/moderators')) return { moderators: [] }
      if (path.startsWith('/api/v1/messages/item')) {
        const uri = new URLSearchParams(path.split('?')[1]).get('uri') || ''
        const q = itemPages[uri] || []
        return { message: q.length > 1 ? q.shift() : q[0] }
      }
      if (path.startsWith('/api/v1/messages')) {
        const params = new URLSearchParams(path.split('?')[1])
        const topicUri = params.get('topicUri') || ''
        const cursor = params.get('cursor')
        if (!cursor && failFirst[topicUri] > 0) {
          failFirst[topicUri]--
          throw new real.APIError(503, 'boom')
        }
        if (cursor) return cursorPages[cursor] ?? { messages: [], cursor: '' }
        const q = firstPages[topicUri] || []
        return q.length > 1 ? q.shift() : q[0]
      }
      return {}
    }),
  }
})

const { useMessagesPanel } = await import('./useMessagesPanel')

beforeEach(() => {
  firstPages = { [topicA.uri]: [{ messages: [postA] }], [topicB.uri]: [{ messages: [postB] }] }
  cursorPages = {}
  itemPages = {}
  failFirst = {}
  setMessage.mockClear()
})
afterEach(cleanup)

describe('openTopicMessages', () => {
  it('keeps the current messages while a reaction settle poll is in flight (same topic)', async () => {
    const { result } = renderHook(() => useMessagesPanel(setMessage))
    await act(async () => {
      await result.current.openTopicMessages(topicA as never)
    })
    expect(result.current.messages).toHaveLength(1)

    // The index lags one firehose hop: the first re-fetch still shows the
    // stale chip, the poll then re-fetches until it settles.
    firstPages[topicA.uri] = [{ messages: [postA] }, { messages: [{ ...postA, myReaction: '👍' }] }]
    let reload!: Promise<void>
    act(() => {
      reload = result.current.openTopicMessages(topicA as never, { uri: postA.uri, emoji: '👍' })
    })
    // The regression (#179): the panel was blanked here during the poll.
    expect(result.current.messages).toHaveLength(1)
    await act(async () => {
      await reload
    })
    expect(result.current.messages).toHaveLength(1)
    expect(result.current.messages[0]?.myReaction).toBe('👍')
  })

  it('clears the panel when switching to a different topic', async () => {
    const { result } = renderHook(() => useMessagesPanel(setMessage))
    await act(async () => {
      await result.current.openTopicMessages(topicA as never)
    })
    expect(result.current.messages).toHaveLength(1)
    let reload!: Promise<void>
    act(() => {
      reload = result.current.openTopicMessages(topicB as never)
    })
    expect(result.current.messages).toEqual([])
    await act(async () => {
      await reload
    })
    expect(result.current.messages[0]?.uri).toBe(postB.uri)
  })

  // #66 R1 W32: reacting on a post loaded via "show more" (below page 1)
  // must not shrink the list to page 1 nor lose the cursor; the toggled
  // post is polled via the item endpoint and patched in place.
  it('patches a reaction on a paged-in post in place and keeps the cursor', async () => {
    firstPages[topicA.uri] = [{ messages: [postA], cursor: 'c1' }]
    cursorPages = { c1: { messages: [paged], cursor: 'c2' } }
    const { result } = renderHook(() => useMessagesPanel(setMessage))
    await act(async () => {
      await result.current.openTopicMessages(topicA as never)
    })
    await act(async () => {
      await result.current.showMoreMessages()
    })
    expect(result.current.messages.map((m) => m.uri)).toEqual([postA.uri, paged.uri])
    expect(result.current.nextCursor).toBe('c2')

    itemPages[paged.uri] = [{ ...paged, myReaction: '' }, { ...paged, myReaction: '👍' }]
    firstPages[topicA.uri] = [{ messages: [postA], cursor: 'c1' }]
    let reload!: Promise<void>
    act(() => {
      reload = result.current.openTopicMessages(topicA as never, { uri: paged.uri, emoji: '👍' })
    })
    expect(result.current.messages).toHaveLength(2)
    await act(async () => {
      await reload
    })
    expect(result.current.messages.map((m) => m.uri)).toEqual([postA.uri, paged.uri])
    expect(result.current.messages[1]?.myReaction).toBe('👍')
    expect(result.current.nextCursor).toBe('c2')
  })

  it('prepends a new post on a same-topic reload and keeps the cursor', async () => {
    firstPages[topicA.uri] = [{ messages: [postA], cursor: 'c1' }]
    const { result } = renderHook(() => useMessagesPanel(setMessage))
    await act(async () => {
      await result.current.openTopicMessages(topicA as never)
    })
    expect(result.current.nextCursor).toBe('c1')
    firstPages[topicA.uri] = [{ messages: [postNew, postA], cursor: 'c1' }]
    await act(async () => {
      await result.current.openTopicMessages(topicA as never)
    })
    expect(result.current.messages.map((m) => m.uri)).toEqual([postNew.uri, postA.uri])
    expect(result.current.nextCursor).toBe('c1')
  })

  // #66 R2 W35: a retry on the same topic after a FAILED first load (or a
  // dropped double-click response) must take the replace path — messages
  // AND cursor — not merge into an empty list and lose "show more".
  it('sets the cursor on a same-topic retry after a failed first load', async () => {
    firstPages[topicA.uri] = [{ messages: [postA], cursor: 'c1' }]
    failFirst[topicA.uri] = 1
    const { result } = renderHook(() => useMessagesPanel(setMessage))
    await act(async () => {
      await result.current.openTopicMessages(topicA as never)
    })
    expect(result.current.messages).toEqual([])
    expect(result.current.nextCursor).toBeNull()
    await act(async () => {
      await result.current.openTopicMessages(topicA as never)
    })
    expect(result.current.messages.map((m) => m.uri)).toEqual([postA.uri])
    expect(result.current.nextCursor).toBe('c1')
  })
})
