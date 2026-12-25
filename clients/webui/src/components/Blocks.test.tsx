import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// Blocks (vibe-topics #161): what each block action sends, that nothing is
// sent when the confirm is declined, the blocklist page with unblock, and
// the collapsed post a moderator sees for someone they blocked. The API is
// mocked per path; the components run as is.

type Call = { path: string; method: string; body?: unknown }
const calls: Call[] = []
let answers: Record<string, unknown>
const setMessage = vi.fn()

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => 'did:plc:me',
    getToken: () => 'tok',
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      for (const [prefix, answer] of Object.entries(answers).sort((x, y) => y[0].length - x[0].length)) {
        if (path.startsWith(prefix)) return answer
      }
      return {}
    }),
  }
})

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ setMessage }),
}))

const { RouterProvider } = await import('../lib/router')
const { BlockButton } = await import('./Connections')
const { NotificationsMenu } = await import('./NotificationsMenu')
const { MessageBody } = await import('./MessageBody')
const { BlocksPage } = await import('../pages/BlocksPage')
const { MessagesPanel } = await import('../pages/topics/MessagesPanel')
const { ThreadBlock } = await import('./ThreadBlock')
const { ProfileCardOverlay } = await import('./ProfileCardOverlay')
const { OPEN_PROFILE_EVENT } = await import('./common')
const { api } = await import('../api')
const { RequestsPage } = await import('../pages/RequestsPage')
const { BLOCKS_CHANGED } = await import('../lib/blocks')
const { CONNECTIONS_CHANGED } = await import('../lib/connections')

function writes(): Call[] {
  return calls.filter((c) => c.method !== 'GET')
}

let confirmSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  calls.length = 0
  answers = {}
  setMessage.mockReset()
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => {
  cleanup()
  confirmSpy.mockRestore()
})

describe('BlockButton', () => {
  it('asks first, then blocks and announces the change', async () => {
    const blocked = vi.fn()
    const onBlocks = vi.fn()
    const onConnections = vi.fn()
    window.addEventListener(BLOCKS_CHANGED, onBlocks)
    window.addEventListener(CONNECTIONS_CHANGED, onConnections)
    render(<BlockButton did="did:plc:x" name="Xena" onBlocked={blocked} onError={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'block Xena' }))
    await waitFor(() => expect(blocked).toHaveBeenCalledOnce())
    window.removeEventListener(BLOCKS_CHANGED, onBlocks)
    window.removeEventListener(CONNECTIONS_CHANGED, onConnections)
    expect(confirmSpy).toHaveBeenCalledOnce()
    expect(String(confirmSpy.mock.calls[0][0])).toContain('Xena')
    expect(writes()).toEqual([{ path: '/api/v1/blocks', method: 'POST', body: { did: 'did:plc:x' } }])
    expect(onBlocks).toHaveBeenCalledOnce()
    expect(onConnections).toHaveBeenCalledOnce()
  })

  it('sends nothing when the confirm is declined', async () => {
    confirmSpy.mockReturnValue(false)
    const blocked = vi.fn()
    render(<BlockButton did="did:plc:x" name="Xena" onBlocked={blocked} onError={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'block Xena' }))
    await Promise.resolve()
    expect(writes()).toEqual([])
    expect(blocked).not.toHaveBeenCalled()
  })
})

describe('BlocksPage', () => {
  it('lists the blocklist with avatars and unblocks a row', async () => {
    answers['/api/v1/blocks?'] = {
      blocks: [
        { did: 'did:plc:b1', name: 'Bo', blockedAt: '2' },
        { did: 'did:plc:b2', blockedAt: '1' },
      ],
      avatars: { 'did:plc:b1': 'data:image/png;base64,AA' },
    }
    render(<RouterProvider><BlocksPage /></RouterProvider>)
    expect(await screen.findByText('Bo')).toBeTruthy()
    // An unindexed account shows its DID.
    expect(screen.getByText('did:plc:b2')).toBeTruthy()
    expect(calls[0].path).toBe('/api/v1/blocks?limit=25')
    fireEvent.click(screen.getByRole('button', { name: 'unblock Bo' }))
    await waitFor(() => expect(screen.queryByText('Bo')).toBeNull())
    expect(writes()).toEqual([{ path: '/api/v1/blocks', method: 'DELETE', body: { did: 'did:plc:b1' } }])
    expect(setMessage).toHaveBeenCalledWith('unblocked Bo')
  })

  it('a failed load offers a retry instead of claiming the list is empty (R1 W24)', async () => {
    vi.mocked(api).mockRejectedValueOnce(new Error('down'))
    answers['/api/v1/blocks?'] = { blocks: [{ did: 'did:plc:b1', name: 'Bo' }] }
    render(<RouterProvider><BlocksPage /></RouterProvider>)
    fireEvent.click(await screen.findByRole('button', { name: 'retry' }))
    expect(screen.queryByText("you haven't blocked anyone")).toBeNull()
    expect(await screen.findByText('Bo')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'retry' })).toBeNull()
    expect(setMessage).toHaveBeenCalledWith('could not load blocked users')
  })

  it('says so when nobody is blocked, and pages with the cursor', async () => {
    answers['/api/v1/blocks?'] = { blocks: [], cursor: '' }
    render(<RouterProvider><BlocksPage /></RouterProvider>)
    expect(await screen.findByText("you haven't blocked anyone")).toBeTruthy()
    cleanup()
    calls.length = 0
    answers['/api/v1/blocks?limit=25'] = { blocks: [{ did: 'did:plc:p1', name: 'One' }], cursor: 'c1' }
    answers['/api/v1/blocks?limit=25&cursor=c1'] = { blocks: [{ did: 'did:plc:p2', name: 'Two' }], cursor: '' }
    render(<RouterProvider><BlocksPage /></RouterProvider>)
    fireEvent.click(await screen.findByRole('button', { name: 'show more' }))
    expect(await screen.findByText('Two')).toBeTruthy()
    expect(screen.getByText('One')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'show more' })).toBeNull()
  })
})

describe('block from a request', () => {
  it('the requests page blocks after confirming and drops the row', async () => {
    answers['/api/v1/connections/incoming'] = { requests: [{ did: 'did:plc:r1', name: 'Rex', roles: ['ROLE_USER'], requestedAt: '1' }] }
    render(<RouterProvider><RequestsPage /></RouterProvider>)
    fireEvent.click(await screen.findByRole('button', { name: 'block Rex' }))
    await waitFor(() => expect(screen.queryByText('Rex')).toBeNull())
    expect(writes()).toEqual([{ path: '/api/v1/blocks', method: 'POST', body: { did: 'did:plc:r1' } }])
  })

  it('the notification offers block next to connect back and ignore', async () => {
    answers['/api/v1/notifications?'] = {
      notifications: [
        { uri: 'connection_request:at://r', kind: 'connection_request', actorDid: 'did:plc:r1', actorName: 'Rex', subjectUri: 'did:plc:r1', eventUri: 'at://r', createdAt: '1', seen: false },
      ],
      unreadCount: '1',
    }
    answers['/api/v1/connections/state'] = { did: 'did:plc:r1', incomingRoles: ['ROLE_USER'] }
    render(<NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={() => {}} onOpenPost={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'notifications' }))
    confirmSpy.mockReturnValueOnce(false)
    fireEvent.click(await screen.findByRole('button', { name: 'block Rex' }))
    expect(writes().filter((c) => c.path === '/api/v1/blocks')).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'block Rex' }))
    expect(await screen.findByText('blocked')).toBeTruthy()
    await waitFor(() => expect(writes().filter((c) => c.path === '/api/v1/blocks')).toHaveLength(1))
    expect(writes().find((c) => c.path === '/api/v1/blocks')?.body).toEqual({ did: 'did:plc:r1' })
  })
})

describe('MessageBody for a blocked author', () => {
  const msg = {
    uri: 'at://did:plc:x/eu.topicsapp.post/1', cid: 'c', topicUri: 't', topicName: 'mine', authorDid: 'did:plc:x',
    authorName: 'Xena', subject: 'hello', content: 'secret words', hashtags: [], createdAt: '1',
  }
  it('collapses the post until asked', () => {
    render(<MessageBody msg={{ ...msg, authorBlocked: true }} onOpenProfile={() => {}} onNotFound={() => {}} />)
    expect(screen.queryByText('secret words')).toBeNull()
    expect(screen.getByText('post by someone you blocked')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'show' }))
    expect(screen.getByText('secret words')).toBeTruthy()
  })
  it('shows other posts as before', () => {
    render(<MessageBody msg={msg} onOpenProfile={() => {}} onNotFound={() => {}} />)
    expect(screen.getByText('secret words')).toBeTruthy()
    expect(screen.queryByText('post by someone you blocked')).toBeNull()
  })
})

// R1 W23: the topic page and reply threads render posts themselves, so
// they collapse a blocked author's post too, keeping delete outside.
describe('collapsed posts outside MessageBody', () => {
  const topic = { uri: 'at://did:plc:me/eu.topicsapp.topic/t', name: 'mine', creator: 'did:plc:me' }
  const post = {
    uri: 'at://did:plc:x/eu.topicsapp.post/1', cid: 'c', topicUri: topic.uri, topicName: 'mine', authorDid: 'did:plc:x',
    authorName: 'Xena', subject: '', content: 'secret words', hashtags: [], createdAt: '1', authorBlocked: true,
  }
  it('the topic page collapses the post and keeps delete', () => {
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
        moderators={[]}
        onDeleteMessage={() => {}}
        onReload={() => {}}
        nextCursor={null}
        moreBusy={false}
        onShowMore={() => {}}
        setMessage={() => {}}
      />,
    )
    expect(screen.queryByText('secret words')).toBeNull()
    expect(screen.getByText('post by someone you blocked')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'delete' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'show' }))
    expect(screen.getByText('secret words')).toBeTruthy()
  })
  it('a thread collapses a reply by a blocked author', async () => {
    answers['/api/v1/messages?'] = {
      messages: [
        { ...post, uri: 'at://did:plc:x/eu.topicsapp.post/r1', content: 'blocked reply', replyTo: 'at://did:plc:c/eu.topicsapp.post/p' },
        { ...post, uri: 'at://did:plc:c/eu.topicsapp.post/r2', authorDid: 'did:plc:c', authorName: 'Cleo', content: 'open reply', authorBlocked: false },
      ],
    }
    const parent = { ...post, uri: 'at://did:plc:c/eu.topicsapp.post/p', authorDid: 'did:plc:c', authorBlocked: false, replyCount: 2 }
    render(<ThreadBlock msg={parent} avatars={{}} onReplied={() => {}} onError={() => {}} onOpenProfile={() => {}} initiallyExpanded />)
    expect(await screen.findByText('open reply')).toBeTruthy()
    expect(screen.queryByText('blocked reply')).toBeNull()
    expect(screen.getByText('post by someone you blocked')).toBeTruthy()
  })
})

// R1 W25: the profile popup handles a bare profile (unknown, or hidden by
// a block): the DID as heading and no lone "@".
describe('ProfileCardOverlay with a bare profile', () => {
  it('falls back to the DID', async () => {
    answers['/api/v1/profiles/'] = { profile: { did: 'did:plc:bare', handle: '', displayName: '', roles: [] } }
    render(<ProfileCardOverlay />)
    window.dispatchEvent(new CustomEvent(OPEN_PROFILE_EVENT, { detail: { did: 'did:plc:bare' } }))
    expect(await screen.findByRole('heading', { name: 'did:plc:bare' })).toBeTruthy()
    expect(screen.queryByText('@')).toBeNull()
  })
})
