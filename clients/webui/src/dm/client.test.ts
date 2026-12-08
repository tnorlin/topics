// @vitest-environment node
/// <reference types="node" />
// The DM client (vibe-topics #155, part 2a) against a fake PDS that checks
// what the real one checks: the prekey signatures and the identity proof
// (with the bridge's own XEdDSA verify, as the Go PDS does), the device
// auth, and the prekey caps.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { IDBFactory, IDBKeyRange as FakeKeyRange } from 'fake-indexeddb'
import { beforeAll, describe, expect, it } from 'vitest'
import * as bridge from './wasm/dm_bridge.js'
import { fromB64, toB64 } from './b64'
import { checkServerKeyId, CERT_RENEW_MS, didForSender, DmClient, DMError, PREKEYS_LOW } from './client'
import { WASM_SRI } from './config'
import type { DeviceAuth, DmApi, PreKey, PutDeviceRequest, PutLinkRequest, SignedKey } from './dmApi'
import { claimOf, generateLinkSecret, linkIdOf, linkIdOfClaim, linkUri, parseLinkCode, unwrapLinkPayload } from './linking'
import { indexedDbKV, memoryKV, vault } from './vault'

const root = process.cwd()
const certs = JSON.parse(readFileSync(join(root, 'src/dm/testdata/certs.json'), 'utf8'))
const NOW = Date.UTC(2026, 10, 28, 12)

beforeAll(() => {
  bridge.initSync({ module: readFileSync(join(root, 'src/dm/wasm/dm_bridge_bg.wasm')) })
})

class HTTPError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`)
  }
}

// A PDS for one account, checking requests as topics-pds does.
function fakePds(did: string, { firstDeviceId = 1, cert = certs.alice.senderCertificate as string } = {}) {
  const s = {
    identityKey: undefined as string | undefined,
    devices: new Map<number, { secret: string; preKeys: Map<number, string>; kyber: Map<number, string>; lastSeen: number }>(),
    nextId: firstDeviceId,
    calls: [] as string[],
    puts: [] as PutDeviceRequest[],
    cert,
    certExpires: new Date(NOW + 24 * 3600 * 1000).toISOString(),
    deleteFails: false,
    // Device links (#205), as pds_dm_links: linkId (b64, the SHA-256 of the
    // claim token) -> payload + expiry. Only the hash id and the ciphertext
    // are stored; the claim deletes the row (DELETE … RETURNING).
    links: new Map<string, { payload: string; expiresAt: number }>(),
    // The account's backup blob, for a link that carries the backup key.
    backup: undefined as undefined | { blob: string; version: number; chunkHashes?: string[] },
  }
  const auth = (a: DeviceAuth) => {
    const d = s.devices.get(a.deviceId)
    if (!d || d.secret !== a.deviceSecret) throw new HTTPError(403, 'DeviceAuthFailed')
    return d
  }
  const verify = (key: string, msg: Uint8Array, sig: string) => bridge.verifySignature(fromB64(key), msg, fromB64(sig))
  const api: DmApi = {
    async putDevice(r) {
      s.calls.push('putDevice')
      s.puts.push(r)
      if (!verify(r.identityKey, fromB64(r.signedPreKey.publicKey), r.signedPreKey.signature)) throw new HTTPError(403, 'BadSignature')
      if (!verify(r.identityKey, fromB64(r.kyberLastResort.publicKey), r.kyberLastResort.signature)) throw new HTTPError(403, 'BadSignature')
      if (Math.abs(r.proofTime - NOW / 1000) > 300) throw new HTTPError(403, 'BadSignature')
      const msg = bridge.proofMessage(did, r.registrationId, r.signedPreKey.keyId, fromB64(r.signedPreKey.publicKey),
        r.kyberLastResort.keyId, fromB64(r.kyberLastResort.publicKey), r.proofTime, !!r.auth, !!r.resetIdentity)
      if (!verify(r.identityKey, msg, r.identityProof)) throw new HTTPError(403, 'BadSignature')
      if (s.identityKey && s.identityKey !== r.identityKey && !r.resetIdentity) throw new HTTPError(409, 'IdentityMismatch')
      // topics-pds: a reset without device auth is refused while any device
      // was seen in the last 7 days (R2 P1); a new device counts as seen.
      const week = 7 * 24 * 3600 * 1000
      if (r.resetIdentity && !r.auth && [...s.devices.values()].some((d) => NOW - d.lastSeen < week)) {
        throw new HTTPError(409, 'IdentityResetLocked')
      }
      if (r.resetIdentity) s.devices.clear()
      s.identityKey = r.identityKey
      const deviceId = s.nextId++
      const secret = toB64(crypto.getRandomValues(new Uint8Array(32)))
      s.devices.set(deviceId, { secret, preKeys: new Map(), kyber: new Map(), lastSeen: NOW })
      return { deviceId, deviceSecret: secret }
    },
    async listDevices() {
      s.calls.push('listDevices')
      return {
        identityKey: s.identityKey,
        deviceListVersion: 1,
        devices: [...s.devices.keys()].map((deviceId) => ({ deviceId, createdAt: '', lastSeenAt: '' })),
      }
    },
    async deleteDevice(a, target) {
      s.calls.push('deleteDevice')
      auth(a)
      s.devices.delete(target)
    },
    async uploadPrekeys(a, preKeys: PreKey[], kyberPreKeys: SignedKey[]) {
      s.calls.push('uploadPrekeys')
      const d = auth(a)
      if (preKeys.length > 100 || kyberPreKeys.length > 100) throw new HTTPError(400, 'TooMany')
      for (const k of kyberPreKeys) {
        if (!verify(s.identityKey!, fromB64(k.publicKey), k.signature)) throw new HTTPError(403, 'BadSignature')
      }
      for (const k of preKeys) d.preKeys.set(k.keyId, k.publicKey)
      for (const k of kyberPreKeys) d.kyber.set(k.keyId, k.publicKey)
      if (d.preKeys.size > 200 || d.kyber.size > 200) throw new HTTPError(400, 'TooMany')
    },
    async getPrekeyCount(a) {
      s.calls.push('getPrekeyCount')
      const d = auth(a)
      return { preKeys: d.preKeys.size, kyberPreKeys: d.kyber.size }
    },
    async getSenderCertificate(a) {
      s.calls.push('getSenderCertificate')
      auth(a)
      return { certificate: s.cert, expiresAt: s.certExpires }
    },
    // Messaging is tested in messaging.test.ts, against a fake network.
    getBundles: async () => { throw new Error('not in these tests') },
    send: async () => { throw new Error('not in these tests') },
    listInbox: async () => { throw new Error('not in these tests') },
    ack: async () => { throw new Error('not in these tests') },
    // Backup is tested in backup.test.ts/backupSync.test.ts, against the format.
    putBackup: async () => { throw new Error('not in these tests') },
    putBackupDelta: async () => { throw new Error('not in these tests') },
    getBackup: async () => {
      s.calls.push('getBackup')
      return s.backup ?? { version: 0 }
    },
    deleteBackup: async () => {
      if (s.deleteFails) throw new HTTPError(503, 'Busy')
      s.calls.push('deleteBackup')
    },
    // Device links (#205), checked as topics-pds checks them: device auth on
    // put/delete, the claim atomic, one-time and row-deleting, every getLink
    // failure the same 404 UnknownLink. getLink needs only the session (this
    // fake is one account's PDS, so the account match is implicit) and sends
    // the claim token, never the raw QR secret (key separation, api#135 R1).
    putLink: async (r: PutLinkRequest) => {
      s.calls.push('putLink')
      auth(r.auth)
      if (fromB64(r.linkId).length !== 32) throw new HTTPError(400, 'BadRequest')
      if (fromB64(r.payload).length > 64 << 10) throw new HTTPError(413, 'TooLarge')
      // Pending = unexpired (api#135 R1 L2).
      let pending = 0
      for (const l of s.links.values()) if (l.expiresAt > NOW) pending++
      if (pending >= 3) throw new HTTPError(409, 'TooManyLinks')
      s.links.set(r.linkId, { payload: r.payload, expiresAt: NOW + 300_000 })
    },
    getLink: async (r) => {
      s.calls.push('getLink')
      if (fromB64(r.linkId).length !== 32 || fromB64(r.claimToken).length !== 32) throw new HTTPError(400, 'BadRequest')
      const derived = toB64(createHash('sha256').update(fromB64(r.claimToken)).digest())
      const link = s.links.get(r.linkId)
      if (!link || link.expiresAt <= NOW || derived !== r.linkId) throw new HTTPError(404, 'UnknownLink')
      s.links.delete(r.linkId) // the atomic one-time claim deletes the row
      return { payload: link.payload, createdHour: new Date(NOW).toISOString() }
    },
    deleteLink: async (r) => {
      s.calls.push('deleteLink')
      auth(r.auth)
      if (fromB64(r.linkId).length === 0) s.links.clear() // empty id: cancel all
      else s.links.delete(r.linkId) // idempotent
    },
  }
  return { api, s }
}

// Alice's client, with the fixture identity, so the fixture certificate
// (device 1) is hers.
function aliceClient(pds = fakePds(certs.alice.did), kv = memoryKV(), now = () => NOW) {
  const client = new DmClient(certs.alice.did, {
    bridge,
    api: pds.api,
    vault: vault(kv),
    trustRoot: fromB64(certs.trustRoot),
    now,
    newIdentity: () => fromB64(certs.alice.identity),
    persist: async () => true,
  })
  return { client, pds, kv }
}

describe('dm client: setting up a device', () => {
  it('registers the first device with a proof the PDS accepts, then uploads prekeys', async () => {
    const { client, pds } = aliceClient()
    expect(await client.status()).toEqual({ state: 'new' })
    expect(await client.register()).toEqual({ deviceId: 1, persisted: true })
    expect(await client.status()).toEqual({ state: 'ready', deviceId: 1 })
    const d = pds.s.devices.get(1)!
    expect(d.preKeys.size).toBe(100)
    expect(d.kyber.size).toBe(100)
    // The last-resort key is id 1; the one-time Kyber keys start at 2.
    expect([...d.kyber.keys()].sort((a, b) => a - b)[0]).toBe(2)
    expect(pds.s.puts[0].resetIdentity).toBeUndefined()
  })

  it("won't register over an account identity, but can reset it", async () => {
    const pds = fakePds(certs.alice.did)
    await aliceClient(pds).client.register()
    // Another browser: no device here, an identity on the account.
    const kv = memoryKV()
    const other = new DmClient(certs.alice.did, {
      bridge, api: pds.api, vault: vault(kv), trustRoot: fromB64(certs.trustRoot), now: () => NOW,
    })
    expect(await other.status()).toEqual({ state: 'needs-restore' })
    await expect(other.register()).rejects.toThrow(/restore it from a backup, or reset/)
    // The reset lock: refused while the other device is active...
    await expect(other.register({ resetIdentity: true })).rejects.toThrow(/IdentityResetLocked/)
    // ...and allowed once it has been unseen for over a week.
    pds.s.devices.get(1)!.lastSeen = NOW - 8 * 24 * 3600 * 1000
    expect(await other.register({ resetIdentity: true })).toEqual({ deviceId: 2, persisted: false })
    // The proof covers the reset flag: the fake PDS rebuilt it with reset set.
    expect(pds.s.puts.at(-1)!.resetIdentity).toBe(true)
    expect(pds.s.devices.has(1)).toBe(false)
    // A reset removes the old backup too: it holds the previous identity
    // and can neither be restored nor merged (#80 F4). The pending flag is
    // written ahead with the reset record and cleared once the delete lands
    // (#80 J3).
    expect(pds.s.calls).toContain('deleteBackup')
    expect((await vault(kv).load(certs.alice.did))!.backupDeletePending).toBeUndefined()
  })

  it('records a pending backup delete when the reset-time delete fails (#80 H4)', async () => {
    const pds = fakePds(certs.alice.did)
    await aliceClient(pds).client.register()
    const kv = memoryKV()
    const other = new DmClient(certs.alice.did, {
      bridge, api: pds.api, vault: vault(kv), trustRoot: fromB64(certs.trustRoot), now: () => NOW,
    })
    // The other device has been unseen for over a week, so the reset is allowed.
    pds.s.devices.get(1)!.lastSeen = NOW - 8 * 24 * 3600 * 1000
    pds.s.deleteFails = true
    await other.register({ resetIdentity: true })
    expect(pds.s.calls).not.toContain('deleteBackup')
    // The failed delete is recorded, so ensureBackup retries it.
    expect((await vault(kv).load(certs.alice.did))!.backupDeletePending).toBe(true)
  })

  it('stores no device when putDevice returns no device secret', async () => {
    const pds = fakePds(certs.alice.did)
    const put = pds.api.putDevice
    pds.api.putDevice = async (r) => ({ deviceId: (await put(r)).deviceId })
    const { client, kv } = aliceClient(pds)
    await expect(client.register()).rejects.toThrow(/no device secret/)
    expect(kv.raw.has(`records/record:${certs.alice.did}`)).toBe(false)
  })

  // #76 R1 V1: the PDS stored the device, the answer never arrived. The
  // identity is on the account, nobody holds the orphaned device's
  // secret, and a reset would be locked for 7 days. The pending identity
  // lets the next register add a fresh device under it.
  it('recovers a registration whose putDevice answer was lost', async () => {
    const pds = fakePds(certs.alice.did, { firstDeviceId: 7 })
    const put = pds.api.putDevice
    pds.api.putDevice = async (r) => {
      await put(r)
      throw new HTTPError(502, 'BadGateway')
    }
    const { client, kv } = aliceClient(pds)
    await expect(client.register()).rejects.toThrow(/502/)
    expect(pds.s.devices.has(7)).toBe(true)
    expect(kv.raw.has(`records/record:${certs.alice.did}`)).toBe(false)
    pds.api.putDevice = put
    expect(await client.status()).toEqual({ state: 'new' })
    expect(await client.register()).toEqual({ deviceId: 8, persisted: true })
    expect(await client.status()).toEqual({ state: 'ready', deviceId: 8 })
    // An ordinary registration under the same identity: no reset.
    expect(pds.s.puts.at(-1)!.resetIdentity).toBeUndefined()
    expect(pds.s.puts.at(-1)!.identityKey).toBe(pds.s.puts[0].identityKey)
    // Fresh device keys: the orphan's signed prekey isn't reused.
    expect(pds.s.puts.at(-1)!.signedPreKey.publicKey).not.toBe(pds.s.puts[0].signedPreKey.publicKey)
    expect(kv.raw.has(`records/pending:${certs.alice.did}`)).toBe(false)
    // The orphan from the lost answer is gone: only this browser held the
    // identity it was under (#76 R2 W1).
    expect([...pds.s.devices.keys()]).toEqual([8])
  })

  it("leaves the account's other devices alone after an ordinary registration", async () => {
    // The account's first device, then a second browser under the same
    // identity (as a restore will add): device 1 stays.
    const pds = fakePds(certs.alice.did)
    await aliceClient(pds).client.register()
    const v = vault(memoryKV())
    await v.savePending({ did: certs.alice.did, identity: certs.alice.identity, created: false })
    const second = new DmClient(certs.alice.did, { bridge, api: pds.api, vault: v, trustRoot: fromB64(certs.trustRoot), now: () => NOW })
    expect(await second.register()).toEqual({ deviceId: 2, persisted: false })
    expect([...pds.s.devices.keys()].sort()).toEqual([1, 2])
  })

  it("doesn't resume another browser's identity", async () => {
    const pds = fakePds(certs.alice.did)
    await aliceClient(pds).client.register()
    // This browser has a pending identity of its own, not the account's.
    const kv = memoryKV()
    const v = vault(kv)
    await v.savePending({ did: certs.alice.did, identity: toB64(bridge.generateIdentity()), created: true })
    const other = new DmClient(certs.alice.did, { bridge, api: pds.api, vault: v, trustRoot: fromB64(certs.trustRoot), now: () => NOW })
    expect(await other.status()).toEqual({ state: 'needs-restore' })
    await expect(other.register()).rejects.toThrow(/restore it from a backup, or reset/)
  })

  it("won't register a second device of its own in the same browser", async () => {
    const { client } = aliceClient()
    await client.register()
    await expect(client.register()).rejects.toThrow(/already a DM device/)
  })

  it('keeps the device encrypted at rest under a non-extractable key', async () => {
    const { client, kv } = aliceClient()
    await client.register()
    const sealed = kv.raw.get(`records/record:${certs.alice.did}`) as { data: Uint8Array }
    const text = new TextDecoder('latin1').decode(sealed.data)
    expect(text).not.toContain('identity')
    expect(text).not.toContain(certs.alice.identity.slice(0, 20))
    const key = kv.raw.get(`keys/${certs.alice.did}`) as CryptoKey
    expect(key.extractable).toBe(false)
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow()
  })

  it("won't load a record moved to another account", async () => {
    const { client, kv } = aliceClient()
    await client.register()
    kv.raw.set('records/record:did:plc:mallory', kv.raw.get(`records/record:${certs.alice.did}`))
    kv.raw.set('keys/did:plc:mallory', kv.raw.get(`keys/${certs.alice.did}`))
    await expect(vault(kv).load('did:plc:mallory')).rejects.toThrow()
  })

  it('works on IndexedDB too', async () => {
    const kv = indexedDbKV('topics-dm-test', new IDBFactory(), FakeKeyRange)
    const { client } = aliceClient(fakePds(certs.alice.did), kv as ReturnType<typeof memoryKV>)
    await client.register()
    expect(await client.status()).toEqual({ state: 'ready', deviceId: 1 })
    expect((await vault(kv).load(certs.alice.did))!.auth.deviceId).toBe(1)
  })
})

describe('dm client: prekeys', () => {
  it('refills only below the low mark, to the target', async () => {
    const { client, pds } = aliceClient()
    await client.register()
    expect(await client.topUp()).toEqual({ preKeys: 0, kyberPreKeys: 0 })
    const d = pds.s.devices.get(1)!
    // Peers claim 60 of each.
    for (const m of [d.preKeys, d.kyber]) for (const k of [...m.keys()].slice(0, 60)) m.delete(k)
    expect(PREKEYS_LOW).toBe(50)
    expect(await client.topUp()).toEqual({ preKeys: 100, kyberPreKeys: 100 })
    expect(d.preKeys.size).toBe(140)
    // New ids never reuse old ones.
    expect(Math.max(...d.preKeys.keys())).toBe(200)
  })

  it('saves new prekeys before uploading them, so a lost answer never reuses ids', async () => {
    const { client, pds } = aliceClient()
    await client.register()
    const d = pds.s.devices.get(1)!
    d.preKeys.clear()
    d.kyber.clear()
    const upload = pds.api.uploadPrekeys
    pds.api.uploadPrekeys = async (...a) => {
      await upload(...a) // the PDS stores them, but the answer is lost
      throw new HTTPError(502, 'BadGateway')
    }
    await expect(client.topUp()).rejects.toThrow(/502/)
    pds.api.uploadPrekeys = upload
    const before = { pre: new Set(d.preKeys.keys()), kyber: new Set(d.kyber.keys()) }
    d.preKeys.clear()
    d.kyber.clear()
    await client.topUp()
    expect([...d.preKeys.keys()].some((k) => before.pre.has(k))).toBe(false)
    expect([...d.kyber.keys()].some((k) => before.kyber.has(k))).toBe(false)
  })

  it("serializes this account's operations: concurrent top-ups upload once", async () => {
    const { client, pds } = aliceClient()
    await client.register()
    const d = pds.s.devices.get(1)!
    d.preKeys.clear()
    d.kyber.clear()
    const before = pds.s.calls.filter((c) => c === 'uploadPrekeys').length
    await Promise.all([client.topUp(), client.topUp(), client.topUp()])
    expect(pds.s.calls.filter((c) => c === 'uploadPrekeys').length - before).toBe(1)
  })
})

describe('dm client: the sender certificate', () => {
  it("is fetched once, verified, and cached until it's near expiry", async () => {
    let now = NOW
    const { client, pds } = aliceClient(fakePds(certs.alice.did), memoryKV(), () => now)
    await client.register()
    const c1 = await client.senderCertificate()
    expect(toB64(c1)).toBe(certs.alice.senderCertificate)
    await client.senderCertificate()
    expect(pds.s.calls.filter((c) => c === 'getSenderCertificate')).toHaveLength(1)
    now = Date.parse(pds.s.certExpires) - CERT_RENEW_MS + 1
    await client.senderCertificate()
    expect(pds.s.calls.filter((c) => c === 'getSenderCertificate')).toHaveLength(2)
  })

  // #76 R1 V2: the cache ends at the certificate's own verified expiry,
  // not at the server's expiresAt string.
  it("renews by the certificate's own expiry, even if expiresAt says later", async () => {
    let now = NOW
    const pds = fakePds(certs.alice.did)
    pds.s.certExpires = '2200-01-01T00:00:00Z'
    const { client } = aliceClient(pds, memoryKV(), () => now)
    await client.register()
    await client.senderCertificate()
    now = certs.expiresMs - CERT_RENEW_MS + 1
    // An hour before the certificate itself expires: fetched again, not
    // served from the cache that expiresAt alone would keep until 2200.
    await client.senderCertificate()
    expect(pds.s.calls.filter((c) => c === 'getSenderCertificate')).toHaveLength(2)
  })

  it("refuses a certificate naming another account, even with this device's key", async () => {
    const { client } = aliceClient(fakePds(certs.alice.did, { cert: certs.misnamed.senderCertificate }))
    await client.register()
    await expect(client.senderCertificate()).rejects.toThrow(/isn't this device's/)
  })

  it("refuses a certificate for another account, device or key", async () => {
    // Bob's certificate, handed to Alice.
    const { client } = aliceClient(fakePds(certs.alice.did, { cert: certs.bob.senderCertificate }))
    await client.register()
    await expect(client.senderCertificate()).rejects.toThrow(/isn't this device's/)
    // Alice's certificate names device 1; this PDS makes her device 2.
    const two = aliceClient(fakePds(certs.alice.did, { firstDeviceId: 2 }))
    await two.client.register()
    await expect(two.client.senderCertificate()).rejects.toThrow(/isn't this device's/)
  })

  it("refuses a certificate for this account and device under another key", async () => {
    // The impostor's certificate: Alice's sender UUID, device 9, not her key.
    const { client } = aliceClient(fakePds(certs.alice.did, { firstDeviceId: 9, cert: certs.impostor.senderCertificate }))
    await client.register()
    await expect(client.senderCertificate()).rejects.toThrow(/isn't this device's/)
  })

  it('keeps the highest server key id, and refuses a certificate far below it (K1)', async () => {
    const { client, kv } = aliceClient()
    await client.register()
    await client.senderCertificate()
    const v = vault(kv)
    const rec = (await v.load(certs.alice.did))!
    expect(rec.highestServerKeyId).toBe(certs.serverKeyId)
    // A later rotation reached key 5: this fixture's key 1 is now too old.
    rec.highestServerKeyId = 5
    delete rec.cert
    await v.save(rec)
    await expect(client.senderCertificate()).rejects.toThrow(/more than one rotation behind/)
  })

  it('refuses a server key more than one rotation behind the highest seen (K1)', () => {
    expect(checkServerKeyId(0, 1)).toBe(1)
    expect(checkServerKeyId(5, 4)).toBe(5)
    expect(checkServerKeyId(5, 6)).toBe(6)
    expect(() => checkServerKeyId(5, 3)).toThrow(DMError)
  })
})

describe('dm client: removing devices', () => {
  it('removes another device, or this one with its local state', async () => {
    const pds = fakePds(certs.alice.did)
    const { client } = aliceClient(pds)
    await client.register()
    await client.removeDevice(1)
    expect(pds.s.devices.has(1)).toBe(false)
    expect(await client.status()).toEqual({ state: 'needs-restore' })
  })

  it('lists the account’s devices as a session call, and removing another keeps this one', async () => {
    const pds = fakePds(certs.alice.did)
    const { client } = aliceClient(pds)
    await client.register()
    // Another device of the account, as putDevice registered it.
    pds.s.devices.set(2, { secret: 'x', preKeys: new Map(), kyber: new Map(), lastSeen: NOW })
    const list = await client.listDevices()
    expect(list.devices.map((d) => d.deviceId).sort()).toEqual([1, 2])
    expect(list.identityKey).toBeTruthy()
    expect(list.deviceListVersion).toBe(1)
    await client.removeDevice(2)
    expect(pds.s.devices.has(2)).toBe(false)
    expect(await client.status()).toEqual({ state: 'ready', deviceId: 1 })
  })
})

describe('dm client: device linking (#205)', () => {
  it('createLink stores only the hash id and the ciphertext at the PDS', async () => {
    const { client, pds } = aliceClient()
    await client.register()
    const { code, linkId, expiresAt } = await client.createLink()
    expect(expiresAt).toBe(NOW + 300_000) // DMLinkTTLSeconds
    const { secret } = parseLinkCode(code)
    const claim = await claimOf(secret)
    expect(toB64(await linkIdOfClaim(claim))).toBe(linkId) // the PDS key is the hash of the claim
    expect(toB64(await linkIdOf(secret))).toBe(linkId)
    const stored = pds.s.links.get(linkId)!
    // The stored payload is ciphertext, and opens only with the QR secret —
    // not with the claim token the server sees on getLink (key separation,
    // api#135 R1 L1).
    expect(stored.payload).not.toContain(certs.alice.identity.slice(0, 20))
    const payload = await unwrapLinkPayload(secret, certs.alice.did, fromB64(stored.payload))
    expect(payload).toEqual({ v: 1, identity: certs.alice.identity })
    await expect(unwrapLinkPayload(generateLinkSecret(), certs.alice.did, fromB64(stored.payload))).rejects.toThrow()
    await expect(unwrapLinkPayload(claim, certs.alice.did, fromB64(stored.payload))).rejects.toThrow()
  })

  it('a new browser of the account claims the link and registers with the identity key', async () => {
    const pds = fakePds(certs.alice.did)
    const a = aliceClient(pds)
    await a.client.register()
    const { code } = await a.client.createLink()
    // The new browser: the same account's session, no device here.
    const kvB = memoryKV()
    const b = new DmClient(certs.alice.did, {
      bridge, api: pds.api, vault: vault(kvB), trustRoot: fromB64(certs.trustRoot), now: () => NOW,
    })
    expect(await b.status()).toEqual({ state: 'needs-restore' })
    await b.claimLink(code)
    expect(await b.status()).toEqual({ state: 'ready', deviceId: 2 })
    // The linked payload carried the identity key pair, and this browser
    // stored it — putDevice's identity proof verified against it (the fake
    // PDS rebuilds and verifies the proof), so the account identity is the
    // living device's and only an identity-key holder could add this device.
    expect((await vault(kvB).load(certs.alice.did))!.identity).toBe(certs.alice.identity)
    expect(pds.s.puts.at(-1)!.identityKey).toBe(pds.s.puts[0].identityKey)
    expect(pds.s.identityKey).toBe(pds.s.puts[0].identityKey)
    // One-time: a second claim of the same code is the same 404 as a code
    // with a different secret (whose claim token doesn't match).
    await expect(b.claimLink(code)).rejects.toThrow(/404 UnknownLink/)
    await expect(b.claimLink(linkUri(generateLinkSecret()))).rejects.toThrow(/404 UnknownLink/)
  })

  it('refuses past 3 pending links until one is cancelled, an empty id cancels all, and a cancelled link can’t be claimed', async () => {
    const pds = fakePds(certs.alice.did)
    const { client } = aliceClient(pds)
    await client.register()
    const made = [await client.createLink(), await client.createLink(), await client.createLink()]
    await expect(client.createLink()).rejects.toThrow(/409 TooManyLinks/)
    await client.cancelLink(made[0].linkId)
    await client.createLink() // room again
    await client.cancelLink(made[0].linkId) // idempotent
    const b = new DmClient(certs.alice.did, {
      bridge, api: pds.api, vault: vault(memoryKV()), trustRoot: fromB64(certs.trustRoot), now: () => NOW,
    })
    await expect(b.claimLink(made[0].code)).rejects.toThrow(/404 UnknownLink/) // cancelled
    await b.claimLink(made[1].code) // a live one still works
    expect(await b.status()).toEqual({ state: 'ready', deviceId: 2 })
    // An empty id cancels every pending link (a reload lost the ids).
    await client.cancelLink('')
    expect(pds.s.links.size).toBe(0)
    await client.createLink() // room again after delete-all
  })

  it('a claimed link yields the identity key only — the backup is not touched (api#135 R2 L3)', async () => {
    const pds = fakePds(certs.alice.did)
    const a = aliceClient(pds)
    await a.client.register()
    // Even with a backup on the account, the link payload must not carry
    // its key: getBackup is session-only, so a claim thief would read the
    // whole history without registering a device.
    pds.s.backup = { blob: toB64(crypto.getRandomValues(new Uint8Array(64))), version: 5 }
    const { code } = await a.client.createLink()
    const { secret } = parseLinkCode(code)
    const linkId = toB64(await linkIdOf(secret))
    const kvB = memoryKV()
    const b = new DmClient(certs.alice.did, {
      bridge, api: pds.api, vault: vault(kvB), trustRoot: fromB64(certs.trustRoot), now: () => NOW,
    })
    await b.claimLink(code)
    expect(await b.status()).toEqual({ state: 'ready', deviceId: 2 })
    // The payload held only the identity pair; no backup fetch, no key.
    expect(pds.s.calls).not.toContain('getBackup')
    expect((await vault(kvB).load(certs.alice.did))!.backup).toBeUndefined()
    // The claim deleted the row (DELETE … RETURNING).
    expect(pds.s.links.has(linkId)).toBe(false)
  })

  it('a malformed code fails locally, before any call', async () => {
    const { client, pds } = aliceClient()
    await client.register()
    await expect(client.claimLink('not a code')).rejects.toThrow(/not a topics link code/)
    expect(pds.s.calls).not.toContain('getLink')
  })
})

describe('dm client: senders and the module pin', () => {
  it('maps a sealed sender UUID back to a contact DID', () => {
    const dids = [certs.bob.did, certs.alice.did]
    expect(didForSender(bridge, bridge.senderUuid(certs.alice.did), dids)).toBe(certs.alice.did)
    expect(didForSender(bridge, bridge.senderUuid('did:plc:stranger'), dids)).toBeNull()
  })

  it('pins the committed module: WASM_SRI is its sha384', () => {
    const wasm = readFileSync(join(root, 'src/dm/wasm/dm_bridge_bg.wasm'))
    expect(WASM_SRI).toBe(`sha384-${createHash('sha384').update(wasm).digest('base64')}`)
  })
})
