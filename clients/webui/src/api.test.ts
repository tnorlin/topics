import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { APIError, api, clearSession, currentDID, getToken, logout, setSession } from './api'
import { getPickerToken, storePickerToken } from './lib/mediaPicker'

// #128 review W2–W5: the refresh-on-401 flow against a mock fetch with
// PDS/BFF semantics (rotation, 429 floor, 401 = dead cookie, grace-shaped
// responses, per-origin DID).

function jsonRes(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

// The BFF's requireSession marks token-invalid 401s with RFC 6750
// WWW-Authenticate: Bearer error="invalid_token" (#147 R2 M2).
const TOKEN_EXPIRED = { 'WWW-Authenticate': 'Bearer error="invalid_token"' }

function mockFetch(impl: (path: string, init?: RequestInit) => Promise<Response> | Response) {
  const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    impl(String(input), init),
  )
  vi.stubGlobal('fetch', f)
  return f
}

beforeEach(() => {
  sessionStorage.clear()
  setSession({ did: 'did:plc:me', handle: 'me.topics.test', token: 'tok-1' })
})

describe('api() refresh-on-401 (#128)', () => {
  it('refreshes once on a 401 and retries with the new token', async () => {
    const calls: string[] = []
    mockFetch((path, init) => {
      const authz = init?.headers ? (init.headers as Record<string, string>).Authorization : undefined
      calls.push(`${init?.method ?? 'GET'} ${path} ${authz ?? ''}`)
      if (path === '/api/auth/refresh') return jsonRes(200, { did: 'did:plc:me', handle: 'me.topics.test', accessJwt: 'tok-2' })
      if ((init?.headers as Record<string, string>)?.Authorization === 'Bearer tok-2') return jsonRes(200, { ok: true })
      return jsonRes(401, { error: 'Unauthorized' })
    })
    const out = await api<{ ok: boolean }>('/api/v1/x')
    expect(out).toEqual({ ok: true })
    expect(getToken()).toBe('tok-2')
    expect(calls.filter((c) => c.includes('/api/auth/refresh'))).toHaveLength(1)
    expect(calls[calls.length - 1]).toContain('Bearer tok-2')
  })

  it('W2: a slow 401 after another call refreshed does NOT refresh again (no 429 log-out)', async () => {
    let refreshes = 0
    mockFetch(async (path, init) => {
      if (path === '/api/auth/refresh') {
        refreshes++
        if (refreshes > 1) return jsonRes(429, { error: 'TooManyRequests' })
        return jsonRes(200, { did: 'did:plc:me', handle: 'me.topics.test', accessJwt: 'tok-2' })
      }
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
      if (auth === 'Bearer tok-2') return jsonRes(200, { ok: true })
      if (path === '/api/v1/b') {
        // W9: hold b's 401 until the refresh branch has stored tok-2, so
        // the 401 really arrives after the refresh. With the W2 fix
        // reverted (refreshOnce(getToken())), b then refreshes a second
        // time → 429 → refreshes == 2 → this test fails.
        for (let i = 0; i < 500 && getToken() !== 'tok-2'; i++) {
          await new Promise((r) => setTimeout(r, 1))
        }
      }
      return jsonRes(401, { error: 'Unauthorized' })
    })
    // Both calls sent with tok-1; the second's 401 lands after the first
    // refreshed to tok-2.
    const p1 = api('/api/v1/a')
    const p2 = api('/api/v1/b')
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual({ ok: true })
    expect(r2).toEqual({ ok: true })
    expect(refreshes).toBe(1)
    expect(getToken()).toBe('tok-2')
  })

  it('W8: a transient refresh after another tab rotated the token retries with it', async () => {
    mockFetch((path, init) => {
      if (path === '/api/auth/refresh') {
        // Another tab's broadcast landed while our refresh was in flight:
        // the stored token is now tok-2 and our own refresh hit the floor.
        setSession({ did: 'did:plc:me', handle: 'me.topics.test', token: 'tok-2' })
        return jsonRes(429, { error: 'TooManyRequests' })
      }
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
      if (auth === 'Bearer tok-2') return jsonRes(200, { ok: true })
      return jsonRes(401, { error: 'Unauthorized' })
    })
    const out = await api<{ ok: boolean }>('/api/v1/x')
    expect(out).toEqual({ ok: true })
    expect(getToken()).toBe('tok-2')
  })

  it('W3: a 429 from the refresh door is transient — session kept, 401 surfaced', async () => {
    mockFetch((path) => {
      if (path === '/api/auth/refresh') return jsonRes(429, { error: 'TooManyRequests' })
      return jsonRes(401, { error: 'Unauthorized' })
    })
    await expect(api('/api/v1/x')).rejects.toMatchObject({ status: 401 })
    expect(getToken()).toBe('tok-1') // NOT cleared
  })

  it('W3: a 502 from the refresh door (PDS rollout, cookie kept on purpose) is transient', async () => {
    mockFetch((path) => {
      if (path === '/api/auth/refresh') return jsonRes(502, { error: 'BadGateway' })
      return jsonRes(401, { error: 'Unauthorized' })
    })
    await expect(api('/api/v1/x')).rejects.toMatchObject({ status: 401 })
    expect(getToken()).toBe('tok-1')
  })

  it('a 401 from the refresh door is dead — session cleared, 401 surfaced', async () => {
    mockFetch((path) => {
      if (path === '/api/auth/refresh') return jsonRes(401, { error: 'Unauthorized' })
      return jsonRes(401, { error: 'Unauthorized' })
    })
    await expect(api('/api/v1/x')).rejects.toBeInstanceOf(APIError)
    expect(getToken()).toBeNull()
    expect(currentDID()).toBeNull()
  })

  it('W5/W7a: a refresh naming a different DID is not adopted; this tab clears', async () => {
    mockFetch((path) => {
      if (path === '/api/auth/refresh') return jsonRes(200, { did: 'did:plc:other', handle: 'other', accessJwt: 'tok-x' })
      return jsonRes(401, { error: 'Unauthorized' })
    })
    await expect(api('/api/v1/x')).rejects.toBeInstanceOf(APIError)
    expect(getToken()).toBeNull()
    expect(currentDID()).toBeNull()
  })

  it('#147 R3 B1: a 401 on a non-auth path refreshes even without the header (/api/v1/* has no requireSession)', async () => {
    const f = mockFetch((path) => {
      if (path === '/api/auth/refresh') return jsonRes(200, { did: 'did:plc:me', handle: 'me.topics.test', accessJwt: 'tok-2' })
      if (path === '/api/v1/x') return jsonRes(401, { error: 'Unauthorized' }) // no WWW-Authenticate
      return jsonRes(404, {})
    })
    const out = await api<{ ok: boolean }>('/api/v1/x').catch(() => null)
    // the refresh happened and the retry was sent with the new token
    expect(f.mock.calls.some((c) => String(c[0]) === '/api/auth/refresh')).toBe(true)
    expect(getToken()).toBe('tok-2')
    expect(out).toBeNull() // /api/v1/x still 401s after retry (mock), but the point is the refresh+retry happened
    expect(f.mock.calls.filter((c) => String(c[0]) === '/api/v1/x')).toHaveLength(2)
  })

  it('#147 R2 M2: an application 401 (no invalid_token header) is the real answer — no refresh, no replay', async () => {
    const f = mockFetch((path) => {
      if (path === '/api/auth/refresh') return jsonRes(200, { did: 'did:plc:me', handle: 'me.topics.test', accessJwt: 'tok-2' })
      // wrong old password: the PDS's 401 carries no WWW-Authenticate
      return jsonRes(401, { error: 'Unauthorized', message: 'invalid credentials' })
    })
    await expect(api('/api/auth/change-password', { method: 'POST' })).rejects.toMatchObject({ status: 401, code: 'Unauthorized' })
    expect(f.mock.calls.some((c) => String(c[0]) === '/api/auth/refresh')).toBe(false)
    expect(f.mock.calls.filter((c) => String(c[0]) === '/api/auth/change-password')).toHaveLength(1)
    expect(getToken()).toBe('tok-1') // no rotation happened
  })

  it('#147 R2 M2: a passkey register verification 401 is surfaced, not replayed', async () => {
    const f = mockFetch((path) => {
      if (path === '/api/auth/refresh') return jsonRes(200, { did: 'did:plc:me', handle: 'me.topics.test', accessJwt: 'tok-2' })
      return jsonRes(401, { error: 'InvalidChallenge', message: 'invalid or expired challenge' })
    })
    await expect(api('/api/auth/passkey/register', { method: 'POST', body: '{}' })).rejects.toMatchObject({ status: 401, code: 'InvalidChallenge' })
    expect(f.mock.calls.some((c) => String(c[0]) === '/api/auth/refresh')).toBe(false)
    expect(f.mock.calls.filter((c) => String(c[0]) === '/api/auth/passkey/register')).toHaveLength(1)
  })

  it('anonymous credential doors and the refresh/logout doors never trigger a refresh', async () => {
    const f = mockFetch((path) => jsonRes(path === '/api/auth/refresh' ? 200 : 401, { error: 'Unauthorized' }))
    for (const door of ['/api/auth/login', '/api/auth/register', '/api/auth/logout', '/api/auth/passkey/login-options', '/api/auth/passkey/login']) {
      await expect(api(door, { method: 'POST' })).rejects.toMatchObject({ status: 401 })
    }
    // the refresh door itself answers (200), it never nests another refresh
    await api('/api/auth/refresh', { method: 'POST' })
    const refreshCalls = f.mock.calls.filter((c) => String(c[0]) === '/api/auth/refresh')
    expect(refreshCalls).toHaveLength(1) // only the direct call above
  })

  it('#147 R1 M1: a 401 on a session passkey door refreshes once and retries', async () => {
    const calls: string[] = []
    mockFetch((path, init) => {
      const authz = init?.headers ? (init.headers as Record<string, string>).Authorization : undefined
      calls.push(`${init?.method ?? 'GET'} ${path} ${authz ?? ''}`)
      if (path === '/api/auth/refresh') return jsonRes(200, { did: 'did:plc:me', handle: 'me.topics.test', accessJwt: 'tok-2' })
      if (path === '/api/auth/passkeys' && authz === 'Bearer tok-2') return jsonRes(200, { passkeys: [] })
      // a session door behind requireSession: the BFF marks the expired
      // token's 401 with the RFC 6750 header (#147 R2 M2)
      return jsonRes(401, { error: 'Unauthorized' }, TOKEN_EXPIRED)
    })
    const out = await api<{ passkeys: unknown[] }>('/api/auth/passkeys')
    expect(out).toEqual({ passkeys: [] })
    expect(getToken()).toBe('tok-2')
    expect(calls.filter((c) => c.includes('/api/auth/refresh'))).toHaveLength(1)
    expect(calls[calls.length - 1]).toContain('Bearer tok-2')
  })
})

describe('logout (#128 W4)', () => {
  it('clears the local session immediately, before the POST settles', async () => {
    let resolvePost: (r: Response) => void = () => {}
    let postAuth: string | undefined
    mockFetch((path, init) => {
      if (path === '/api/auth/logout') {
        postAuth = (init?.headers as Record<string, string> | undefined)?.Authorization
        return new Promise<Response>((res) => {
          resolvePost = res
        })
      }
      return jsonRes(200, {})
    })
    const p = logout()
    // The POST is still pending, but the session is already gone.
    expect(getToken()).toBeNull()
    expect(currentDID()).toBeNull()
    // W10: the POST still carries the pre-clear bearer, so the PDS can
    // revoke by the token's sid even without the cookie.
    expect(postAuth).toBe('Bearer tok-1')
    resolvePost(jsonRes(200, {}))
    await p
  })

  it('clears the session even when the POST fails', async () => {
    mockFetch((path) => {
      if (path === '/api/auth/logout') throw new Error('network down')
      return jsonRes(200, {})
    })
    await logout()
    expect(getToken()).toBeNull()
    clearSession()
  })

  // webui#107 R1 m3: the compose picker's storage token belongs to the
  // account — clearSession (logout, account delete, cross-tab clear) must
  // wipe it from memory and every store.
  it('clearSession also clears the media picker token', () => {
    storePickerToken('sekrit', 'device')
    expect(getPickerToken()).toBe('sekrit')
    clearSession()
    expect(getPickerToken()).toBe('')
    expect(localStorage.getItem('topics.mediaPickerToken.device')).toBeNull()
    expect(sessionStorage.getItem('topics.mediaPickerToken')).toBeNull()
  })
})

describe('Retry-After on APIError (#81 O1; the PDS sends none today, this is ready for it)', () => {
  it('parses delta-seconds as milliseconds', async () => {
    mockFetch(
      () =>
        new Response(JSON.stringify({ error: 'TooManyRequests', message: 'busy' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '120' },
        }),
    )
    const err = await api('/api/v1/x').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(APIError)
    expect((err as APIError).status).toBe(503)
    expect((err as APIError).retryAfterMs).toBe(120_000)
  })

  it('parses an HTTP-date as milliseconds from now', async () => {
    const date = new Date(Date.now() + 45_000).toUTCString()
    mockFetch(
      () =>
        new Response(JSON.stringify({ error: 'TooManyRequests' }), {
          status: 503,
          headers: { 'Retry-After': date },
        }),
    )
    const err = await api('/api/v1/x').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(APIError)
    expect((err as APIError).retryAfterMs).toBeGreaterThan(40_000)
    expect((err as APIError).retryAfterMs).toBeLessThanOrEqual(45_000)
  })

  it('leaves retryAfterMs undefined without (or with a garbage) header', async () => {
    mockFetch(() => jsonRes(503, { error: 'TooManyRequests' }))
    const err = (await api('/api/v1/x').catch((e: unknown) => e)) as APIError
    expect(err.retryAfterMs).toBeUndefined()
    mockFetch(
      () =>
        new Response(JSON.stringify({ error: 'x' }), {
          status: 503,
          headers: { 'Retry-After': 'soon' },
        }),
    )
    const err2 = (await api('/api/v1/x').catch((e: unknown) => e)) as APIError
    expect(err2.retryAfterMs).toBeUndefined()
  })
})

// #210: client-side timeouts on api() — a hung connection rejects with a
// readable Timeout APIError (the UI's catch shows it instead of an
// eternal "loading…"), and the abort force-closes the socket.
describe('api() timeouts (#210)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // A fetch that never resolves unless its signal aborts (a hung socket).
  function hangingFetch(): ReturnType<typeof mockFetch> {
    return mockFetch(
      (_path, init) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'AbortError')))
        }),
    )
  }

  it('rejects with a readable Timeout APIError when the default 30 s elapse', async () => {
    hangingFetch()
    const p = api('/api/v1/x')
    const assertion = expect(p).rejects.toMatchObject({
      status: 0,
      code: 'Timeout',
      message: 'request timed out after 30 s',
    })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
  })

  it('honours a per-call timeoutMs override', async () => {
    hangingFetch()
    const p = api('/api/v1/x', { timeoutMs: 5_000 })
    const assertion = expect(p).rejects.toMatchObject({ code: 'Timeout', message: 'request timed out after 5 s' })
    await vi.advanceTimersByTimeAsync(5_000)
    await assertion
  })

  it('aborts the underlying fetch — the zombie socket is force-closed', async () => {
    let seenSignal: AbortSignal | undefined
    mockFetch(
      (_path, init) => {
        seenSignal = init?.signal ?? undefined
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'AbortError')))
        })
      },
    )
    const p = api('/api/v1/x')
    const assertion = expect(p).rejects.toMatchObject({ code: 'Timeout' })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
    expect(seenSignal?.aborted).toBe(true)
  })

  it('the listInbox long-poll gets 45 s, not the 30 s default', async () => {
    hangingFetch()
    let settled = ''
    const p = api('/xrpc/eu.topicsapp.dm.listInbox', { method: 'POST', body: '{}' }).then(
      () => {
        settled = 'ok'
      },
      (e: unknown) => {
        settled = (e as APIError).code ?? 'err'
      },
    )
    await vi.advanceTimersByTimeAsync(30_000)
    expect(settled).toBe('') // still waiting at the default budget
    await vi.advanceTimersByTimeAsync(15_000)
    await p
    expect(settled).toBe('Timeout')
  })

  it('the backup xrpc doors get the 7 min transfer budget, not the default', async () => {
    hangingFetch()
    let settled = ''
    const p = api('/xrpc/eu.topicsapp.dm.getBackup', { method: 'POST', body: '{}' }).then(
      () => {
        settled = 'ok'
      },
      (e: unknown) => {
        settled = (e as APIError).code ?? 'err'
      },
    )
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    expect(settled).toBe('') // the gateway allows up to 6 min
    await vi.advanceTimersByTimeAsync(60_000)
    await p
    expect(settled).toBe('Timeout')
  })

  it('a caller-supplied signal still aborts with AbortError, not Timeout', async () => {
    hangingFetch()
    const ac = new AbortController()
    const p = api('/api/v1/x', { signal: ac.signal })
    const assertion = expect(p).rejects.toMatchObject({ name: 'AbortError' })
    ac.abort()
    await assertion
  })

  it('a call that answers in time is not aborted by its timer afterwards', async () => {
    const f = mockFetch(() => jsonRes(200, { ok: true }))
    const out = await api<{ ok: boolean }>('/api/v1/x')
    expect(out).toEqual({ ok: true })
    expect(vi.getTimerCount()).toBe(0) // R1 n1: the timer was really cleared
    await vi.advanceTimersByTimeAsync(120_000) // the timer was cleared
    const out2 = await api<{ ok: boolean }>('/api/v1/x') // and later calls still work
    expect(out2).toEqual({ ok: true })
    expect(f).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a hung refresh door also surfaces as Timeout, not an eternal hang', async () => {
    mockFetch((path, init) => {
      if (path === '/api/v1/x') return jsonRes(401, { error: 'Unauthorized' }) // non-auth path: triggers refresh
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'AbortError')))
      })
    })
    const p = api('/api/v1/x')
    const assertion = expect(p).rejects.toMatchObject({ code: 'Timeout', message: 'request timed out after 30 s' })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
    expect(getToken()).toBe('tok-1') // a timeout is not a dead cookie: session kept
    // The background refresh keeps running under its own 45 s budget (R2
    // mi4) and settles as transient; let it finish so no inflight refresh
    // leaks into the next test.
    await vi.advanceTimersByTimeAsync(15_000)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('api() timeouts R1 (webui#109 review)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('m1: a caller abort during the refresh does NOT cancel the refresh fetch; the rotation still lands', async () => {
    let refreshSignal: AbortSignal | undefined
    let resolveRefresh: ((r: Response) => void) | undefined
    mockFetch((path, init) => {
      if (path === '/api/auth/refresh') {
        refreshSignal = init?.signal ?? undefined
        return new Promise<Response>((res) => {
          resolveRefresh = res
        })
      }
      return jsonRes(401, { error: 'Unauthorized' })
    })
    const ac = new AbortController()
    const p = api('/api/v1/x', { signal: ac.signal })
    const assertion = expect(p).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(1) // let the 401 and the refresh start
    ac.abort() // the caller gives up mid-refresh
    await assertion
    expect(refreshSignal?.aborted).toBe(false) // the rotation is not cancelled
    resolveRefresh!(jsonRes(200, { did: 'did:plc:me', handle: 'me.topics.test', accessJwt: 'tok-2' }))
    await vi.advanceTimersByTimeAsync(10) // let the background refresh settle
    expect(getToken()).toBe('tok-2') // stored for the next call
  })

  it('the in-tab fallback: a second 401 caller is not cancelled by the first caller\u2019s abort', async () => {
    let resolveRefresh: ((r: Response) => void) | undefined
    mockFetch((path, init) => {
      if (path === '/api/auth/refresh') {
        return new Promise<Response>((res) => {
          resolveRefresh = res
        })
      }
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
      if (auth === 'Bearer tok-2') return jsonRes(200, { ok: true })
      return jsonRes(401, { error: 'Unauthorized' })
    })
    const ac = new AbortController()
    const p1 = api('/api/v1/x', { signal: ac.signal })
    const p2 = api('/api/v1/y')
    const a1 = expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(1)
    ac.abort()
    await a1
    resolveRefresh!(jsonRes(200, { did: 'did:plc:me', handle: 'me.topics.test', accessJwt: 'tok-2' }))
    await vi.advanceTimersByTimeAsync(10)
    await expect(p2).resolves.toEqual({ ok: true }) // p2 rode the shared refresh and replayed with tok-2
  })

  it('n2: a pre-aborted caller signal rejects immediately with AbortError', async () => {
    hangingFetchLocal()
    const ac = new AbortController()
    ac.abort()
    await expect(api('/api/v1/x', { signal: ac.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('n2: the abort listener is removed from a long-lived caller signal after each call', async () => {
    mockFetch(() => jsonRes(200, { ok: true }))
    const ac = new AbortController()
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener')
    await api('/api/v1/x', { signal: ac.signal })
    await api('/api/v1/x', { signal: ac.signal })
    expect(removeSpy).toHaveBeenCalledTimes(2) // no listener leak across polls
  })

  it('n2: a body read that stalls after the headers still gets Timeout', async () => {
    mockFetch(
      (_path, init) =>
        ({
          ok: true,
          status: 200,
          json: () =>
            new Promise<unknown>((_res, rej) => {
              init?.signal?.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'AbortError')))
            }),
        }) as unknown as Response,
    )
    const p = api('/api/v1/x')
    const assertion = expect(p).rejects.toMatchObject({ code: 'Timeout' })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
  })

  it('n2: logout times out (best effort) instead of hanging, and clears its timer', async () => {
    mockFetch(
      (_path, init) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'AbortError')))
        }),
    )
    const p = logout()
    await vi.advanceTimersByTimeAsync(30_000)
    await p // resolves: the door is best effort
    expect(vi.getTimerCount()).toBe(0)
  })

  it('mi2: a timed-out write says it may still have gone through', async () => {
    hangingFetchLocal()
    const p = api('/api/v1/messages', { method: 'POST', body: '{}' })
    const assertion = expect(p).rejects.toMatchObject({
      code: 'Timeout',
      message: 'request timed out after 30 s — it may still have gone through; refresh before retrying',
    })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
  })

  // R2 mi4: the refresh's fetch budget is REFRESH_TIMEOUT_MS (45 s, longer
  // than the BFF's 30 s upstream deadline) counted from when the cross-tab
  // lock is GRANTED, so a lock wait doesn't shrink it; the lock wait itself
  // is bounded separately by DEFAULT_TIMEOUT_MS.
  function locksStubWithGate(gate: Promise<void>) {
    return {
      request: (_name: string, opts: { signal?: AbortSignal }, cb: () => Promise<unknown>) =>
        new Promise<unknown>((res, rej) => {
          const onAbort = () => rej(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
          opts.signal?.addEventListener('abort', onAbort, { once: true })
          gate.then(() => {
            opts.signal?.removeEventListener('abort', onAbort)
            if (opts.signal?.aborted) return rej(opts.signal.reason)
            res(cb())
          })
        }),
    }
  }

  it('mi4: lock granted at 25 s, the refresh fetch still gets its full 45 s', async () => {
    let grantLock: () => void = () => {}
    const gate = new Promise<void>((r) => {
      grantLock = r
    })
    Object.defineProperty(navigator, 'locks', { value: locksStubWithGate(gate), configurable: true })
    try {
      let refreshSignal: AbortSignal | undefined
      mockFetch((path, init) => {
        if (path === '/api/auth/refresh') {
          refreshSignal = init?.signal ?? undefined
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'AbortError')))
          })
        }
        return jsonRes(401, { error: 'Unauthorized' })
      })
      const p = api('/api/v1/x')
      p.catch(() => {}) // the call's own 30 s timer rejects it; the refresh continues
      await vi.advanceTimersByTimeAsync(25_000)
      grantLock() // lock granted at t=25 s
      await vi.advanceTimersByTimeAsync(1)
      expect(refreshSignal).toBeDefined()
      await vi.advanceTimersByTimeAsync(44_000) // t=69 s: 44 s into the fetch budget
      expect(refreshSignal?.aborted).toBe(false) // NOT cut at the old 30 s total
      await vi.advanceTimersByTimeAsync(1_000) // t=70 s: fetch budget exhausted
      expect(refreshSignal?.aborted).toBe(true)
      await p.catch(() => {})
    } finally {
      delete (navigator as unknown as Record<string, unknown>).locks
    }
  })

  it('mi4: a lock wait longer than 30 s aborts the wait; no fetch ever starts', async () => {
    const never = new Promise<void>(() => {})
    Object.defineProperty(navigator, 'locks', { value: locksStubWithGate(never), configurable: true })
    try {
      let refreshStarted = false
      mockFetch((path) => {
        if (path === '/api/auth/refresh') {
          refreshStarted = true
          return new Promise<Response>(() => {})
        }
        return jsonRes(401, { error: 'Unauthorized' })
      })
      const p = api('/api/v1/x')
      const assertion = expect(p).rejects.toMatchObject({ code: 'Timeout' })
      await vi.advanceTimersByTimeAsync(30_000)
      await assertion
      expect(refreshStarted).toBe(false) // the wait was bounded; the fetch never began
      expect(getToken()).toBe('tok-1') // session kept
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      delete (navigator as unknown as Record<string, unknown>).locks
    }
  })

  // R1 n2: a FIFO cross-tab lock, so the navigator.locks path is covered by
  // committed tests, not only by reviewer probes. Abort before the grant
  // rejects the waiter without touching the lock (Web Locks spec); after
  // the grant the callback still runs to completion.
  function fifoLocksStub() {
    type Waiter = {
      opts: { signal?: AbortSignal }
      cb: () => Promise<unknown>
      res: (v: unknown) => void
      rej: (e: unknown) => void
      onAbort: () => void
      granted: boolean
    }
    const queue: Waiter[] = []
    let held = false
    const pump = () => {
      if (held) return
      const next = queue.shift()
      if (!next) return
      if (next.opts.signal?.aborted) {
        // aborted while queued: reject without ever granting (Web Locks spec)
        next.opts.signal.removeEventListener('abort', next.onAbort)
        next.rej(next.opts.signal.reason ?? new DOMException('Aborted', 'AbortError'))
        return pump()
      }
      held = true
      next.granted = true
      Promise.resolve()
        .then(next.cb)
        .then(
          (v) => {
            next.opts.signal?.removeEventListener('abort', next.onAbort)
            held = false
            next.res(v)
            pump()
          },
          (e) => {
            next.opts.signal?.removeEventListener('abort', next.onAbort)
            held = false
            next.rej(e)
            pump()
          },
        )
    }
    return {
      request: (_name: string, opts: { signal?: AbortSignal }, cb: () => Promise<unknown>) =>
        new Promise<unknown>((res, rej) => {
          const w: Waiter = {
            opts,
            cb,
            res,
            rej,
            granted: false,
            onAbort: () => {
              if (w.granted) return // abort after the grant: the lock stays held (spec)
              const i = queue.indexOf(w)
              if (i >= 0) {
                queue.splice(i, 1)
                rej(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
              }
            },
          }
          queue.push(w)
          opts.signal?.addEventListener('abort', w.onAbort, { once: true })
          pump()
        }),
    }
  }

  it('n2: navigator.locks serializes two 401 callers; the queued one skips the refresh after the rotation (W2)', async () => {
    Object.defineProperty(navigator, 'locks', { value: fifoLocksStub(), configurable: true })
    try {
      let refreshes = 0
      let resolveRefresh: ((r: Response) => void) | undefined
      mockFetch((path, init) => {
        if (path === '/api/auth/refresh') {
          refreshes++
          return new Promise<Response>((res) => {
            resolveRefresh = res
          })
        }
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization
        if (auth === 'Bearer tok-2') return jsonRes(200, { ok: true })
        return jsonRes(401, { error: 'Unauthorized' })
      })
      const p1 = api('/api/v1/x')
      const p2 = api('/api/v1/y')
      await vi.advanceTimersByTimeAsync(1) // both 401'd; p1 holds the lock, its refresh is pending
      expect(refreshes).toBe(1)
      resolveRefresh!(jsonRes(200, { did: 'did:plc:me', handle: 'me.topics.test', accessJwt: 'tok-2' }))
      await vi.advanceTimersByTimeAsync(10) // p1 settles and releases the lock; p2 is granted
      await expect(p1).resolves.toEqual({ ok: true })
      await expect(p2).resolves.toEqual({ ok: true })
      expect(refreshes).toBe(1) // p2 saw tok-2 != its sent tok-1 and did not rotate again (no 429 log-out)
    } finally {
      delete (navigator as unknown as Record<string, unknown>).locks
    }
  })

  it('n2: a caller abort while queued on the cross-tab lock rejects AbortError at once; no refresh ever starts', async () => {
    const stub = fifoLocksStub()
    Object.defineProperty(navigator, 'locks', { value: stub, configurable: true })
    try {
      // another tab holds the cross-tab lock for the whole test
      void stub.request('topics:refresh', {}, () => new Promise(() => {}))
      let refreshStarted = false
      mockFetch((path) => {
        if (path === '/api/auth/refresh') {
          refreshStarted = true
          return new Promise<Response>(() => {})
        }
        return jsonRes(401, { error: 'Unauthorized' })
      })
      const ac = new AbortController()
      const p = api('/api/v1/x', { signal: ac.signal })
      const assertion = expect(p).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(2_000) // queued behind the foreign holder
      ac.abort()
      await assertion // rejects at ~2 s, not at the 30 s budget
      expect(refreshStarted).toBe(false)
      await vi.advanceTimersByTimeAsync(60_000) // even past every budget, still no fetch
      expect(refreshStarted).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      delete (navigator as unknown as Record<string, unknown>).locks
    }
  })

  function hangingFetchLocal(): ReturnType<typeof mockFetch> {
    return mockFetch(
      (_path, init) =>
        new Promise<Response>((_res, rej) => {
          const s = init?.signal
          const abort = () => rej(new DOMException('The operation was aborted', 'AbortError'))
          if (s?.aborted) abort()
          else s?.addEventListener('abort', abort)
        }),
    )
  }
})
