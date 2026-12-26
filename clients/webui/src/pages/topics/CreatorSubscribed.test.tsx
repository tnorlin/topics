import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'

// vibe-topics #174: creating a topic subscribes its creator, a creator
// who isn't subscribed is told so, and appointed moderators can delete.
const ME = 'did:plc:me'
const generic = { uri: 'at://topics.system/eu.topicsapp.topic/generic', name: 'generic', isSystem: true, creator: 'did:plc:system' }
const created = { uri: `at://${ME}/eu.topicsapp.topic/new`, name: 'brand-new', creator: ME, parentUri: generic.uri, subscriberCount: 0 }
let listed: Record<string, unknown>[] = []
let createAnswer: Record<string, unknown> = {}
const setMessage = vi.fn()
const calls: { path: string; method: string; body?: unknown }[] = []
let indexedSubs: string[] = []
let checkAnswer: Record<string, unknown> = { subscribed: false, subscriptionUri: '' }

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      calls.push({ path, method: opts.method ?? 'GET', body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path.startsWith('/api/v1/subscriptions/check')) return checkAnswer
      if (path === '/api/v1/subscriptions' && opts.method === 'DELETE') return {}
      if (path === '/api/v1/topics' && opts.method === 'POST') {
        listed = [created]
        return createAnswer
      }
      // The index hasn't seen the creator's subscription yet.
      if (path.startsWith('/api/v1/subscriptions')) return { subscriptions: indexedSubs.map((topicUri) => ({ topicUri })) }
      if (path.startsWith('/api/v1/topics?limit=25&q=')) return { topics: listed }
      if (path.startsWith('/api/v1/topics?limit=')) return { topics: [generic] }
      if (path.startsWith('/api/v1/topics')) return { topics: [] }
      return {}
    }),
  }
})

const { TopicsPage } = await import('../TopicsPage')
const { MessagesPanel } = await import('./MessagesPanel')
const { useSubscriptions } = await import('./useSubscriptions')

beforeEach(() => {
  listed = []
  calls.length = 0
  indexedSubs = []
  checkAnswer = { subscribed: false, subscriptionUri: '' }
  setMessage.mockClear()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

async function createTopic() {
  render(<TopicsPage setMessage={setMessage} onSubscriptionsChanged={() => {}} onOpenProfile={() => {}} />)
  await screen.findByRole('option', { name: 'generic' })
  fireEvent.change(screen.getByPlaceholderText('topic name'), { target: { value: 'brand-new' } })
  fireEvent.click(screen.getByRole('button', { name: 'create' }))
  await screen.findByRole('link', { name: 'topic settings for brand-new' })
}

describe('creating a topic', () => {
  it('shows the new topic as subscribed before the index catches up', async () => {
    createAnswer = { topic: { uri: created.uri }, subscriptionUri: `at://${ME}/eu.topicsapp.subscription/sub-x` }
    await createTopic()
    // #87 slice 3 (webui#113 R1 G1): the creator cannot unsubscribe, so
    // the row offers the handover control instead of an unsubscribe button.
    await waitFor(() => expect(screen.getByRole('button', { name: 'hand over ownership to unsubscribe' })).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'unsubscribe' })).toBeNull()
    expect(screen.queryByText(/you created this topic but aren't subscribed/)).toBeNull()
    expect(setMessage).toHaveBeenCalledWith('topic created, and you are subscribed to it')
  })

  // #87 slice 3 (webui#113 R1 G1): the creator-unsubscribe path this test
  // encoded is deliberately removed — the button routes to the handover
  // control in topic settings and no subscription DELETE is made. (The
  // returned-URI unsubscribe path in useSubscriptions stays alive for
  // ordinary members who subscribed via handleSubscribe.)
  it('routes the creator to handover instead of unsubscribing', async () => {
    const subUri = `at://${ME}/eu.topicsapp.subscription/sub-x`
    createAnswer = { topic: { uri: created.uri }, subscriptionUri: subUri }
    await createTopic()
    fireEvent.click(await screen.findByRole('button', { name: 'hand over ownership to unsubscribe' }))
    await screen.findByRole('dialog', { name: 'settings for brand-new' })
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    expect(calls.some((c) => c.path.startsWith('/api/v1/subscriptions/check'))).toBe(false)
  })

  it('says so when the subscription write failed, and offers subscribe', async () => {
    createAnswer = { topic: { uri: created.uri }, subscriptionUri: '' }
    await createTopic()
    expect(screen.getByRole('button', { name: 'subscribe' })).toBeTruthy()
    expect(screen.getByText(/you created this topic but aren't subscribed/)).toBeTruthy()
    expect(setMessage).toHaveBeenCalledWith('topic created; subscribe to it to see its posts in your stream')
  })
})

describe('delete in the topic panel', () => {
  const topic = { uri: 'at://did:plc:owner/eu.topicsapp.topic/t', name: 'club', creator: 'did:plc:owner' }
  const post = {
    uri: 'at://did:plc:x/eu.topicsapp.post/1', cid: 'c', topicUri: topic.uri, topicName: 'club', authorDid: 'did:plc:x',
    authorName: 'Xena', subject: '', content: 'a post', hashtags: [], createdAt: '1',
  }
  function panel(moderators: string[]) {
    render(
      <MessagesPanel
        openTopic={topic as never}
        onClose={() => {}}
        messagesHeading={{ current: null }}
        postSubject=""
        setPostSubject={() => {}}
        postUrl=""
        setPostUrl={() => {}}
        postContent=""
        setPostContent={() => {}}
        postMedia={[]}
        setPostMedia={() => {}}
        hashtags={[]}
        onPost={() => {}}
        messages={[post]}
        setMessages={() => {}}
        authorAvatars={{}}
        onOpenProfile={() => {}}
        deleteBusy={false}
        moderators={moderators}
        onDeleteMessage={() => {}}
        onReload={() => {}}
        nextCursor={null}
        moreBusy={false}
        onShowMore={() => {}}
        setMessage={() => {}}
      />,
    )
  }
  it('is offered to an appointed moderator on someone else\'s post', () => {
    panel([ME])
    expect(screen.getByRole('button', { name: 'delete' })).toBeTruthy()
  })
  it('is not offered to a member who is neither author, creator nor moderator', () => {
    panel(['did:plc:someone-else'])
    expect(screen.queryByRole('button', { name: 'delete' })).toBeNull()
  })
})

describe('unsubscribe without a known record', () => {
  it('tells the user instead of doing nothing', async () => {
    listed = [{ ...created, creator: 'did:plc:owner' }]
    indexedSubs = [created.uri]
    render(<TopicsPage setMessage={setMessage} onSubscriptionsChanged={() => {}} onOpenProfile={() => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: 'unsubscribe' }))
    await waitFor(() => expect(setMessage).toHaveBeenCalledWith("you aren't subscribed to brand-new"))
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    await screen.findByRole('button', { name: 'subscribe' })
  })
})

// #64 R2 W31: a known entry only bridges the index lag. Once the index
// lists the subscription, an unsubscribe made elsewhere shows here.
describe('known subscriptions', () => {
  it('hand over to the index once it lists them', async () => {
    const { result } = renderHook(() => useSubscriptions(setMessage, () => {}, '', null, async () => {}))
    await waitFor(() => expect(calls.some((c) => c.path.startsWith('/api/v1/subscriptions?did='))).toBe(true))
    act(() => result.current.markSubscribed(created.uri, `at://${ME}/eu.topicsapp.subscription/sub-x`))
    // Index lag: the refresh keeps the known entry.
    await act(() => result.current.refreshSubscribed())
    expect(result.current.subscriptions).toContain(created.uri)
    // The index catches up, then the user unsubscribes in another tab.
    indexedSubs = [created.uri]
    await act(() => result.current.refreshSubscribed())
    indexedSubs = []
    await act(() => result.current.refreshSubscribed())
    expect(result.current.subscriptions).not.toContain(created.uri)
  })
})
