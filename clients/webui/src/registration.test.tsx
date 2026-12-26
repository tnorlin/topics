import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// Registration approval UI (vibe-topics #145): the approver's Accept /
// Reject in the notifications menu and on the pending list, the register
// message field, and the AccountPending / AccountRejected login states.
// The API is mocked per path; the components run as is.

type Call = { path: string; method: string; body?: unknown }
const calls: Call[] = []
let answers: Record<string, unknown>

vi.mock('./api', async (orig) => {
  const real = await orig<typeof import('./api')>()
  // The admin helpers close over the module's own api, so the mock
  // re-points them at the mocked one, exactly as the real ones call it.
  const mocked = vi.fn(async (path: string, opts: RequestInit = {}) => {
    const method = opts.method ?? 'GET'
    calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
    for (const [prefix, answer] of Object.entries(answers).sort((x, y) => y[0].length - x[0].length)) {
      if (path.startsWith(prefix)) {
        if (answer instanceof Error) throw answer
        return answer
      }
    }
    return {}
  })
  return {
    ...real,
    getToken: () => 'tok',
    currentDID: () => 'did:plc:me',
    currentHandle: () => 'me.topics.test',
    api: mocked,
    listRegistrations: () => mocked('/api/admin/registrations'),
    reviewRegistration: (did: string, decision: 'approve' | 'reject') =>
      mocked('/api/admin/review-registration', { method: 'POST', body: JSON.stringify({ did, decision }) }),
  }
})

// The proof of work is mocked out: register tests care about the
// register round trip, not the solver.
vi.mock('./lib/captcha', async (orig) => {
  const real = await orig<typeof import('./lib/captcha')>()
  return { ...real, captchaProof: async () => 'proof', workerSolver: undefined }
})

const { api, APIError } = await import('./api')
const { NotificationsMenu } = await import('./components/NotificationsMenu')
const { RegistrationsPage } = await import('./pages/RegistrationsPage')
const { AuthProvider, useAuth } = await import('./context/AuthContext')
const { RouterProvider } = await import('./lib/router')

beforeEach(() => {
  calls.length = 0
  answers = {}
  sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('registration notifications (#145)', () => {
  it('the row links to the backlog and accept POSTs the decision for the registrant DID', async () => {
    // R1 M1: actorName carries the handle (service keys the name on
    // subject_uri for registrations), and the row has no profile link.
    answers['/api/v1/notifications?'] = {
      notifications: [
        { uri: 'registration:did:plc:new1', kind: 'registration', actorDid: 'did:plc:new1', actorName: 'new1.topics.test', subjectUri: 'new1.topics.test', eventUri: 'did:plc:new1', createdAt: '1', seen: false },
      ],
      unreadCount: '1',
    }
    answers['/api/admin/review-registration'] = { registration: { did: 'did:plc:new1', status: 'active' } }
    const openRegs = vi.fn()
    render(<NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={() => {}} onOpenPost={() => {}} onOpenRegistrations={openRegs} />)
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))
    const link = await screen.findByRole('button', { name: '@new1.topics.test registered — waiting for your approval' })
    fireEvent.click(link)
    expect(openRegs).toHaveBeenCalled()
    // The link closes the popup; re-open it to reach the decision buttons.
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'approve the registration of new1.topics.test' }))
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/api/admin/review-registration')
      expect(c?.method).toBe('POST')
      expect(c?.body).toEqual({ did: 'did:plc:new1', decision: 'approve' })
    })
    // Answered registration rows drop out of the menu.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'approve the registration of new1.topics.test' })).toBeNull(),
    )
  })

  it('reject asks for confirmation; a 409 is "already handled", not an error', async () => {
    answers['/api/v1/notifications?'] = {
      notifications: [
        { uri: 'registration:did:plc:new2', kind: 'registration', actorDid: 'did:plc:new2', actorName: 'new2.topics.test', subjectUri: 'new2.topics.test', eventUri: 'did:plc:new2', createdAt: '1', seen: false },
      ],
      unreadCount: '1',
    }
    const onError = vi.fn()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={() => {}} onOpenPost={() => {}} onError={onError} />)
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))
    const reject = await screen.findByRole('button', { name: 'reject the registration of new2.topics.test' })
    vi.mocked(api).mockImplementationOnce(async () => { throw new APIError(409, 'registration already reviewed', 'AlreadyReviewed') })
    fireEvent.click(reject)
    await waitFor(() => expect(confirmSpy).toHaveBeenCalled())
    // A 409 (another approver decided first) is not surfaced as an error.
    await waitFor(() => expect(onError).not.toHaveBeenCalled())
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'reject the registration of new2.topics.test' })).toBeNull(),
    )
  })

  it('a real failure surfaces onError and keeps the row', async () => {
    answers['/api/v1/notifications?'] = {
      notifications: [
        { uri: 'registration:did:plc:new3', kind: 'registration', actorDid: 'did:plc:new3', actorName: 'new3.topics.test', subjectUri: 'new3.topics.test', eventUri: 'did:plc:new3', createdAt: '1', seen: false },
      ],
      unreadCount: '1',
    }
    const onError = vi.fn()
    render(<NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={() => {}} onOpenPost={() => {}} onError={onError} />)
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))
    const approve = await screen.findByRole('button', { name: 'approve the registration of new3.topics.test' })
    vi.mocked(api).mockImplementationOnce(async () => { throw new APIError(500, 'database is down', 'Internal') })
    fireEvent.click(approve)
    await waitFor(() => expect(onError).toHaveBeenCalledWith('database is down'))
    expect(await screen.findByRole('button', { name: 'approve the registration of new3.topics.test' })).toBeTruthy()
  })
})

describe('pending registrations page (#145)', () => {
  function Probe() {
    const { message } = useAuth()
    // RegistrationsPage needs the auth context; render it directly.
    return (
      <div>
        <RegistrationsPage />
        <div data-testid="msg">{message ?? ''}</div>
      </div>
    )
  }

  it('lists the backlog and decides from the page', async () => {
    answers['/api/admin/registrations'] = {
      registrations: [
        { did: 'did:plc:new1', handle: 'new1.topics.test', email: 'n@x.com', message: 'hi owner', status: 'pending', createdAt: new Date().toISOString() },
        { did: 'did:plc:old1', handle: 'old1.topics.test', status: 'active', createdAt: new Date().toISOString(), reviewedBy: 'did:plc:me' },
      ],
    }
    answers['/api/admin/review-registration'] = { registration: { did: 'did:plc:new1', handle: 'new1.topics.test', status: 'active' } }
    render(<RouterProvider><AuthProvider><Probe /></AuthProvider></RouterProvider>)
    expect(await screen.findByText('@new1.topics.test')).toBeTruthy()
    expect(screen.getByText('hi owner')).toBeTruthy()
    expect(screen.getByText(/active by did:plc:me/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'approve the registration of new1.topics.test' }))
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/api/admin/review-registration')
      expect(c?.body).toEqual({ did: 'did:plc:new1', decision: 'approve' })
    })
  })

  it('shows an access note on 403 (not an approver)', async () => {
    answers['/api/admin/registrations'] = new APIError(403, 'not an approver', 'Forbidden')
    render(<RouterProvider><AuthProvider><Probe /></AuthProvider></RouterProvider>)
    expect(await screen.findByText('you are not an approver on this instance')).toBeTruthy()
  })

  it('reject asks for confirmation and does not POST when declined', async () => {
    answers['/api/admin/registrations'] = {
      registrations: [
        { did: 'did:plc:new9', handle: 'new9.topics.test', status: 'pending', createdAt: new Date().toISOString() },
      ],
    }
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    render(<RouterProvider><AuthProvider><Probe /></AuthProvider></RouterProvider>)
    fireEvent.click(await screen.findByRole('button', { name: 'reject the registration of new9.topics.test' }))
    await waitFor(() => expect(confirmSpy).toHaveBeenCalled())
    expect(calls.find((x) => x.path === '/api/admin/review-registration')).toBeUndefined()
  })

  it('a 409 on the page is "already handled", not an error, and reloads the list', async () => {
    answers['/api/admin/registrations'] = {
      registrations: [
        { did: 'did:plc:new8', handle: 'new8.topics.test', status: 'pending', createdAt: new Date().toISOString() },
      ],
    }
    render(<RouterProvider><AuthProvider><Probe /></AuthProvider></RouterProvider>)
    const approve = await screen.findByRole('button', { name: 'approve the registration of new8.topics.test' })
    // The next api call is the review POST: it 409s. The reload after it
    // returns the row as reviewed by the other approver.
    vi.mocked(api).mockImplementationOnce(async () => { throw new APIError(409, 'registration already reviewed', 'AlreadyReviewed') })
    answers['/api/admin/registrations'] = {
      registrations: [
        { did: 'did:plc:new8', handle: 'new8.topics.test', status: 'active', reviewedBy: 'did:plc:other', createdAt: new Date().toISOString() },
      ],
    }
    fireEvent.click(approve)
    await waitFor(() =>
      expect(screen.getByTestId('msg').textContent).toBe('that registration was already handled'),
    )
    // The reloaded list moved the row to the reviewed section — no error text.
    expect(await screen.findByText(/active by did:plc:other/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'approve the registration of new8.topics.test' })).toBeNull()
  })
})

describe('login/register states (#145)', () => {
  function LoginProbe() {
    const { login, message } = useAuth()
    return (
      <div>
        <button onClick={() => void login('new1', 'password-123')}>do-login</button>
        <div data-testid="msg">{message ?? ''}</div>
      </div>
    )
  }

  it('AccountPending shows the waiting message, not the raw error', async () => {
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === '/api/auth/login') throw new APIError(401, 'account is not active', 'AccountPending')
      return {}
    })
    render(<AuthProvider><LoginProbe /></AuthProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'do-login' }))
    await waitFor(() =>
      expect(screen.getByTestId('msg').textContent).toBe('this account is waiting for the instance owner’s approval'),
    )
  })

  it('AccountRejected shows the rejected message', async () => {
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === '/api/auth/login') throw new APIError(401, 'account is not active', 'AccountRejected')
      return {}
    })
    render(<AuthProvider><LoginProbe /></AuthProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'do-login' }))
    await waitFor(() =>
      expect(screen.getByTestId('msg').textContent).toBe('this account was rejected by the instance owner'),
    )
  })
})

describe('register (#145)', () => {
  function RegisterProbe() {
    const { register, message } = useAuth()
    return (
      <div>
        <button onClick={() => void register('new1', 'password-123', 'n@x.com', undefined, 'hi owner')}>do-register</button>
        <div data-testid="msg">{message ?? ''}</div>
      </div>
    )
  }

  it('a pending registration sends the message and creates no session', async () => {
    vi.mocked(api).mockImplementation(async (path: string, opts: RequestInit = {}) => {
      if (path === '/api/auth/register') {
        expect(JSON.parse(String(opts.body))).toMatchObject({ handle: 'new1', message: 'hi owner' })
        return { did: 'did:plc:new1', handle: 'new1.topics.test', status: 'pending' }
      }
      return {}
    })
    render(<AuthProvider><RegisterProbe /></AuthProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'do-register' }))
    await waitFor(() =>
      expect(screen.getByTestId('msg').textContent).toBe(
        'account created — it can log in once the instance owner approves it',
      ),
    )
    // No token stored: a pending account is not signed in.
    expect(sessionStorage.getItem('topics.token')).toBeNull()
  })

  it('an open-mode registration stores the session as before', async () => {
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === '/api/auth/register') return { did: 'did:plc:new1', handle: 'new1.topics.test', accessJwt: 'tok-9' }
      return {}
    })
    render(<AuthProvider><RegisterProbe /></AuthProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'do-register' }))
    await waitFor(() => expect(sessionStorage.getItem('topics.token')).toBe('tok-9'))
  })
})
