import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'

// #77 R1 F1/F5: handleInvitePerson splits DID vs handle (case-insensitive
// "did:" prefix), guards empty input, and surfaces API errors (429 rate
// limit, 404 pre-merge) via setMessage. No code is ever generated on
// this path — the server creates a DID-bound invitation.

type Call = { path: string; method: string; body?: unknown }
const calls: Call[] = []
let answers: Record<string, unknown>
const setMessage = vi.fn()

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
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
  return { ...real, api: mocked, currentDID: () => 'did:plc:me' }
})

const { useInvites } = await import('./useInvites')
const { APIError } = await import('../../api')

const TOPIC = {
  uri: 'at://did:plc:owner/eu.topicsapp.topic/t1',
  cid: 'c1',
  name: 'Test Topic',
  description: '',
  creator: 'did:plc:owner',
  createdAt: '1',
  subscriberCount: 5,
}

beforeEach(() => {
  calls.length = 0
  answers = {}
  setMessage.mockClear()
  sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('useInvites.handleInvitePerson (#77)', () => {
  it('sends targetDid for a "did:" target', async () => {
    answers['/api/v1/invites/person'] = {}
    const { result } = renderHook(() => useInvites(setMessage))
    await act(async () => {
      await result.current.handleInvitePerson(TOPIC, 'did:plc:invitee')
    })
    const call = calls.find((c) => c.path === '/api/v1/invites/person')
    expect(call?.method).toBe('POST')
    expect(call?.body).toEqual({ topicUri: TOPIC.uri, targetDid: 'did:plc:invitee' })
    expect(setMessage).toHaveBeenCalledWith(expect.stringContaining('invitation sent'))
  })

  it('sends targetHandle for a non-DID target', async () => {
    answers['/api/v1/invites/person'] = {}
    const { result } = renderHook(() => useInvites(setMessage))
    await act(async () => {
      await result.current.handleInvitePerson(TOPIC, 'user.example.com')
    })
    const call = calls.find((c) => c.path === '/api/v1/invites/person')
    expect(call?.body).toEqual({ topicUri: TOPIC.uri, targetHandle: 'user.example.com' })
  })

  it('treats "DID:" (uppercase) as a DID — case-insensitive prefix (R1 F5)', async () => {
    answers['/api/v1/invites/person'] = {}
    const { result } = renderHook(() => useInvites(setMessage))
    await act(async () => {
      await result.current.handleInvitePerson(TOPIC, 'DID:plc:invitee')
    })
    const call = calls.find((c) => c.path === '/api/v1/invites/person')
    expect(call?.body).toEqual({ topicUri: TOPIC.uri, targetDid: 'DID:plc:invitee' })
  })

  it('guards empty / whitespace-only input — no API call', async () => {
    const { result } = renderHook(() => useInvites(setMessage))
    await act(async () => {
      await result.current.handleInvitePerson(TOPIC, '   ')
    })
    expect(calls.find((c) => c.path === '/api/v1/invites/person')).toBeUndefined()
  })

  it('surfaces a 429 rate-limit error via setMessage (R1 F1)', async () => {
    answers['/api/v1/invites/person'] = new APIError(429, 'invite rate limit exceeded')
    const { result } = renderHook(() => useInvites(setMessage))
    await act(async () => {
      await result.current.handleInvitePerson(TOPIC, 'did:plc:invitee')
    })
    expect(setMessage).toHaveBeenCalledWith('invite rate limit exceeded')
    // Busy flag is reset after failure.
    expect(result.current.invitePersonBusy[TOPIC.uri]).toBe(false)
  })

  it('surfaces a 404 (pre-merge backend) gracefully via setMessage', async () => {
    answers['/api/v1/invites/person'] = new APIError(404, 'not found')
    const { result } = renderHook(() => useInvites(setMessage))
    await act(async () => {
      await result.current.handleInvitePerson(TOPIC, 'user.example.com')
    })
    expect(setMessage).toHaveBeenCalledWith('not found')
  })

  it('sets and clears the per-topic busy flag around the request', async () => {
    let resolveRequest: (v: unknown) => void = () => {}
    answers['/api/v1/invites/person'] = new Promise((r) => { resolveRequest = r })
    const { result } = renderHook(() => useInvites(setMessage))

    let promise: Promise<void> = Promise.resolve()
    act(() => {
      promise = result.current.handleInvitePerson(TOPIC, 'did:plc:invitee')
    })
    // Busy while in flight.
    expect(result.current.invitePersonBusy[TOPIC.uri]).toBe(true)
    await act(async () => {
      resolveRequest({})
      await promise
    })
    // Cleared after success.
    expect(result.current.invitePersonBusy[TOPIC.uri]).toBe(false)
  })
})
