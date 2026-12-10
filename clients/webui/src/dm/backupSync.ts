// Backup sync (design §6a, vibe-topics #155 part 2c-2): building the payload
// from this device's vault, uploading it with ifVersion and a 412
// fetch-merge-retry, and importing a restored backup.
//
// The recovery key is shown once at setup and then only the user holds it;
// the device keeps the backup key and its wrap in its (encrypted) vault
// record, so later uploads and merges never need the recovery key again.
import { APIError } from '../api'
import { fromB64, toB64 } from './b64'
import type { Bridge } from './bridge'
import { mergeBackups, newBackupKeyWithRecovery, openBackup, openBackupFull, openBackupWithKey, sealBackupParts, sealBackupWithWraps, type BackupChunkPart, type BackupPayload, type Wrap } from './backup'
import type { BackupMeta, DmApi } from './dmApi'
import type { DeviceRecord, Message, PeerState, Vault } from './vault'

/** What the sync needs of its host (the Messenger passes itself). */
export type BackupHost = {
  did: string
  api: DmApi
  vault: Vault
  bridge: Bridge
  now?: () => number
  lock?: <T>(fn: () => Promise<T>) => Promise<T>
}

/** A backup write at most this often; the PDS caps writes at 4 an hour
 *  (design §6a, DMPutBackupPerHour). The client-side schedule is a
 *  throttle with this as both the minimum interval between uploads and
 *  the maximum wait from the first unsaved change (#81 L1). */
export const BACKUP_DEBOUNCE_MS = 15 * 60 * 1000

/** The server blob is sealed under a backup key this device doesn't hold
 *  (the recovery key was rotated or the backup replaced elsewhere). Join
 *  with the current recovery key (joinBackup) — never overwrite it. */
export class BackupKeyMismatchError extends Error {}

/** The payload from this device's vault: the identity key pair, the stored
 *  history (with prunedBefore re-applied), and each contact's identity key,
 *  when this account first saw it, and its verification state. Never the
 *  device keys, sessions or prekeys (design §6a). */
export async function buildPayload(h: BackupHost): Promise<BackupPayload> {
  const rec = await h.vault.load(h.did)
  if (!rec) throw new Error('this browser has no DM device for the account')
  if (!rec.identity) throw new Error('this device has no identity key pair to back up')
  const history: Record<string, Message[]> = {}
  for (const peer of rec.conversations ?? []) {
    const msgs = await h.vault.loadConversation(h.did, peer)
    if (msgs.length) history[peer] = msgs
  }
  const dev = h.bridge.Device.restore(rec.snapshot)
  try {
    const contacts: BackupPayload['contacts'] = []
    for (const [did, st] of Object.entries(rec.peers ?? {})) {
      if (did === h.did) continue
      const trusted = dev.trustedIdentity(did)
      const identityKey = st.identityKey ?? (trusted ? toB64(trusted) : undefined)
      if (!identityKey) continue
      // A missing keySince is 0 (oldest), never now(): a receive-only
      // contact must not look newest in every merge (#80 F2). The real
      // first-sighting time is recorded when a bundle or an envelope shows
      // the key (2e).
      contacts.push({ did, identityKey, keySince: st.keySince ?? 0, verified: !st.identityChanged })
    }
    return {
      v: 1,
      identity: rec.identity,
      history,
      contacts,
      ...(rec.prunedBefore && Object.keys(rec.prunedBefore).length ? { prunedBefore: rec.prunedBefore } : {}),
    }
  } finally {
    dev.free()
  }
}

const direct = <T>(fn: () => Promise<T>) => fn()

/** Applies a change to a freshly loaded record under the lock, so a save
 *  never rolls back what the receive loop committed meanwhile (#80 F1).
 *  Only vault access runs under the lock — never the network (#80 H2). */
async function saveBackup(h: BackupHost, set: (rec: DeviceRecord) => void): Promise<void> {
  const run = h.lock ?? direct
  await run(async () => {
    const rec = await h.vault.load(h.did)
    if (rec) {
      set(rec)
      await h.vault.save(rec)
    }
  })
}

/** Clears the dirty flag only when nothing was stored since the upload's
 *  payload was built (seq is the change counter snapshot taken then): a
 *  message stored while the PUT was in flight stays pending and is
 *  backed up by the next upload (#81 N2). */
function clearDirtyIfUnchanged(rec: DeviceRecord, seq: number): void {
  if ((rec.backupDirtySeq ?? 0) === seq) delete rec.backupPendingAt
}

/** The fresh-setup half of ensureBackup: generates the backup key and
 *  recovery key, seals + writes the first blob (ifVersion 0), and only then
 *  persists key + wrap and returns the recovery key — so the shown key opens
 *  something from the start, two tabs can't each show a different key
 *  (#80 F3), and a failed upload leaves no never-shown key behind (#80 H1).
 *  On a 412 another device won the race and null is returned. If the put
 *  committed but its response was lost (timeout, closed tab), the server
 *  blob is adopted when it opens with the new key, so the account isn't
 *  stuck with a blob no one holds (#80 J2). */
async function setupBackup(h: BackupHost, rec: DeviceRecord): Promise<Uint8Array | null> {
  const run = h.lock ?? direct
  const { backupKey, recoveryKey, wrap } = await newBackupKeyWithRecovery()
  const seq = rec.backupDirtySeq ?? 0 // snapshot before the payload is built (#81 N2)
  const payload = await run(() => buildPayload(h))
  const blob = await sealBackupWithWraps(payload, backupKey, [wrap])
  try {
    // No lock across the network call; ifVersion serializes concurrent tabs.
    const res = await h.api.putBackup({ auth: rec.auth, ifVersion: 0, blob: toB64(blob) })
    await saveBackup(h, (r) => {
      r.backup = { key: toB64(backupKey), wrap, version: res.version, lastUploadAt: h.now?.() ?? Date.now() }
      clearDirtyIfUnchanged(r, seq)
    })
    return recoveryKey
  } catch (e) {
    if (e instanceof APIError && e.status === 412) return null // another device won the first write
    // The put may have committed while its response was lost: adopt the
    // server blob when it opens with our key (#80 J2).
    try {
      const remote = await h.api.getBackup()
      if (remote.blob && remote.version > 0) {
        await openBackupWithKey(fromB64(remote.blob), backupKey) // throws unless it opens
        await saveBackup(h, (r) => {
          r.backup = { key: toB64(backupKey), wrap, version: remote.version, lastUploadAt: h.now?.() ?? Date.now(), ...(remote.chunkHashes ? { chunkHashes: remote.chunkHashes } : {}) }
          clearDirtyIfUnchanged(r, seq)
        })
        return recoveryKey
      }
    } catch {
      // not adoptable; rethrow the original error
    }
    throw e
  }
}

/** Sets the backup up if this device hasn't yet and the account has none on
 *  the PDS (see setupBackup). Null when a backup already exists (locally, or
 *  on the server under another key — join or restore it instead). When the
 *  server has no backup but this device still holds local backup state
 *  (deleted on another device), the stale state is dropped and a fresh
 *  backup is set up (#81 L2). */
export async function ensureBackup(h: BackupHost): Promise<Uint8Array | null> {
  const run = h.lock ?? direct
  let rec = await run(() => h.vault.load(h.did))
  if (!rec) throw new Error('this browser has no DM device for the account')
  // A backup delete left pending by a reset (#80 H4): retry it under the
  // lock — reload, skip if another tab already did the delete, delete, and
  // clear the flag — so two tabs can't delete each other's fresh backup
  // (#80 J1). Rare and small, so holding the lock across it is cheap. The
  // record is reloaded afterwards, before the setup decision.
  if (rec.backupDeletePending) {
    await run(async () => {
      const fresh = await h.vault.load(h.did)
      if (!fresh?.backupDeletePending) return // another tab did it
      try {
        await h.api.deleteBackup(fresh.auth)
      } catch {
        return // still pending; retried at the next ensureBackup
      }
      const r = await h.vault.load(h.did)
      if (r?.backupDeletePending) {
        delete r.backupDeletePending
        await h.vault.save(r)
      }
    })
    rec = await run(() => h.vault.load(h.did))
    if (!rec) throw new Error('this browser has no DM device for the account')
  }
  const remote = await h.api.getBackup()
  if (rec.backup) {
    if (!remote.blob) {
      // No backup on the server (deleted on another device): the local
      // state is stale — its uploads conflict against nothing and its key
      // can't open the next backup either. Drop it, set up fresh (#81 L2).
      await saveBackup(h, (r) => {
        delete r.backup
      })
      const fresh = await run(() => h.vault.load(h.did))
      if (!fresh) throw new Error('this browser has no DM device for the account')
      return setupBackup(h, fresh)
    }
    if (remote.version > rec.backup.version) {
      await saveBackup(h, (r) => {
        if (r.backup) r.backup.version = remote.version
      })
    }
    return null
  }
  if (remote.version > 0) return null // sealed elsewhere under another key; join or restore instead
  return setupBackup(h, rec)
}

/** Replaces a server backup this device can't open (the recovery key was
 *  lost or rotated elsewhere): deletes the remote blob, drops the local
 *  backup state, and sets up a fresh backup, returning the new recovery key
 *  (#80 J2). Destructive: the existing backup — including any other
 *  device's history in it — is deleted with no union (#80 K1), so the UI
 *  must offer it only as an explicit, confirmed action, never next to
 *  uploadBackup's different-key error. Refuses when this device's key
 *  opens the server blob — that backup is fine; upload or restore instead. */
export async function replaceBackup(h: BackupHost): Promise<Uint8Array | null> {
  const run = h.lock ?? direct
  const rec = await run(() => h.vault.load(h.did))
  if (!rec) throw new Error('this browser has no DM device for the account')
  const remote = await h.api.getBackup()
  if (!remote.blob || remote.version === 0) throw new Error('the account has no backup to replace')
  if (rec.backup) {
    const opens = await openBackupWithKey(fromB64(remote.blob), fromB64(rec.backup.key)).then(
      () => true,
      () => false,
    )
    if (opens) throw new Error("this device's backup key opens the server backup; nothing to replace")
  }
  // Delete + clear under the lock, as in ensureBackup's retry (#80 J1).
  await run(async () => {
    const fresh = await h.vault.load(h.did)
    if (!fresh) return
    await h.api.deleteBackup(fresh.auth)
    const r = await h.vault.load(h.did)
    if (r) {
      delete r.backup
      delete r.backupDeletePending
      await h.vault.save(r)
    }
  })
  const fresh = await run(() => h.vault.load(h.did))
  if (!fresh) throw new Error('this browser has no DM device for the account')
  return setupBackup(h, fresh)
}

/** Uploads the current payload as a chunk-level delta (putBackupDelta,
 *  #204): only the chunks whose hash isn't in the have-set travel, so an
 *  unchanged conversation re-uploads just the header and the changed tail.
 *  Only vault access runs under the lock; the seal and the PDS calls don't
 *  (#80 H2) — ifVersion serializes concurrent uploads. On 412
 *  BackupConflict the newer blob is fetched, opened with this device's
 *  backup key, merged (union by message id, newest contact key,
 *  prunedBefore applied) and retried once — a device never replaces a newer
 *  backup with its own (design §6a, R1 N6). Returns the stored version. */
export async function uploadBackup(h: BackupHost): Promise<number> {
  const run = h.lock ?? direct
  const rec = await run(() => h.vault.load(h.did))
  if (!rec?.backup) throw new Error('no backup set up on this device')
  const backup = rec.backup
  const seq = rec.backupDirtySeq ?? 0 // snapshot before the payload is built (#81 N2)
  const payload = await run(() => buildPayload(h))
  const key = fromB64(backup.key)
  // have: the chunk hashes of the backup stored at ifVersion, when known
  // (vault state after a delta upload, or getBackup's chunkHashes on the
  // 412 path). On 409 MissingChunks the have-set didn't describe the
  // server's chunk set (e.g. it was written whole by putBackup) — resend
  // every chunk.
  const put = async (p: BackupPayload, ifVersion: number, have: ReadonlySet<string>) => {
    const parts = await sealBackupParts(p, key, [backup.wrap])
    const send = (chunks: BackupChunkPart[]): Promise<BackupMeta> =>
      h.api.putBackupDelta({
        auth: rec.auth,
        ifVersion,
        header: toB64(parts.header),
        chunkHashes: parts.chunks.map((c) => c.hash),
        chunks: chunks.map((c) => ({ hash: c.hash, ct: toB64(c.ct) })),
      })
    let res: BackupMeta
    try {
      res = await send(parts.chunks.filter((c) => !have.has(c.hash)))
    } catch (e) {
      // Only MissingChunks falls back to a full resend; any other 409
      // (mapStoreErr maps more store errors to 409) is a real error.
      if (!(e instanceof APIError) || e.status !== 409 || e.code !== 'MissingChunks') throw e
      res = await send(parts.chunks)
    }
    await saveBackup(h, (r) => {
      if (r.backup) {
        r.backup.version = res.version
        r.backup.lastUploadAt = h.now?.() ?? Date.now()
        r.backup.chunkHashes = parts.chunks.map((c) => c.hash) // the have-set of the version just stored
      }
      clearDirtyIfUnchanged(r, seq) // uploaded: clean unless something was stored meanwhile (#81 L1, N2)
    })
    return res.version
  }
  try {
    return await put(payload, backup.version, new Set(backup.chunkHashes ?? []))
  } catch (e) {
    if (!(e instanceof APIError) || e.status !== 412) throw e
    const remote = await h.api.getBackup()
    if (!remote.blob || !remote.version) throw e
    let merged: BackupPayload
    try {
      merged = mergeBackups(await openBackupWithKey(fromB64(remote.blob), key), payload)
    } catch {
      // Our backup key doesn't open it (the recovery key was rotated or the
      // backup replaced on another device): never replace a newer backup —
      // surface it so the UI can offer join-with-recovery-key (#81 L2).
      throw new BackupKeyMismatchError(
        'the server’s backup was sealed with a different key; join this device with the current recovery key, or restore from it',
      )
    }
    return put(merged, remote.version, new Set(remote.chunkHashes ?? []))
  }
}

/** Opens the account's backup blob with the recovery key (restore): the
 *  payload plus the backup key and wrap, kept for later uploads. */
export async function openBackupBlob(blob: Uint8Array, recoveryKey: Uint8Array) {
  return openBackupFull(blob, recoveryKey)
}

/** The account's backup blob from the PDS, for a file download; null when
 *  none is stored. The file opens only with the recovery key. */
export async function downloadBackup(h: BackupHost): Promise<Uint8Array | null> {
  const remote = await h.api.getBackup()
  return remote.blob ? fromB64(remote.blob) : null
}

/** Rotates the recovery key: opens the server blob with the old recovery
 *  key, re-seals the payload under a fresh backup key wrapped by a new
 *  recovery key (old wraps dropped, design §6a), uploads with ifVersion
 *  (on 412: merge with the newer blob, retry once), updates the vault, and
 *  returns the new recovery key to show once. If a put committed but its
 *  response was lost, the server blob is adopted when it opens with the new
 *  key — otherwise only a never-shown recovery key would open it (#81 L3,
 *  as setupBackup does #80 J2). Other devices of the account must join with
 *  the new key (joinBackup); the UI says so (#81 L2). */
export async function rotateRecoveryKey(h: BackupHost, oldRecoveryKey: Uint8Array): Promise<Uint8Array> {
  const run = h.lock ?? direct
  const rec = await run(() => h.vault.load(h.did))
  if (!rec) throw new Error('this browser has no DM device for the account')
  const remote = await h.api.getBackup()
  if (!remote.blob || !remote.version) throw new Error('the account has no backup to re-key')
  let payload = await openBackup(fromB64(remote.blob), oldRecoveryKey) // throws on a wrong key
  const seq = rec.backupDirtySeq ?? 0 // snapshot before the payload is built (#81 N2)
  // Include this device's not-yet-uploaded local changes, so the re-key
  // blob is the union and the version it records is backed by content this
  // device holds (the next upload then can't overwrite it with less).
  payload = mergeBackups(await run(() => buildPayload(h)), payload)
  let version = remote.version
  const { backupKey, recoveryKey, wrap } = await newBackupKeyWithRecovery()
  const put = async () => {
    const blob = await sealBackupWithWraps(payload, backupKey, [wrap])
    // No lock across the network call; ifVersion serializes concurrent tabs.
    const res = await h.api.putBackup({ auth: rec.auth, ifVersion: version, blob: toB64(blob) })
    await saveBackup(h, (r) => {
      // A whole-blob write clears the server's chunk set: drop the have-set.
      r.backup = { key: toB64(backupKey), wrap, version: res.version, lastUploadAt: h.now?.() ?? Date.now() }
      clearDirtyIfUnchanged(r, seq)
    })
  }
  // A put that committed while its response was lost leaves a server blob
  // only the new key opens: adopt it, else rethrow the original error.
  const adoptLostPut = async (e: unknown): Promise<Uint8Array> => {
    try {
      const lost = await h.api.getBackup()
      if (lost.blob && lost.version > 0) {
        await openBackupWithKey(fromB64(lost.blob), backupKey) // throws unless it opens
        await saveBackup(h, (r) => {
          r.backup = { key: toB64(backupKey), wrap, version: lost.version, lastUploadAt: h.now?.() ?? Date.now(), ...(lost.chunkHashes ? { chunkHashes: lost.chunkHashes } : {}) }
          clearDirtyIfUnchanged(r, seq)
        })
        return recoveryKey
      }
    } catch {
      // not adoptable; rethrow below
    }
    throw e
  }
  try {
    await put()
  } catch (e) {
    if (!(e instanceof APIError) || e.status !== 412) return adoptLostPut(e)
    const newer = await h.api.getBackup()
    if (!newer.blob || !newer.version) throw e
    payload = mergeBackups(await openBackup(fromB64(newer.blob), oldRecoveryKey), payload)
    version = newer.version
    try {
      await put()
    } catch (e2) {
      return adoptLostPut(e2)
    }
  }
  return recoveryKey
}

/** Joins a ready device to the account's existing backup with the current
 *  recovery key: opens the server blob, adopts its backup key and wrap
 *  without re-keying, merges this device's local payload in (so nothing
 *  stored here is lost), uploads the merged blob with ifVersion (on 412:
 *  merge with the newer blob, retry once), and saves the state. This is
 *  the path for a device whose key no longer opens the server backup —
 *  BackupKeyMismatchError from uploadBackup, or a backup deleted and
 *  re-set-up elsewhere (#81 L2). Throws on a wrong recovery key. */
export async function joinBackup(h: BackupHost, recoveryKey: Uint8Array): Promise<void> {
  const run = h.lock ?? direct
  const rec = await run(() => h.vault.load(h.did))
  if (!rec) throw new Error('this browser has no DM device for the account')
  const remote = await h.api.getBackup()
  if (!remote.blob || !remote.version) throw new Error('the account has no backup on the server to join')
  const { payload, backupKey, wrap } = await openBackupBlob(fromB64(remote.blob), recoveryKey) // throws on a wrong key
  // Adopt the key and wrap first, so later uploads and 412 merges work even
  // if the upload below fails; the version is the server's, so a retry
  // never conflicts against our own adoption.
  await saveBackup(h, (r) => {
    // Keep the server's chunk hashes as the have-set, so the first upload
    // after the join is a delta, not a full resend (#204 W4).
    r.backup = { key: toB64(backupKey), wrap, version: remote.version, ...(remote.chunkHashes ? { chunkHashes: remote.chunkHashes } : {}) }
  })
  const seq = rec.backupDirtySeq ?? 0 // snapshot before the payload is built (#81 N2)
  const local = await run(() => buildPayload(h))
  const merged = mergeBackups(local, payload) // throws if the identities differ (a reset elsewhere)
  const put = async (p: BackupPayload, ifVersion: number) => {
    const blob = await sealBackupWithWraps(p, backupKey, [wrap])
    const res = await h.api.putBackup({ auth: rec.auth, ifVersion, blob: toB64(blob) })
    await saveBackup(h, (r) => {
      if (r.backup) {
        r.backup.version = res.version
        r.backup.lastUploadAt = h.now?.() ?? Date.now()
        delete r.backup.chunkHashes // a whole-blob write clears the server's chunk set
      }
      clearDirtyIfUnchanged(r, seq)
    })
  }
  try {
    await put(merged, remote.version)
  } catch (e) {
    if (!(e instanceof APIError) || e.status !== 412) throw e
    const newer = await h.api.getBackup()
    if (!newer.blob || !newer.version) throw e
    const newerPayload = await openBackup(fromB64(newer.blob), recoveryKey)
    await put(mergeBackups(merged, newerPayload), newer.version)
  }
}

/** Deletes the account's backup from the PDS and this device's backup
 *  state; a later ensureBackup sets up a fresh one. */
export async function deleteBackup(h: BackupHost): Promise<void> {
  const run = h.lock ?? direct
  const rec = await run(() => h.vault.load(h.did))
  if (!rec) throw new Error('this browser has no DM device for the account')
  await h.api.deleteBackup(rec.auth)
  await saveBackup(h, (r) => {
    delete r.backup
    delete r.backupDeletePending
  })
}

/** Options for importBackupInner. */
export type ImportOptions = {
  /** Keep an existing rec.backup instead of adopting the restored blob's
   *  key/wrap/version: for a file restore on a device that already joined
   *  the current server backup, the file can be older and re-adopting it
   *  would break uploads (vibe-topics #214 review R1 m1). */
  keepExistingBackup?: boolean
}

/** Imports a restored payload into this device's vault under the host's
 *  lock. Call after register() with the payload's identity: stores the
 *  history, sets each contact's key and verification state (keySince
 *  preserved, never reset to the import time — #79 R2), applies
 *  prunedBefore, and keeps the backup key/wrap/version. Returns the contacts
 *  whose verified key resets this device's state (see importBackupInner). */
export async function importBackup(h: BackupHost, payload: BackupPayload, backupKey: Uint8Array, wrap: Wrap, version: number, chunkHashes?: string[], opts?: ImportOptions): Promise<string[]> {
  const run = h.lock ?? (<T>(fn: () => Promise<T>) => fn())
  return run(() => importBackupInner(h, payload, backupKey, wrap, version, chunkHashes, opts))
}

/** importBackup without the lock, for a caller that already holds it (the
 *  build → merge → import of one restore must be atomic, or a message filed
 *  in between is overwritten — vibe-topics #214 review R1 M1).
 *
 *  Returns the dids of contacts whose key the backup verifies over a local
 *  identityChanged flag or a different local key: their peer entry is reset
 *  to { devices: [], identityKey, keySince } here, and the CALLER runs the
 *  release half of accepting the key (delete old sessions, open the held
 *  envelopes for that sender) under the same lock. importBackupInner must
 *  not touch rec.held or sessions itself: the held envelopes were acked at
 *  fetch time, so dropping them loses them for good (#214 review R3 M1).
 *  For an unverified key change the old behaviour stands: set the flag and
 *  keep both held and the devices. */
export async function importBackupInner(h: BackupHost, payload: BackupPayload, backupKey: Uint8Array, wrap: Wrap, version: number, chunkHashes?: string[], opts?: ImportOptions): Promise<string[]> {
  for (const [peer, msgs] of Object.entries(payload.history)) {
    if (msgs.length) await h.vault.saveConversation(h.did, peer, msgs)
  }
  const rec = await h.vault.load(h.did)
  if (!rec) throw new Error('register the device first: no record in this browser')
  const accepted: string[] = []
  const dev = h.bridge.Device.restore(rec.snapshot)
  try {
    for (const c of payload.contacts) {
      if (c.did === h.did) continue
      if (c.verified) dev.acceptIdentity(c.did, fromB64(c.identityKey))
      // Keep the live peer's state (known devices and all): only the backup
      // fields are updated, so a restore on a device that has already talked
      // to the contact doesn't reset its session (#214 review R1 M2).
      const existing = rec.peers?.[c.did]
      const keyChanged = !!existing?.identityKey && existing.identityKey !== c.identityKey
      // Only a verified key is reported as accepted (clears a local
      // identityChanged flag or replaces the key): the caller then runs the
      // acceptIdentity release half for it — deleting the old sessions and
      // opening the held envelopes. The peer entry keeps its devices here so
      // that half can see which sessions to drop (#214 review R2 m1 / R3 M1).
      if (c.verified && (keyChanged || !!existing?.identityChanged)) accepted.push(c.did)
      const next: PeerState = {
        ...existing,
        devices: existing?.devices ?? [],
        identityKey: c.identityKey,
        keySince: c.keySince,
        ...(c.verified ? {} : { identityChanged: true }),
      }
      rec.peers = { ...rec.peers, [c.did]: next }
    }
    rec.snapshot = dev.snapshot()
  } finally {
    dev.free()
  }
  rec.conversations = Object.keys(payload.history).filter((p) => (payload.history[p] ?? []).length > 0)
  if (payload.prunedBefore) rec.prunedBefore = payload.prunedBefore
  // chunkHashes (from getBackup) is the have-set for the next delta
  // upload; a restored file carries none (#204 W4).
  if (!(opts?.keepExistingBackup && rec.backup)) {
    rec.backup = { key: toB64(backupKey), wrap, version, ...(chunkHashes ? { chunkHashes } : {}) }
  }
  await h.vault.save(rec)
  return accepted
}
