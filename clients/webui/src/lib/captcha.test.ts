import { afterEach, describe, expect, it, vi } from 'vitest'
import { APIError } from '../api'
import { CaptchaError, captchaProof, proofRefused, SOLVE_TIMEOUT, solveTimeout, workerSolver } from './captcha'

const challenge = { algorithm: 'SHA-256', challenge: 'a'.repeat(64), maxnumber: 1000, salt: 's?expires=1', signature: 'b'.repeat(64) }

function respond(status: number, body: unknown, json = true) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      json
        ? new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
        : new Response(String(body), { status, headers: { 'Content-Type': 'text/html' } }),
    ),
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('captchaProof', () => {
  it('asks for a challenge bound to the handle and returns the encoded proof', async () => {
    respond(200, challenge)
    const solver = vi.fn(async () => 7)
    const proof = await captchaProof('Al ice', solver)
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe('/api/auth/challenge?handle=Al%20ice')
    expect(solver).toHaveBeenCalledWith(challenge, undefined)
    expect(JSON.parse(atob(proof!)).number).toBe(7)
  })

  it('returns null when the BFF has the captcha disabled', async () => {
    respond(404, { error: 'NotFound' })
    expect(await captchaProof('alice', vi.fn())).toBeNull()
  })

  it('returns null when an older BFF answers with the SPA instead of a challenge', async () => {
    respond(200, '<!doctype html><html></html>', false)
    const solver = vi.fn()
    expect(await captchaProof('alice', solver)).toBeNull()
    expect(solver).not.toHaveBeenCalled()
  })

  it('rethrows other failures instead of skipping the proof', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down') }))
    await expect(captchaProof('alice', vi.fn())).rejects.toThrow('network down')
  })

  it("surfaces the BFF's handle error before any work", async () => {
    respond(400, { error: 'BadRequest', message: 'handle must be at least 3 characters' })
    const solver = vi.fn()
    await expect(captchaProof('x', solver)).rejects.toEqual(
      new APIError(400, 'handle must be at least 3 characters', 'BadRequest', { error: 'BadRequest', message: 'handle must be at least 3 characters' }),
    )
    expect(solver).not.toHaveBeenCalled()
  })

  it('fails visibly when no number solves the challenge', async () => {
    respond(200, challenge)
    await expect(captchaProof('alice', async () => null)).rejects.toThrow(/verification failed/)
  })
})

describe('captchaProof bounds (R1 F2)', () => {
  it('spends no work on a challenge outside the client bounds', async () => {
    respond(200, { ...challenge, maxnumber: 1e9 })
    const solver = vi.fn()
    expect(await captchaProof('alice', solver)).toBeNull()
    expect(solver).not.toHaveBeenCalled()
  })
})

// A Worker double: records the instance so a test can play its events.
class FakeWorker {
  static last: FakeWorker
  terminated = false
  sent: unknown[] = []
  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: ((e: ErrorEvent) => void) | null = null
  onmessageerror: ((e: MessageEvent) => void) | null = null
  constructor() {
    FakeWorker.last = this
  }
  postMessage(m: unknown) {
    this.sent.push(m)
  }
  terminate() {
    this.terminated = true
  }
}

describe('workerSolver (R1 F3)', () => {
  it('resolves with the worker answer and terminates it', async () => {
    vi.stubGlobal('Worker', FakeWorker)
    const p = workerSolver(challenge)
    // R2 F6: the challenge must actually reach the worker.
    expect(FakeWorker.last.sent).toEqual([challenge])
    FakeWorker.last.onmessage!({ data: 42 } as MessageEvent)
    expect(await p).toBe(42)
    expect(FakeWorker.last.terminated).toBe(true)
  })
  // R2 F5: a CSP block or a 404 for the worker chunk arrives as an error
  // event, not a constructor throw; it falls back to the main thread.
  it('falls back to the main thread when the worker fails to load', async () => {
    vi.stubGlobal('Worker', FakeWorker)
    const p = workerSolver({ ...challenge, maxnumber: 10 })
    const ev = new Event('error') as ErrorEvent
    FakeWorker.last.onerror!(ev)
    expect(await p).toBeNull() // a full (bounded) search on this thread
    expect(FakeWorker.last.terminated).toBe(true)
  })
  // R2 F7: the ceiling grows with the difficulty.
  it('scales the timeout with maxnumber', async () => {
    expect(solveTimeout(100_000)).toBe(SOLVE_TIMEOUT)
    expect(solveTimeout(10_000_000)).toBe(50_000)
    vi.useFakeTimers()
    vi.stubGlobal('Worker', FakeWorker)
    let settled = false
    const p = workerSolver({ ...challenge, maxnumber: 10_000_000 }).finally(() => (settled = true))
    const assertion = expect(p).rejects.toThrow(/timed out/)
    await vi.advanceTimersByTimeAsync(SOLVE_TIMEOUT)
    expect(settled).toBe(false) // a slow phone at the cap is still searching
    await vi.advanceTimersByTimeAsync(50_000 - SOLVE_TIMEOUT)
    await assertion
  })
  it('rejects on messageerror instead of hanging', async () => {
    vi.stubGlobal('Worker', FakeWorker)
    const p = workerSolver(challenge)
    FakeWorker.last.onmessageerror!({} as MessageEvent)
    await expect(p).rejects.toBeInstanceOf(CaptchaError)
    expect(FakeWorker.last.terminated).toBe(true)
  })
  it('times out and terminates the worker', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('Worker', FakeWorker)
    const p = workerSolver(challenge)
    const assertion = expect(p).rejects.toThrow(/timed out/)
    vi.advanceTimersByTime(SOLVE_TIMEOUT)
    await assertion
    expect(FakeWorker.last.terminated).toBe(true)
  })
  it('stops on abort, and never starts when already aborted', async () => {
    vi.stubGlobal('Worker', FakeWorker)
    const ctl = new AbortController()
    const p = workerSolver(challenge, ctl.signal)
    ctl.abort()
    await expect(p).rejects.toBeDefined()
    expect(FakeWorker.last.terminated).toBe(true)
    const started = FakeWorker.last
    await expect(workerSolver(challenge, ctl.signal)).rejects.toBeDefined()
    expect(FakeWorker.last).toBe(started)
  })
  it('solves on the main thread when no worker can be created', async () => {
    vi.stubGlobal('Worker', class {
      constructor() {
        throw new Error('blocked by CSP worker-src')
      }
    })
    // 'a'.repeat(64) is not sha256 of any small salt + n: a full search, then null.
    expect(await workerSolver({ ...challenge, maxnumber: 10 })).toBeNull()
  })
})

describe('proofRefused (R1 F4)', () => {
  it('is true only for a CaptchaInvalid answer to a proofless submit', () => {
    const refused = new APIError(400, 'verification failed, request a new challenge', 'CaptchaInvalid')
    expect(proofRefused(refused, null)).toBe(true)
    expect(proofRefused(refused, 'proof')).toBe(false)
    expect(proofRefused(new APIError(409, 'handle taken', 'Conflict'), null)).toBe(false)
    expect(proofRefused(new Error('x'), null)).toBe(false)
  })
  it('reads the code from the error body', async () => {
    respond(400, { error: 'CaptchaInvalid', message: 'verification failed, request a new challenge' })
    const { api } = await import('../api')
    await expect(api('/api/auth/register', { method: 'POST' })).rejects.toMatchObject({ code: 'CaptchaInvalid', status: 400 })
  })
})
