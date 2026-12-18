import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// The connection UI (vibe-topics #154): the profile button's four states
// and what each action sends, the mutual row, the sidebar's list, find-a-user
// box (#213) and requests badge, and answering a request from its
// notification. The API is mocked per path; the components run as is.

const OTHER = 'did:plc:other'
type Call = { path: string; method: string; body?: unknown }
const calls: Call[] = []
let state: Record<string, string[]>
let answers: Record<string, unknown>

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => 'did:plc:me',
    getToken: () => 'tok',
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path.startsWith('/api/v1/connections/state')) return { did: OTHER, ...state }
      // Longest prefix first, so a cursor page can answer apart from page 1.
      // An Error answer makes the call fail, like a 404 would.
      for (const [prefix, answer] of Object.entries(answers).sort((x, y) => y[0].length - x[0].length)) {
        if (path.startsWith(prefix)) {
          if (answer instanceof Error) throw answer
          return answer
        }
      }
      return {}
    }),
  }
})

const { RouterProvider } = await import('../lib/router')
const { APIError } = await import('../api')
const { ConnectButton, ConnectionsSidebar, MutualConnections } = await import('./Connections')
const { NotificationsMenu } = await import('./NotificationsMenu')
const { buttonState, CONNECTIONS_CHANGED } = await import('../lib/connections')

function writes(): Call[] {
  return calls.filter((c) => c.method !== 'GET')
}

beforeEach(() => {
  calls.length = 0
  state = {}
  answers = {}
})
afterEach(cleanup)

describe('buttonState', () => {
  const st = (o: Partial<Record<'outgoingRoles' | 'incomingRoles' | 'connectedRoles' | 'declinedRoles', string[]>>) => ({
    did: OTHER, outgoingRoles: [], incomingRoles: [], connectedRoles: [], declinedRoles: [], ...o,
  })
  it('reads the user circle only, connected first', () => {
    expect(buttonState(st({}))).toBe('connect')
    expect(buttonState(st({ outgoingRoles: ['ROLE_USER'] }))).toBe('requested')
    expect(buttonState(st({ incomingRoles: ['ROLE_USER'] }))).toBe('incoming')
    expect(buttonState(st({ outgoingRoles: ['ROLE_USER'], connectedRoles: ['ROLE_USER'] }))).toBe('connected')
    // Another circle doesn't light the user-circle button.
    expect(buttonState(st({ connectedRoles: ['ROLE_PROFESSIONAL'], outgoingRoles: ['ROLE_PROFESSIONAL'] }))).toBe('connect')
    // A declined request shows Connect: accepting later still connects.
    expect(buttonState(st({ declinedRoles: ['ROLE_USER'] }))).toBe('connect')
  })
})

describe('ConnectButton', () => {
  function renderButton(onError = vi.fn()) {
    render(<ConnectButton did={OTHER} name="Other" onError={onError} />)
    return onError
  }

  it('Connect sends a user-circle request and re-reads the state', async () => {
    renderButton()
    const changed = vi.fn()
    window.addEventListener(CONNECTIONS_CHANGED, changed)
    state = {}
    fireEvent.click(await screen.findByRole('button', { name: 'connect' }))
    state = { outgoingRoles: ['ROLE_USER'] }
    await screen.findByText('requested')
    window.removeEventListener(CONNECTIONS_CHANGED, changed)
    expect(writes()).toEqual([{ path: '/api/v1/connections', method: 'POST', body: { subjectDid: OTHER, roles: ['ROLE_USER'] } }])
    expect(changed).toHaveBeenCalledOnce()
  })

  it('Requested offers cancel, which deletes the request', async () => {
    state = { outgoingRoles: ['ROLE_USER'] }
    renderButton()
    fireEvent.click(await screen.findByRole('button', { name: 'cancel your request to Other' }))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0]).toEqual({ path: '/api/v1/connections', method: 'DELETE', body: { subjectDid: OTHER } })
  })

  it('cancel keeps the other circles by re-scoping', async () => {
    state = { outgoingRoles: ['ROLE_PROFESSIONAL', 'ROLE_USER'], connectedRoles: ['ROLE_PROFESSIONAL'] }
    renderButton()
    fireEvent.click(await screen.findByRole('button', { name: 'cancel your request to Other' }))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0]).toEqual({ path: '/api/v1/connections', method: 'POST', body: { subjectDid: OTHER, roles: ['ROLE_PROFESSIONAL'] } })
  })

  it('an incoming request offers accept, which adds the user circle to the others', async () => {
    state = { incomingRoles: ['ROLE_USER'], outgoingRoles: ['ROLE_RECRUITER'] }
    renderButton()
    expect(await screen.findByText('wants to connect')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'accept' }))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0]).toEqual({ path: '/api/v1/connections', method: 'POST', body: { subjectDid: OTHER, roles: ['ROLE_RECRUITER', 'ROLE_USER'] } })
  })

  it('ignore declines the user circle (the UI word, owner 2026-11-13)', async () => {
    state = { incomingRoles: ['ROLE_USER'] }
    renderButton()
    fireEvent.click(await screen.findByRole('button', { name: 'ignore' }))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0]).toEqual({ path: '/api/v1/connections/decline', method: 'POST', body: { requesterDid: OTHER, roles: ['ROLE_USER'] } })
  })

  it('Connected offers remove', async () => {
    state = { outgoingRoles: ['ROLE_USER'], connectedRoles: ['ROLE_USER'] }
    renderButton()
    expect(await screen.findByText('connected')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'remove Other from your connections' }))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0].method).toBe('DELETE')
  })

  it('reports a failed action and re-reads the state', async () => {
    const { api, APIError } = await import('../api')
    const onError = renderButton()
    const button = await screen.findByRole('button', { name: 'connect' })
    vi.mocked(api).mockImplementationOnce(async () => { throw new APIError(400, 'cannot connect to yourself') })
    fireEvent.click(button)
    await waitFor(() => expect(onError).toHaveBeenCalledWith('cannot connect to yourself'))
    expect(await screen.findByRole('button', { name: 'connect' })).toBeTruthy()
  })
})

describe('MutualConnections', () => {
  it('shows the count and the first avatars, linked to their profiles', async () => {
    answers['/api/v1/connections/mutual'] = {
      count: '4',
      connections: [{ did: 'did:plc:m1', name: 'Mia' }, { did: 'did:plc:m2', name: 'Max' }],
      avatars: { 'did:plc:m1': 'data:image/png;base64,AA' },
    }
    render(<RouterProvider><MutualConnections did={OTHER} /></RouterProvider>)
    expect(await screen.findByText('4 mutual connections')).toBeTruthy()
    expect(screen.getByTitle('Mia').getAttribute('href')).toBe('/u/did%3Aplc%3Am1')
    expect(calls[0].path).toBe(`/api/v1/connections/mutual?did=${encodeURIComponent(OTHER)}&limit=3`)
  })

  it('renders nothing for none', async () => {
    answers['/api/v1/connections/mutual'] = { count: 0, connections: [] }
    const { container } = render(<RouterProvider><MutualConnections did={OTHER} /></RouterProvider>)
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(container.textContent).toBe('')
  })
})

describe('ConnectionsSidebar', () => {
  it('lists user-circle connections and badges the requests', async () => {
    answers['/api/v1/contacts'] = {
      contacts: [
        { did: 'did:plc:c1', name: 'Cleo', roles: ['ROLE_USER'] },
        { did: 'did:plc:c2', name: 'Pro only', roles: ['ROLE_PROFESSIONAL'] },
      ],
    }
    answers['/api/v1/connections/incoming'] = {
      requests: [{ did: 'did:plc:r1', name: 'Rex', roles: ['ROLE_USER'] }],
      cursor: 'next',
    }
    render(<RouterProvider><ConnectionsSidebar /></RouterProvider>)
    expect(await screen.findByText('Cleo')).toBeTruthy()
    expect(screen.queryByText('Pro only')).toBeNull()
    const badge = await screen.findByRole('link', { name: '1+ connection requests' })
    expect(badge.getAttribute('href')).toBe('/connections/requests')
  })

  it('re-reads after a connection change', async () => {
    render(<RouterProvider><ConnectionsSidebar /></RouterProvider>)
    expect(await screen.findByText('no connections yet')).toBeTruthy()
    answers['/api/v1/contacts'] = { contacts: [{ did: 'did:plc:c1', name: 'Cleo', roles: ['ROLE_USER'] }] }
    window.dispatchEvent(new Event(CONNECTIONS_CHANGED))
    expect(await screen.findByText('Cleo')).toBeTruthy()
  })
})

describe('UserSearch (#213)', () => {
  async function search(handle: string) {
    render(<RouterProvider><ConnectionsSidebar /></RouterProvider>)
    const input = await screen.findByLabelText('find a user by handle')
    fireEvent.change(input, { target: { value: handle } })
    fireEvent.click(screen.getByRole('button', { name: 'find' }))
  }

  it('finds a user by handle (a leading @ is stripped) and offers connect', async () => {
    answers['/api/v1/profiles/handle/other.test'] = {
      profile: { did: OTHER, handle: 'other.test', displayName: 'Other' },
    }
    await search('@other.test')
    expect(await screen.findByText('Other')).toBeTruthy()
    expect(calls.some((c) => c.path === '/api/v1/profiles/handle/other.test' && c.method === 'GET')).toBe(true)
    // The result row carries the usual connect button, which sends the request.
    fireEvent.click(await screen.findByRole('button', { name: 'connect' }))
    await waitFor(() =>
      expect(writes()).toContainEqual({
        path: '/api/v1/connections',
        method: 'POST',
        body: { subjectDid: OTHER, roles: ['ROLE_USER'] },
      }),
    )
  })

  it('answers "no user" for an unknown (or blocked/deleted) handle', async () => {
    answers['/api/v1/profiles/handle/ghost.test'] = new APIError(404, 'no such profile')
    await search('ghost.test')
    expect(await screen.findByText('no user @ghost.test')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'connect' })).toBeNull()
  })

  // webui#95 R1 M1: a dot-less name (@alice, the way posts write handles)
  // is qualified through the server's handle-preview rule before lookup.
  it('qualifies a dot-less @name via handle-preview and finds alice.<domain>', async () => {
    answers['/api/auth/handle-preview?name=alice'] = { handle: 'alice.test' }
    answers['/api/v1/profiles/handle/alice.test'] = {
      profile: { did: OTHER, handle: 'alice.test', displayName: 'Alice' },
    }
    await search('@alice')
    expect(await screen.findByText('Alice')).toBeTruthy()
    expect(calls.some((c) => c.path === '/api/auth/handle-preview?name=alice')).toBe(true)
    expect(calls.some((c) => c.path === '/api/v1/profiles/handle/alice.test')).toBe(true)
  })

  it('still tries the raw input when the qualified lookup misses', async () => {
    answers['/api/auth/handle-preview?name=carol'] = { handle: 'carol.test' }
    answers['/api/v1/profiles/handle/carol.test'] = new APIError(404, 'no such profile')
    answers['/api/v1/profiles/handle/carol'] = {
      profile: { did: OTHER, handle: 'carol', displayName: 'Carol' },
    }
    await search('carol')
    expect(await screen.findByText('Carol')).toBeTruthy()
    expect(calls.some((c) => c.path === '/api/v1/profiles/handle/carol')).toBe(true)
  })

  // webui#95 R1 m1: only a 404 reads as "no user"; other errors surface.
  it('surfaces a server error instead of claiming "no user"', async () => {
    answers['/api/v1/profiles/handle/bob.test'] = new APIError(500, 'boom')
    await search('bob.test')
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('boom')
    expect(screen.queryByText('no user @bob.test')).toBeNull()
  })

  // webui#95 R1 n1: a found row does not outlive the input.
  it('clears the result when the input is edited', async () => {
    answers['/api/v1/profiles/handle/other.test'] = {
      profile: { did: OTHER, handle: 'other.test', displayName: 'Other' },
    }
    render(<RouterProvider><ConnectionsSidebar /></RouterProvider>)
    const input = await screen.findByLabelText('find a user by handle')
    fireEvent.change(input, { target: { value: 'other.test' } })
    fireEvent.click(screen.getByRole('button', { name: 'find' }))
    expect(await screen.findByText('Other')).toBeTruthy()
    fireEvent.change(input, { target: { value: 'other.testx' } })
    expect(screen.queryByText('Other')).toBeNull()
  })

  it('refuses your own handle instead of offering connect', async () => {
    answers['/api/v1/profiles/handle/me.test'] = {
      profile: { did: 'did:plc:me', handle: 'me.test', displayName: 'Me' },
    }
    await search('me.test')
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('that is your own handle')
    expect(screen.queryByRole('button', { name: 'connect' })).toBeNull()
  })

  it('does not search on an empty input', async () => {
    render(<RouterProvider><ConnectionsSidebar /></RouterProvider>)
    await screen.findByLabelText('find a user by handle')
    expect((screen.getByRole('button', { name: 'find' }) as HTMLButtonElement).disabled).toBe(true)
    expect(calls.some((c) => c.path.startsWith('/api/v1/profiles/handle/'))).toBe(false)
  })
})

describe('NotificationsMenu connection events', () => {
  it('links to the profile page and answers a request in place', async () => {
    answers['/api/v1/notifications?'] = {
      notifications: [
        { uri: 'connection_request:at://r', kind: 'connection_request', actorDid: 'did:plc:r1', actorName: 'Rex', subjectUri: 'did:plc:r1', eventUri: 'at://r', createdAt: '1', seen: false },
        { uri: 'contact:at://c', kind: 'contact', actorDid: 'did:plc:c1', actorName: 'Cleo', subjectUri: 'did:plc:c1', eventUri: 'at://c', createdAt: '1', seen: false },
      ],
      unreadCount: '2',
    }
    state = { incomingRoles: ['ROLE_USER'] }
    const openPage = vi.fn()
    render(<NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={openPage} onOpenPost={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'notifications' }))
    fireEvent.click(await screen.findByRole('button', { name: 'connect back with Rex' }))
    expect(await screen.findByText('connected')).toBeTruthy()
    await waitFor(() => expect(writes().some((c) => c.path === '/api/v1/connections')).toBe(true))
    expect(writes().find((c) => c.path === '/api/v1/connections')?.body).toEqual({ subjectDid: 'did:plc:r1', roles: ['ROLE_USER'] })
    fireEvent.click(screen.getByRole('button', { name: 'is now connected with you' }))
    expect(openPage).toHaveBeenCalledWith('did:plc:c1')
  })

  it('ignore declines the request', async () => {
    answers['/api/v1/notifications?'] = {
      notifications: [
        { uri: 'connection_request:at://r', kind: 'connection_request', actorDid: 'did:plc:r1', actorName: 'Rex', subjectUri: 'did:plc:r1', eventUri: 'at://r', createdAt: '1', seen: false },
      ],
      unreadCount: '1',
    }
    state = { incomingRoles: ['ROLE_USER'] }
    render(<NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={() => {}} onOpenPost={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'notifications' }))
    fireEvent.click(await screen.findByRole('button', { name: 'ignore the request from Rex' }))
    await waitFor(() => expect(writes().some((c) => c.path === '/api/v1/connections/decline')).toBe(true))
    expect(writes().find((c) => c.path === '/api/v1/connections/decline')?.body).toEqual({ requesterDid: 'did:plc:r1', roles: ['ROLE_USER'] })
  })

  const requestRow = {
    notifications: [
      { uri: 'connection_request:at://r', kind: 'connection_request', actorDid: 'did:plc:r1', actorName: 'Rex', subjectUri: 'did:plc:r1', eventUri: 'at://r', createdAt: '1', seen: false },
    ],
    unreadCount: '1',
  }

  // R1 W20: a request pending only in another circle gets no user-circle
  // buttons, just the link to the profile.
  it('offers no actions for a request in another circle', async () => {
    answers['/api/v1/notifications?'] = requestRow
    state = { incomingRoles: ['ROLE_PROFESSIONAL'] }
    render(<NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={() => {}} onOpenPost={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'notifications' }))
    expect(await screen.findByRole('button', { name: 'wants to connect' })).toBeTruthy()
    await waitFor(() => expect(calls.some((c) => c.path.startsWith('/api/v1/connections/state'))).toBe(true))
    expect(screen.queryByRole('button', { name: 'connect back with Rex' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'ignore the request from Rex' })).toBeNull()
  })

  // R1 W21: a failed answer is reported and the buttons come back.
  it('reports a failed answer', async () => {
    const { api, APIError } = await import('../api')
    answers['/api/v1/notifications?'] = requestRow
    state = { incomingRoles: ['ROLE_USER'] }
    const onError = vi.fn()
    render(<NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={() => {}} onOpenPost={() => {}} onError={onError} />)
    fireEvent.click(screen.getByRole('button', { name: 'notifications' }))
    const ignoreButton = await screen.findByRole('button', { name: 'ignore the request from Rex' })
    vi.mocked(api).mockImplementationOnce(async () => { throw new APIError(503, 'too many requests being answered right now; try again') })
    fireEvent.click(ignoreButton)
    await waitFor(() => expect(onError).toHaveBeenCalledWith('too many requests being answered right now; try again'))
    expect(await screen.findByRole('button', { name: 'ignore the request from Rex' })).toBeTruthy()
  })
})

// #173: the server filters by role=ROLE_USER and pages over that subset,
// so the sidebar reads exactly one page — no client-side fill loop anymore
// (R1 W19's fill is gone; the row filter stays as a guard for an older
// service that ignores role=).
describe('filtered pages', () => {
  it('the sidebar asks for the user circle and reads exactly one page', async () => {
    answers['/api/v1/contacts'] = { contacts: [{ did: 'did:plc:u1', name: 'Uma', roles: ['ROLE_USER'] }], cursor: 'c1' }
    render(<RouterProvider><ConnectionsSidebar /></RouterProvider>)
    expect(await screen.findByText('Uma')).toBeTruthy()
    const pages = calls.filter((c) => c.path.startsWith('/api/v1/contacts?'))
    expect(pages).toHaveLength(1)
    expect(pages[0].path).toContain('role=ROLE_USER')
    // a "show more" follows the cursor over the filtered subset
    expect(screen.queryByRole('button', { name: 'show more' })).toBeTruthy()
  })

  it('a non-user row from an older service is still filtered client-side', async () => {
    answers['/api/v1/contacts'] = { contacts: [{ did: 'did:plc:p1', name: 'Pro', roles: ['ROLE_PROFESSIONAL'] }] }
    render(<RouterProvider><ConnectionsSidebar /></RouterProvider>)
    expect(await screen.findByText('no connections yet')).toBeTruthy()
    expect(screen.queryByText('Pro')).toBeNull()
  })

  it('the badge shows while requests go on past the page read', async () => {
    const empty = { requests: [], cursor: 'more' }
    answers['/api/v1/connections/incoming'] = empty
    render(<RouterProvider><ConnectionsSidebar /></RouterProvider>)
    const badge = await screen.findByRole('link', { name: 'connection requests' })
    expect(badge.textContent).toBe('+')
    const pages = calls.filter((c) => c.path.startsWith('/api/v1/connections/incoming'))
    expect(pages).toHaveLength(1)
    expect(pages[0].path).toContain('role=ROLE_USER')
  })
})

describe('#172 pendingRoles on request notifications', () => {
  const rowWith = (pendingRoles?: string[]) => ({
    notifications: [
      {
        uri: 'connection_request:at://r',
        kind: 'connection_request',
        actorDid: 'did:plc:r1',
        actorName: 'Rex',
        subjectUri: 'did:plc:r1',
        eventUri: 'at://r',
        createdAt: '1',
        seen: false,
        ...(pendingRoles ? { pendingRoles } : {}),
      },
    ],
    unreadCount: '1',
  })
  const open = async () => {
    render(<NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={() => {}} onOpenPost={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'notifications' }))
    await screen.findByRole('button', { name: 'wants to connect' })
  }
  const stateCalls = () => calls.filter((c) => c.path.startsWith('/api/v1/connections/state'))

  it('shows the actions from pendingRoles alone — no per-row state reads on open', async () => {
    answers['/api/v1/notifications?'] = rowWith(['ROLE_USER'])
    state = { incomingRoles: ['ROLE_USER'] } // would matter only for the fallback
    await open()
    expect(await screen.findByRole('button', { name: 'connect back with Rex' })).toBeTruthy()
    expect(stateCalls()).toHaveLength(0)
  })

  it('accept with pendingRoles fetches the pair state lazily (once) and keeps other circles', async () => {
    answers['/api/v1/notifications?'] = rowWith(['ROLE_USER'])
    state = { outgoingRoles: ['ROLE_PROFESSIONAL'] }
    await open()
    expect(stateCalls()).toHaveLength(0)
    fireEvent.click(await screen.findByRole('button', { name: 'connect back with Rex' }))
    expect(await screen.findByText('connected')).toBeTruthy()
    await waitFor(() => expect(writes().some((c) => c.path === '/api/v1/connections')).toBe(true))
    expect(stateCalls()).toHaveLength(1) // the lazy read behind the accept
    expect(writes().find((c) => c.path === '/api/v1/connections')?.body).toEqual({
      subjectDid: 'did:plc:r1',
      roles: ['ROLE_PROFESSIONAL', 'ROLE_USER'],
    })
  })

  it('offers no actions when only another circle is pending, still without state reads', async () => {
    answers['/api/v1/notifications?'] = rowWith(['ROLE_PROFESSIONAL'])
    state = { incomingRoles: ['ROLE_USER'] } // the fallback would show buttons; pendingRoles says no
    await open()
    expect(screen.queryByRole('button', { name: 'connect back with Rex' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'ignore the request from Rex' })).toBeNull()
    expect(stateCalls()).toHaveLength(0)
  })

  it('falls back to per-row state reads when the field is absent (older service)', async () => {
    answers['/api/v1/notifications?'] = rowWith(undefined)
    state = { incomingRoles: ['ROLE_USER'] }
    await open()
    expect(await screen.findByRole('button', { name: 'connect back with Rex' })).toBeTruthy()
    expect(stateCalls().length).toBeGreaterThan(0)
  })
})

describe('#173 role= filter on the listings', () => {
  it('the sidebar asks the server for the user circle on contacts and incoming', async () => {
    answers['/api/v1/contacts'] = { contacts: [{ did: 'did:plc:c1', name: 'Cleo', roles: ['ROLE_USER'] }] }
    answers['/api/v1/connections/incoming'] = { requests: [] }
    render(<RouterProvider><ConnectionsSidebar /></RouterProvider>)
    expect(await screen.findByText('Cleo')).toBeTruthy()
    expect(calls.some((c) => c.path.startsWith('/api/v1/contacts?') && c.path.includes('role=ROLE_USER'))).toBe(true)
    expect(calls.some((c) => c.path.startsWith('/api/v1/connections/incoming?') && c.path.includes('role=ROLE_USER'))).toBe(true)
  })
})
