import { beforeEach, describe, expect, it, vi } from 'vitest'

// W12: pin the cross-tab channel guards (W7a no-clear-broadcast on mismatch,
// W7b foreign-DID session ignored, W11 DID-scoped clear). BroadcastChannel
// is stubbed BEFORE importing ./api so the module's channel is a mock we
// can post into from a "second tab".

class MockBC {
  static instances: MockBC[] = []
  name: string
  onmessage: ((ev: MessageEvent) => void) | null = null
  posted: unknown[] = []
  constructor(name: string) {
    this.name = name
    MockBC.instances.push(this)
  }
  postMessage(msg: unknown): void {
    this.posted.push(msg)
    for (const inst of MockBC.instances) {
      if (inst !== this && inst.onmessage) inst.onmessage({ data: msg } as MessageEvent)
    }
  }
  close(): void {}
}
vi.stubGlobal('BroadcastChannel', MockBC)

const { api, currentDID, getToken, logout, setSession } = await import('./api')

// The module's channel, created at import time (after the stub).
const moduleChannel = MockBC.instances.find((i) => i.name === 'topics:auth')
if (!moduleChannel) throw new Error('module channel not created at import')

function jsonRes(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

// /api/v1/* 401s carry no WWW-Authenticate (no requireSession on that
// route — topic-service's 401 is a plain token failure, #147 R3 B1).

function channel(): MockBC {
  const c = MockBC.instances.find((i) => i.name === 'topics:auth')
  if (!c) throw new Error('module channel not created')
  return c
}

beforeEach(() => {
  sessionStorage.clear()
  // Keep only the module's channel; drop test-created "second tab"
  // channels and reset the posted log.
  MockBC.instances = [moduleChannel]
  moduleChannel.posted = []
  setSession({ did: 'did:plc:alice', handle: 'alice.topics.test', token: 'tok-1' })
  vi.stubGlobal('fetch', vi.fn())
})

describe('cross-tab channel guards (#128 W7a/W7b/W11)', () => {
  it('W7a: a DID mismatch clears this tab but broadcasts no clear', async () => {
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input) === '/api/auth/refresh') {
        return jsonRes(200, { did: 'did:plc:bob', handle: 'bob', accessJwt: 'tok-x' })
      }
      return jsonRes(401, { error: 'Unauthorized' })
    })
    await expect(api('/api/v1/x')).rejects.toMatchObject({ status: 401 })
    expect(getToken()).toBeNull() // this tab cleared
    expect(currentDID()).toBeNull()
    expect(channel().posted.some((m) => (m as { type?: string }).type === 'clear')).toBe(false)
  })

  it('a dead refresh (401) DOES broadcast clear to every tab', async () => {
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input) === '/api/auth/refresh') return jsonRes(401, { error: 'Unauthorized' })
      return jsonRes(401, { error: 'Unauthorized' })
    })
    await expect(api('/api/v1/x')).rejects.toMatchObject({ status: 401 })
    expect(getToken()).toBeNull()
    expect(channel().posted.some((m) => (m as { type?: string }).type === 'clear')).toBe(true)
  })

  it('W7b: a session broadcast for a foreign DID is ignored; same-DID is adopted', () => {
    const other = new MockBC('topics:auth') // "second tab"
    other.postMessage({ type: 'session', token: 'tok-bob', did: 'did:plc:bob', handle: 'bob' })
    expect(currentDID()).toBe('did:plc:alice')
    expect(getToken()).toBe('tok-1')
    other.postMessage({ type: 'session', token: 'tok-2', did: 'did:plc:alice', handle: 'alice.topics.test' })
    expect(getToken()).toBe('tok-2')
    expect(currentDID()).toBe('did:plc:alice')
  })

  it('W11: a clear for a foreign DID is ignored; same-DID clears; logout broadcasts its DID', async () => {
    const other = new MockBC('topics:auth')
    other.postMessage({ type: 'clear', did: 'did:plc:bob' })
    expect(getToken()).toBe('tok-1') // bob's logout must not clear alice's tab

    vi.mocked(fetch).mockResolvedValue(jsonRes(200, {}))
    await logout()
    expect(getToken()).toBeNull()
    const clearMsg = channel().posted.find((m) => (m as { type?: string }).type === 'clear') as {
      type: string
      did?: string
    }
    expect(clearMsg?.did).toBe('did:plc:alice')

    // And a same-DID clear from another tab does clear this one.
    setSession({ did: 'did:plc:alice', handle: 'alice.topics.test', token: 'tok-9' })
    other.postMessage({ type: 'clear', did: 'did:plc:alice' })
    expect(getToken()).toBeNull()
  })
})
