// Where this browser keeps its DM device (design §6, "Keys on the
// device"): IndexedDB, with the record encrypted by a non-extractable
// WebCrypto AES-GCM key kept next to it.
//
// What that protects against depends on the browser (#76 R1 V3). Safari
// (WebKit) wraps stored CryptoKeys with a per-user Keychain key, so a copy
// of the profile on disk can't open the record. Chromium and Firefox
// store the key material in the same IndexedDB on disk, so a profile copy
// carries the key with the record: there it only keeps the keys out of
// casual reading. In every browser, non-extractable stops page JavaScript
// from exporting the key, not from using it.
import type { DeviceAuth, SenderCertificate } from './dmApi'
import type { Wrap } from './backup'

/** The account's encrypted backup on this device (design §6a, 2c): the
 * backup key and its recovery-key wrap, so uploads and 412 merges don't
 * need the recovery key again (it was shown once at setup). */
export type BackupState = {
  key: string
  wrap: Wrap
  version: number
  /** When the last upload succeeded (ms); uploads are at most one per
   *  BACKUP_DEBOUNCE_MS (#81 L1). */
  lastUploadAt?: number
  /** The sha256 hex of every chunk of the backup at `version`, as the server
   *  stored it — the have-set for the next putBackupDelta upload (#204).
   *  Absent when the backup was written by whole-blob putBackup. */
  chunkHashes?: string[]
}

/** One account's device in this browser. */
export type DeviceRecord = {
  did: string
  /** The bridge Device's snapshot: identity, prekeys and sessions. */
  snapshot: string
  /** The account identity key pair (base64), so a backup can carry it
   *  (2c). Set at registration. */
  identity?: string
  /** The device id and secret putDevice returned. */
  auth: DeviceAuth
  /** The next unused one-time EC and Kyber prekey ids. */
  nextPreKeyId: number
  nextKyberPreKeyId: number
  /** The cached sender certificate, and when the cache ends: the earlier
   * of its verified expiry and the server's expiresAt. */
  cert?: SenderCertificate
  certExpiresMs?: number
  /** The highest server key id seen (the key-id floor, #69 R1 K1). */
  highestServerKeyId: number
  /** Messaging state (messaging.ts): the known devices per contact (and of
   * the own account), the inbox cursor, envelopes to ack, self-copies not
   * yet sent, envelopes held back, and the device list and drop counts. */
  peers?: Record<string, PeerState>
  /** Decrypted messages not yet in their conversations. They're saved in
   * the same write that advances the cursor, so a failed conversation
   * write never loses a message whose keys are spent (#77 R1 M2). */
  inbound?: Message[]
  cursor?: number
  unacked?: string[]
  selfCopies?: { due: number; content: string }[]
  held?: Held[]
  /** How many unknown-sender holds were ever added: a mark that only
   * grows (eviction and filing don't lower it), so the UI can tell a new
   * held sender from an old one it already scanned for (#78 R3 Y1). */
  heldUnknownTotal?: number
  /** The conversations this device has stored (2c: to enumerate the
   *  history for a backup). */
  conversations?: string[]
  /** The account's backup state (2c). */
  backup?: BackupState
  /** When the stored messages last changed without an upload following
   *  (ms; the earliest such change): the backup is dirty. Set by every
   *  store, cleared by a successful upload, so the upload schedule is a
   *  vault-stored fact that survives page changes and closed tabs
   *  (#81 L1). */
  backupPendingAt?: number
  /** How many times stored messages changed: bumped by every store. An
   *  upload snapshots it when its payload is built and clears the dirty
   *  flag only if it still matches, so a message stored while the upload
   *  was in flight stays pending (#81 N2). */
  backupDirtySeq?: number
  /** A backup delete after an identity reset has not succeeded; set
   *  write-ahead when the reset record is saved (#80 J3) and cleared once
   *  the delete lands; ensureBackup retries it meanwhile (#80 H4). */
  backupDeletePending?: boolean
  /** Per conversation, the time before which its history was pruned.
   *  A backup payload carries it: merges keep the max and apply it after
   *  the union, and a restore re-applies it to this vault (#79 R2). */
  prunedBefore?: Record<string, number>
  /** Per conversation, when it was last read on this device (ms): the
   *  unread count is the incoming messages after it. Device-local read
   *  state — the server never sees it (design §9), and the backup doesn't
   *  carry it, so a restored device starts with everything unread (2d-2). */
  readAt?: Record<string, number>
  deviceListVersion?: number
  dropped?: number
}

/** A contact's (or the own account's) devices this device has sessions
 * with, and whether its identity changed (sending blocked until accepted). */
export type PeerState = {
  devices: { deviceId: number; registrationId: number }[]
  identityChanged?: boolean
  /** The account identity key last seen for the peer (base64), and when
   *  this account first saw it (2c/2e: the backup's keySince — the client
   *  clock clamped into the envelope's arrival hour when an envelope showed
   *  the key, the client clock alone when only a bundle did, so a wrong
   *  clock can't age a key wrongly in a merge). */
  identityKey?: string
  keySince?: number
}

/** An envelope kept for later: from a changed identity (undecrypted, until
 * the user accepts the new key), or from a sender the contacts don't name
 * (decrypted content, until they do). `createdHour` is the envelope's
 * server time, kept so filing it later can still bound a first key
 * sighting to that hour (2e). */
export type Held =
  | { reason: 'identity'; senderUuid: string; body: string }
  | { reason: 'unknown'; senderUuid: string; content: string; receivedAt: number; createdHour?: string }

/** A message of a conversation, stored on this device. */
export type Message = {
  id: string
  /** The conversation: the contact's DID. */
  peer: string
  outgoing: boolean
  text: string
  sentAt: number
  receivedAt?: number
}

/**
 * A registration in flight: the identity key pair, saved before putDevice
 * so a lost answer never leaves the account with an identity no browser
 * holds (#76 R1 V1).
 */
export type PendingIdentity = {
  did: string
  identity: string
  /** The attempt created the account's identity (a first device, or a
   * reset): then only this browser holds it, and any other device under it
   * is an orphan of a lost answer (#76 R2 W1). */
  created: boolean
}

export interface Vault {
  /** One conversation's messages, oldest first. */
  loadConversation(did: string, peer: string): Promise<Message[]>
  saveConversation(did: string, peer: string, messages: Message[]): Promise<void>
  load(did: string): Promise<DeviceRecord | null>
  save(rec: DeviceRecord): Promise<void>
  remove(did: string): Promise<void>
  loadPending(did: string): Promise<PendingIdentity | null>
  savePending(p: PendingIdentity): Promise<void>
  removePending(did: string): Promise<void>
}

/** The storage under the vault: keys and encrypted records. */
export interface KV {
  get(store: 'keys' | 'records', key: string): Promise<unknown>
  put(store: 'keys' | 'records', key: string, value: unknown): Promise<void>
  delete(store: 'keys' | 'records', key: string): Promise<void>
  /** Deletes every key that starts with prefix. */
  deletePrefix(store: 'keys' | 'records', prefix: string): Promise<void>
}

type Sealed = { v: 1; iv: Uint8Array; data: Uint8Array }

type Kind = 'record' | 'pending' | 'conv'

// The associated data: a record is valid only for its own kind, DID and
// (for a conversation) contact.
const aad = (kind: Kind, did: string, sub = '') => new TextEncoder().encode(`topics-dm-${kind}-v1\0${did}\0${sub}`)

/** A vault over kv, encrypting each record with its account's own key. */
export function vault(kv: KV): Vault {
  async function key(did: string, create: boolean): Promise<CryptoKey | null> {
    const k = (await kv.get('keys', did)) as CryptoKey | undefined
    if (k || !create) return k ?? null
    // Non-extractable: the browser can use it, but not hand its bytes out.
    const fresh = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    await kv.put('keys', did, fresh)
    return fresh
  }

  const name = (kind: Kind, did: string, sub: string) => (sub ? `${kind}:${did}\0${sub}` : `${kind}:${did}`)

  async function open<T extends { did: string }>(kind: Kind, did: string, sub = ''): Promise<T | null> {
    const sealed = (await kv.get('records', name(kind, did, sub))) as Sealed | undefined
    if (!sealed) return null
    const k = await key(did, false)
    if (!k) throw new Error('the DM record has no key in this browser')
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: sealed.iv as BufferSource, additionalData: aad(kind, did, sub) },
      k,
      sealed.data as BufferSource,
    )
    const v = JSON.parse(new TextDecoder().decode(plain)) as T
    if (v.did !== did) throw new Error('the DM record is for another account')
    return v
  }

  async function seal<T extends { did: string }>(kind: Kind, v: T, sub = '') {
    const k = (await key(v.did, true)) as CryptoKey
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad(kind, v.did, sub) },
        k,
        new TextEncoder().encode(JSON.stringify(v)),
      ),
    )
    await kv.put('records', name(kind, v.did, sub), { v: 1, iv, data } satisfies Sealed)
  }

  return {
    load: (did) => open<DeviceRecord>('record', did),
    save: (rec) => seal('record', rec),
    async remove(did) {
      await kv.delete('records', `record:${did}`)
      await kv.delete('records', `pending:${did}`)
      // The conversations too: under a deleted key they'd be unreadable,
      // and a new device here would fail to add to them (#77 R1 M2).
      await kv.deletePrefix('records', `conv:${did}\0`)
      await kv.delete('keys', did)
    },
    loadPending: (did) => open<PendingIdentity>('pending', did),
    async loadConversation(did, peer) {
      return (await open<{ did: string; messages: Message[] }>('conv', did, peer))?.messages ?? []
    },
    saveConversation: (did, peer, messages) => seal('conv', { did, messages }, peer),
    savePending: (p) => seal('pending', p),
    removePending: async (did) => {
      await kv.delete('records', `pending:${did}`)
    },
  }
}

/** An in-memory KV, structured-cloning like IndexedDB (tests). */
export function memoryKV(): KV & { raw: Map<string, unknown> } {
  const raw = new Map<string, unknown>()
  return {
    raw,
    async get(store, key) {
      const v = raw.get(`${store}/${key}`)
      return v === undefined ? undefined : structuredClone(v)
    },
    async put(store, key, value) {
      raw.set(`${store}/${key}`, structuredClone(value))
    },
    async delete(store, key) {
      raw.delete(`${store}/${key}`)
    },
    async deletePrefix(store, prefix) {
      for (const k of [...raw.keys()]) if (k.startsWith(`${store}/${prefix}`)) raw.delete(k)
    },
  }
}

/** The browser's IndexedDB, database `topics-dm`. */
export function indexedDbKV(name = 'topics-dm', factory: IDBFactory = indexedDB, keyRange?: typeof IDBKeyRange): KV {
  let db: Promise<IDBDatabase> | null = null
  const open = () =>
    (db ??= new Promise((resolve, reject) => {
      const req = factory.open(name, 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('keys')
        req.result.createObjectStore('records')
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    }))
  const run = async <T>(store: 'keys' | 'records', mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>) => {
    const tx = (await open()).transaction(store, mode)
    const req = op(tx.objectStore(store))
    return new Promise<T>((resolve, reject) => {
      tx.oncomplete = () => resolve(req.result)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  }
  return {
    get: (store, key) => run(store, 'readonly', (s) => s.get(key)),
    put: async (store, key, value) => {
      await run(store, 'readwrite', (s) => s.put(value, key))
    },
    delete: async (store, key) => {
      await run(store, 'readwrite', (s) => s.delete(key))
    },
    deletePrefix: async (store, prefix) => {
      // Keys are strings: every key starting with prefix sorts between
      // prefix and prefix followed by the highest code unit.
      await run(store, 'readwrite', (s) => s.delete((keyRange ?? IDBKeyRange).bound(prefix, `${prefix}\uffff`)))
    },
  }
}
