// The PDS's DM methods (topics-api pkg/atproto/dm.go), through the BFF.
// Every DID, device id and secret travels in the body, never in the URL.
import { DM_XRPC_PREFIX, api } from '../api'

export type DeviceAuth = { deviceId: number; deviceSecret: string }
export type SignedKey = { keyId: number; publicKey: string; signature: string }
export type PreKey = { keyId: number; publicKey: string }

export type PutDeviceRequest = {
  auth?: DeviceAuth
  registrationId: number
  identityKey: string
  signedPreKey: SignedKey
  kyberLastResort: SignedKey
  proofTime: number
  identityProof: string
  resetIdentity?: boolean
}

export type DeviceInfo = { deviceId: number; createdAt: string; lastSeenAt: string }
export type DeviceList = { identityKey?: string; deviceListVersion: number; devices: DeviceInfo[] }
export type PrekeyCount = { preKeys: number; kyberPreKeys: number }
export type SenderCertificate = { certificate: string; expiresAt: string }

/** One device's bundle from getBundles (topics-api DMBundle). */
export type Bundle = {
  deviceId: number
  registrationId: number
  signedPreKey: SignedKey
  preKey?: PreKey
  kyberPreKey: SignedKey
  kyberLastResort?: boolean
}
export type Bundles = { did: string; identityKey?: string; bundles: Bundle[] }
export type Outgoing = { deviceId: number; registrationId: number; body: string }
/** createdHour is the arrival time truncated to the hour (design §3) — the
 *  only server time an envelope carries, and what bounds (within the hour)
 *  a first key sighting on the receive path (2e). */
export type Envelope = { id: string; seq: number; createdHour: string; body: string }
export type InboxPage = { envelopes: Envelope[]; cursor: number; dropped: number; deviceListVersion: number }
/** A send's 409 DeviceMismatch body: how the named devices were wrong. */
export type DeviceMismatch = { missingDevices?: number[]; extraDevices?: number[]; staleDevices?: number[] }

/** putLink (topics-api DMPutLinkRequest, vibe-topics #205): a living device
 *  stores payload (base64, client-encrypted — the PDS can't read it) under
 *  linkId (base64, the SHA-256 of the QR secret) for a new device of this
 *  account to claim once. 400 on a malformed linkId, 413 past 64 KiB, 409
 *  TooManyLinks at 3 pending links, 429 past 5 calls an hour. */
export type PutLinkRequest = { auth: DeviceAuth; linkId: string; payload: string }
/** getLink (topics-api DMGetLinkRequest, #205): claims a pending link with
 *  the scanned code. The session alone — the new browser is logged in as the
 *  same account but has no device yet. The body carries the derived claim
 *  token, never the raw QR secret (key separation, api#135 R1 L1). Every
 *  failure (missing, expired, claimed, wrong token, another account's) is
 *  the same 404 UnknownLink, so the method isn't an oracle; 429 past 20
 *  calls an hour. */
export type GetLinkRequest = { linkId: string; claimToken: string }
/** getLink's answer: the stored payload once, and the link's creation hour
 *  (truncated like envelope times, so the response isn't a precise log). */
export type GetLinkResponse = { payload: string; createdHour: string }
/** deleteLink (topics-api DMDeleteLinkRequest, #205): cancels a pending link
 *  from a registered device; idempotent. An empty linkId cancels every
 *  pending link of the account. */
export type DeleteLinkRequest = { auth: DeviceAuth; linkId: string }

/** putBackup (topics-api DMPutBackupRequest): blob is the client's opaque
 *  encrypted backup, base64. ifVersion must be the stored version (0 when
 *  there is none), or the PDS answers 412 BackupConflict. */
export type PutBackupRequest = { auth: DeviceAuth; ifVersion: number; blob: string }
export type BackupMeta = { version: number; updatedAt?: string }
/** getBackup: version 0 and no blob when the account has none. Present when
 *  the backup was last written by putBackupDelta: the sha256 hex of every
 *  stored chunk, in order (#204). */
export type GetBackupResponse = BackupMeta & { blob?: string; chunkHashes?: string[] }

/** putBackupDelta (topics-api DMPutBackupDeltaRequest, #204): the chunk-level
 *  delta of a whole-blob backup. header is the blob's bytes up to the first
 *  chunk (base64), chunkHashes the sha256 hex of every chunk's stored
 *  ciphertext in order, chunks only those the server is missing — the PDS
 *  assembles header||chunks and stores it like a putBackup blob. 409
 *  MissingChunks when a named chunk isn't among the sent ones. */
export type BackupChunk = { hash: string; ct: string }
export type PutBackupDeltaRequest = {
  auth: DeviceAuth
  ifVersion: number
  header: string
  chunkHashes: string[]
  chunks: BackupChunk[]
}

export interface DmApi {
  putDevice(req: PutDeviceRequest): Promise<{ deviceId: number; deviceSecret?: string }>
  listDevices(): Promise<DeviceList>
  deleteDevice(auth: DeviceAuth, targetDeviceId: number): Promise<void>
  uploadPrekeys(auth: DeviceAuth, preKeys: PreKey[], kyberPreKeys: SignedKey[]): Promise<void>
  getPrekeyCount(auth: DeviceAuth): Promise<PrekeyCount>
  getSenderCertificate(auth: DeviceAuth): Promise<SenderCertificate>
  /** Every device bundle of did; claims one one-time prekey per device. */
  getBundles(did: string): Promise<Bundles>
  /** One envelope per current device of recipient, all or nothing: a 409
   * DeviceMismatch (APIError.body) on a stale device list. */
  send(recipient: string, messages: Outgoing[], excludeDeviceId?: number): Promise<void>
  /** This device's envelopes after afterSeq; wait seconds to long-poll;
   * signal aborts the request. */
  listInbox(auth: DeviceAuth, afterSeq: number, limit: number, wait: number, signal?: AbortSignal): Promise<InboxPage>
  ack(auth: DeviceAuth, ids: string[]): Promise<void>
  /** Replaces the account's encrypted backup if ifVersion still matches
   *  (412 BackupConflict otherwise — the client fetches, merges, retries).
   *  413 past 50 MiB, 429 past 4 writes an hour (topics-api dm.go). */
  putBackup(req: PutBackupRequest): Promise<BackupMeta>
  /** putBackupDelta (#204): same ifVersion/412/413/429 rules as putBackup,
   *  but only the missing chunks travel; 409 MissingChunks when the server
   *  can't assemble the named chunks from the sent ones. */
  putBackupDelta(req: PutBackupDeltaRequest): Promise<BackupMeta>
  /** The account's backup and version; the session alone, so a fresh
   *  browser can restore (the blob is ciphertext). */
  getBackup(): Promise<GetBackupResponse>
  /** Removes the account's backup; idempotent. */
  deleteBackup(auth: DeviceAuth): Promise<void>
  /** Stores a one-time device-link payload under its hash id (#205). */
  putLink(req: PutLinkRequest): Promise<void>
  /** Claims a pending device link of the caller's account, once (#205);
   *  the session alone. */
  getLink(req: GetLinkRequest): Promise<GetLinkResponse>
  /** Cancels a pending device link (#205); idempotent. */
  deleteLink(req: DeleteLinkRequest): Promise<void>
}

function call<T>(method: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return api<T>(DM_XRPC_PREFIX + method, { method: 'POST', body: JSON.stringify(body), signal })
}

export const dmApi: DmApi = {
  putDevice: (req) => call('putDevice', req),
  listDevices: () => call('listDevices', {}),
  deleteDevice: (auth, targetDeviceId) => call('deleteDevice', { auth, targetDeviceId }),
  uploadPrekeys: (auth, preKeys, kyberPreKeys) => call('uploadPrekeys', { auth, preKeys, kyberPreKeys }),
  getPrekeyCount: (auth) => call('getPrekeyCount', { auth }),
  getSenderCertificate: (auth) => call('getSenderCertificate', { auth }),
  getBundles: (did) => call('getBundles', { did }),
  send: (recipient, messages, excludeDeviceId) =>
    call('send', { recipient, messages, ...(excludeDeviceId ? { excludeDeviceId } : {}) }),
  listInbox: (auth, afterSeq, limit, wait, signal) => call('listInbox', { auth, afterSeq, limit, wait }, signal),
  ack: (auth, ids) => call('ack', { auth, ids }),
  putBackup: (req) => call('putBackup', req),
  putBackupDelta: (req) => call('putBackupDelta', req),
  getBackup: () => call('getBackup', {}),
  deleteBackup: (auth) => call('deleteBackup', { auth }),
  putLink: (req) => call('putLink', req),
  getLink: (req) => call('getLink', req),
  deleteLink: (req) => call('deleteLink', req),
}
