import { beforeEach, describe, expect, it, vi } from 'vitest'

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
    expect(localStorage.getItem('vibe.mediaPickerToken.device')).toBeNull()
    expect(sessionStorage.getItem('vibe.mediaPickerToken')).toBeNull()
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
