// Encrypted backup and restore (design §6a, vibe-topics #155 part 2c).
//
// The blob is opaque to the PDS (`pds_dm_backups`, one per account). Its
// layout, all integers big-endian:
//
//   magic "TDBKUP01" | u32 headerLen | header JSON (UTF-8) | chunk ciphertexts
//
//   header  = { v: 1, wraps: Wrap[], manifest: { iv, ct } }   (base64 fields)
//   manifest = { size, chunks: [{ iv, len }] }                 (JSON, encrypted
//             under the backup key, so the chunk table is authenticated)
//
// The payload (the account identity key pair, the history, the contacts'
// identity keys and verification state, display settings) is JSON, split
// into 1 MiB chunks, each AES-256-GCM under the random 256-bit backup key
// with its chunk index as associated data — so reordering or truncating
// fails. The manifest is itself encrypted under the backup key and carried
// in the header, and chunk-level delta upload can reuse the chunk table
// later without a format change (design §6a). Note the format is chunked,
// but this implementation still buffers the whole payload while sealing
// (about 3× its size at peak): fine at the typical ~3 MB history, and
// streaming is a later change.
//
// The backup key is stored only wrapped, once per way back in: a recovery
// key (always) and later one wrap per PRF-capable passkey (#147). The wraps
// live in the header, so the PDS learns nothing about them. A password-
// derived key is rejected by the design: anyone holding the blob could
// brute-force it offline.
import { fromB64, toB64 } from './b64'
import type { Message } from './vault'

/** topics-api DMMaxBackupBytes: the decoded blob cap (413 TooLarge past it). */
export const BACKUP_MAX_BYTES = 50 << 20
/** The plaintext size of one backup chunk (topics-api DMBackupChunkBytes). */
export const CHUNK_BYTES = 1 << 20
const MAGIC = 'TDBKUP01'

export type BackupContact = {
  did: string
  identityKey: string
  /** When this account first saw this key (ms); merged across copies by
   *  min. The merge picks the newest key, so a stale first-use key can't
   *  beat a newer accepted one (#79 B1, C1). */
  keySince: number
  /** Safety number accepted. */
  verified: boolean
}

export type BackupPayload = {
  v: 1
  /** The account identity key pair (base64): a restored browser joins as a
   * device of the same identity. Never the device keys, sessions or
   * prekeys — a backup can't replay or fork a session. */
  identity: string
  /** The message history, per conversation (the contact's DID). */
  history: Record<string, Message[]>
  /** Each contact's account identity key and verification state, so a
   * restore doesn't silently re-trust everyone. */
  contacts: BackupContact[]
  /** Per conversation, the time before which its history was pruned (the
   * 50 MiB cap's only remedy). Applied after every merge, so an older copy
   * can't bring pruned messages back at a 412 (#79 B2). */
  prunedBefore?: Record<string, number>
  /** Display settings; opaque to the server. */
  settings?: Record<string, unknown>
}

export type Wrap = { kind: 'recovery'; salt: string; iv: string; ct: string }
// Once #147 lands: { kind: 'prf'; credentialId: string; salt: string; iv: string; ct: string }.

type Header = { v: 1; wraps: Wrap[]; manifest: { iv: string; ct: string } }
type Manifest = { size: number; chunks: { iv: string; len: number }[] }

const enc = new TextEncoder()
const dec = new TextDecoder()

const aad = (s: string) => enc.encode(s)
const chunkAad = (i: number) => aad(`topics-dm-backup-chunk-v1\0${i}`)
const manifestAad = aad('topics-dm-backup-manifest-v1')
const keyWrapAad = aad('topics-dm-backup-key-v1')
const wrapInfo = (kind: string) => aad(`topics-dm-backup-wrap-v1\0${kind}`)

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

async function encrypt(key: CryptoKey, iv: Uint8Array, dataAad: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: dataAad as BufferSource }, key, plain as BufferSource))
}

async function decrypt(key: CryptoKey, iv: Uint8Array, dataAad: Uint8Array, ct: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: dataAad as BufferSource }, key, ct as BufferSource))
}

/** HKDF-SHA256 to an AES-GCM key, so each wrap derives its own key. */
async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** HKDF-SHA256 to raw bytes (an HMAC key for the chunk IVs below). */
async function hkdfBits(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource },
    base,
    bytes * 8,
  ))
}

// --- the recovery key -----------------------------------------------------

/** A fresh random 256-bit recovery key. */
export function newRecoveryKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32))
}

/** 64 hex characters in groups of four, to show once and keep offline. */
export function formatRecoveryKey(key: Uint8Array): string {
  if (key.length !== 32) throw new Error('a recovery key is 32 bytes')
  return [...key].map((b) => b.toString(16).padStart(2, '0')).join('').replace(/.{4}/g, '$& ').trim()
}

/** Parses the shown form, tolerating spaces, dashes and case. */
export function parseRecoveryKey(s: string): Uint8Array {
  const hex = s.replace(/[\s-]/g, '').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('the recovery key is 64 hex characters, in groups of four')
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

// --- wrapping the backup key ----------------------------------------------

async function wrapBackupKey(backupKey: Uint8Array, kind: 'recovery', secret: Uint8Array): Promise<Wrap> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await hkdf(secret, salt, wrapInfo(kind))
  return { kind, salt: toB64(salt), iv: toB64(iv), ct: toB64(await encrypt(key, iv, keyWrapAad, backupKey)) }
}

async function unwrapBackupKey(wrap: Wrap, secret: Uint8Array): Promise<Uint8Array> {
  const key = await hkdf(secret, fromB64(wrap.salt), wrapInfo(wrap.kind))
  try {
    return await decrypt(key, fromB64(wrap.iv), keyWrapAad, fromB64(wrap.ct))
  } catch {
    throw new Error('that key doesn\'t open this backup')
  }
}

// --- seal / open ------------------------------------------------------------

/** A fresh backup key with its recovery-key wrap, and the recovery key
 *  itself — shown once at backup setup, then only the user holds it. */
export async function newBackupKeyWithRecovery(): Promise<{ backupKey: Uint8Array; recoveryKey: Uint8Array; wrap: Wrap }> {
  const backupKey = crypto.getRandomValues(new Uint8Array(32))
  const recoveryKey = newRecoveryKey()
  return { backupKey, recoveryKey, wrap: await wrapBackupKey(backupKey, 'recovery', recoveryKey) }
}

/** Encrypts the payload under a fresh backup key, wrapped by the recovery
 *  key. Throws when the blob would pass maxBytes (the 50 MiB cap by
 *  default): the user prunes old conversations first (design §6a). */
export async function sealBackup(payload: BackupPayload, recoveryKey: Uint8Array, maxBytes = BACKUP_MAX_BYTES): Promise<Uint8Array> {
  const backupKey = crypto.getRandomValues(new Uint8Array(32))
  return sealBackupWithWraps(payload, backupKey, [await wrapBackupKey(backupKey, 'recovery', recoveryKey)], maxBytes)
}

/** Encrypts under an existing backup key with its existing wraps (the
 *  recovery key isn't needed again — it was shown once at setup). */
export async function sealBackupWithWraps(payload: BackupPayload, backupKey: Uint8Array, wraps: Wrap[], maxBytes = BACKUP_MAX_BYTES): Promise<Uint8Array> {
  return (await sealBackupParts(payload, backupKey, wraps, maxBytes)).blob
}

/** One chunk of a sealed backup, for putBackupDelta (#204): the sha256 hex
 *  of its stored bytes (the ciphertext, as it sits in the blob) and those
 *  bytes. */
export type BackupChunkPart = { hash: string; ct: Uint8Array }

/** A sealed backup split the way putBackupDelta wants it (#204): header is
 *  the blob's bytes up to the first chunk (magic, length, header JSON),
 *  chunks the chunk ciphertexts in order. */
export type BackupParts = { blob: Uint8Array; header: Uint8Array; chunks: BackupChunkPart[] }

/** sha256 hex of b — the chunk hash putBackupDelta carries. */
export async function sha256Hex(b: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', b as BufferSource)
  return toHex(new Uint8Array(d))
}

const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')

// chunkIv derives deterministic per-chunk IVs so a delta upload can skip
// unchanged chunks (#204); see its docblock for the exact construction and
// why the chunk index must be in it.
const chunkIvSalt = enc.encode('topics-dm-backup-chunk-iv-salt-v1')
const chunkIvInfo = enc.encode('topics-dm-backup-chunk-iv-v1')

/** The HMAC key every chunk IV derives from: HKDF(backupKey, chunkIvSalt,
 *  chunkIvInfo), so the IVs are bound to the backup key, not just to a
 *  public label (#204 R1 W1). */
async function chunkIvKey(backupKey: Uint8Array): Promise<CryptoKey> {
  const raw = await hkdfBits(backupKey, chunkIvSalt, chunkIvInfo, 32)
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
}

/** A chunk's IV, SIV-style: HMAC-SHA256(ivKey, u32be(index) ‖ plaintext)[:12].
 *  The index is part of the IV input, so an IV repeats only for the same
 *  index and plaintext — which means the same AAD and an identical
 *  ciphertext, and deterministic encryption of identical inputs is safe.
 *  Without the index, content moving by exactly one chunk would reuse
 *  (key, IV) under a different AAD: GCM nonce reuse, from which the
 *  authentication key H is recoverable (Joux's "forbidden attack") and
 *  chunks can be forged by anyone holding both versions (#204 R1 W1). */
async function chunkIv(ivKey: CryptoKey, i: number, plain: Uint8Array): Promise<Uint8Array> {
  const buf = new Uint8Array(4 + plain.length)
  new DataView(buf.buffer).setUint32(0, i, false)
  buf.set(plain, 4)
  return new Uint8Array((await crypto.subtle.sign('HMAC', ivKey, buf as BufferSource)).slice(0, 12))
}

/** sealBackupWithWraps, also returning the header prefix and the chunk
 *  ciphertexts with their hashes, for a delta upload (#204). The blob
 *  format is unchanged — only the chunk IVs are deterministic now (bound
 *  to the chunk index, see chunkIv). */
export async function sealBackupParts(payload: BackupPayload, backupKey: Uint8Array, wraps: Wrap[], maxBytes = BACKUP_MAX_BYTES): Promise<BackupParts> {
  const key = await aesKey(backupKey)
  const ivKey = await chunkIvKey(backupKey)
  const plain = enc.encode(JSON.stringify(payload))
  const chunks: Manifest['chunks'] = []
  const cts: Uint8Array[] = []
  for (let off = 0; off < plain.length || cts.length === 0; off += CHUNK_BYTES) {
    const iv = await chunkIv(ivKey, chunks.length, plain.subarray(off, off + CHUNK_BYTES))
    const ct = await encrypt(key, iv, chunkAad(chunks.length), plain.subarray(off, off + CHUNK_BYTES))
    chunks.push({ iv: toB64(iv), len: ct.length })
    cts.push(ct)
  }
  const mIv = crypto.getRandomValues(new Uint8Array(12))
  const manifest: Manifest = { size: plain.length, chunks }
  const mCt = await encrypt(key, mIv, manifestAad, enc.encode(JSON.stringify(manifest)))
  const header: Header = {
    v: 1,
    wraps,
    manifest: { iv: toB64(mIv), ct: toB64(mCt) },
  }
  const headerBytes = enc.encode(JSON.stringify(header))
  let total = 0
  for (const ct of cts) total += ct.length
  const blob = new Uint8Array(8 + 4 + headerBytes.length + total)
  blob.set(enc.encode(MAGIC), 0)
  new DataView(blob.buffer).setUint32(8, headerBytes.length, false)
  blob.set(headerBytes, 12)
  let off = 12 + headerBytes.length
  const parts: BackupChunkPart[] = []
  for (const ct of cts) {
    blob.set(ct, off)
    off += ct.length
    parts.push({ hash: await sha256Hex(ct), ct })
  }
  if (blob.length > maxBytes) {
    throw new Error(`the backup is over ${maxBytes >= 1 << 20 ? `${maxBytes >> 20} MiB` : `${maxBytes} bytes`}: prune old conversations first`)
  }
  return { blob, header: blob.subarray(0, 12 + headerBytes.length), chunks: parts }
}

/** Opens a blob with the recovery key (or, later, a passkey PRF secret).
 * Any tampering — header, manifest or a chunk — fails the GCM check. */
export async function openBackup(blob: Uint8Array, recoveryKey: Uint8Array): Promise<BackupPayload> {
  return (await openBackupFull(blob, recoveryKey)).payload
}

/** Like openBackup, but also returns the backup key and its wrap, so the
 *  restoring device can keep uploading under the same key. */
export async function openBackupFull(blob: Uint8Array, recoveryKey: Uint8Array): Promise<{ payload: BackupPayload; backupKey: Uint8Array; wrap: Wrap }> {
  const header = readHeader(blob)
  const wrap = header.wraps.find((w) => w.kind === 'recovery')
  if (!wrap) throw new Error('this backup has no recovery-key wrap (passkey wraps need #147)')
  const backupKey = await unwrapBackupKey(wrap, recoveryKey)
  return { payload: await openBackupWithKey(blob, backupKey, header), backupKey, wrap }
}

/** Opens a blob with the backup key directly (a 412 merge reads the newer
 *  blob without the recovery key). */
export async function openBackupWithKey(blob: Uint8Array, backupKey: Uint8Array, header = readHeader(blob)): Promise<BackupPayload> {
  const key = await aesKey(backupKey)
  const manifest = JSON.parse(dec.decode(await decrypt(key, fromB64(header.manifest.iv), manifestAad, fromB64(header.manifest.ct)))) as Manifest
  const parts: Uint8Array[] = []
  const headerLen = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint32(8, false)
  let off = 12 + headerLen
  for (let i = 0; i < manifest.chunks.length; i++) {
    const { iv, len } = manifest.chunks[i]
    if (off + len > blob.length) throw new Error('a truncated backup chunk')
    parts.push(await decrypt(key, fromB64(iv), chunkAad(i), blob.subarray(off, off + len)))
    off += len
  }
  if (off !== blob.length) throw new Error('trailing bytes after the last chunk')
  const plain = new Uint8Array(manifest.size)
  let at = 0
  for (const p of parts) {
    if (at + p.length > plain.length) throw new Error('the chunks exceed the manifest size')
    plain.set(p, at)
    at += p.length
  }
  const payload = JSON.parse(dec.decode(plain)) as BackupPayload
  if (payload.v !== 1) throw new Error(`backup payload version ${payload.v} isn't supported`)
  return payload
}

/** Parses and checks the blob's plaintext header. */
function readHeader(blob: Uint8Array): Header {
  if (blob.length < 12 || dec.decode(blob.subarray(0, 8)) !== MAGIC) throw new Error('not a topics backup')
  const headerLen = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint32(8, false)
  if (12 + headerLen > blob.length) throw new Error('a truncated backup header')
  const header = JSON.parse(dec.decode(blob.subarray(12, 12 + headerLen))) as Header
  if (header.v !== 1) throw new Error(`backup version ${header.v} isn't supported`)
  return header
}

/** A new recovery key re-wraps a fresh backup key over the same payload and
 *  drops every old wrap (design §6a, "changing the recovery key"). */
export async function changeRecoveryKey(blob: Uint8Array, oldKey: Uint8Array, newKey: Uint8Array): Promise<Uint8Array> {
  return sealBackup(await openBackup(blob, oldKey), newKey)
}

// --- merging (design §6a, R1 N6) ---------------------------------------------

const msgKey = (m: Message) => `${m.outgoing ? 'out' : 'in'}:${m.id}`
const msgTime = (m: Message) => m.receivedAt ?? m.sentAt

/** Records that peer's history before beforeMs was pruned (the 50 MiB cap's
 *  only remedy), so a later 412 merge with an older copy doesn't bring the
 *  pruned messages back (#79 B2). */
export function pruneConversation(p: BackupPayload, peer: string, beforeMs: number): BackupPayload {
  const at = Math.max(beforeMs, p.prunedBefore?.[peer] ?? 0)
  return {
    ...p,
    history: { ...p.history, [peer]: (p.history[peer] ?? []).filter((m) => msgTime(m) >= at) },
    prunedBefore: { ...p.prunedBefore, [peer]: at },
  }
}

/** The union of two backups of the same account: messages by id, per contact
 *  the newest key (by keySince; verified is OR'd only when the key is the
 *  same), and prunedBefore applied after the union — so a restore from an
 *  old backup can't erase newer history, resurrect a prune, or silently
 *  re-trust (design §6a, #79 B1/B2). */
export function mergeBackups(a: BackupPayload, b: BackupPayload): BackupPayload {
  if (a.identity !== b.identity) throw new Error('the backups are of different account identities')
  const byPeer = new Map<string, Map<string, Message>>()
  for (const [peer, msgs] of [...Object.entries(a.history), ...Object.entries(b.history)]) {
    const byKey = byPeer.get(peer) ?? new Map<string, Message>()
    for (const m of msgs) byKey.set(msgKey(m), m)
    byPeer.set(peer, byKey)
  }
  const prunedBefore: Record<string, number> = {}
  for (const src of [a.prunedBefore, b.prunedBefore]) {
    for (const [peer, at] of Object.entries(src ?? {})) prunedBefore[peer] = Math.max(prunedBefore[peer] ?? 0, at)
  }
  const history: Record<string, Message[]> = {}
  for (const [peer, byKey] of byPeer) {
    const before = prunedBefore[peer] ?? 0
    history[peer] = [...byKey.values()].filter((m) => msgTime(m) >= before).sort((x, y) => msgTime(x) - msgTime(y))
  }
  const contacts = new Map<string, BackupContact>()
  for (const c of [...a.contacts, ...b.contacts]) {
    const had = contacts.get(c.did)
    if (!had) {
      contacts.set(c.did, c)
      continue
    }
    if (had.identityKey === c.identityKey) {
      // First sighting across all copies is the min: a device that sees an
      // old key only late must not age it forward past a newer key (#79 C1).
      contacts.set(c.did, { ...c, verified: had.verified || c.verified, keySince: Math.min(had.keySince, c.keySince) })
    } else if (c.keySince !== had.keySince) {
      contacts.set(c.did, c.keySince > had.keySince ? c : had) // the newest key wins
    } else {
      // Same age, different keys: keep the stricter (unverified) state.
      contacts.set(c.did, had.verified && !c.verified ? c : had)
    }
  }
  return {
    v: 1,
    identity: a.identity,
    history,
    contacts: [...contacts.values()],
    ...(Object.keys(prunedBefore).length ? { prunedBefore } : {}),
    settings: { ...a.settings, ...b.settings },
  }
}
