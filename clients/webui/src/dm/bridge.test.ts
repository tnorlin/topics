// @vitest-environment node
/// <reference types="node" />
// The DM bridge (wasm/, vibe-topics #155), tested through the built module
// the webui ships (src/dm/wasm/), not the Rust source: what's committed is
// what runs. scripts/build-wasm.sh --check proves it matches the source.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  initSync,
  Device,
  generateIdentity,
  generateRegistrationId,
  maxPlaintextBytes,
  paddedLen,
  proofMessage,
  safetyNumber,
  senderUuid,
  verifySenderCertificate,
} from './wasm/dm_bridge.js'

const root = process.cwd()
const certs = JSON.parse(readFileSync(join(root, 'src/dm/testdata/certs.json'), 'utf8'))
// A sender certificate the Go PDS issued, which libsignal 0.108.7 accepted
// (topics-pds internal/dm/testdata/sealed_sender.json).
const pds = JSON.parse(readFileSync(join(root, 'src/dm/testdata/pds-sealed-sender.json'), 'utf8'))

const b64 = (s: string) => Uint8Array.from(Buffer.from(s, 'base64'))
const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'))
const text = (s: string) => new TextEncoder().encode(s)
const NOW = Date.UTC(2026, 10, 28)
const trustRoot = b64(certs.trustRoot)

beforeAll(() => {
  initSync({ module: readFileSync(join(root, 'src/dm/wasm/dm_bridge_bg.wasm')) })
})

type Account = { did: string; deviceId: number; cert: Uint8Array; device: Device }

// A device of a fixture account (its identity matches its sender
// certificate), registered with the given device id.
function account(name: 'alice' | 'bob' | 'impostor'): Account {
  const a = certs[name]
  const device = new Device(a.did, b64(a.identity), generateRegistrationId())
  device.setDeviceId(a.deviceId)
  return { did: a.did, deviceId: a.deviceId, cert: b64(a.senderCertificate), device }
}

// A bundle as getBundles returns it, from fresh keys on the device.
function bundle(a: Account, { oneTimeKyber = false } = {}) {
  const signed = JSON.parse(a.device.newSignedPreKey(11, NOW))
  const kyber = JSON.parse(a.device.newKyberPreKey(oneTimeKyber ? 22 : 21, !oneTimeKyber, NOW))
  const [preKey] = JSON.parse(a.device.newPreKeys(100, 1))
  return {
    identityKey: a.device.identityKey(),
    json: JSON.stringify({
      deviceId: a.deviceId,
      registrationId: a.device.registrationId,
      signedPreKey: signed,
      preKey,
      kyberPreKey: kyber,
      kyberLastResort: !oneTimeKyber,
    }),
  }
}

function send(from: Account, to: Account, msg: string) {
  return from.device.encrypt(to.did, to.deviceId, from.cert, text(msg), NOW)
}

function receive(at: Account, envelope: Uint8Array, now = NOW, root: Uint8Array = trustRoot) {
  const r = JSON.parse(at.device.decrypt(envelope, root, now))
  return { ...r, text: Buffer.from(r.plaintext, 'base64').toString() }
}

// Alice and Bob with a session from Bob's bundle.
function pair(opts = {}) {
  const alice = account('alice')
  const bob = account('bob')
  const b = bundle(bob, opts)
  alice.device.processBundle(bob.did, b.identityKey, b.json, NOW)
  return { alice, bob }
}

describe('dm bridge: sealed sender over PQXDH (vibe-topics #155)', () => {
  it('delivers a first message, a reply and a follow-up, with the sender', () => {
    const { alice, bob } = pair()
    const first = receive(bob, send(alice, bob, 'hello bob'))
    expect(first.text).toBe('hello bob')
    expect(first.senderUuid).toBe(senderUuid(alice.did))
    expect(first.deviceId).toBe(alice.deviceId)
    expect(first.serverKeyId).toBe(certs.serverKeyId)
    expect(receive(alice, send(bob, alice, 'hello alice')).text).toBe('hello alice')
    expect(receive(bob, send(alice, bob, 'again')).text).toBe('again')
  })

  it('carries on from snapshots, on both sides', () => {
    const { alice, bob } = pair()
    receive(bob, send(alice, bob, 'one'))
    const a2 = { ...alice, device: Device.restore(alice.device.snapshot()) }
    const b2 = { ...bob, device: Device.restore(bob.device.snapshot()) }
    expect(receive(a2, send(b2, a2, 'two')).text).toBe('two')
    expect(receive(b2, send(a2, b2, 'three')).text).toBe('three')
    // A snapshot is stable: restoring and saving again gives the same state.
    expect(Device.restore(a2.device.snapshot()).snapshot()).toBe(a2.device.snapshot())
  })

  it('refuses an envelope under another trust root, or past its certificate', () => {
    const { alice, bob } = pair()
    const env = send(alice, bob, 'x')
    expect(() => receive(bob, env, NOW, bob.device.identityKey())).toThrow(/trust root/)
    expect(() => receive(bob, env, certs.expiresMs + 1)).toThrow(/trust root/)
  })

  it('uses up the one-time prekeys, and keeps the last-resort Kyber key', () => {
    const lastResort = pair()
    receive(lastResort.bob, send(lastResort.alice, lastResort.bob, 'x'))
    let s = JSON.parse(lastResort.bob.device.snapshot())
    expect(s.preKeys).toEqual({})
    expect(Object.keys(s.kyberPreKeys)).toEqual(['21'])
    expect(s.kyberPreKeys['21'].seen).toHaveLength(1)

    const oneTime = pair({ oneTimeKyber: true })
    receive(oneTime.bob, send(oneTime.alice, oneTime.bob, 'x'))
    s = JSON.parse(oneTime.bob.device.snapshot())
    expect(s.kyberPreKeys).toEqual({})
  })

  it('refuses a first message replayed against the last-resort Kyber key', () => {
    const { alice, bob } = pair()
    const env = send(alice, bob, 'once')
    const before = bob.device.snapshot()
    receive(bob, env)
    // The same first message again, after the session was lost: the
    // one-time EC key is gone, so the replay meets only the last-resort
    // key, which has seen this base key.
    const s = JSON.parse(bob.device.snapshot())
    s.sessions = {}
    const replayed = { ...bob, device: Device.restore(JSON.stringify({ ...s, preKeys: JSON.parse(before).preKeys })) }
    expect(() => receive(replayed, env)).toThrow(/reused base key/)
  })
})

describe('dm bridge: identities and safety numbers', () => {
  it("blocks a contact's changed identity key until it's accepted", () => {
    const { alice, bob } = pair()
    receive(bob, send(alice, bob, 'x'))
    expect(alice.device.trustedIdentity(bob.did)).toEqual(bob.device.identityKey())
    // Bob resets his identity: a new key, and a new bundle signed by it.
    const reset = { ...bob, device: new Device(bob.did, generateIdentity(), generateRegistrationId()) }
    reset.device.setDeviceId(bob.deviceId)
    const b = bundle(reset)
    expect(() => alice.device.processBundle(bob.did, b.identityKey, b.json, NOW)).toThrow(/untrusted identity/i)
    alice.device.acceptIdentity(bob.did, b.identityKey)
    alice.device.processBundle(bob.did, b.identityKey, b.json, NOW)
    expect(alice.device.trustedIdentity(bob.did)).toEqual(b.identityKey)
  })

  it('trusts per account: a second device must present the same identity key', () => {
    const { alice, bob } = pair()
    receive(bob, send(alice, bob, 'x'))
    const other = { ...bob, deviceId: 3, device: new Device(bob.did, generateIdentity(), generateRegistrationId()) }
    other.device.setDeviceId(3)
    const b = bundle(other)
    expect(() => alice.device.processBundle(bob.did, b.identityKey, b.json, NOW)).toThrow(/untrusted identity/i)
  })

  it('gives both sides the same 60-digit safety number', () => {
    const { alice, bob } = pair()
    const ak = alice.device.identityKey()
    const bk = bob.device.identityKey()
    const n = safetyNumber(alice.did, ak, bob.did, bk)
    expect(n).toMatch(/^\d{60}$/)
    expect(safetyNumber(bob.did, bk, alice.did, ak)).toBe(n)
    const changed = new Device(bob.did, generateIdentity(), 1).identityKey()
    expect(safetyNumber(alice.did, ak, bob.did, changed)).not.toBe(n)
  })
})

// The own account's identity is the device's own key, never a key first
// seen in a bundle or message: otherwise a device the server added to the
// account would receive the self-copies (#75 R1 S1).
describe('dm bridge: the own account', () => {
  it("sends self-copies to the account's other devices", () => {
    const alice = account('alice')
    const alice2 = { ...alice, deviceId: 2, device: new Device(alice.did, b64(certs.alice.identity), generateRegistrationId()) }
    alice2.device.setDeviceId(2)
    const b = bundle(alice2)
    alice.device.processBundle(alice.did, b.identityKey, b.json, NOW)
    expect(receive(alice2, send(alice, alice2, 'note to self')).text).toBe('note to self')
    expect(alice.device.trustedIdentity(alice.did)).toEqual(alice.device.identityKey())
  })

  it("refuses an own-account bundle under a key that isn't the account's", () => {
    const alice = account('alice')
    const impostor = account('impostor')
    const b = bundle(impostor)
    expect(() => alice.device.processBundle(alice.did, b.identityKey, b.json, NOW)).toThrow(/untrusted identity/i)
    expect(alice.device.trustedIdentity(alice.did)).toEqual(alice.device.identityKey())
    expect(() => alice.device.acceptIdentity(alice.did, b.identityKey)).toThrow(/own account/)
  })

  it("refuses a message that claims the own account under another key", () => {
    const alice = account('alice')
    const ab = bundle(alice)
    // The impostor's certificate names Alice's sender UUID, with its own
    // key. Its device runs under another DID, so its own store lets it
    // start the session.
    const impostor = { ...account('impostor'), device: new Device('did:plc:somewhereelse', b64(certs.impostor.identity), 1) }
    impostor.device.setDeviceId(9)
    impostor.device.processBundle(alice.did, ab.identityKey, ab.json, NOW)
    const env = impostor.device.encrypt(alice.did, alice.deviceId, impostor.cert, text('trust me'), NOW)
    expect(() => receive(alice, env)).toThrow(/untrusted identity/i)
  })

  it('never restores a trusted key for the own account from a snapshot', () => {
    const alice = account('alice')
    const impostor = account('impostor')
    const s = JSON.parse(alice.device.snapshot())
    s.identity.identities[senderUuid(alice.did)] = Buffer.from(impostor.device.identityKey()).toString('base64')
    const restored = { ...alice, device: Device.restore(JSON.stringify(s)) }
    expect(restored.device.trustedIdentity(alice.did)).toEqual(alice.device.identityKey())
    const b = bundle(impostor)
    expect(() => restored.device.processBundle(alice.did, b.identityKey, b.json, NOW)).toThrow(/untrusted identity/i)
  })
})

describe('dm bridge: prekey rotation', () => {
  it('removes a replaced signed prekey or Kyber key', () => {
    const bob = account('bob')
    bob.device.newSignedPreKey(11, NOW)
    bob.device.newKyberPreKey(21, true, NOW)
    expect(bob.device.removeSignedPreKey(11)).toBe(true)
    expect(bob.device.removeSignedPreKey(11)).toBe(false)
    expect(bob.device.removeKyberPreKey(21)).toBe(true)
    const s = JSON.parse(bob.device.snapshot())
    expect(s.signedPreKeys).toEqual({})
    expect(s.kyberPreKeys).toEqual({})
  })
})

describe('dm bridge: padding', () => {
  it('pads to topics-api DMPaddedLen buckets, and caps the plaintext', () => {
    expect([0, 1, 256, 257, 4096, 4097, 65536].map(paddedLen)).toEqual([256, 256, 256, 512, 4096, 8192, 65536])
    expect(maxPlaintextBytes()).toBe(65535)
  })

  it('makes envelopes of one bucket the same length', () => {
    const { alice, bob } = pair()
    receive(bob, send(alice, bob, 'set up the session'))
    receive(alice, send(bob, alice, 'and back'))
    // 255 bytes plus the end marker is exactly the first 256-byte bucket.
    const lengths = ['a', 'a'.repeat(100), 'a'.repeat(255)].map((m) => send(alice, bob, m).length)
    expect(new Set(lengths).size).toBe(1)
    expect(send(alice, bob, 'a'.repeat(256)).length).toBe(lengths[0] + 256)
  })

  it('fits the largest first message in the PDS envelope cap', () => {
    const { alice, bob } = pair()
    const env = alice.device.encrypt(bob.did, bob.deviceId, alice.cert, new Uint8Array(maxPlaintextBytes()), NOW)
    // topics-api DMMaxEnvelopeBytes: 64 KiB plus the 4 KiB sealed-sender allowance.
    expect(env.length).toBeLessThanOrEqual((64 << 10) + (4 << 10))
    expect(receive(bob, env).plaintext.length).toBeGreaterThan(0)
    expect(() => alice.device.encrypt(bob.did, bob.deviceId, alice.cert, new Uint8Array(maxPlaintextBytes() + 1), NOW)).toThrow(/at most/)
  })
})

describe('dm bridge: what the PDS checks', () => {
  it('verifies a sender certificate the Go PDS issued', () => {
    const info = JSON.parse(verifySenderCertificate(hex(pds.senderCertificate), hex(pds.rootPublic), pds.expires - 1))
    expect(info).toEqual({
      senderUuid: pds.uuid,
      deviceId: pds.device,
      identityKey: Buffer.from(pds.identityPublic, 'hex').toString('base64'),
      serverKeyId: pds.keyId,
      expiresMs: pds.expires,
    })
    expect(() => verifySenderCertificate(hex(pds.senderCertificate), hex(pds.rootPublic), pds.expires + 1)).toThrow()
    expect(() => verifySenderCertificate(hex(pds.senderCertificate), trustRoot, pds.expires - 1)).toThrow()
  })

  it('builds topics-api DMDeviceProofMessage byte for byte', () => {
    const got = proofMessage('did:plc:a', 7, 1, new Uint8Array([5, 1, 2]), 2, new Uint8Array([9]), 1_700_000_000, false, false)
    const want = Buffer.concat([
      Buffer.from('topics-dm-device-v1\x00\x00\x09did:plc:a', 'latin1'),
      Buffer.from([0, 0, 0, 7, 0, 0, 0, 1, 0, 3, 5, 1, 2, 0, 0, 0, 2, 0, 1, 9, 0, 0, 0, 0, 0x65, 0x53, 0xf1, 0x00, 0]),
    ])
    expect(Buffer.from(got)).toEqual(want)
  })

  it('names a DID by topics-pds SenderUUID', () => {
    expect(senderUuid('did:plc:ewvi7nxzyoun6zhxrhs64oiz')).toBe('3b5609f5-27cb-532e-8a4a-818fd0f5977e')
  })

  it('needs a device id before it can start a session', () => {
    const bob = account('bob')
    const b = bundle(bob)
    const fresh = new Device(certs.alice.did, b64(certs.alice.identity), 1)
    expect(fresh.deviceId).toBeUndefined()
    expect(() => fresh.processBundle(bob.did, b.identityKey, b.json, NOW)).toThrow(/device id/)
  })
})
