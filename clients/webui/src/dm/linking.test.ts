// @vitest-environment node
/// <reference types="node" />
// The device-link derivation and payload format (vibe-topics #205, key
// separation per topics-api#135 R1 L1): the constants pinned against
// topics-api, the golden vectors shared with topics-api's dm_test.go (the
// QR secret never reaches the server; only the claim token does), the wrap
// round-trip (and that nothing the server sees opens it), and the code's
// parse cases.
import { describe, expect, it } from 'vitest'
import { toB64 } from './b64'
import {
  claimOf,
  fromB64Url,
  generateLinkSecret,
  keyOf,
  LINK_CLAIM_BYTES,
  LINK_CLAIM_HKDF_INFO,
  LINK_ID_BYTES,
  LINK_KEY_HKDF_INFO,
  LINK_MAX_PAYLOAD_BYTES,
  LINK_QR_PREFIX,
  LINK_SECRET_BYTES,
  LINK_TTL_MS,
  linkIdOf,
  linkIdOfClaim,
  linkUri,
  parseLinkCode,
  toB64Url,
  unwrapLinkPayload,
  wrapLinkPayload,
  wrapLinkPayloadWithNonce,
  type LinkPayload,
} from './linking'

const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const enc = new TextEncoder()

const identity = toB64(crypto.getRandomValues(new Uint8Array(64)))
const payload: LinkPayload = { v: 1, identity }

describe('device link constants (pinned to topics-api pkg/atproto/dm.go)', () => {
  it('match the contract', () => {
    expect(LINK_ID_BYTES).toBe(32) // DMLinkIDBytes
    expect(LINK_SECRET_BYTES).toBe(32) // DMLinkSecretBytes
    expect(LINK_CLAIM_BYTES).toBe(32) // DMLinkClaimBytes
    expect(LINK_MAX_PAYLOAD_BYTES).toBe(64 << 10) // DMMaxLinkPayloadBytes
    expect(LINK_TTL_MS).toBe(300_000) // DMLinkTTLSeconds
    expect(LINK_CLAIM_HKDF_INFO).toBe('topics-dm-link-claim-v1') // DMLinkClaimHKDFInfo
    expect(LINK_KEY_HKDF_INFO).toBe('topics-dm-link-key-v1') // DMLinkKeyHKDFInfo
    expect(LINK_QR_PREFIX).toBe('topics://dm-link/v1/') // DMLinkQRPrefix
  })
})

describe('key separation golden vectors (shared with topics-api dm_test.go)', () => {
  // The same fixed secret as the Go test; regenerate both together if the
  // derivation ever changes.
  const secret = enc.encode('0123456789abcdef0123456789abcdef')

  it('s → claim, key, linkId match the pinned hex', async () => {
    expect(toHex(await claimOf(secret))).toBe('680d43942c4f6cc0255c2807d5e7e0e1d2ad0fd2efee6868aed16869415f6701')
    expect(toHex(await keyOf(secret))).toBe('88b46e20eb20070f6f4b8d5187790c6ee10a4430244c9ba914ba51181712bdb7')
    expect(toHex(await linkIdOf(secret))).toBe('562b23e0e404ce0f5b2a3709c26494dd56f567eee5cc299c5e3b07c23fb44371')
    // linkId = SHA-256(claim), and the claim token is not the secret: the
    // separation the server relies on.
    const claim = await claimOf(secret)
    expect(toHex(await linkIdOfClaim(claim))).toBe(toHex(await linkIdOf(secret)))
    expect(claim).not.toEqual(secret)
    expect(await keyOf(secret)).not.toEqual(claim)
  })

  it('the sealed payload matches the pinned vector (nonce, AAD, key)', async () => {
    const did = 'did:plc:alice'
    const nonce = new Uint8Array(12).fill(0xab)
    const p: LinkPayload = { v: 1, identity: 'aWRlbnRpdHk=' }
    const sealed = await wrapLinkPayloadWithNonce(secret, did, nonce, p)
    expect(toHex(sealed)).toBe(
      'abababababababababababab4156a101cc225e9762a22338f7d5243676c4655b5c99b516e96b500e630f4650702bb1d4a36c26d69183e1558040ca300d',
    )
  })
})

describe('link code', () => {
  it('the code is prefix:secret (the id is derived, not carried)', () => {
    const secret = generateLinkSecret()
    expect(secret).toHaveLength(32)
    const code = linkUri(secret)
    expect(code).toBe(`${LINK_QR_PREFIX}${toB64Url(secret)}`)
    expect(parseLinkCode(code)).toEqual({ secret })
    expect(parseLinkCode(`  ${code}\n`)).toEqual({ secret }) // pasted with whitespace
  })

  it('b64url round-trips and strips padding', () => {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    const s = toB64Url(bytes)
    expect(s).not.toMatch(/[+/=]/)
    expect(fromB64Url(s)).toEqual(bytes)
    expect(fromB64Url(s + '=')).toEqual(bytes) // tolerates padding
  })

  it('rejects malformed codes before any network call', () => {
    const code = linkUri(generateLinkSecret())
    expect(() => parseLinkCode('https://example.com/x')).toThrow(/not a topics link code/)
    expect(() => parseLinkCode(`${code}:extra`)).toThrow(/just the secret/)
    expect(() => parseLinkCode(`${LINK_QR_PREFIX}${toB64Url(new Uint8Array(16))}`)).toThrow(/32-byte/)
    expect(() => parseLinkCode(`${LINK_QR_PREFIX}!!!`)).toThrow()
    expect(() => parseLinkCode(code)).not.toThrow()
  })
})

describe('link payload wrap', () => {
  const did = 'did:plc:me'

  it('round-trips, and only the QR secret opens it', async () => {
    const secret = generateLinkSecret()
    const stored = await wrapLinkPayload(secret, did, payload)
    expect(stored.length).toBeLessThanOrEqual(LINK_MAX_PAYLOAD_BYTES)
    // The stored bytes are ciphertext: no identity plaintext in them.
    expect(new TextDecoder('latin1').decode(stored)).not.toContain(identity.slice(0, 16))
    await expect(unwrapLinkPayload(secret, did, stored)).resolves.toEqual(payload)
  })

  it('uses a fresh random nonce per wrap: two wraps of the same input differ but both open', async () => {
    // Kills the all-zero-nonce mutant (topics-webui#89 W2, same check the
    // api added for #135 N1).
    const secret = generateLinkSecret()
    const a = await wrapLinkPayload(secret, did, payload)
    const b = await wrapLinkPayload(secret, did, payload)
    expect(a).not.toEqual(b)
    await expect(unwrapLinkPayload(secret, did, a)).resolves.toEqual(payload)
    await expect(unwrapLinkPayload(secret, did, b)).resolves.toEqual(payload)
  })

  it('a wrong secret, another account, or a flipped bit fails the GCM check', async () => {
    const secret = generateLinkSecret()
    const stored = await wrapLinkPayload(secret, did, payload)
    await expect(unwrapLinkPayload(generateLinkSecret(), did, stored)).rejects.toThrow()
    await expect(unwrapLinkPayload(secret, 'did:plc:mallory', stored)).rejects.toThrow() // AAD binds the account
    const tampered = stored.slice()
    tampered[tampered.length - 1] ^= 1
    await expect(unwrapLinkPayload(secret, did, tampered)).rejects.toThrow()
    const flippedNonce = stored.slice()
    flippedNonce[0] ^= 1
    await expect(unwrapLinkPayload(secret, did, flippedNonce)).rejects.toThrow()
    await expect(unwrapLinkPayload(secret, did, stored.subarray(0, 8))).rejects.toThrow(/truncated/)
  })

  it('nothing the server receives opens the payload (the review probe)', async () => {
    // The PDS/BFF/edge see, per claim exchange: the claim token in the
    // getLink body, the link id, and the payload ciphertext — plus the
    // stored row. None of them may derive the payload key.
    const secret = generateLinkSecret()
    const claim = await claimOf(secret)
    const id = await linkIdOfClaim(claim)
    const stored = await wrapLinkPayload(secret, did, payload)
    const key = await keyOf(secret)
    for (const seen of [claim, id, stored]) {
      expect(seen).not.toEqual(key)
      await expect(unwrapLinkPayload(seen as Uint8Array, did, stored)).rejects.toThrow()
    }
    // And the claim token is not the secret, on the wire either.
    expect(linkUri(secret)).not.toContain(toB64Url(claim))
  })

  it('the payload is the identity pair and a header only, and refuses other versions', async () => {
    // api#135 R2 L3: never the backup key — getBackup is session-only, so a
    // claim thief must not get the history from the payload.
    const secret = generateLinkSecret()
    const stored = await wrapLinkPayload(secret, did, payload)
    const opened = await unwrapLinkPayload(secret, did, stored)
    expect(opened).toEqual({ v: 1, identity })
    // Assert on the keys, not the stringified value: identity is random
    // base64 and can contain /backup|key|wrap/i by chance, which flaked
    // this assertion (vibe-topics #218).
    expect(Object.keys(opened).sort()).toEqual(['identity', 'v'])
    const other = await wrapLinkPayload(secret, did, { v: 2, identity } as unknown as LinkPayload)
    await expect(unwrapLinkPayload(secret, did, other)).rejects.toThrow(/version 2/)
  })

  it('refuses a secret of the wrong length', async () => {
    await expect(wrapLinkPayload(new Uint8Array(16), did, payload)).rejects.toThrow(/32 bytes/)
    await expect(unwrapLinkPayload(new Uint8Array(16), did, new Uint8Array(64))).rejects.toThrow(/32 bytes/)
  })
})
