// @vitest-environment node
/// <reference types="node" />
// End-to-end encrypted messaging (vibe-topics #155, part 2b-1): real
// libsignal sessions between several accounts and devices, over a fake
// network that behaves like the PDS for bundles, sends (with the device
// list check), inboxes and acks.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { APIError } from '../api'
import * as bridge from './wasm/dm_bridge.js'
import { fromB64, toB64 } from './b64'
import type { Bundle, DeviceAuth, DmApi, Envelope, InboxPage } from './dmApi'
import { HELD_MAX, IdentityChangedError, Messenger, SELF_COPY_MAX_MS, validTime } from './messaging'
import { memoryKV, vault, type Vault } from './vault'

const root = process.cwd()
const certs = JSON.parse(readFileSync(join(root, 'src/dm/testdata/certs.json'), 'utf8'))
const ALICE = certs.alice.did as string
const BOB = certs.bob.did as string
let now = Date.UTC(2026, 10, 28, 12)
const clock = () => now
// A test that skews the shared clock must not leak the skew into the next
// one (#84 R1 E4).
afterEach(() => {
  now = Date.UTC(2026, 10, 28, 12)
})
/** The PDS truncates an envelope's arrival time to the hour (design §3). */
const hourMs = (t: number) => Math.floor(t / 3_600_000) * 3_600_000
const hourOf = (t: number) => new Date(hourMs(t)).toISOString()

beforeAll(() => {
  bridge.initSync({ module: readFileSync(join(root, 'src/dm/wasm/dm_bridge_bg.wasm')) })
})

const publicKeyOf = (identity: string) => {
  const d = new bridge.Device('did:plc:x', fromB64(identity), 1)
  try {
    return toB64(d.identityKey())
  } finally {
    d.free()
  }
}

type FakeDevice = {
  secret: string
  registrationId: number
  signedPreKey: Bundle['signedPreKey']
  kyberLastResort: Bundle['kyberPreKey']
  preKeys: Map<number, string>
  kyber: Map<number, Bundle['kyberPreKey']>
  inbox: Envelope[]
}

// A PDS for several accounts. network.api(did) is the BFF as that
// account's session sees it.
function network() {
  const accounts = new Map<string, { identityKey?: string; devices: Map<number, FakeDevice>; nextId: number; version: number; backup?: Uint8Array; backupVersion: number; backupChunkHashes?: string[]; backupChunks: Map<string, Uint8Array> }>()
  const fixtureCerts = new Map<string, Record<string, string>>()
  for (const name of ['alice', 'bob', 'bobReset']) fixtureCerts.set(publicKeyOf(certs[name].identity), certs[name].certs)
  let seq = 0
  // Every putBackupDelta, as the client sent it: how many chunks traveled
  // and the full chunk hash list (#204).
  const deltas: { sentChunks: number; chunkHashes: string[] }[] = []
  // Long-polls waiting, per device: a send wakes only its recipients'.
  const waiters = new Map<FakeDevice, (() => void)[]>()
  const acct = (did: string) => {
    let a = accounts.get(did)
    if (!a) accounts.set(did, (a = { devices: new Map(), nextId: 1, version: 0, backupVersion: 0, backupChunks: new Map() }))
    return a
  }
  const auth = (did: string, au: DeviceAuth) => {
    const d = acct(did).devices.get(au.deviceId)
    if (!d || d.secret !== au.deviceSecret) throw new APIError(403, 'DeviceAuthFailed', 'DeviceAuthFailed')
    return d
  }
  const calls: string[] = []
  const api = (me: string): DmApi => logged(me, {
    async putDevice(r) {
      const a = acct(me)
      if (a.identityKey && a.identityKey !== r.identityKey && !r.resetIdentity) throw new APIError(409, 'IdentityMismatch', 'IdentityMismatch')
      if (r.resetIdentity) a.devices.clear()
      a.identityKey = r.identityKey
      const id = a.nextId++
      const secret = toB64(crypto.getRandomValues(new Uint8Array(32)))
      a.devices.set(id, {
        secret, registrationId: r.registrationId, signedPreKey: r.signedPreKey, kyberLastResort: r.kyberLastResort,
        preKeys: new Map(), kyber: new Map(), inbox: [],
      })
      a.version++
      return { deviceId: id, deviceSecret: secret }
    },
    async listDevices() {
      const a = acct(me)
      return { identityKey: a.identityKey, deviceListVersion: a.version, devices: [...a.devices.keys()].map((deviceId) => ({ deviceId, createdAt: '', lastSeenAt: '' })) }
    },
    async deleteDevice(au, target) {
      auth(me, au)
      acct(me).devices.delete(target)
      acct(me).version++
    },
    async uploadPrekeys(au, preKeys, kyberPreKeys) {
      const d = auth(me, au)
      for (const k of preKeys) d.preKeys.set(k.keyId, k.publicKey)
      for (const k of kyberPreKeys) d.kyber.set(k.keyId, k)
    },
    async getPrekeyCount(au) {
      const d = auth(me, au)
      return { preKeys: d.preKeys.size, kyberPreKeys: d.kyber.size }
    },
    async getSenderCertificate(au) {
      auth(me, au)
      const c = fixtureCerts.get(acct(me).identityKey!)![String(au.deviceId)]
      return { certificate: c, expiresAt: new Date(certs.expiresMs).toISOString() }
    },
    async getBundles(did) {
      const a = acct(did)
      const bundles: Bundle[] = []
      for (const [deviceId, d] of a.devices) {
        const [pre] = d.preKeys
        if (pre) d.preKeys.delete(pre[0])
        const [ky] = d.kyber
        if (ky) d.kyber.delete(ky[0])
        bundles.push({
          deviceId, registrationId: d.registrationId, signedPreKey: d.signedPreKey,
          ...(pre ? { preKey: { keyId: pre[0], publicKey: pre[1] } } : {}),
          kyberPreKey: ky ? ky[1] : d.kyberLastResort, kyberLastResort: !ky,
        })
      }
      return { did, identityKey: a.identityKey, bundles }
    },
    async send(recipient, messages, exclude) {
      if (exclude && recipient !== me) throw new APIError(400, 'excludeDeviceId is only for your own DID', 'BadRequest')
      const a = acct(recipient)
      const want = [...a.devices.keys()].filter((id) => id !== exclude)
      const named = messages.map((m) => m.deviceId)
      const missing = want.filter((id) => !named.includes(id))
      const extra = named.filter((id) => !a.devices.has(id) || id === exclude)
      const stale = messages.filter((m) => a.devices.has(m.deviceId) && a.devices.get(m.deviceId)!.registrationId !== m.registrationId).map((m) => m.deviceId)
      if (missing.length || extra.length || stale.length) {
        throw new APIError(409, 'DeviceMismatch', 'DeviceMismatch', { error: 'DeviceMismatch', missingDevices: missing, extraDevices: extra, staleDevices: stale })
      }
      for (const m of messages) {
        const d = a.devices.get(m.deviceId)!
        d.inbox.push({ id: crypto.randomUUID().replace(/-/g, ''), seq: ++seq, createdHour: hourOf(now), body: m.body })
        for (const wake of waiters.get(d) ?? []) wake()
        waiters.delete(d)
      }
    },
    async listInbox(au, afterSeq, limit, wait, signal): Promise<InboxPage> {
      const d = auth(me, au)
      const ready = () => d.inbox.filter((e) => e.seq > afterSeq).slice(0, limit)
      // The PDS's hold answers with the page read when the hold began, on
      // timeout: snapshot the device-list version at the start, so a held
      // poll can return a stale one (#82 K2).
      let heldVersion: number | undefined
      if (!ready().length && wait > 0) {
        heldVersion = acct(me).version
        await new Promise<void>((resolve, reject) => {
          waiters.set(d, [...(waiters.get(d) ?? []), resolve])
          signal?.addEventListener('abort', () => {
            waiters.set(d, (waiters.get(d) ?? []).filter((w) => w !== resolve))
            reject(new DOMException('aborted', 'AbortError'))
          })
        })
      }
      const envelopes = ready()
      return { envelopes, cursor: envelopes.length ? envelopes.at(-1)!.seq : afterSeq, dropped: 0, deviceListVersion: heldVersion ?? acct(me).version }
    },
    async ack(au, ids) {
      const d = auth(me, au)
      d.inbox = d.inbox.filter((e) => !ids.includes(e.id))
    },
    async putBackup(r) {
      auth(me, r.auth)
      const a = acct(me)
      if (a.backupVersion !== r.ifVersion) throw new APIError(412, 'BackupConflict', 'BackupConflict')
      const blob = fromB64(r.blob)
      if (blob.length > 50 << 20) throw new APIError(413, 'TooLarge', 'TooLarge')
      a.backup = blob
      a.backupChunkHashes = undefined // a whole-blob write has no chunk set
      a.backupChunks.clear()
      a.backupVersion++
      return { version: a.backupVersion, updatedAt: new Date(now).toISOString() }
    },
    // putBackupDelta (#204): assembles header||chunks like the PDS — each
    // named chunk comes from the sent ones or the stored chunk set, 409
    // MissingChunks when neither has it — and stores the result as the
    // backup blob, replacing the stored chunk set.
    async putBackupDelta(r) {
      auth(me, r.auth)
      deltas.push({ sentChunks: r.chunks.length, chunkHashes: [...r.chunkHashes] })
      const a = acct(me)
      if (a.backupVersion !== r.ifVersion) throw new APIError(412, 'BackupConflict', 'BackupConflict')
      const sent = new Map(r.chunks.map((c) => [c.hash, fromB64(c.ct)]))
      for (const c of r.chunks) {
        if (createHash('sha256').update(fromB64(c.ct)).digest('hex') !== c.hash) {
          throw new APIError(400, 'BadChunk', 'BadChunk')
        }
      }
      const parts: Uint8Array[] = [fromB64(r.header)]
      const named = new Map<string, Uint8Array>()
      for (const h of r.chunkHashes) {
        const ct = sent.get(h) ?? a.backupChunks.get(h)
        if (!ct) throw new APIError(409, 'MissingChunks', 'MissingChunks')
        named.set(h, ct)
        parts.push(ct)
      }
      const blob = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
      let off = 0
      for (const p of parts) {
        blob.set(p, off)
        off += p.length
      }
      if (blob.length > 50 << 20) throw new APIError(413, 'TooLarge', 'TooLarge')
      a.backup = blob
      a.backupChunkHashes = [...r.chunkHashes]
      a.backupChunks = named
      a.backupVersion++
      return { version: a.backupVersion, updatedAt: new Date(now).toISOString() }
    },
    async getBackup() {
      const a = acct(me)
      return a.backup
        ? { version: a.backupVersion, updatedAt: new Date(now).toISOString(), blob: toB64(a.backup), ...(a.backupChunkHashes ? { chunkHashes: a.backupChunkHashes } : {}) }
        : { version: 0 }
    },
    async deleteBackup(au) {
      auth(me, au)
      const a = acct(me)
      a.backup = undefined
      a.backupChunkHashes = undefined
      a.backupChunks.clear()
      a.backupVersion = 0
    },
    // Device linking (#205) is tested in client.test.ts.
    async putLink() { throw new Error('not in these tests') },
    async getLink() { throw new Error('not in these tests') },
    async deleteLink() { throw new Error('not in these tests') },
  })
  function logged(me: string, a: DmApi): DmApi {
    return Object.fromEntries(Object.entries(a).map(([k, f]) => [k, (...args: unknown[]) => (calls.push(`${me} ${k}`), (f as (...x: unknown[]) => unknown)(...args))])) as unknown as DmApi
  }
  // Whether a long-poll of that device is waiting now.
  const waiting = (did: string, deviceId: number) => (waiters.get(acct(did).devices.get(deviceId)!) ?? []).length > 0
  // Every send call, by caller.
  return { api, accounts, waiting, calls, deltas }
}

// A device of a fixture account on the network.
async function device(net: ReturnType<typeof network>, name: 'alice' | 'bob' | 'bobReset', { reset = false } = {}) {
  const f = certs[name]
  const kv = memoryKV()
  const m = new Messenger(f.did, {
    bridge, api: net.api(f.did), vault: vault(kv), trustRoot: fromB64(certs.trustRoot), now: clock,
    newIdentity: () => fromB64(f.identity), persist: async () => true,
  })
  // A second device of an account takes its identity like a restore would:
  // as this browser's pending identity.
  if (net.accounts.get(f.did)?.identityKey === publicKeyOf(f.identity) && !reset) {
    await vault(kv).savePending({ did: f.did, identity: f.identity, created: false })
  }
  await m.register({ resetIdentity: reset })
  return { m, kv }
}

const contacts = [ALICE, BOB]
const texts = (ms: { text: string }[]) => ms.map((m) => m.text)

describe('dm messaging: one device each', () => {
  it('delivers a first message, a reply and more, both ways, and acks them', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'hi bob')
    const got = await bob.m.fetch({ contacts })
    expect(texts(got.received)).toEqual(['hi bob'])
    expect(got.received[0]).toMatchObject({ peer: ALICE, outgoing: false })
    expect(net.accounts.get(BOB)!.devices.get(1)!.inbox).toEqual([])
    await bob.m.sendText(ALICE, 'hi alice')
    await bob.m.sendText(ALICE, 'how are you')
    expect(texts((await alice.m.fetch({ contacts })).received)).toEqual(['hi alice', 'how are you'])
    await alice.m.sendText(BOB, 'fine')
    await bob.m.fetch({ contacts })
    expect(texts(await alice.m.conversation(BOB))).toEqual(['hi bob', 'hi alice', 'how are you', 'fine'])
    expect(texts(await bob.m.conversation(ALICE))).toEqual(['hi bob', 'hi alice', 'how are you', 'fine'])
    expect((await bob.m.conversation(ALICE)).map((m) => m.outgoing)).toEqual([false, true, true, false])
  })

  it('keeps the conversations encrypted at rest', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    await alice.m.sendText(BOB, 'a very secret sentence')
    for (const [, v] of alice.kv.raw) {
      const bytes = (v as { data?: Uint8Array }).data
      if (bytes) expect(new TextDecoder('latin1').decode(bytes)).not.toContain('secret sentence')
    }
  })

  // #155 acceptance: "Forward secrecy: an old message can't be decrypted
  // with the current keys, shown by a test." The attack modeled here is an
  // attacker who holds the recipient device's CURRENT state (a snapshot of
  // its keys) plus old ciphertexts captured from the server.
  it("an old message can't be decrypted with the current keys (forward secrecy)", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    const trustRoot = fromB64(certs.trustRoot)
    const load = () => vault(bob.kv).load(BOB).then((r) => r!.snapshot)
    // The plaintext unwrap both controls share (R1 N3): decrypt → JSON →
    // base64 → JSON → the message text.
    const textOf = (dev: bridge.Device, body: Uint8Array): string => {
      const got = JSON.parse(dev.decrypt(body, trustRoot, clock()))
      return (JSON.parse(new TextDecoder().decode(fromB64(got.plaintext))) as { text: string }).text
    }

    // Bob's state before any message: no session with Alice yet.
    const before = await load()

    // Three messages from Alice; the envelopes exactly as the PDS stores
    // them, captured before Bob reads anything.
    await alice.m.sendText(BOB, 'first secret')
    await alice.m.sendText(BOB, 'second secret')
    await alice.m.sendText(BOB, 'third secret')
    const old = net.accounts.get(BOB)!.devices.get(1)!.inbox.map((e) => fromB64(e.body))
    expect(old).toHaveLength(3)

    // Control: the pre-message state DOES decrypt the first envelope —
    // that is how first contact works at all. Same ciphertext, earlier keys.
    const early = bridge.Device.restore(before)
    try {
      expect(textOf(early, old[0])).toBe('first secret')
    } finally {
      early.free()
    }

    // Bob reads all three with his real device: the ratchet advances and
    // the spent message keys are deleted from his state.
    await bob.m.fetch({ contacts })
    expect(texts(await bob.m.conversation(ALICE))).toEqual(['first secret', 'second secret', 'third secret'])

    // The attack: current keys + old ciphertexts. None of the old
    // envelopes decrypt any more. The pinned reason (R1 N1) is libsignal's
    // spent-message-key error — a future bridge change that made these
    // throw for some other reason fails loudly here instead of passing
    // silently.
    const attack = bridge.Device.restore(await load())
    try {
      for (const body of old) {
        expect(() => attack.decrypt(body, trustRoot, clock())).toThrow(/old counter/)
      }
      // Control: the same current keys still decrypt NEW mail, so the
      // failures above are the old message keys being gone, not a dead
      // or corrupted state.
      await alice.m.sendText(BOB, 'after the snapshot')
      const inbox = net.accounts.get(BOB)!.devices.get(1)!.inbox
      const fresh = fromB64(inbox[inbox.length - 1].body)
      expect(textOf(attack, fresh)).toBe('after the snapshot')
    } finally {
      attack.free()
    }
  })

  it('stores a redelivered envelope once', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'once')
    const inbox = net.accounts.get(BOB)!.devices.get(1)!.inbox
    const copy = { ...inbox[0] }
    await bob.m.fetch({ contacts })
    // The same envelope again (an ack that never landed, or another tab).
    inbox.push(copy)
    // Skipped by its seq: not even an attempt to decrypt it again.
    expect((await bob.m.fetch({ contacts })).rejected).toBe(0)
    expect(texts(await bob.m.conversation(ALICE))).toEqual(['once'])
  })

  it("doesn't hold the lock during the long-poll: sending goes on", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await bob.m.sendText(ALICE, 'start')
    await alice.m.fetch({ contacts })
    const poll = alice.m.fetch({ contacts, wait: 20 })
    // Once Alice's poll is really waiting, Alice sends, and Bob's reply
    // ends the poll. A poll that held the lock would deadlock here.
    while (!net.waiting(ALICE, 1)) await new Promise((r) => setTimeout(r, 1))
    await alice.m.sendText(BOB, 'while polling')
    expect(texts((await bob.m.fetch({ contacts })).received)).toEqual(['while polling'])
    await bob.m.sendText(ALICE, 'reply')
    expect(texts((await poll).received)).toEqual(['reply'])
  })
})

describe('dm messaging: two tabs of one device', () => {
  it('processes a page both tabs fetched only once', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    // A second tab: another Messenger on the same browser storage.
    const tab2 = new Messenger(ALICE, { bridge, api: net.api(ALICE), vault: vault(alice.kv), trustRoot: fromB64(certs.trustRoot), now: clock })
    const a = alice.m.fetch({ contacts, wait: 20 })
    const b = tab2.fetch({ contacts, wait: 20 })
    while (!net.waiting(ALICE, 1)) await new Promise((r) => setTimeout(r, 1))
    await bob.m.sendText(ALICE, 'seen by both tabs')
    const [ra, rb] = await Promise.all([a, b])
    // One tab files it; the other skips it by its seq, without trying to
    // decrypt it a second time.
    expect([...ra.received, ...rb.received].map((m) => m.text)).toEqual(['seen by both tabs'])
    expect(ra.rejected + rb.rejected).toBe(0)
    expect(texts(await alice.m.conversation(BOB))).toEqual(['seen by both tabs'])
  })
})

describe('dm messaging: devices come and go', () => {
  it("reaches a contact's new device after a 409 DeviceMismatch", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob1 = await device(net, 'bob')
    await alice.m.sendText(BOB, 'to one')
    await bob1.m.fetch({ contacts })
    const bob2 = await device(net, 'bob')
    await alice.m.sendText(BOB, 'to both')
    expect(texts((await bob1.m.fetch({ contacts })).received)).toEqual(['to both'])
    expect(texts((await bob2.m.fetch({ contacts })).received)).toEqual(['to both'])
  })

  it("stops encrypting to a contact's removed device", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob1 = await device(net, 'bob')
    const bob2 = await device(net, 'bob')
    await alice.m.sendText(BOB, 'both')
    await bob1.m.removeDevice(2)
    await alice.m.sendText(BOB, 'one left')
    expect(texts((await bob1.m.fetch({ contacts })).received)).toEqual(['both', 'one left'])
    void bob2
  })

  it("sends a delayed self-copy to the account's other devices", async () => {
    const net = network()
    const alice1 = await device(net, 'alice')
    const alice2 = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice1.m.sendText(BOB, 'noted')
    // Not yet: the copy waits 2–30 s, as its own send.
    expect(await alice1.m.flushSelfCopies()).toBe(0)
    expect((await alice1.m.nextSelfCopyAt())! - now).toBeGreaterThanOrEqual(2000)
    now += SELF_COPY_MAX_MS
    expect(await alice1.m.flushSelfCopies()).toBe(1)
    const got = await alice2.m.fetch({ contacts })
    expect(got.received).toEqual([expect.objectContaining({ peer: BOB, outgoing: true, text: 'noted' })])
    expect(texts(await alice2.m.conversation(BOB))).toEqual(['noted'])
    // Bob got the original, once.
    expect(texts((await bob.m.fetch({ contacts })).received)).toEqual(['noted'])
  })

  it('drops a self-copy quietly when the account has no other device', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    await alice.m.sendText(BOB, 'alone')
    now += SELF_COPY_MAX_MS
    expect(await alice.m.flushSelfCopies()).toBe(1)
    expect(await alice.m.nextSelfCopyAt()).toBeNull()
  })

  it("notices the account's device list changing", async () => {
    const net = network()
    const alice1 = await device(net, 'alice')
    expect((await alice1.m.fetch({ contacts })).ownDevicesChanged).toBe(false)
    await device(net, 'alice')
    expect((await alice1.m.fetch({ contacts })).ownDevicesChanged).toBe(true)
    expect((await alice1.m.fetch({ contacts })).ownDevicesChanged).toBe(false)
  })

  it("removing another device here doesn't raise this browser's own alarm (#82 K2)", async () => {
    const net = network()
    const alice1 = await device(net, 'alice')
    expect((await alice1.m.fetch({ contacts })).ownDevicesChanged).toBe(false)
    await device(net, 'alice') // device 2 added: a change we did see
    expect((await alice1.m.fetch({ contacts })).ownDevicesChanged).toBe(true)
    await alice1.m.removeDevice(2)
    // The delete was the only change since that fetch: the next one is quiet.
    expect((await alice1.m.fetch({ contacts })).ownDevicesChanged).toBe(false)
  })

  it('a long-poll held since before our removal answers stale, raising no alarm and rewinding nothing (#82 K2)', async () => {
    const net = network()
    const alice1 = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice1.m.fetch({ contacts }) // learns version 1
    await device(net, 'alice') // device 2 added: version 2
    expect((await alice1.m.fetch({ contacts })).ownDevicesChanged).toBe(true) // sees the add, learns 2
    // A poll is held now — it read version 2 when the hold began…
    const held = alice1.m.fetch({ contacts, wait: 20 })
    while (!net.waiting(ALICE, 1)) await new Promise((r) => setTimeout(r, 1))
    // …meanwhile this browser removes device 2: server version 3, learned 3…
    await alice1.m.removeDevice(2)
    // …and the held poll is answered by Bob's send: it carries stale version 2.
    await bob.m.sendText(ALICE, 'wake')
    const r = await held
    expect(texts(r.received)).toEqual(['wake'])
    expect(r.ownDevicesChanged).toBe(false) // the stale page raises nothing
    // …and the stored version was not rewound: the next poll is quiet too.
    expect((await alice1.m.fetch({ contacts })).ownDevicesChanged).toBe(false)
  })

  it('still alarms when another change happened between our last fetch and our removal (#82 K4)', async () => {
    const net = network()
    const alice1 = await device(net, 'alice')
    await alice1.m.fetch({ contacts }) // learns version 1
    await device(net, 'alice') // device 2 added: version 2, unseen by alice1
    await device(net, 'alice') // device 3 added: version 3, unseen
    await alice1.m.removeDevice(2) // server version 4; stored 1, not +1: not learned
    // The unseen adds are not swallowed: the next fetch still alarms.
    expect((await alice1.m.fetch({ contacts })).ownDevicesChanged).toBe(true)
  })
})

describe('dm messaging: identity changes', () => {
  it("blocks sending to a contact whose identity changed, and holds their messages until it's accepted", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'before')
    await bob.m.fetch({ contacts })
    // Bob resets his identity (a new key, every old device gone).
    const reset = await device(net, 'bobReset', { reset: true })
    void bob
    await expect(alice.m.sendText(BOB, 'blocked')).rejects.toThrow(IdentityChangedError)
    expect(await alice.m.identityChanged(BOB)).toBe(true)
    // Blocked: nothing reaches the network until it's accepted.
    const inbox = () => [...net.accounts.get(BOB)!.devices.values()].reduce((n, d) => n + d.inbox.length, 0)
    const before = inbox()
    const calls = net.calls.length
    await expect(alice.m.sendText(BOB, 'still blocked')).rejects.toThrow(IdentityChangedError)
    expect(inbox()).toBe(before)
    expect(net.calls.slice(calls).filter((c) => /send|getBundles/.test(c))).toEqual([])
    // Bob writes from the new identity: Alice holds it, unread.
    await reset.m.sendText(ALICE, 'new me')
    const got = await alice.m.fetch({ contacts })
    expect(got.received).toEqual([])
    expect(net.accounts.get(ALICE)!.devices.get(1)!.inbox).toEqual([]) // acked, kept locally
    // Alice checks the new safety number and accepts it.
    const check = await alice.m.checkIdentity(BOB)
    expect(check.trusted).toBe(false)
    expect(check.safetyNumber).not.toBe(await alice.m.safetyNumber(BOB))
    const held = await alice.m.acceptIdentity(BOB, check.identityKey, contacts)
    expect(texts(held)).toEqual(['new me'])
    expect(await alice.m.identityChanged(BOB)).toBe(false)
    await alice.m.sendText(BOB, 'welcome back')
    expect(texts((await reset.m.fetch({ contacts })).received)).toEqual(['welcome back'])
    expect(await alice.m.safetyNumber(BOB)).toBe(check.safetyNumber)
  })

  it('holds a message from a sender the contacts don\'t name, and files it once they do', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await bob.m.sendText(ALICE, 'hello stranger')
    const got = await alice.m.fetch({ contacts: [] })
    expect(got.unknownSenders).toBe(1)
    expect(texts(await alice.m.fileHeld([BOB]))).toEqual(['hello stranger'])
    expect(texts(await alice.m.conversation(BOB))).toEqual(['hello stranger'])
  })

  it('refuses an envelope under a server key below the floor', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await bob.m.sendText(ALICE, 'old key')
    const v = vault(alice.kv)
    const rec = (await v.load(ALICE))!
    rec.highestServerKeyId = 5
    await v.save(rec)
    const got = await alice.m.fetch({ contacts })
    expect(got.received).toEqual([])
    expect(got.rejected).toBe(1)
  })
})

describe('dm messaging: failures keep the ratchet consistent', () => {
  it('saves the ratchet when a send fails, so the retry uses fresh message keys', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'one')
    await bob.m.fetch({ contacts })
    const api = net.api(ALICE)
    const send = api.send
    // The send after the encrypt fails once.
    const failing = new Messenger(ALICE, {
      bridge, api: { ...api, send: async () => { throw new APIError(502, 'BadGateway') } },
      vault: vault(alice.kv), trustRoot: fromB64(certs.trustRoot), now: clock,
    })
    await expect(failing.sendText(BOB, 'lost')).rejects.toThrow(/BadGateway/)
    void send
    await alice.m.sendText(BOB, 'two')
    // Bob decrypts the retry: the failed message's keys weren't reused.
    expect(texts((await bob.m.fetch({ contacts })).received)).toEqual(['two'])
  })
})

describe('dm messaging: review R1', () => {
  // M1: ids come from the sender. Bob reuses the id of a message Alice
  // sent, in the 2–30 s before her self-copy reaches her other device.
  it("keeps my message on my other devices when a contact reuses its id", async () => {
    const net = network()
    const alice1 = await device(net, 'alice')
    const alice2 = await device(net, 'alice')
    const bob = await device(net, 'bob')
    const mine = await alice1.m.sendText(BOB, 'the real thing I said')
    await bob.m.fetch({ contacts })
    const spy = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(mine.id as `${string}-${string}-${string}-${string}-${string}`)
    await bob.m.sendText(ALICE, 'a reply that reuses the id')
    spy.mockRestore()
    await alice2.m.fetch({ contacts })
    now += SELF_COPY_MAX_MS
    await alice1.m.flushSelfCopies()
    await alice2.m.fetch({ contacts })
    expect((await alice2.m.conversation(BOB)).map((m) => [m.outgoing, m.text])).toEqual([
      [false, 'a reply that reuses the id'],
      [true, 'the real thing I said'],
    ])
  })

  // M2: a decrypted message's keys are spent, so a failed conversation
  // write mustn't lose it: it waits in the device record and is filed by
  // the next fetch.
  it('loses nothing when writing the conversation fails', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await bob.m.sendText(ALICE, 'keep me')
    const v = vault(alice.kv)
    let fail = true
    const flaky: Vault = {
      ...v,
      saveConversation: async (...a) => {
        if (fail) throw new DOMException('quota', 'QuotaExceededError')
        return v.saveConversation(...a)
      },
    }
    const m = new Messenger(ALICE, { bridge, api: net.api(ALICE), vault: flaky, trustRoot: fromB64(certs.trustRoot), now: clock })
    expect(texts((await m.fetch({ contacts })).received)).toEqual(['keep me'])
    expect(await m.conversation(BOB)).toEqual([])
    expect((await v.load(ALICE))!.inbound!.map((x) => x.text)).toEqual(['keep me'])
    fail = false
    await m.fetch({ contacts })
    expect(texts(await m.conversation(BOB))).toEqual(['keep me'])
    expect((await v.load(ALICE))!.inbound).toEqual([])
  })

  // H1: one conversation whose writes keep failing holds back only its
  // own messages.
  it("files other conversations while one conversation's write keeps failing", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    const v = vault(alice.kv)
    const POISON = 'did:plc:poison'
    const flaky: Vault = {
      ...v,
      saveConversation: async (did, peer, msgs) => {
        if (peer === POISON) throw new Error('a corrupt record')
        return v.saveConversation(did, peer, msgs)
      },
    }
    const m = new Messenger(ALICE, { bridge, api: net.api(ALICE), vault: flaky, trustRoot: fromB64(certs.trustRoot), now: clock })
    // A message waiting for the broken conversation.
    const rec = (await v.load(ALICE))!
    rec.inbound = [{ id: 'x', peer: POISON, outgoing: true, text: 'to poison', sentAt: now }]
    await v.save(rec)
    await bob.m.sendText(ALICE, 'from bob')
    await m.fetch({ contacts })
    expect(texts(await m.conversation(BOB))).toEqual(['from bob'])
    expect((await v.load(ALICE))!.inbound!.map((x) => x.text)).toEqual(['to poison'])
  })

  it('removes the conversations with the device, so a new device here starts clean', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await bob.m.sendText(ALICE, 'before')
    await alice.m.fetch({ contacts })
    await alice.m.removeDevice(1)
    expect([...alice.kv.raw.keys()].filter((k) => k.includes('conv:'))).toEqual([])
    // This browser is set up again (a reset here; a restore in 2c).
    await alice.m.register({ resetIdentity: true })
    await bob.m.sendText(ALICE, 'after')
    expect(texts((await alice.m.fetch({ contacts })).received)).toEqual(['after'])
    expect(texts(await alice.m.conversation(BOB))).toEqual(['after'])
  })

  // M3: checkIdentity claims one one-time prekey per device of the
  // contact, so the prompt reuses its answer for a while.
  it("reuses checkIdentity's answer instead of claiming prekeys again", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    await alice.m.checkIdentity(BOB)
    const n = net.calls.filter((c) => c === `${ALICE} getBundles`).length
    await alice.m.checkIdentity(BOB)
    expect(net.calls.filter((c) => c === `${ALICE} getBundles`).length).toBe(n)
  })

  it(`keeps at most ${HELD_MAX} held envelopes`, async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const hold = (alice.m as unknown as { hold(rec: object, h: object): void }).hold.bind(alice.m)
    const rec: { held?: { senderUuid: string }[] } = {}
    for (let i = 0; i < HELD_MAX + 5; i++) hold(rec, { reason: 'identity', senderUuid: String(i), body: '' })
    expect(rec.held).toHaveLength(HELD_MAX)
    expect(rec.held![0].senderUuid).toBe('5')
  })
})

describe('dm messaging: review #78 R1', () => {
  it('takes only times a Date can hold', () => {
    for (const ok of [0, 1, Date.UTC(2026, 10, 29), -8.64e15, 8.64e15]) expect(validTime(ok)).toBe(true)
    for (const bad of [1e300, 8.64e15 + 1, -8.64e15 - 1, 1.5, NaN, Infinity, '1', null, undefined]) expect(validTime(bad)).toBe(false)
  })

  // U1: a finite sentAt past the Date range made the thread unrenderable.
  it("replaces a sender's out-of-range time with the receive time", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    // Bob's next now() (the message's sentAt) is 1e300, then his clock again.
    let once = true
    Object.assign(bob.m, { now: () => (once ? ((once = false), 1e300) : clock()) })
    await bob.m.sendText(ALICE, 'from the far future')
    const [got] = (await alice.m.fetch({ contacts })).received
    expect(got.text).toBe('from the far future')
    expect(got.sentAt).toBe(now)
    expect(got.receivedAt).toBe(now)
  })

  // U2: a long-poll the UI no longer waits for is aborted; nothing is lost.
  it('aborts a long-poll, and the next fetch gets what came', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    const ctl = new AbortController()
    const poll = alice.m.fetch({ contacts, wait: 20, signal: ctl.signal })
    while (!net.waiting(ALICE, 1)) await new Promise((r) => setTimeout(r, 1))
    ctl.abort()
    await expect(poll).rejects.toThrow(/aborted/)
    expect(net.waiting(ALICE, 1)).toBe(false)
    await bob.m.sendText(ALICE, 'after the abort')
    expect(texts((await alice.m.fetch({ contacts })).received)).toEqual(['after the abort'])
  })

  // U3: the UI looks for held senders among all contacts while any are held.
  it('counts the envelopes held from unknown senders', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    expect(await alice.m.heldUnknown()).toBe(0)
    await bob.m.sendText(ALICE, 'one')
    await bob.m.sendText(ALICE, 'two')
    await alice.m.fetch({ contacts: [] })
    expect(await alice.m.heldUnknown()).toBe(2)
    expect(await alice.m.heldUnknownMark()).toBe(2)
    await alice.m.fileHeld([BOB])
    expect(await alice.m.heldUnknown()).toBe(0)
    // The mark only grows: filing doesn't lower it (#78 R3 Y1).
    expect(await alice.m.heldUnknownMark()).toBe(2)
  })

  it("doesn't count envelopes held for a changed identity", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'before')
    await bob.m.fetch({ contacts })
    const reset = await device(net, 'bobReset', { reset: true })
    await reset.m.sendText(ALICE, 'new me')
    await alice.m.fetch({ contacts })
    expect(await alice.m.identityChanged(BOB)).toBe(true)
    // Held until accepted, but not a sender to look for.
    expect(await alice.m.heldUnknown()).toBe(0)
    expect(await alice.m.heldUnknownMark()).toBe(0)
  })

  // #80 F2: the bundle fetch records when the account first saw the key.
  it("records a contact's identity key and first-sighting time on the bundle path", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'hi') // fetchBundles for BOB
    const rec = await vault(alice.kv).load(ALICE)
    expect(rec?.peers?.[BOB]?.identityKey).toBe(publicKeyOf(certs.bob.identity))
    expect(rec?.peers?.[BOB]?.keySince).toBe(now)
    // A peer this device never received from has none until a bundle shows
    // it; the backup then treats it as oldest (0), never as now().
    const rec2 = await vault(bob.kv).load(BOB)
    expect(rec2?.peers?.[ALICE]?.keySince).toBeUndefined()
  })
})

describe('dm messaging: keySince from envelope server time (2e)', () => {
  // #84 R1 E2: the sighting time is the client clock clamped into the
  // envelope's arrival hour [H, H+1h-1] — never the hour floor alone, which
  // could date a key before it existed and lose the merge to an older key.
  const hourCap = (t: number) => hourMs(t) + 3_600_000 - 1

  it("bounds a receive-path first sighting to the envelope's hour, not the client clock", async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'hi')
    const sentAt = now
    now += 2 * 3_600_000 // the receiving client's clock runs two hours ahead of the server
    await bob.m.fetch({ contacts })
    // The bundle path (alice sending, honest clock) still uses the client clock…
    const rec = await vault(alice.kv).load(ALICE)
    expect(rec?.peers?.[BOB]?.keySince).toBe(sentAt)
    // …but the envelope path clamps the skewed clock into the arrival hour.
    const rec2 = await vault(bob.kv).load(BOB)
    expect(rec2?.peers?.[ALICE]?.identityKey).toBe(publicKeyOf(certs.alice.identity))
    expect(rec2?.peers?.[ALICE]?.keySince).toBe(hourCap(sentAt))
  })

  it('keeps the real sighting time when the client clock agrees with the server hour', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    now += 10 * 60_000 // an honest clock, 10 min into the hour
    await alice.m.sendText(BOB, 'hi')
    await bob.m.fetch({ contacts })
    // clamp(now, H, H+1h-1) = now: not the hour floor.
    const rec = await vault(bob.kv).load(BOB)
    expect(rec?.peers?.[ALICE]?.keySince).toBe(now)
    expect(rec?.peers?.[ALICE]?.keySince).not.toBe(hourMs(now))
  })

  it('falls back to the client clock when the envelope carries no usable createdHour', async () => {
    // Each case on a fresh network, so the key is first sighted here and the
    // parse is really exercised (#84 R1 E3).
    {
      const net = network()
      const alice = await device(net, 'alice')
      const bob = await device(net, 'bob')
      await alice.m.sendText(BOB, 'hi')
      net.accounts.get(BOB)!.devices.get(1)!.inbox[0].createdHour = '' // a page without the hour
      await bob.m.fetch({ contacts })
      expect((await vault(bob.kv).load(BOB))?.peers?.[ALICE]?.keySince).toBe(now)
    }
    {
      // An unparseable hour: the validTime guard is what keeps the garbage
      // out of the backup (a NaN keySince would serialize as null).
      const net = network()
      const alice = await device(net, 'alice')
      const bob = await device(net, 'bob')
      await alice.m.sendText(BOB, 'hi')
      net.accounts.get(BOB)!.devices.get(1)!.inbox[0].createdHour = 'not a time'
      await bob.m.fetch({ contacts })
      expect((await vault(bob.kv).load(BOB))?.peers?.[ALICE]?.keySince).toBe(now)
    }
  })

  it('dates a key first sighted via a held unknown-sender envelope when it is filed', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await bob.m.sendText(ALICE, 'one')
    const sentAt = now
    await alice.m.fetch({ contacts: [] }) // held: the sender is not in contacts
    expect((await vault(alice.kv).load(ALICE))?.peers?.[BOB]?.keySince).toBeUndefined()
    now += 2 * 3_600_000
    await alice.m.fileHeld([BOB])
    const rec = await vault(alice.kv).load(ALICE)
    expect(rec?.peers?.[BOB]?.identityKey).toBe(publicKeyOf(certs.bob.identity))
    expect(rec?.peers?.[BOB]?.keySince).toBe(hourCap(sentAt))
  })

  it('does not overwrite an earlier sighting of the same key', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'hi') // bundle sighting for BOB on alice
    const first = (await vault(alice.kv).load(ALICE))?.peers?.[BOB]?.keySince
    await bob.m.sendText(ALICE, 'hey')
    await alice.m.fetch({ contacts }) // envelope sighting for BOB… same key, kept
    expect((await vault(alice.kv).load(ALICE))?.peers?.[BOB]?.keySince).toBe(first)
  })

  // #84 R1 E1: a stale in-flight envelope signed with a superseded key must
  // not rewrite the recorded key back to the old one.
  it('does not let a stale in-flight envelope re-record a superseded key', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'hi')
    await bob.m.fetch({ contacts })
    await bob.m.sendText(ALICE, 'old, in flight') // under BOB's K1, still in Alice's inbox
    // Bob resets his identity: a new key K2, every old device gone.
    await device(net, 'bobReset', { reset: true })
    // Alice's next send sees K2 via the bundle path: record K2, block sending.
    await expect(alice.m.sendText(BOB, 'blocked')).rejects.toThrow(IdentityChangedError)
    const k2 = publicKeyOf(certs.bobReset.identity)
    const afterSend = await vault(alice.kv).load(ALICE)
    expect(afterSend?.peers?.[BOB]?.identityKey).toBe(k2)
    expect(afterSend?.peers?.[BOB]?.identityChanged).toBe(true)
    // The stale K1 envelope still arrives and decrypts (K1 is still the
    // trusted key)…
    const got = await alice.m.fetch({ contacts })
    expect(texts(got.received)).toEqual(['old, in flight'])
    // …but it must not write K1 back over K2.
    const rec = await vault(alice.kv).load(ALICE)
    expect(rec?.peers?.[BOB]?.identityKey).toBe(k2)
    expect(rec?.peers?.[BOB]?.keySince).toBe(afterSend?.peers?.[BOB]?.keySince)
    expect(rec?.peers?.[BOB]?.identityChanged).toBe(true)
  })
})

describe('dm messaging: backup dirty flag and restore from a file (#81 N3)', () => {
  it('storing a sent or received message marks the backup as needing an upload; an upload clears it', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    const v = vault(alice.kv)
    await alice.m.ensureBackup() // sets the backup up (no messages yet)
    expect((await v.load(ALICE))!.backupPendingAt).toBeUndefined()
    await alice.m.sendText(BOB, 'hi')
    let rec = (await v.load(ALICE))!
    expect(rec.backupPendingAt).toBe(now)
    expect(rec.backupDirtySeq).toBe(1)
    expect(rec.conversations).toEqual([BOB]) // a send-only conversation is enumerated too
    expect(await alice.m.backupPending()).toEqual({ pendingAt: now, lastUploadAt: now, key: rec.backup!.key })
    // A received message bumps the counter; the flag keeps the earliest change.
    await bob.m.sendText(ALICE, 'hey')
    await alice.m.fetch({ contacts })
    rec = (await v.load(ALICE))!
    expect(rec.backupDirtySeq).toBe(2)
    expect(rec.backupPendingAt).toBe(now)
    // A successful upload clears the flag (the counter itself is kept).
    await alice.m.uploadBackup()
    rec = (await v.load(ALICE))!
    expect(rec.backupPendingAt).toBeUndefined()
    expect(rec.backupDirtySeq).toBe(2)
    expect(await alice.m.backupPending()).toBeNull()
  })

  it('uploads as a chunk delta: unchanged chunks never travel twice (#204)', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    const v = vault(alice.kv)
    await alice.m.ensureBackup() // version 1, whole-blob putBackup
    // A history over one 1 MiB chunk, stored straight in the vault.
    const rec = (await v.load(ALICE))!
    rec.conversations = [BOB]
    await v.save(rec)
    const history = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, peer: BOB, outgoing: true, text: 'x'.repeat(5000), sentAt: i }))
    await v.saveConversation(ALICE, BOB, history)
    await alice.m.uploadBackup() // version 2: first delta, no have-set yet
    expect(net.deltas).toHaveLength(1)
    expect(net.deltas[0].chunkHashes.length).toBeGreaterThan(1)
    expect(net.deltas[0].sentChunks).toBe(net.deltas[0].chunkHashes.length) // every chunk travels once
    expect((await net.api(ALICE).getBackup()).chunkHashes).toEqual(net.deltas[0].chunkHashes)
    // Unchanged: the have-set covers every chunk, so no chunk travels.
    await alice.m.uploadBackup()
    expect(net.deltas[1].sentChunks).toBe(0)
    expect(net.deltas[1].chunkHashes).toEqual(net.deltas[0].chunkHashes)
    // A changed tail: only the last chunk travels, the prefix hashes are unchanged.
    await v.saveConversation(ALICE, BOB, [...history, { id: 'tail', peer: BOB, outgoing: true, text: 'changed', sentAt: 999 }])
    await alice.m.uploadBackup()
    expect(net.deltas[2].sentChunks).toBe(1)
    expect(net.deltas[2].chunkHashes.slice(0, -1)).toEqual(net.deltas[0].chunkHashes.slice(0, -1))
    expect(net.deltas[2].chunkHashes.at(-1)).not.toBe(net.deltas[0].chunkHashes.at(-1))
    // The assembled blob on the server is the full backup, chunkHashes and all.
    const remote = await net.api(ALICE).getBackup()
    expect(remote.version).toBe(4)
    expect(remote.chunkHashes).toEqual(net.deltas[2].chunkHashes)
  })

  it('restores from a downloaded backup file when the server has none (#81 L5/N3)', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    const key = (await alice.m.ensureBackup())!
    await alice.m.sendText(BOB, 'from the file')
    await alice.m.uploadBackup()
    const remote = await net.api(ALICE).getBackup()
    expect(remote.blob).toBeTruthy()
    const file = fromB64(remote.blob!)
    // The server copy is gone: the file is the only source left. A restore
    // that ignored `source` would fail here with "no backup to restore".
    await net.api(ALICE).deleteBackup(await alice.m.auth())
    // A fresh browser restores from the file.
    const kv2 = memoryKV()
    const m2 = new Messenger(ALICE, {
      bridge,
      api: net.api(ALICE),
      vault: vault(kv2),
      trustRoot: fromB64(certs.trustRoot),
      now: clock,
      persist: async () => true,
    })
    await m2.restoreBackup(key, file)
    expect((await m2.status()).state).toBe('ready')
    expect(texts(await m2.conversation(BOB))).toEqual(['from the file'])
    // The adopted backup state carries the file's key and no server version.
    const rec2 = (await vault(kv2).load(ALICE))!
    expect(rec2.backup?.version).toBe(0)
    // An upload from the restored device works (ifVersion 0 after the delete).
    await m2.uploadBackup()
    expect((await net.api(ALICE).getBackup()).version).toBe(1)
  })

  it('flushes a pending backup before a self-removal, so the restore keeps everything (#82 K1)', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    const key = (await alice.m.ensureBackup())!
    await alice.m.sendText(BOB, 'first')
    await alice.m.uploadBackup()
    await bob.m.sendText(ALICE, 'only here')
    await alice.m.fetch({ contacts })
    expect(await alice.m.backupPending()).not.toBeNull() // not uploaded yet
    await alice.m.removeDevice(1) // self-removal flushes the pending upload first
    expect(await alice.m.status()).toEqual({ state: 'needs-restore' })
    // A fresh browser restores with the recovery key and has both messages.
    const m2 = new Messenger(ALICE, {
      bridge,
      api: net.api(ALICE),
      vault: vault(memoryKV()),
      trustRoot: fromB64(certs.trustRoot),
      now: clock,
      persist: async () => true,
    })
    await m2.restoreBackup(key)
    expect(texts(await m2.conversation(BOB))).toEqual(['first', 'only here'])
  })

  it('stops a self-removal when the pending upload fails, keeping the device and its messages (#82 K1)', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    await alice.m.ensureBackup()
    await alice.m.sendText(BOB, 'backed up')
    await alice.m.uploadBackup()
    // Another writer moves the server version on with a blob our key can't
    // open: the pending upload's 412 merge fails, and so must the removal.
    const version = (await net.api(ALICE).getBackup()).version
    await net.api(ALICE).putBackup({ auth: await alice.m.auth(), ifVersion: version, blob: toB64(new Uint8Array([1, 2, 3])) })
    await alice.m.sendText(BOB, 'pending')
    expect(await alice.m.backupPending()).not.toBeNull()
    await expect(alice.m.removeDevice(1)).rejects.toThrow()
    expect(net.accounts.get(ALICE)!.devices.has(1)).toBe(true)
    expect((await alice.m.status()).state).toBe('ready')
    expect(texts(await alice.m.conversation(BOB))).toEqual(['backed up', 'pending'])
  })
})

describe('dm messaging: restore history into a linked device (#214)', () => {
  // A browser linked via QR (#205) registers as a new device of the account's
  // existing identity — the device() helper's second registration is exactly
  // that state: ready, the same identity, an empty vault.
  it('imports the backup history with the recovery key, then uploads as usual', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    const key = (await alice.m.ensureBackup())!
    await alice.m.sendText(BOB, 'before the link')
    await alice.m.uploadBackup()
    const linked = await device(net, 'alice') // the "new browser", linked
    expect((await linked.m.status()).state).toBe('ready')
    expect(texts(await linked.m.conversation(BOB))).toEqual([])
    await linked.m.restoreHistory(key)
    expect(texts(await linked.m.conversation(BOB))).toEqual(['before the link'])
    // The backup state (key, wrap, server version, chunk have-set) is adopted,
    // so the next upload continues from the server's version.
    const rec = (await vault(linked.kv).load(ALICE))!
    expect(rec.backup?.version).toBe((await net.api(ALICE).getBackup()).version)
    await linked.m.sendText(BOB, 'after the restore')
    const before = (await net.api(ALICE).getBackup()).version
    await linked.m.uploadBackup()
    expect((await net.api(ALICE).getBackup()).version).toBe(before + 1)
  }, 20000)

  it('merges in messages sent after linking but before the restore', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    const key = (await alice.m.ensureBackup())!
    await alice.m.sendText(BOB, 'backed up')
    await alice.m.uploadBackup()
    now += 60_000 // the linked message is later in real time; the merge sorts by it
    const linked = await device(net, 'alice')
    await linked.m.sendText(BOB, 'sent while linked, not yet backed up')
    // The live peer's known devices survive the import (#214 R1 M2): the
    // next send must not re-run fetchBundles and reset the session.
    const devicesBefore = (await vault(linked.kv).load(ALICE))!.peers?.[BOB]?.devices ?? []
    expect(devicesBefore.length).toBeGreaterThan(0)
    await linked.m.restoreHistory(key)
    expect(texts(await linked.m.conversation(BOB))).toEqual(['backed up', 'sent while linked, not yet backed up'])
    expect((await vault(linked.kv).load(ALICE))!.peers?.[BOB]?.devices).toEqual(devicesBefore)
  }, 20000)

  it('loses nothing when a fetch is queued while the restore holds the lock (#214 R1 M1)', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    const key = (await alice.m.ensureBackup())!
    await alice.m.sendText(BOB, 'backed up')
    await alice.m.uploadBackup()
    const linked = await device(net, 'alice')
    await bob.m.sendText(ALICE, 'arrives during restore') // sits in the linked device's inbox
    // Queue one fetch the moment restoreHistory's lock acquisition releases —
    // what a long-poll waiting on the same lock does (review R1 M1 repro).
    const m = linked.m as unknown as { lock: <T>(fn: () => Promise<T>) => Promise<T> }
    const orig = m.lock.bind(linked.m)
    let fetchP: Promise<unknown> | null = null
    m.lock = <T>(fn: () => Promise<T>) =>
      orig(async () => {
        const r = await fn()
        if (!fetchP) fetchP = linked.m.fetch({ contacts }).then(() => undefined, () => undefined)
        return r as T
      })
    await linked.m.restoreHistory(key)
    await fetchP
    const t = texts(await linked.m.conversation(BOB))
    expect(t).toContain('backed up')
    expect(t).toContain('arrives during restore')
  }, 20000)

  it('a file restore keeps an existing server-backup config (#214 R1 m1)', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    const key = (await alice.m.ensureBackup())!
    await alice.m.sendText(BOB, 'v1')
    await alice.m.uploadBackup() // server version 2
    const file = fromB64((await net.api(ALICE).getBackup()).blob!) // an older file copy
    await alice.m.sendText(BOB, 'v2')
    await alice.m.uploadBackup() // server version 3
    const linked = await device(net, 'alice')
    await linked.m.restoreHistory(key) // server restore: adopts version 3
    const before = (await vault(linked.kv).load(ALICE))!
    expect(before.backup?.version).toBe(3)
    await linked.m.restoreHistory(key, file) // file restore: history in, backup config kept
    const after = (await vault(linked.kv).load(ALICE))!
    expect(after.backup?.version).toBe(3)
    expect(after.backup?.key).toBe(before.backup?.key)
    expect(texts(await linked.m.conversation(BOB))).toEqual(['v1', 'v2'])
  }, 20000)

  it('a verified backup clears a local identityChanged flag and resets the old sessions (#214 R2 m1)', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    const key = (await alice.m.ensureBackup())! // alice's backup has Bob verified
    await alice.m.sendText(BOB, 'backed up')
    await alice.m.uploadBackup()
    const linked = await device(net, 'alice')
    await linked.m.sendText(BOB, 'hi bob') // a live session with Bob
    // This device flagged Bob's key (e.g. an old bundle sighting); the backup
    // says the key is verified (another device accepted it).
    const v = vault(linked.kv)
    const recL = (await v.load(ALICE))!
    recL.peers![BOB].identityChanged = true
    await v.save(recL)
    await expect(linked.m.sendText(BOB, 'blocked')).rejects.toThrow(IdentityChangedError)
    await linked.m.restoreHistory(key)
    const after = (await v.load(ALICE))!
    expect(after.peers?.[BOB]?.identityChanged).toBeUndefined()
    expect(after.peers?.[BOB]?.devices).toEqual([]) // sessions against the old key dropped, as acceptIdentity does
    // Sending works again without a manual accept.
    await linked.m.sendText(BOB, 'accepted via the backup')
    expect(texts(await linked.m.conversation(BOB))).toContain('accepted via the backup')
  }, 20000)

  it('opens the held envelopes of a contact whose key the backup verifies — nothing acked is lost (#214 R3 M1)', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'before')
    await bob.m.fetch({ contacts })
    const linked = await device(net, 'alice')
    await linked.m.sendText(BOB, 'linked hi')
    await bob.m.fetch({ contacts })
    // Bob resets his identity; the new key is seen later (clock advanced).
    now += 3_600_000
    const reset = await device(net, 'bobReset', { reset: true })
    await reset.m.sendText(ALICE, 'new me')
    // Alice's main device accepts the new key and backs up with Bob verified.
    await alice.m.fetch({ contacts })
    const check = await alice.m.checkIdentity(BOB)
    await alice.m.acceptIdentity(BOB, check.identityKey, contacts)
    const key = (await alice.m.ensureBackup())!
    await alice.m.uploadBackup()
    // After that upload, Bob's new key sends one more message — only the
    // linked device fetches it, so it is held there (acked, unrecoverable).
    await reset.m.sendText(ALICE, 'after the backup')
    const got = await linked.m.fetch({ contacts })
    expect(got.received).toEqual([])
    expect(await linked.m.identityChanged(BOB)).toBe(true)
    const v = vault(linked.kv)
    // Both messages from the new key are held (the reset send reached every
    // of Alice's devices): "new me" and "after the backup".
    expect(((await v.load(ALICE))!.held ?? []).filter((h) => h.reason === 'identity').length).toBe(2)
    const seqBefore = (await v.load(ALICE))!.backupDirtySeq ?? 0
    await linked.m.restoreHistory(key)
    const t = texts(await linked.m.conversation(BOB))
    expect(t).toContain('new me')
    expect(t).toContain('after the backup') // released from held, not dropped
    expect(((await v.load(ALICE))!.held ?? []).filter((h) => h.reason === 'identity')).toEqual([])
    expect(await linked.m.identityChanged(BOB)).toBe(false)
    // The release's commit must be persisted too: the dirty counter moves
    // (#214 review R4 m1 — saving rec before commit lost it).
    expect((await v.load(ALICE))!.backupDirtySeq ?? 0).toBeGreaterThan(seqBefore)
  }, 20000)

  it('refuses a wrong recovery key', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    await device(net, 'bob')
    await alice.m.ensureBackup()
    const linked = await device(net, 'alice')
    await expect(linked.m.restoreHistory(new Uint8Array(32))).rejects.toThrow()
    expect(texts(await linked.m.conversation(BOB))).toEqual([])
  }, 20000)

  it('refuses when the account has no backup on the server', async () => {
    const net = network()
    await device(net, 'alice')
    const linked = await device(net, 'alice')
    await expect(linked.m.restoreHistory(new Uint8Array(32))).rejects.toThrow(/no backup/)
  }, 20000)

  it('refuses a backup sealed for a different account identity (a reset elsewhere)', async () => {
    const net = network()
    await device(net, 'alice')
    const bob = await device(net, 'bob')
    const bobKey = (await bob.m.ensureBackup())!
    await bob.m.sendText(ALICE, 'bob only')
    await bob.m.uploadBackup()
    // A linked browser of alice whose session somehow reads bob's backup blob.
    const wrapped = { ...net.api(ALICE), getBackup: () => net.api(BOB).getBackup() }
    const kv = memoryKV()
    const m = new Messenger(ALICE, {
      bridge, api: wrapped, vault: vault(kv), trustRoot: fromB64(certs.trustRoot), now: clock, persist: async () => true,
    })
    await vault(kv).savePending({ did: ALICE, identity: certs.alice.identity, created: false })
    await m.register()
    await expect(m.restoreHistory(bobKey)).rejects.toThrow(/different message identity/)
  }, 20000)
})

describe('dm messaging: unread counts (#155 part 2d-2)', () => {
  it('counts incoming messages after the last read; markRead clears them once', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'one')
    await alice.m.sendText(BOB, 'two')
    await bob.m.fetch({ contacts })
    expect(await bob.m.unreadCounts()).toEqual({ [ALICE]: 2 })
    // Reading marks the conversation read, and says it changed something.
    expect(await bob.m.markRead(ALICE)).toBe(true)
    expect(await bob.m.unreadCounts()).toEqual({})
    // Reading again changes nothing (no save, no UI bump).
    expect(await bob.m.markRead(ALICE)).toBe(false)
    // The next incoming message is unread again (the test clock moved on).
    now += 60_000
    await alice.m.sendText(BOB, 'three')
    await bob.m.fetch({ contacts })
    expect(await bob.m.unreadCounts()).toEqual({ [ALICE]: 1 })
    // Outgoing messages never count as unread.
    await bob.m.sendText(ALICE, 'reply')
    expect(await bob.m.unreadCounts()).toEqual({ [ALICE]: 1 })
    // The read state is vault-local: not in the backup payload.
    expect(await bob.m.buildBackupPayload()).not.toHaveProperty('readAt')
    const rec = (await vault(bob.kv).load(BOB))!
    expect(rec.readAt).toEqual({ [ALICE]: expect.any(Number) })
  })

  it('markRead stamps only the messages it was given, never now() (#83 U1)', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    await alice.m.sendText(BOB, 'one')
    await bob.m.fetch({ contacts })
    const first = await bob.m.conversation(ALICE)
    now += 60_000 // the clock moves on
    await alice.m.sendText(BOB, 'two')
    await bob.m.fetch({ contacts })
    // The thread showed only the first message: the second must stay unread
    // even though it arrived before this markRead call.
    expect(await bob.m.markRead(ALICE, first)).toBe(true)
    expect(await bob.m.unreadCounts()).toEqual({ [ALICE]: 1 })
    // With both shown, it clears.
    expect(await bob.m.markRead(ALICE, await bob.m.conversation(ALICE))).toBe(true)
    expect(await bob.m.unreadCounts()).toEqual({})
  })

  it('starts empty on a device with no conversations, and counts per conversation', async () => {
    const net = network()
    const alice = await device(net, 'alice')
    const bob = await device(net, 'bob')
    expect(await bob.m.unreadCounts()).toEqual({})
    await alice.m.sendText(BOB, 'for bob')
    await bob.m.sendText(ALICE, 'for alice')
    await bob.m.fetch({ contacts })
    await alice.m.fetch({ contacts })
    expect(await bob.m.unreadCounts()).toEqual({ [ALICE]: 1 })
    expect(await alice.m.unreadCounts()).toEqual({ [BOB]: 1 })
    expect(await bob.m.markRead(ALICE)).toBe(true)
    expect(await bob.m.unreadCounts()).toEqual({})
  })
})
