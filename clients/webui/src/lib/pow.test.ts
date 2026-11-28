// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { type CaptchaChallenge, encodeProof, Hasher, isChallenge, MAX_NUMBER, sha256, solve } from './pow'

// A challenge issued by the real topics-frontend BFF (Captcha.issue,
// maxnumber 1000, far-future expiry), so this pins the wire format the
// Go verifier expects, not one we invented on this side.
const fromBFF: CaptchaChallenge = {"algorithm":"SHA-256","challenge":"24fba98b4f9bffabea86261313ca778beb5b9a3f1ff78c379fe17c650ac085ec","maxnumber":1000,"salt":"91d678cb3940f48b85c46fe8fc7207e4?expires=4946479002\u0026h=73a86ce596a48256dd6ada44f9a0e9fa","signature":"14f42afc2ad8164669f8aa19ee1c12f0f2fee99308f7d36b6b6e6541cca15e3e"}

describe('solve', () => {
  it('finds the number the BFF hashed', async () => {
    const n = solve(fromBFF)
    expect(n).not.toBeNull()
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fromBFF.salt + n))
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
    expect(hex).toBe(fromBFF.challenge)
  })
  it('gives up beyond maxnumber and on unknown algorithms', async () => {
    expect(solve({ ...fromBFF, maxnumber: 1, challenge: 'f'.repeat(64) })).toBeNull()
    expect(solve({ ...fromBFF, maxnumber: MAX_NUMBER + 1 })).toBeNull()
    expect(solve({ ...fromBFF, algorithm: 'SHA-1' })).toBeNull()
    expect(solve({ ...fromBFF, challenge: 'not-hex' })).toBeNull()
  })
})

describe('Hasher', () => {
  // R1 F1: the midstate path must agree with the one-shot oracle for
  // every salt length around the block edges, and across the digit
  // counts where the padding is rewritten (9→10, 99→100, …).
  it('agrees with sha256 for salt + n at every boundary', () => {
    const enc = new TextEncoder()
    const ns = [0, 1, 9, 10, 11, 99, 100, 999, 1000, 9999, 10000, 99999, 100000, 1234567, 10000000]
    for (const len of [0, 1, 45, 46, 47, 53, 54, 55, 56, 63, 64, 65, 86, 119, 120, 127, 128, 200]) {
      const salt = 'x'.repeat(len)
      const h = new Hasher(enc.encode(salt))
      for (const n of ns) {
        h.hash(n)
        const got = new Uint8Array(32)
        const v = new DataView(got.buffer)
        h.state.forEach((w, i) => v.setUint32(i * 4, w))
        expect(got, `salt ${len}, n ${n}`).toEqual(sha256(enc.encode(salt + n)))
      }
    }
  })
  it('agrees after the digit count goes back down', () => {
    const enc = new TextEncoder()
    const h = new Hasher(enc.encode('s'.repeat(50)))
    h.hash(123456)
    h.hash(7)
    const got = new Uint8Array(32)
    h.state.forEach((w, i) => new DataView(got.buffer).setUint32(i * 4, w))
    expect(got).toEqual(sha256(enc.encode('s'.repeat(50) + 7)))
  })
})

describe('isChallenge', () => {
  // R1 F2: a server can't make the client search without bound.
  it('accepts the BFF challenge and rejects anything out of bounds', () => {
    expect(isChallenge(fromBFF)).toBe(true)
    expect(isChallenge({ ...fromBFF, maxnumber: MAX_NUMBER })).toBe(true)
    for (const bad of [
      { ...fromBFF, maxnumber: MAX_NUMBER + 1 },
      { ...fromBFF, maxnumber: 1e9 },
      { ...fromBFF, maxnumber: 0 },
      { ...fromBFF, maxnumber: 1.5 },
      { ...fromBFF, algorithm: 'SHA-1' },
      { ...fromBFF, challenge: 'A'.repeat(64) },
      { ...fromBFF, challenge: 'f'.repeat(63) },
      { ...fromBFF, salt: 1 },
      null,
      '<!doctype html>',
    ]) {
      expect(isChallenge(bad), JSON.stringify(bad)).toBe(false)
    }
  })
})

describe('sha256', () => {
  it('matches crypto.subtle at every padding boundary', async () => {
    // 0, one byte, 55/56 (the length field no longer fits), 63/64/65
    // (block edges), and a multi-block input.
    for (const len of [0, 1, 55, 56, 63, 64, 65, 119, 120, 200]) {
      const msg = new Uint8Array(len).map((_, i) => (i * 31 + len) & 0xff)
      const want = new Uint8Array(await crypto.subtle.digest('SHA-256', msg))
      expect(sha256(msg), `length ${len}`).toEqual(want)
    }
  })
  it('matches the FIPS 180-2 "abc" vector', () => {
    const hex = [...sha256(new TextEncoder().encode('abc'))].map((b) => b.toString(16).padStart(2, '0')).join('')
    expect(hex).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('encodeProof', () => {
  it('is base64 of the ALTCHA payload', () => {
    const decoded = JSON.parse(atob(encodeProof(fromBFF, 42)))
    expect(decoded).toEqual({
      algorithm: 'SHA-256',
      challenge: fromBFF.challenge,
      number: 42,
      salt: fromBFF.salt,
      signature: fromBFF.signature,
    })
  })
})
