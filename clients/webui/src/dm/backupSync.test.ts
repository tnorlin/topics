// @vitest-environment node
// Backup sync (design §6a, vibe-topics #155 part 2c-2): setup shows the
// recovery key once, upload seals with ifVersion and merges on 412, restore
// opens with the recovery key and imports into a fresh device.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { APIError } from '../api'
import * as bridge from './wasm/dm_bridge.js'
import { fromB64, toB64 } from './b64'
import { newBackupKeyWithRecovery, openBackupWithKey, sealBackup, sealBackupParts, sealBackupWithWraps, type BackupPayload } from './backup'
import { BackupKeyMismatchError, buildPayload, deleteBackup, downloadBackup, ensureBackup, importBackup, joinBackup, openBackupBlob, replaceBackup, rotateRecoveryKey, uploadBackup, type BackupHost } from './backupSync'
import type { DmApi, PutBackupDeltaRequest, PutBackupRequest } from './dmApi'
import { withLock } from './lock'
import { memoryKV, vault, type DeviceRecord, type KV, type Vault } from './vault'

const root = process.cwd()
beforeAll(() => {
  bridge.initSync({ module: readFileSync(join(root, 'src/dm/wasm/dm_bridge_bg.wasm')) })
})

const DID = 'did:plc:me'
const BOB = 'did:plc:bob'
const CAROL = 'did:plc:carol'
const msg = (id: string, text: string, sentAt: number): NonNullable<BackupPayload['history'][string]>[number] => ({
  id, peer: BOB, outgoing: false, text, sentAt, receivedAt: sentAt,
})

/** A fake PDS backup endpoint: version, blob, a stored chunk set, 412 on a
 *  stale ifVersion, an optional one-shot put failure, a put that commits
 *  but loses its response, and a delete counter. putBackupDelta assembles
 *  header||chunks like the PDS (409 MissingChunks when a named chunk is
 *  neither sent nor stored). */
function fakeBackupApi(opts: { onPut?: () => Promise<void>; always412?: boolean; failPutWith?: number; loseResponse?: boolean } = {}) {
  let version = 0
  let blob: Uint8Array | undefined
  let chunkHashes: string[] | undefined
  let chunks = new Map<string, Uint8Array>()
  let failPut = opts.failPutWith
  let lose = opts.loseResponse ?? false
  let deletes = 0
  let n409 = 0
  const puts: { ifVersion: number; blob: Uint8Array }[] = []
  const deltas: { ifVersion: number; chunkHashes: string[]; chunks: { hash: string; ct: Uint8Array }[] }[] = []
  const commit = async (ifVersion: number, next: Uint8Array, hashes?: string[], named?: Map<string, Uint8Array>) => {
    await opts.onPut?.()
    if (failPut) {
      const s = failPut
      failPut = undefined
      throw new APIError(s, 'boom', 'boom')
    }
    if (opts.always412 || ifVersion !== version) throw new APIError(412, 'BackupConflict', 'BackupConflict')
    blob = next
    chunkHashes = hashes
    if (named) chunks = named
    version++
    if (lose) {
      lose = false
      throw new TypeError('Failed to fetch') // committed, response lost
    }
    return { version, updatedAt: '2026-11-29T00:00:00Z' }
  }
  const api = {
    async getBackup() {
      return blob ? { version, updatedAt: '2026-11-29T00:00:00Z', blob: toB64(blob), ...(chunkHashes ? { chunkHashes } : {}) } : { version: 0 }
    },
    async putBackup(r: PutBackupRequest) {
      const b = fromB64(r.blob)
      puts.push({ ifVersion: r.ifVersion, blob: b })
      return commit(r.ifVersion, b) // a whole-blob write has no chunk set
    },
    async putBackupDelta(r: PutBackupDeltaRequest) {
      // Recorded before the checks: even a refused call was on the wire.
      puts.push({ ifVersion: r.ifVersion, blob: fromB64(r.header) })
      deltas.push({ ifVersion: r.ifVersion, chunkHashes: [...r.chunkHashes], chunks: r.chunks.map((c) => ({ hash: c.hash, ct: fromB64(c.ct) })) })
      const sent = new Map(r.chunks.map((c) => [c.hash, fromB64(c.ct)]))
      const parts = [fromB64(r.header)]
      const named = new Map<string, Uint8Array>()
      for (const h of r.chunkHashes) {
        const ct = sent.get(h) ?? chunks.get(h)
        if (!ct) {
          n409++
          throw new APIError(409, 'MissingChunks', 'MissingChunks')
        }
        named.set(h, ct)
        parts.push(ct)
      }
      const assembled = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
      let off = 0
      for (const p of parts) {
        assembled.set(p, off)
        off += p.length
      }
      puts.at(-1)!.blob = assembled
      return commit(r.ifVersion, assembled, [...r.chunkHashes], named)
    },
    async deleteBackup() {
      deletes++
      blob = undefined
      chunkHashes = undefined
      chunks = new Map()
      version = 0
    },
  } as unknown as DmApi
  return {
    api,
    puts,
    deltas,
    get deletes() {
      return deletes
    },
    get n409() {
      return n409
    },
    // The server's chunk set vanishes under a live have-set (the backup was
    // rewritten whole elsewhere): the next delta naming stored hashes 409s.
    clearChunks() {
      chunks = new Map()
    },
    armFail(s: number) {
      failPut = s
    },
    clearFail() {
      failPut = undefined
    },
    armLose() {
      lose = true
    },
    setRemote(b: Uint8Array, v: number, hashes?: string[]) {
      blob = b
      version = v
      chunkHashes = hashes
    },
    get blob() {
      return blob
    },
  }
}

/** A device record in a fresh vault, as register() would leave it. */
async function deviceRecord(kv: KV): Promise<{ rec: DeviceRecord; v: Vault }> {
  const v = vault(kv)
  const identity = bridge.generateIdentity()
  const dev = new bridge.Device(DID, identity, 1)
  dev.setDeviceId(1)
  const rec: DeviceRecord = {
    did: DID, snapshot: dev.snapshot(), identity: toB64(identity),
    auth: { deviceId: 1, deviceSecret: 'sec' }, nextPreKeyId: 1, nextKyberPreKeyId: 2, highestServerKeyId: 0,
  }
  dev.free()
  await v.save(rec)
  return { rec, v }
}

function host(api: DmApi, v: Vault): BackupHost {
  return { did: DID, api, vault: v, bridge, lock: (fn) => withLock(`t:${DID}`, fn) }
}

const pubOf = (identity: Uint8Array) => {
  const d = new bridge.Device('did:plc:x', identity, 1)
  try {
    return toB64(d.identityKey())
  } finally {
    d.free()
  }
}

describe('backup sync (design §6a, #155 part 2c-2)', () => {
  it('setup generates the recovery key once, uploads the first blob before showing it, and keeps only the wrap (#80 F3)', async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    const key1 = await ensureBackup(h)
    expect(key1).toBeInstanceOf(Uint8Array)
    expect(key1!.length).toBe(32)
    // The first blob is already on the server, and the shown key opens it.
    expect(net.puts).toHaveLength(1)
    expect(net.puts[0].ifVersion).toBe(0)
    expect((await openBackupBlob(net.blob!, key1!)).payload.identity).toBe((await v.load(DID))!.identity)
    const rec = await v.load(DID)
    expect(rec!.backup?.version).toBe(1)
    expect(rec!.backup?.wrap.kind).toBe('recovery')
    // The recovery key itself is not stored.
    expect(JSON.stringify(rec)).not.toContain(toB64(key1!))
    expect(await ensureBackup(h)).toBeNull()
    // A backup already on the server means no new local key.
    const net2 = fakeBackupApi()
    net2.setRemote(new Uint8Array([1, 2, 3]), 4)
    const { v: v2 } = await deviceRecord(memoryKV())
    expect(await ensureBackup(host(net2.api, v2))).toBeNull()
    expect((await v2.load(DID))!.backup).toBeUndefined()
  })

  it('drops the key when another device wins the first-write race (412) (#80 F3)', async () => {
    const net = fakeBackupApi({ always412: true })
    const { v } = await deviceRecord(memoryKV())
    expect(await ensureBackup(host(net.api, v))).toBeNull()
    expect(net.puts).toHaveLength(1)
    expect((await v.load(DID))!.backup).toBeUndefined()
  })

  it("saving the version doesn't roll back what the receive loop committed meanwhile (#80 F1, H2)", async () => {
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    // The receive loop commits cursor 42 under the lock while putBackup is
    // in flight; if uploadBackup wrongly held the lock across the call,
    // this would deadlock. The hook is armed only for the uploadBackup
    // call: onPut also fires during ensureBackup's setup put, which would
    // put 42 into the record uploadBackup loads and let a stale-save mutant
    // pass (#80 H3).
    let armed = false
    const net = fakeBackupApi({
      onPut: async () => {
        if (!armed) return
        await withLock(`t:${DID}`, async () => {
          const r = await v.load(DID)
          r!.cursor = 42
          await v.save(r!)
        })
      },
    })
    const h = host(net.api, v)
    await ensureBackup(h)
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    await v.saveConversation(DID, BOB, [msg('1', 'hi', 10)])
    armed = true
    await uploadBackup(h)
    const after = (await v.load(DID))!
    expect(after.cursor).toBe(42) // not rolled back
    expect(after.backup?.version).toBe(2)
  })

  it('persists the backup key only after the first upload succeeds (#80 H1)', async () => {
    const net = fakeBackupApi({ failPutWith: 503 })
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    await expect(ensureBackup(h)).rejects.toThrow(/boom/)
    // The never-shown key is not kept: the next call can set up again.
    expect((await v.load(DID))!.backup).toBeUndefined()
    net.clearFail()
    const key = await ensureBackup(h)
    expect(key).toBeInstanceOf(Uint8Array)
    expect((await v.load(DID))!.backup?.version).toBe(1)
  })

  it('retries a pending backup delete from a failed reset (#80 H4)', async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    const rec = (await v.load(DID))!
    rec.backupDeletePending = true
    await v.save(rec)
    net.setRemote(new Uint8Array([9]), 3) // the stale blob the delete removes
    const key = await ensureBackup(host(net.api, v))
    expect(net.deletes).toBe(1)
    expect(key).toBeInstanceOf(Uint8Array) // fresh setup after the delete
    const after = (await v.load(DID))!
    expect(after.backupDeletePending).toBeUndefined()
    expect(after.backup?.version).toBe(1)
  })

  it('two tabs retrying a pending delete: only one deletes, and the shown key opens the server blob (#80 J1)', async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    const rec = (await v.load(DID))!
    rec.backupDeletePending = true
    await v.save(rec)
    net.setRemote(new Uint8Array([9]), 3) // the stale blob
    const h = host(net.api, v)
    // Both tabs load the record with the flag set and race the retry; under
    // the lock the second reloads, sees the flag cleared and skips its delete.
    const keys = (await Promise.all([ensureBackup(h), ensureBackup(h)])).filter((k) => k !== null)
    expect(net.deletes).toBe(1)
    expect(keys).toHaveLength(1)
    const after = (await v.load(DID))!
    expect(after.backupDeletePending).toBeUndefined()
    expect((await openBackupBlob(net.blob!, keys[0]!)).payload.identity).toBe(after.identity)
  })

  it('adopts the server blob when the first put committed but its response was lost (#80 J2)', async () => {
    const net = fakeBackupApi({ loseResponse: true })
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    const key = await ensureBackup(h) // put commits v1, then throws TypeError
    expect(key).toBeInstanceOf(Uint8Array)
    const rec = (await v.load(DID))!
    expect(rec.backup?.version).toBe(1)
    // The adopted blob opens with the returned recovery key.
    expect((await openBackupBlob(net.blob!, key!)).payload.identity).toBe(rec.identity)
  })

  it("doesn't adopt a server blob sealed under another key after a real failed put (#80 K2)", async () => {
    // Our put fails with a real 503 without committing; while it is in
    // flight, another tab/device commits v1 under its own key. Adopting
    // unconditionally would save our key and return a recovery key that
    // opens nothing.
    const net = fakeBackupApi({
      failPutWith: 503,
      onPut: async () => {
        net.setRemote(
          await sealBackup({ v: 1, identity: 'did:plc:other', history: {}, contacts: [] }, new Uint8Array(32).fill(9)),
          1,
        )
      },
    })
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    await expect(ensureBackup(h)).rejects.toThrow(/boom/)
    expect((await v.load(DID))!.backup).toBeUndefined()
  })

  it('replaces a server backup this device cannot open (#80 J2)', async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    net.setRemote(new Uint8Array([9]), 3) // sealed under a key nobody here holds
    const key = await replaceBackup(host(net.api, v))
    expect(key).toBeInstanceOf(Uint8Array)
    expect(net.deletes).toBe(1)
    expect(net.puts.at(-1)!.ifVersion).toBe(0)
    const rec = (await v.load(DID))!
    expect(rec.backup?.version).toBe(1)
    expect(rec.backupDeletePending).toBeUndefined()
    expect((await openBackupBlob(net.blob!, key!)).payload.identity).toBe(rec.identity)
  })

  it("refuses to replace a server backup this device's key opens (#80 J2)", async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    expect(await ensureBackup(h)).toBeInstanceOf(Uint8Array)
    await expect(replaceBackup(h)).rejects.toThrow(/nothing to replace/)
    expect(net.deletes).toBe(0)
  })

  it('builds the payload from the vault: identity, history, contacts, prunedBefore', async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { rec, v } = await deviceRecord(kv)
    const bobKey = pubOf(bridge.generateIdentity())
    rec.conversations = [BOB]
    rec.prunedBefore = { [BOB]: 5 }
    rec.peers = { [BOB]: { devices: [], identityKey: bobKey, keySince: 123 }, [DID]: { devices: [] } }
    await v.save(rec)
    await v.saveConversation(DID, BOB, [msg('1', 'hi', 10)])
    const p = await buildPayload(host(net.api, v))
    expect(p.identity).toBe(rec.identity)
    expect(p.history).toEqual({ [BOB]: [msg('1', 'hi', 10)] })
    expect(p.contacts).toEqual([{ did: BOB, identityKey: bobKey, keySince: 123, verified: true }])
    expect(p.prunedBefore).toEqual({ [BOB]: 5 })
  })

  it("a contact whose keySince was never recorded is oldest (0), never now() (#80 F2)", async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { rec, v } = await deviceRecord(kv)
    const bobKey = pubOf(bridge.generateIdentity())
    rec.peers = { [BOB]: { devices: [], identityKey: bobKey } } // no keySince
    await v.save(rec)
    const p = await buildPayload({ ...host(net.api, v), now: () => 5000 })
    expect(p.contacts).toEqual([{ did: BOB, identityKey: bobKey, keySince: 0, verified: true }])
  })

  it('uploads sealed with ifVersion, openable with the stored backup key', async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    const h = host(net.api, v)
    await ensureBackup(h)
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    rec.backupPendingAt = 5 // the stored message made the backup dirty (#81 L1)
    await v.save(rec)
    await v.saveConversation(DID, BOB, [msg('1', 'hi', 10)])
    expect(await uploadBackup(h)).toBe(2) // the setup upload was version 1
    expect(net.puts).toHaveLength(2)
    expect(net.puts[1].ifVersion).toBe(1)
    const backup = (await v.load(DID))!.backup!
    const opened = await openBackupWithKey(net.blob!, fromB64(backup.key))
    expect(opened.history).toEqual({ [BOB]: [msg('1', 'hi', 10)] })
    expect(backup.version).toBe(2)
    // A successful upload clears the dirty flag and records when it ran.
    expect((await v.load(DID))!.backupPendingAt).toBeUndefined()
    expect(backup.lastUploadAt).toBeGreaterThan(0)
  })

  it('uploads as a chunk delta: the vault records the have-set, unchanged chunks are skipped, a changed tail travels alone (#204)', async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    const h = host(net.api, v)
    await ensureBackup(h) // version 1 via whole-blob putBackup: no have-set yet
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    const history = Array.from({ length: 300 }, (_, i) => msg(`m${i}`, 'x'.repeat(5000), i))
    await v.saveConversation(DID, BOB, history)
    expect(await uploadBackup(h)).toBe(2)
    expect(net.deltas).toHaveLength(1)
    expect(net.deltas[0].chunkHashes.length).toBeGreaterThan(1)
    expect(net.deltas[0].chunks).toHaveLength(net.deltas[0].chunkHashes.length) // no have-set: all chunks sent
    expect((await v.load(DID))!.backup!.chunkHashes).toEqual(net.deltas[0].chunkHashes) // the have-set is recorded
    // Unchanged payload: every hash is in the have-set, no chunk is sent.
    expect(await uploadBackup(h)).toBe(3)
    expect(net.deltas[1].chunks).toHaveLength(0)
    expect(net.deltas[1].chunkHashes).toEqual(net.deltas[0].chunkHashes)
    // A changed tail: only the last chunk travels.
    await v.saveConversation(DID, BOB, [...history, msg('tail', 'changed', 999)])
    expect(await uploadBackup(h)).toBe(4)
    expect(net.deltas[2].chunks).toHaveLength(1)
    expect(net.deltas[2].chunks[0].hash).toBe(net.deltas[2].chunkHashes.at(-1))
    expect(net.deltas[2].chunkHashes.slice(0, -1)).toEqual(net.deltas[0].chunkHashes.slice(0, -1))
    // The assembled blob is the full backup and opens with the backup key.
    const backup = (await v.load(DID))!.backup!
    const opened = await openBackupWithKey(net.blob!, fromB64(backup.key))
    expect(opened.history[BOB].at(-1)).toEqual(msg('tail', 'changed', 999))
    expect(backup.chunkHashes).toEqual(net.deltas[2].chunkHashes)
  })

  it('on 409 MissingChunks the have-set was stale: resend every chunk; another 409 is not retried (#204 R1 W2/W3)', async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    const h = host(net.api, v)
    await ensureBackup(h)
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    await v.saveConversation(DID, BOB, Array.from({ length: 300 }, (_, i) => msg(`m${i}`, 'x'.repeat(5000), i)))
    expect(await uploadBackup(h)).toBe(2)
    expect(net.deltas).toHaveLength(1)
    const all = net.deltas[0].chunks.length
    expect(all).toBeGreaterThan(1)
    // The server's chunk set vanishes under the vault's have-set: the
    // filtered delta (no chunks) is a 409 and the fallback sends all.
    net.clearChunks()
    expect(await uploadBackup(h)).toBe(3)
    expect(net.n409).toBe(1)
    expect(net.deltas).toHaveLength(3)
    expect(net.deltas[1].chunks).toHaveLength(0) // the refused filtered attempt
    expect(net.deltas[2].chunks).toHaveLength(all) // the fallback resend
    expect((await v.load(DID))!.backup!.chunkHashes).toEqual(net.deltas[2].chunkHashes)
    // A 409 that isn't MissingChunks (mapStoreErr maps more store errors to
    // 409) is a real error, not a silent full resend.
    net.armFail(409)
    await expect(uploadBackup(h)).rejects.toMatchObject({ status: 409, code: 'boom' })
    expect(net.deltas).toHaveLength(4) // no fallback attempt
  })

  it('on 412 the retry deltas against the newer server chunkHashes, not the stale local ones (#204 R1 W2)', async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    const h = host(net.api, v)
    await ensureBackup(h)
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    const history = Array.from({ length: 300 }, (_, i) => msg(`m${i}`, 'x'.repeat(5000), i))
    await v.saveConversation(DID, BOB, history)
    expect(await uploadBackup(h)).toBe(2) // our delta, version 2
    const backup = (await v.load(DID))!.backup!
    const key = fromB64(backup.key)
    // A second device delta-uploads version 3 whose FIRST chunk changed:
    // its message lands early (sentAt 5), so version 3's chunk 0 differs
    // from version 2's — the two have-sets differ early, and a retry that
    // wrongly used the stale local set would resend chunk 0.
    const otherHistory = [...history.slice(0, 5), msg('other', 'from the other device', 5), ...history.slice(5)]
    const remotePayload: BackupPayload = { v: 1, identity: rec.identity!, history: { [BOB]: otherHistory }, contacts: [] }
    const parts = await sealBackupParts(remotePayload, key, [backup.wrap])
    const remoteHashes = parts.chunks.map((c) => c.hash)
    expect(remoteHashes[0]).not.toBe(net.deltas[0].chunkHashes[0]) // v3's early chunk differs from v2's
    const haveV2 = new Set(net.deltas[0].chunkHashes)
    const sentByOther = parts.chunks.filter((c) => !haveV2.has(c.hash))
    expect(sentByOther.length).toBeGreaterThan(0)
    const res = await net.api.putBackupDelta({
      auth: rec.auth, ifVersion: 2, header: toB64(parts.header), chunkHashes: remoteHashes,
      chunks: sentByOther.map((c) => ({ hash: c.hash, ct: toB64(c.ct) })),
    })
    expect(res.version).toBe(3)
    // This device has a local-only message: the 412 merge adds it and the
    // retry sends exactly the chunks missing from version 3's chunk set.
    await v.saveConversation(DID, BOB, [...history, msg('local', 'only here', 600)])
    expect(await uploadBackup(h)).toBe(4)
    const retry = net.deltas.at(-1)!
    expect(retry.ifVersion).toBe(3)
    const remoteSet = new Set(remoteHashes)
    // The merged payload's first chunk equals version 3's (the early
    // message is in both), so it is reused, not resent...
    expect(remoteSet.has(retry.chunkHashes[0])).toBe(true)
    expect(retry.chunks.some((c) => c.hash === retry.chunkHashes[0])).toBe(false)
    // ...and the retry's chunks are exactly the parts the remote set lacks.
    expect([...retry.chunks.map((c) => c.hash)].sort()).toEqual(retry.chunkHashes.filter((h) => !remoteSet.has(h)).sort())
    expect(retry.chunks.length).toBeGreaterThan(0)
    const opened = await openBackupWithKey(net.blob!, key)
    expect(opened.history[BOB].map((m) => m.id).sort()).toEqual([...history.map((m) => m.id), 'local', 'other'].sort())
  })

  it('a message stored while the upload is in flight stays pending and goes out with the next upload (#81 N2)', async () => {
    let armed: (() => Promise<void>) | null = null
    const net = fakeBackupApi({
      onPut: async () => {
        const f = armed
        armed = null
        await f?.()
      },
    })
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    const h = host(net.api, v)
    await ensureBackup(h)
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    await v.saveConversation(DID, BOB, [msg('1', 'before', 10)])
    // The receive loop stores a message (and bumps the change counter, as
    // store() does) while the upload's PUT is in flight.
    armed = async () => {
      await v.saveConversation(DID, BOB, [msg('1', 'before', 10), msg('2', 'during the put', 20)])
      await withLock(`t:${DID}`, async () => {
        const r = await v.load(DID)
        r!.backupPendingAt ??= 20
        r!.backupDirtySeq = (r!.backupDirtySeq ?? 0) + 1
        await v.save(r!)
      })
    }
    await uploadBackup(h)
    const after = (await v.load(DID))!
    const opened = await openBackupWithKey(net.blob!, fromB64(after.backup!.key))
    // Stored during the PUT: not in this blob, and the flag is NOT cleared.
    expect(opened.history[BOB].map((m) => m.text)).toEqual(['before'])
    expect(after.backupPendingAt).toBe(20)
    // The next upload carries it and then clears the flag.
    expect(await uploadBackup(h)).toBe(3)
    const opened2 = await openBackupWithKey(net.blob!, fromB64(after.backup!.key))
    expect(opened2.history[BOB].map((m) => m.text).sort()).toEqual(['before', 'during the put'])
    expect((await v.load(DID))!.backupPendingAt).toBeUndefined()
  })

  it('on 412 fetches the newer blob, merges, and retries with its version', async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    const h = host(net.api, v)
    await ensureBackup(h)
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    await v.saveConversation(DID, BOB, [msg('1', 'local', 10)])
    await uploadBackup(h) // version 1
    // "Another device" writes a newer backup under the same backup key.
    const backup = (await v.load(DID))!.backup!
    const remotePayload: BackupPayload = {
      v: 1, identity: rec.identity!,
      history: { [BOB]: [msg('0', 'from the other device', 5)] },
      contacts: [],
    }
    net.setRemote(await sealBackupWithWraps(remotePayload, fromB64(backup.key), [backup.wrap]), 5)
    // This device has a new message too.
    await v.saveConversation(DID, BOB, [msg('1', 'local', 10), msg('2', 'newer local', 20)])
    expect(await uploadBackup(h)).toBe(6)
    expect(net.puts).toHaveLength(4) // setup + upload + failed 412 + retry
    expect(net.puts[3].ifVersion).toBe(5)
    const merged = await openBackupWithKey(net.blob!, fromB64(backup.key))
    expect(merged.history[BOB].map((m) => m.text).sort()).toEqual(['from the other device', 'local', 'newer local'])
  })

  it("never replaces a newer backup sealed under a different key (rotated elsewhere)", async () => {
    const net = fakeBackupApi()
    const kv = memoryKV()
    const { v } = await deviceRecord(kv)
    const h = host(net.api, v)
    await ensureBackup(h)
    const other = await sealBackup({ v: 1, identity: 'eHk=', history: {}, contacts: [] }, new Uint8Array(32).fill(7) as never)
    net.setRemote(other, 9)
    await expect(uploadBackup(h)).rejects.toThrow(/different key/)
    // Only the setup upload and the failed attempt were made; the remote
    // blob is untouched.
    expect(net.puts).toHaveLength(2)
    expect(net.blob).toBe(other)
  })

  it('restore opens with the recovery key and imports history, contacts and backup state', async () => {
    // "Server" side: a backup sealed under a recovery key.
    const recoveryKey = new Uint8Array(32).fill(3)
    const carolKey = pubOf(bridge.generateIdentity())
    const bobKey = pubOf(bridge.generateIdentity())
    const payload: BackupPayload = {
      v: 1,
      identity: 'aWRlbnRpdHk=', // set below to the restored record's identity
      history: { [BOB]: [msg('1', 'hi', 10), msg('2', 'yo', 20)] },
      contacts: [
        { did: BOB, identityKey: bobKey, keySince: 42, verified: true },
        { did: CAROL, identityKey: carolKey, keySince: 43, verified: false },
      ],
      prunedBefore: { [BOB]: 5 },
    }
    const net = fakeBackupApi()
    const { v: vOld } = await deviceRecord(memoryKV())
    payload.identity = (await vOld.load(DID))!.identity!
    const blob = await sealBackup(payload, recoveryKey)
    net.setRemote(blob, 9)

    // A fresh browser: new device record (as register(restoreIdentity) made).
    const kv2 = memoryKV()
    const { v: v2 } = await deviceRecord(kv2)
    const h2 = host(net.api, v2)
    const opened = await openBackupBlob(blob, recoveryKey)
    expect(opened.payload.identity).toBe(payload.identity)
    await importBackup(h2, opened.payload, opened.backupKey, opened.wrap, 9)

    expect(await v2.loadConversation(DID, BOB)).toEqual(payload.history[BOB])
    const rec2 = (await v2.load(DID))!
    expect(rec2.conversations).toEqual([BOB])
    expect(rec2.prunedBefore).toEqual({ [BOB]: 5 })
    expect(rec2.backup?.version).toBe(9)
    expect(rec2.peers?.[BOB]).toMatchObject({ identityKey: bobKey, keySince: 42 })
    expect(rec2.peers?.[BOB]?.identityChanged).toBeUndefined()
    expect(rec2.peers?.[CAROL]).toMatchObject({ identityKey: carolKey, keySince: 43, identityChanged: true })
    // Verified contact is trusted; the unverified one is not.
    const dev = bridge.Device.restore(rec2.snapshot)
    try {
      expect(toB64(dev.trustedIdentity(BOB)!)).toBe(bobKey)
      expect(dev.trustedIdentity(CAROL)).toBeUndefined()
    } finally {
      dev.free()
    }
    // A wrong recovery key doesn't open it.
    await expect(openBackupBlob(blob, new Uint8Array(32).fill(9))).rejects.toThrow(/doesn't open/)
  })
})

describe('backup key rotation, join, delete and download (#81 L2/L3/L4)', () => {
  it('rotateRecoveryKey re-seals under a new backup key: the new key opens the blob, the old one doesn’t, the vault follows', async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    const key1 = (await ensureBackup(h))!
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    await v.saveConversation(DID, BOB, [msg('1', 'hi', 10)])
    await uploadBackup(h) // version 2: the server blob carries the message
    const key2 = await rotateRecoveryKey(h, key1)
    expect(key2).toBeInstanceOf(Uint8Array)
    expect(toB64(key2)).not.toBe(toB64(key1))
    // The server blob opens with the new recovery key, not the old one, and
    // keeps the payload.
    expect((await openBackupBlob(net.blob!, key2)).payload.history).toEqual({ [BOB]: [msg('1', 'hi', 10)] })
    await expect(openBackupBlob(net.blob!, key1)).rejects.toThrow(/doesn't open/)
    // The vault follows: new key, version, lastUploadAt; the payload's key opens the blob.
    const after = (await v.load(DID))!
    expect(after.backup!.version).toBe(3)
    expect(after.backup!.lastUploadAt).toBeGreaterThan(0)
    expect((await openBackupWithKey(net.blob!, fromB64(after.backup!.key))).history).toEqual({
      [BOB]: [msg('1', 'hi', 10)],
    })
    // A wrong old key is refused.
    await expect(rotateRecoveryKey(h, new Uint8Array(32).fill(9))).rejects.toThrow(/doesn't open/)
  })

  it('rotateRecoveryKey merges on 412 and keeps the other device’s messages (#81 L4)', async () => {
    let armed: (() => Promise<void>) | null = null
    const net = fakeBackupApi({
      onPut: async () => {
        const f = armed
        armed = null
        await f?.()
      },
    })
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    const key1 = (await ensureBackup(h))!
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    await v.saveConversation(DID, BOB, [msg('1', 'local', 10)])
    await uploadBackup(h) // version 2
    const backup = (await v.load(DID))!.backup!
    // While the re-key put is in flight, "another device" commits a newer
    // blob under the same backup key, with its own message.
    armed = async () => {
      const other: BackupPayload = {
        v: 1, identity: rec.identity!,
        history: { [BOB]: [msg('0', 'other device', 5)] },
        contacts: [],
      }
      net.setRemote(await sealBackupWithWraps(other, fromB64(backup.key), [backup.wrap]), 3)
    }
    await v.saveConversation(DID, BOB, [msg('1', 'local', 10), msg('2', 'newer local', 20)])
    const key2 = await rotateRecoveryKey(h, key1)
    // The re-key blob is the union: the server's, the other device's, and
    // this device's not-yet-uploaded message.
    const opened = await openBackupBlob(net.blob!, key2)
    expect(opened.payload.history[BOB].map((m) => m.text).sort()).toEqual(['local', 'newer local', 'other device'])
    expect((await v.load(DID))!.backup!.version).toBe(4)
    await expect(openBackupBlob(net.blob!, key1)).rejects.toThrow(/doesn't open/)
    // Uploads work again under the new key.
    expect(await uploadBackup(h)).toBe(5)
    expect((await openBackupBlob(net.blob!, key2)).payload.history[BOB].map((m) => m.text).sort()).toEqual([
      'local',
      'newer local',
    ])
  })

  it('rotateRecoveryKey adopts the server blob when its put committed but the reply was lost (#81 L3)', async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    const key1 = (await ensureBackup(h))!
    net.armLose() // the re-key put commits v2, then its response is lost
    const key2 = await rotateRecoveryKey(h, key1)
    expect(key2).toBeInstanceOf(Uint8Array)
    expect(toB64(key2)).not.toBe(toB64(key1))
    const after = (await v.load(DID))!
    expect(after.backup!.version).toBe(2)
    // The adopted blob opens with the returned (new) key only.
    expect((await openBackupBlob(net.blob!, key2)).payload.identity).toBe(after.identity)
    await expect(openBackupBlob(net.blob!, key1)).rejects.toThrow(/doesn't open/)
  })

  it('deleteBackup clears the server blob and the local state (#81 L4)', async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    await ensureBackup(h)
    const rec = (await v.load(DID))!
    rec.backupPendingAt = 123
    await v.save(rec)
    await deleteBackup(h)
    expect(net.deletes).toBe(1)
    expect((await net.api.getBackup()).version).toBe(0)
    const after = (await v.load(DID))!
    expect(after.backup).toBeUndefined()
    expect(after.backupDeletePending).toBeUndefined()
    // A later ensureBackup sets up a fresh one.
    expect(await ensureBackup(h)).toBeInstanceOf(Uint8Array)
  })

  it('ensureBackup drops stale local backup state when the server has no backup (#81 L2)', async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    const key1 = (await ensureBackup(h))!
    // The backup is deleted on another device: getBackup has no blob.
    await net.api.deleteBackup({ deviceId: 1, deviceSecret: 'sec' })
    const key2 = (await ensureBackup(h))!
    expect(toB64(key2)).not.toBe(toB64(key1))
    const after = (await v.load(DID))!
    expect(after.backup!.version).toBe(1)
    expect((await openBackupBlob(net.blob!, key2)).payload.identity).toBe(after.identity)
  })

  it('downloadBackup returns the server blob, or null when there is none (#81 L4)', async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    expect(await downloadBackup(h)).toBeNull()
    await ensureBackup(h)
    expect(await downloadBackup(h)).toEqual(net.blob)
  })

  it('joinBackup adopts the server backup with the recovery key, merges the local payload, and uploads work again (#81 L2)', async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    const key1 = (await ensureBackup(h))! // this device's key; unused below
    void key1
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    await v.saveConversation(DID, BOB, [msg('1', 'local only', 10)])
    // Another device rotated: the server blob is under a new backup key.
    const { backupKey: k2, recoveryKey: r2, wrap: w2 } = await newBackupKeyWithRecovery()
    const other: BackupPayload = {
      v: 1, identity: rec.identity!,
      history: { [BOB]: [msg('0', 'other device', 5)] },
      contacts: [],
    }
    net.setRemote(await sealBackupWithWraps(other, k2, [w2]), 7)
    // This device's uploads fail with the different-key error...
    await expect(uploadBackup(h)).rejects.toThrowError(BackupKeyMismatchError)
    await expect(uploadBackup(h)).rejects.toThrow(/different key/)
    // ...so it joins with the current recovery key.
    await joinBackup(h, r2)
    const after = (await v.load(DID))!
    expect(fromB64(after.backup!.key)).toEqual(k2)
    expect(after.backup!.version).toBe(8)
    // The server blob carries both histories and opens with r2.
    const opened = await openBackupBlob(net.blob!, r2)
    expect(opened.payload.history[BOB].map((m) => m.text).sort()).toEqual(['local only', 'other device'])
    // Uploads work again under the adopted key.
    await v.saveConversation(DID, BOB, [msg('1', 'local only', 10), msg('2', 'after join', 20)])
    expect(await uploadBackup(h)).toBe(9)
    // A wrong recovery key is refused.
    await expect(joinBackup(h, new Uint8Array(32).fill(9))).rejects.toThrow(/doesn't open/)
  })

  it('joinBackup adopts the server chunkHashes as the have-set, so the first upload after the join is a delta (#204 R1 W4)', async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    await ensureBackup(h)
    const rec = (await v.load(DID))!
    rec.conversations = [BOB]
    await v.save(rec)
    await v.saveConversation(DID, BOB, Array.from({ length: 300 }, (_, i) => msg(`m${i}`, 'x'.repeat(5000), i)))
    expect(await uploadBackup(h)).toBe(2)
    // Another device re-keys and delta-writes version 3 under a new key.
    const { backupKey: k2, recoveryKey: r2, wrap: w2 } = await newBackupKeyWithRecovery()
    const history = (await v.loadConversation(DID, BOB))!
    const other: BackupPayload = { v: 1, identity: rec.identity!, history: { [BOB]: [...history, msg('other', 'from the other device', 500)] }, contacts: [] }
    const parts = await sealBackupParts(other, k2, [w2])
    const hashes = parts.chunks.map((c) => c.hash)
    const res = await net.api.putBackupDelta({
      auth: rec.auth, ifVersion: 2, header: toB64(parts.header), chunkHashes: hashes,
      chunks: parts.chunks.map((c) => ({ hash: c.hash, ct: toB64(c.ct) })),
    })
    expect(res.version).toBe(3)
    // The join's own upload fails; the adopted have-set must survive it.
    net.armFail(503)
    await expect(joinBackup(h, r2)).rejects.toMatchObject({ status: 503 })
    const after = (await v.load(DID))!
    expect(after.backup!.version).toBe(3)
    expect(after.backup!.chunkHashes).toEqual(hashes)
    // The next upload is a delta against the adopted have-set: it sends
    // only the chunks version 3 doesn't have.
    net.clearFail()
    await v.saveConversation(DID, BOB, [...history, msg('local', 'after join', 600)])
    expect(await uploadBackup(h)).toBe(4)
    const retry = net.deltas.at(-1)!
    expect(retry.ifVersion).toBe(3)
    const have = new Set(hashes)
    expect(retry.chunks.length).toBeGreaterThan(0)
    expect(retry.chunks.length).toBeLessThan(retry.chunkHashes.length)
    for (const c of retry.chunks) expect(have.has(c.hash)).toBe(false)
  })

  it("a successful join's whole-blob put drops the adopted have-set, matching the server's cleared chunk set (#204 R2 X2)", async () => {
    const net = fakeBackupApi()
    const { v } = await deviceRecord(memoryKV())
    const h = host(net.api, v)
    await ensureBackup(h)
    const rec = (await v.load(DID))!
    // The server backup is delta-written (it has a chunk set).
    const { backupKey: k2, recoveryKey: r2, wrap: w2 } = await newBackupKeyWithRecovery()
    const other: BackupPayload = { v: 1, identity: rec.identity!, history: { [BOB]: [msg('0', 'other', 5)] }, contacts: [] }
    const parts = await sealBackupParts(other, k2, [w2])
    const hashes = parts.chunks.map((c) => c.hash)
    const res = await net.api.putBackupDelta({
      auth: rec.auth, ifVersion: 1, header: toB64(parts.header), chunkHashes: hashes,
      chunks: parts.chunks.map((c) => ({ hash: c.hash, ct: toB64(c.ct) })),
    })
    expect(res.version).toBe(2)
    // The join succeeds this time: its upload is a whole-blob putBackup,
    // which clears the server's chunk set — so the vault must drop the
    // have-set too, or the next upload's delta would 409.
    await joinBackup(h, r2)
    const after = (await v.load(DID))!
    expect(after.backup!.version).toBe(3)
    expect(after.backup!.chunkHashes).toBeUndefined()
    expect((await net.api.getBackup()).chunkHashes).toBeUndefined()
    // The next upload is a first delta again: it sends every chunk.
    await uploadBackup(h)
    expect(net.deltas.at(-1)!.chunks).toHaveLength(net.deltas.at(-1)!.chunkHashes.length)
  })
})
