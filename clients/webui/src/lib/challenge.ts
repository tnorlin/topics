// The registration challenge (vibe-topics #72): its wire shape, the
// checks run before any work, and the proof encoding. Kept apart from
// the solver in pow.ts so the main bundle stays small; the solver runs
// in the Worker, or is loaded on demand for the fallback.

export interface CaptchaChallenge {
  algorithm: string
  challenge: string
  maxnumber: number
  salt: string
  signature: string
}

// MAX_NUMBER bounds the search a server may ask for, the same limit the
// BFF enforces on its own config: a larger maxnumber is refused rather
// than pinning the user's CPU.
export const MAX_NUMBER = 10_000_000

// isChallenge checks a server answer before any work is spent on it.
export function isChallenge(v: unknown): v is CaptchaChallenge {
  const c = v as CaptchaChallenge | null
  return (
    !!c &&
    c.algorithm === 'SHA-256' &&
    typeof c.challenge === 'string' &&
    /^[0-9a-f]{64}$/.test(c.challenge) &&
    typeof c.salt === 'string' &&
    typeof c.signature === 'string' &&
    Number.isInteger(c.maxnumber) &&
    c.maxnumber >= 1 &&
    c.maxnumber <= MAX_NUMBER
  )
}

// encodeProof is the X-Captcha header value: base64 of the ALTCHA payload.
export function encodeProof(ch: CaptchaChallenge, number: number): string {
  return btoa(
    JSON.stringify({ algorithm: ch.algorithm, challenge: ch.challenge, number, salt: ch.salt, signature: ch.signature }),
  )
}
