// Device linking by QR (vibe-topics #205): a living device provisions a new
// browser of the same account. The QR carries only a random 256-bit secret
// s — topics://dm-link/v1/<b64url s> — and both devices derive two
// independent values from it (key separation, topics-api#135 R1 L1):
//
//   claim  = HKDF-SHA256(s, salt="", info="topics-dm-link-claim-v1") — the
//            only derived value ever sent to the server (getLink's body)
//   key    = HKDF-SHA256(s, salt="", info="topics-dm-link-key-v1") — never
//            leaves the devices; it wraps the payload
//   linkId = SHA-256(claim) — the only id the PDS stores
//
// So the PDS, the BFF and the TLS-ending edge see the claim token and the
// payload ciphertext on a claim exchange (and the hash id + ciphertext at
// rest), and none of that derives key: they can't decrypt the identity key.
// The payload wire format is pinned in topics-api pkg/atproto/dm.go:
// nonce[12] ‖ AES-256-GCM ct ‖ tag[16], aad = DMLinkQRPrefix ‖ linkId ‖ did.
//
// The constants mirror topics-api pkg/atproto/dm.go (DMLink*), which pins
// them with golden vectors; the same vectors are pinned in
// linking.test.ts here.
import { fromB64, toB64 } from './b64'

/** topics-api DMLinkIDBytes: the link id's length (SHA-256 of the claim). */
export const LINK_ID_BYTES = 32
/** topics-api DMLinkSecretBytes: the QR secret's length. */
export const LINK_SECRET_BYTES = 32
/** topics-api DMLinkClaimBytes: the claim token's length. */
export const LINK_CLAIM_BYTES = 32
/** topics-api DMMaxLinkPayloadBytes: the decoded payload cap (413 past it). */
export const LINK_MAX_PAYLOAD_BYTES = 64 << 10
/** topics-api DMLinkTTLSeconds, in ms: a link lives five minutes. */
export const LINK_TTL_MS = 300_000
/** topics-api DMLinkClaimHKDFInfo / DMLinkKeyHKDFInfo: the two HKDF info
 *  strings — the claim token goes to the server, the payload key never does. */
export const LINK_CLAIM_HKDF_INFO = 'topics-dm-link-claim-v1'
export const LINK_KEY_HKDF_INFO = 'topics-dm-link-key-v1'
/** topics-api DMLinkQRPrefix: the QR/URI scheme prefix. */
export const LINK_QR_PREFIX = 'topics://dm-link/v1/'

/** What the living device wraps into the link payload: the account identity
 *  key pair (base64) and a small header — **never the backup key**
 *  (topics-api#135 R2 L3: getBackup is session-only, so a claim thief must
 *  not get the history; after linking, the new device restores history from
 *  the backup with the recovery key). Everything inside the
 *  client-encrypted payload. */
export type LinkPayload = {
  v: 1
  identity: string
}

// The payload bytes as stored at the PDS: nonce[12] ‖ AES-256-GCM
// ciphertext ‖ tag[16], AAD-bound as above.
const IV_BYTES = 12

const enc = new TextEncoder()
const dec = new TextDecoder()

/** base64url without padding — the QR code's alphabet. */
export function toB64Url(bytes: Uint8Array): string {
  return toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Inverse of toB64Url, tolerating padding. Throws on non-base64 input. */
export function fromB64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  return fromB64(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
}

/** A fresh random 256-bit QR secret. */
export function generateLinkSecret(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(LINK_SECRET_BYTES))
}

// HKDF-SHA256 with an empty salt, which is RFC 5869's nil salt — and what
// Go's hkdf with nil salt computes — so webui and server derive the same
// values (the golden vectors below pin them).
async function hkdf(secret: Uint8Array, info: string, bytes: number): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', secret as BufferSource, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) },
      base,
      bytes * 8,
    ),
  )
}

/** topics-api DMLinkClaimFromSecret: the claim token, the only derived
 *  value ever sent to the server. */
export async function claimOf(secret: Uint8Array): Promise<Uint8Array> {
  return hkdf(secret, LINK_CLAIM_HKDF_INFO, LINK_CLAIM_BYTES)
}

/** topics-api DMLinkKeyFromSecret: the payload key. Never sent anywhere. */
export async function keyOf(secret: Uint8Array): Promise<Uint8Array> {
  return hkdf(secret, LINK_KEY_HKDF_INFO, 32)
}

/** topics-api DMLinkIDFromClaim: the link id is SHA-256 of the claim token. */
export async function linkIdOfClaim(claim: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', claim as BufferSource))
}

/** topics-api DMLinkIDFromSecret: the link id a putLink stores for a QR
 *  secret. */
export async function linkIdOf(secret: Uint8Array): Promise<Uint8Array> {
  return linkIdOfClaim(await claimOf(secret))
}

/** The code the living device shows as a QR (and for manual entry):
 *  topics://dm-link/v1/<b64url secret> — the id is derived from the
 *  secret, so it isn't in the code. */
export function linkUri(secret: Uint8Array): string {
  return `${LINK_QR_PREFIX}${toB64Url(secret)}`
}

/** Parses a scanned or pasted link code, returning the QR secret. Throws
 *  on anything that isn't a well-formed one — a wrong-shaped code never
 *  reaches the PDS, whose getLink answers every failure the same anyway. */
export function parseLinkCode(code: string): { secret: Uint8Array } {
  const s = code.trim()
  if (!s.startsWith(LINK_QR_PREFIX)) throw new Error('not a topics link code')
  const rest = s.slice(LINK_QR_PREFIX.length)
  if (rest.includes(':')) throw new Error('a link code is just the secret')
  let secret: Uint8Array
  try {
    secret = fromB64Url(rest)
  } catch {
    throw new Error('a link code is base64url')
  }
  if (secret.length !== LINK_SECRET_BYTES) throw new Error('a link code carries a 32-byte secret')
  return { secret }
}

// The AAD: prefix ‖ linkId ‖ account DID, in this order (topics-api
// dmlinkAAD), binding the payload to this link and account.
async function linkAad(secret: Uint8Array, did: string): Promise<Uint8Array> {
  const id = await linkIdOf(secret)
  const out = new Uint8Array(enc.encode(LINK_QR_PREFIX).length + id.length + enc.encode(did).length)
  out.set(enc.encode(LINK_QR_PREFIX), 0)
  out.set(id, enc.encode(LINK_QR_PREFIX).length)
  out.set(enc.encode(did), enc.encode(LINK_QR_PREFIX).length + id.length)
  return out
}

/** Wraps the payload for putLink (topics-api DMLinkSealPayload): JSON,
 *  AES-256-GCM under the payload key, returned as nonce‖ct‖tag. Throws past
 *  LINK_MAX_PAYLOAD_BYTES. */
export async function wrapLinkPayload(secret: Uint8Array, did: string, payload: LinkPayload): Promise<Uint8Array> {
  return wrapLinkPayloadWithNonce(secret, did, crypto.getRandomValues(new Uint8Array(IV_BYTES)), payload)
}

/** wrapLinkPayload with a fixed nonce, so tests can pin the golden vector
 *  shared with topics-api's dm_test.go. */
export async function wrapLinkPayloadWithNonce(
  secret: Uint8Array,
  did: string,
  nonce: Uint8Array,
  payload: LinkPayload,
): Promise<Uint8Array> {
  if (secret.length !== LINK_SECRET_BYTES) throw new Error('the link secret is 32 bytes')
  if (nonce.length !== IV_BYTES) throw new Error('the nonce is 12 bytes')
  const key = await crypto.subtle.importKey(
    'raw',
    (await keyOf(secret)) as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  )
  const plain = enc.encode(JSON.stringify(payload))
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: (await linkAad(secret, did)) as BufferSource },
      key,
      plain as BufferSource,
    ),
  )
  const out = new Uint8Array(IV_BYTES + ct.length)
  out.set(nonce, 0)
  out.set(ct, IV_BYTES)
  if (out.length > LINK_MAX_PAYLOAD_BYTES) throw new Error('the link payload is over the 64 KiB cap')
  return out
}

/** Opens a claimed payload (topics-api DMLinkOpenPayload): only the QR
 *  secret derives the key, so a wrong secret, another account (AAD) or any
 *  tampering fails the GCM check. Throws on a payload that isn't v1. */
export async function unwrapLinkPayload(secret: Uint8Array, did: string, stored: Uint8Array): Promise<LinkPayload> {
  if (secret.length !== LINK_SECRET_BYTES) throw new Error('the link secret is 32 bytes')
  if (stored.length <= IV_BYTES) throw new Error('the link payload is truncated')
  const key = await crypto.subtle.importKey(
    'raw',
    (await keyOf(secret)) as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  )
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: stored.subarray(0, IV_BYTES) as BufferSource,
        additionalData: (await linkAad(secret, did)) as BufferSource,
      },
      key,
      stored.subarray(IV_BYTES) as BufferSource,
    ),
  )
  const payload = JSON.parse(dec.decode(plain)) as LinkPayload
  if (payload.v !== 1) throw new Error(`link payload version ${payload.v} isn't supported`)
  return payload
}
