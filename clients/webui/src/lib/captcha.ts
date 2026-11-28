import { APIError, api } from '../api'
import { type CaptchaChallenge, encodeProof, isChallenge } from './challenge'

// CaptchaError is a proof-of-work failure the user can act on (retry),
// shown as is; other errors stay generic.
export class CaptchaError extends Error {}

// Solver finds the number that solves a challenge, or null. Async
// because the real one runs in a Worker.
export type Solver = (ch: CaptchaChallenge, signal?: AbortSignal) => Promise<number | null>

// SOLVE_TIMEOUT is the floor of the time one search may take. A full
// search costs about 0.4 µs per hash on a desktop core and 5–10× that
// on a slow phone: well under a second at the default 100k, but 20–40 s
// at MAX_NUMBER. So the ceiling grows with maxnumber (5 µs per
// candidate), and reaching it means something is wrong, not a slow
// phone (#49 review R2 F7).
export const SOLVE_TIMEOUT = 30_000

export function solveTimeout(maxnumber: number): number {
  return Math.max(SOLVE_TIMEOUT, maxnumber * 0.005)
}

// solveHere is the main-thread fallback. It loads the solver on demand,
// so it isn't in the main bundle. It blocks the tab while it runs:
// under a second at the default difficulty, which beats being unable to
// register, but long at difficulties near MAX_NUMBER.
async function solveHere(ch: CaptchaChallenge, signal?: AbortSignal): Promise<number | null> {
  const { solve } = await import('./pow')
  if (signal?.aborted) throw signal.reason
  return solve(ch)
}

// workerSolver solves in a dedicated Web Worker, terminated when it
// answers, fails, times out, or signal aborts. Where no worker can run,
// it solves on the main thread instead (solveHere). That covers a
// constructor that throws (no Worker in an old WebView), and an error
// event before any answer: how a CSP block or a worker chunk that 404s
// after a deploy actually fails (#49 review R2 F5).
export const workerSolver: Solver = (ch, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    let worker: Worker
    try {
      worker = new Worker(new URL('./pow.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      return solveHere(ch, signal).then(resolve, reject)
    }
    const done = () => {
      worker.terminate()
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const fail = (err: unknown) => {
      done()
      reject(err)
    }
    const onAbort = () => fail(signal!.reason)
    const timer = setTimeout(
      () => fail(new CaptchaError('verification timed out, please try again')),
      solveTimeout(ch.maxnumber),
    )
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.onmessage = (e: MessageEvent<number | null>) => {
      done()
      resolve(e.data)
    }
    worker.onerror = (e) => {
      e.preventDefault()
      done()
      solveHere(ch, signal).then(resolve, () => reject(new CaptchaError('verification failed, please try again')))
    }
    worker.onmessageerror = () => fail(new CaptchaError('verification failed, please try again'))
    worker.postMessage(ch)
  })

// captchaProof gets and solves a registration challenge for handle, and
// returns the X-Captcha header value. It throws the BFF's message for a
// handle it rejects, before any work is spent.
//
// It returns null, meaning "register without a proof", when the BFF
// has the captcha disabled (404), and also when the answer isn't a
// usable challenge: a BFF that predates the endpoint serves the SPA's
// index.html there, but so can a gateway error page or a captive
// portal. That sniffing is temporary: once GET /api/meta ships
// (topics-api#73, versioning step 3), features.includes("captcha")
// decides instead. The BFF alone enforces, so an enforcing one still
// refuses a proofless registration, and the caller turns that into a
// "reload" hint (proofRefused).
export async function captchaProof(
  handle: string,
  solver: Solver = workerSolver,
  signal?: AbortSignal,
): Promise<string | null> {
  let ch: unknown
  try {
    ch = await api<unknown>(`/api/auth/challenge?handle=${encodeURIComponent(handle)}`)
  } catch (e) {
    // 404: disabled. SyntaxError: a body that isn't JSON (the SPA from a
    // BFF without the endpoint). Anything else is a real failure.
    if ((e instanceof APIError && e.status === 404) || e instanceof SyntaxError) return null
    throw e
  }
  if (!isChallenge(ch)) return null
  const n = await solver(ch, signal)
  if (n === null) throw new CaptchaError('verification failed, please try again')
  return encodeProof(ch, n)
}

// proofRefused reports whether a registration sent without a proof was
// refused for the missing proof, so the UI can say what to do instead
// of echoing "request a new challenge".
export function proofRefused(e: unknown, proof: string | null): boolean {
  return proof === null && e instanceof APIError && e.code === 'CaptchaInvalid'
}
