// @vitest-environment node
// The encrypted backup format (design §6a, vibe-topics #155 part 2c):
// seal/open round-trips, tamper resistance, chunking, the 50 MiB cap, the
// recovery key's shown form, rotation, and merging (R1 N6).
import { describe, expect, it } from 'vitest'
import { BACKUP_MAX_BYTES, CHUNK_BYTES, changeRecoveryKey, formatRecoveryKey, mergeBackups, newBackupKeyWithRecovery, newRecoveryKey, openBackup, openBackupWithKey, parseRecoveryKey, pruneConversation, sealBackup, sealBackupParts, sha256Hex, type BackupParts, type BackupPayload } from './backup'
import type { Message } from './vault'

const msg = (id: string, text: string, sentAt: number, outgoing = false): Message => ({
  id, peer: 'did:plc:bob', outgoing, text, sentAt, ...(outgoing ? {} : { receivedAt: sentAt }),
})

const payload = (): BackupPayload => ({
  v: 1,
  identity: 'aWRlbnRpdHktcGFpcg==',
  history: { 'did:plc:bob': [msg('1', 'hi', 10), msg('2', 'yo', 20, true)] },
  contacts: [{ did: 'did:plc:bob', identityKey: 'Ym9iLWlkZW50aXR5', keySince: 1000, verified: true }],
  settings: { theme: 'dark' },
})

describe('the backup blob (design §6a)', () => {
  it('round-trips under the recovery key', async () => {
    const key = newRecoveryKey()
    const blob = await sealBackup(payload(), key)
    expect(blob.length).toBeLessThan(2048)
    expect(await openBackup(blob, key)).toEqual(payload())
  })

  it('splits a large payload into chunks and reassembles it', async () => {
    const key = newRecoveryKey()
    const big: BackupPayload = {
      ...payload(),
      history: { 'did:plc:bob': Array.from({ length: 300 }, (_, i) => msg(`m${i}`, 'x'.repeat(5000), i)) },
    }
    const blob = await sealBackup(big, key)
    expect(blob.length).toBeGreaterThan(1 << 20) // over one 1 MiB chunk
    expect(await openBackup(blob, key)).toEqual(big)
  })

  it('refuses a wrong recovery key', async () => {
    const blob = await sealBackup(payload(), newRecoveryKey())
    await expect(openBackup(blob, newRecoveryKey())).rejects.toThrow(/doesn't open/)
  })

  it('refuses a tampered chunk, manifest or header, and non-backups', async () => {
    const key = newRecoveryKey()
    const blob = await sealBackup(payload(), key)
    const flip = (b: Uint8Array, i: number) => {
      const c = new Uint8Array(b)
      c[i] ^= 1
      return c
    }
    await expect(openBackup(flip(blob, blob.length - 1), key)).rejects.toThrow() // a chunk byte
    await expect(openBackup(flip(blob, 20), key)).rejects.toThrow() // inside the header JSON
    await expect(openBackup(new Uint8Array([1, 2, 3]), key)).rejects.toThrow(/not a topics backup/)
    await expect(openBackup(blob.subarray(0, blob.length - 5), key)).rejects.toThrow() // truncated
  })

  it('pins the cap to topics-api DMMaxBackupBytes (50 MiB)', () => {
    expect(BACKUP_MAX_BYTES).toBe(50 << 20)
  })

  it('refuses a blob over the cap with a clean error, not an OOM (#79 B4)', async () => {
    // A small injected cap: without the check this seal would succeed.
    await expect(sealBackup(payload(), newRecoveryKey(), 64)).rejects.toThrow(/prune old conversations/)
    // And the default is the 50 MiB cap, so a normal backup passes it.
    await expect(sealBackup(payload(), newRecoveryKey())).resolves.toBeInstanceOf(Uint8Array)
  })

  it('refuses trailing bytes after the last chunk (#79 B4)', async () => {
    const key = newRecoveryKey()
    const blob = await sealBackup(payload(), key)
    const padded = new Uint8Array(blob.length + 1)
    padded.set(blob)
    await expect(openBackup(padded, key)).rejects.toThrow(/trailing bytes/)
  })

  it('refuses an unsupported header version (#79 B4)', async () => {
    const key = newRecoveryKey()
    const blob = await sealBackup(payload(), key)
    const headerLen = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint32(8, false)
    const header = JSON.parse(new TextDecoder().decode(blob.subarray(12, 12 + headerLen))) as { v: number }
    header.v = 2
    const hb = new TextEncoder().encode(JSON.stringify(header))
    const bad = new Uint8Array(12 + hb.length + (blob.length - 12 - headerLen))
    bad.set(blob.subarray(0, 8), 0)
    new DataView(bad.buffer).setUint32(8, hb.length, false)
    bad.set(hb, 12)
    bad.set(blob.subarray(12 + headerLen), 12 + hb.length)
    await expect(openBackup(bad, key)).rejects.toThrow(/version 2/)
  })

  it('rotates the recovery key and drops the old wrap', async () => {
    const oldKey = newRecoveryKey()
    const newKey = newRecoveryKey()
    const rotated = await changeRecoveryKey(await sealBackup(payload(), oldKey), oldKey, newKey)
    await expect(openBackup(rotated, oldKey)).rejects.toThrow(/doesn't open/)
    expect(await openBackup(rotated, newKey)).toEqual(payload())
  })
})

describe('the recovery key', () => {
  it('is shown as 64 hex characters in groups of four, and parses back', () => {
    const key = newRecoveryKey()
    const shown = formatRecoveryKey(key)
    expect(shown).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){15}$/)
    expect(parseRecoveryKey(shown)).toEqual(key)
    expect(parseRecoveryKey(shown.replace(/ /g, '-').toUpperCase())).toEqual(key)
  })

  it('rejects malformed input', () => {
    expect(() => parseRecoveryKey('abc')).toThrow(/64 hex/)
    expect(() => parseRecoveryKey('z'.repeat(64))).toThrow(/64 hex/)
    expect(() => formatRecoveryKey(new Uint8Array(31))).toThrow(/32 bytes/)
  })
})

describe('mergeBackups (design §6a, R1 N6)', () => {
  it('unions messages by id and direction, in arrival order', () => {
    const a: BackupPayload = { ...payload(), history: { 'did:plc:bob': [msg('1', 'a', 10), msg('2', 'b', 30)] } }
    const b: BackupPayload = {
      ...payload(),
      history: { 'did:plc:bob': [msg('2', 'b', 30), msg('3', 'c', 20)], 'did:plc:carol': [msg('9', 'x', 5)] },
    }
    const merged = mergeBackups(a, b)
    expect(merged.history['did:plc:bob'].map((m) => m.id)).toEqual(['1', '3', '2'])
    expect(merged.history['did:plc:carol'].map((m) => m.id)).toEqual(['9'])
    // The direction is part of a message's identity (#77 R1 M1).
    const d: BackupPayload = { ...payload(), history: { 'did:plc:bob': [msg('1', 'mine', 10, true)] } }
    expect(mergeBackups(a, d).history['did:plc:bob']).toHaveLength(3)
  })

  it('picks the newest contact key, whatever its verification state (#79 B1)', () => {
    const oldKey = { did: 'did:plc:bob', identityKey: 'b2xk', keySince: 100, verified: true }
    const newKey = { did: 'did:plc:bob', identityKey: 'bmV3', keySince: 200, verified: false }
    // An unverified NEW key (the unaccepted change) beats a verified old one…
    for (const [a, b] of [[oldKey, newKey], [newKey, oldKey]] as const) {
      expect(mergeBackups({ ...payload(), contacts: [a] }, { ...payload(), contacts: [b] }).contacts).toEqual([newKey])
    }
    // …and a verified new key beats a stale unverified first-use key, in
    // either order: the old code kept whichever was unverified.
    const stale = { did: 'did:plc:bob', identityKey: 'b2xk', keySince: 100, verified: false }
    const accepted = { did: 'did:plc:bob', identityKey: 'bmV3', keySince: 200, verified: true }
    for (const [a, b] of [[stale, accepted], [accepted, stale]] as const) {
      expect(mergeBackups({ ...payload(), contacts: [a] }, { ...payload(), contacts: [b] }).contacts).toEqual([accepted])
    }
    // The same key: verified is OR'd, keySince takes the min (first sighting
    // across copies), so a late first sighting can't age the key forward.
    const v = { did: 'did:plc:bob', identityKey: 'b2xk', keySince: 100, verified: true }
    const u = { did: 'did:plc:bob', identityKey: 'b2xk', keySince: 150, verified: false }
    expect(mergeBackups({ ...payload(), contacts: [v] }, { ...payload(), contacts: [u] }).contacts).toEqual([
      { did: 'did:plc:bob', identityKey: 'b2xk', keySince: 100, verified: true },
    ])
  })

  it("a late first sighting of an old key doesn't age it past a newer accepted key (#79 C1)", () => {
    // Server: K1 first seen at 100. Device D first sees K1 at 900 from a
    // pre-reset envelope. Device A accepted K2 at 600.
    const k1old = { did: 'did:plc:bob', identityKey: 'K1', keySince: 100, verified: false }
    const k1late = { did: 'did:plc:bob', identityKey: 'K1', keySince: 900, verified: false }
    const k2 = { did: 'did:plc:bob', identityKey: 'K2', keySince: 600, verified: true }
    const server = mergeBackups({ ...payload(), contacts: [k1old] }, { ...payload(), contacts: [k1late] })
    expect(server.contacts).toEqual([k1old]) // min: stays 100, not 900
    // A's merge then wins with K2, which a max-merged K1@900 would beat.
    const merged = mergeBackups(server, { ...payload(), contacts: [k2] })
    expect(merged.contacts).toEqual([k2])
  })

  it('breaks an equal-keySince tie deterministically toward the stricter state (#79 C2)', () => {
    const verified = { did: 'did:plc:bob', identityKey: 'K1', keySince: 100, verified: true }
    const unverified = { did: 'did:plc:bob', identityKey: 'K2', keySince: 100, verified: false }
    for (const [a, b] of [[verified, unverified], [unverified, verified]] as const) {
      expect(mergeBackups({ ...payload(), contacts: [a] }, { ...payload(), contacts: [b] }).contacts).toEqual([unverified])
    }
  })

  it('keeps a prune across a merge with an older copy (#79 B2)', () => {
    const older: BackupPayload = {
      ...payload(),
      history: { 'did:plc:bob': [msg('1', 'a', 10), msg('2', 'b', 20), msg('3', 'c', 30)] },
    }
    const pruned = pruneConversation(older, 'did:plc:bob', 15)
    expect(pruned.history['did:plc:bob'].map((m) => m.id)).toEqual(['2', '3'])
    expect(pruned.prunedBefore).toEqual({ 'did:plc:bob': 15 })
    // The 412 merge with the older copy doesn't bring message 1 back.
    const merged = mergeBackups(pruned, older)
    expect(merged.history['did:plc:bob'].map((m) => m.id)).toEqual(['2', '3'])
    expect(merged.prunedBefore).toEqual({ 'did:plc:bob': 15 })
    // The newer of two prune times wins.
    const later = pruneConversation(older, 'did:plc:bob', 25)
    expect(mergeBackups(pruned, later).history['did:plc:bob'].map((m) => m.id)).toEqual(['3'])
    // An earlier prune time doesn't lower the mark (#79 C2).
    expect(pruneConversation(pruned, 'did:plc:bob', 10).prunedBefore).toEqual({ 'did:plc:bob': 15 })
  })

  it('refuses backups of different account identities', () => {
    expect(() => mergeBackups(payload(), { ...payload(), identity: 'b3RoZXI=' })).toThrow(/different account identities/)
  })
})

describe('sealBackupParts (putBackupDelta, vibe-topics #204)', () => {
  const reassemble = (p: BackupParts) => {
    const b = new Uint8Array(p.header.length + p.chunks.reduce((n, c) => n + c.ct.length, 0))
    b.set(p.header, 0)
    let off = p.header.length
    for (const c of p.chunks) {
      b.set(c.ct, off)
      off += c.ct.length
    }
    return b
  }
  // Over one 1 MiB chunk, with a same-length tail so only the last chunk's
  // bytes change between the two payloads.
  const big = (tail: string): BackupPayload => ({
    ...payload(),
    history: { 'did:plc:bob': [...Array.from({ length: 300 }, (_, i) => msg(`m${i}`, 'x'.repeat(5000), i)), msg('tail', tail, 99999)] },
  })

  it('header plus chunks reassemble into the blob, and each hash is the sha256 of its stored bytes', async () => {
    const { backupKey, wrap } = await newBackupKeyWithRecovery()
    const p = await sealBackupParts(big('one'), backupKey, [wrap])
    expect(p.chunks.length).toBeGreaterThan(1)
    expect(reassemble(p)).toEqual(p.blob)
    for (const c of p.chunks) expect(await sha256Hex(c.ct)).toBe(c.hash)
    expect(await openBackupWithKey(p.blob, backupKey)).toEqual(big('one'))
  }, 30000) // hashes and decrypts a 1.5 MiB blob; slow under parallel workers

  it('seals chunk ciphertexts deterministically: same payload, same hashes; changed tail, unchanged prefix (#204)', async () => {
    const { backupKey, wrap } = await newBackupKeyWithRecovery()
    const a = await sealBackupParts(big('one'), backupKey, [wrap])
    const b = await sealBackupParts(big('one'), backupKey, [wrap])
    expect(b.chunks.map((c) => c.hash)).toEqual(a.chunks.map((c) => c.hash)) // deterministic chunk IVs
    const c = await sealBackupParts(big('two'), backupKey, [wrap])
    expect(c.chunks).toHaveLength(a.chunks.length)
    expect(c.chunks.slice(0, -1).map((x) => x.hash)).toEqual(a.chunks.slice(0, -1).map((x) => x.hash))
    expect(c.chunks.at(-1)!.hash).not.toBe(a.chunks.at(-1)!.hash)
    // The whole-blob seal is unchanged in format: it still opens.
    expect(await openBackupWithKey(reassemble(c), backupKey)).toEqual(big('two'))
  })

  it('binds the chunk index into the IV: a 1 MiB shift reuses no (key, IV) (#204 R1 W1 probe)', async () => {
    const { backupKey, wrap } = await newBackupKeyWithRecovery()
    const mk = (identity: string, history: ReturnType<typeof msg>[]): BackupPayload => ({
      v: 1, identity, history: { 'did:plc:bob': history }, contacts: [], settings: { theme: 'dark' },
    })
    // Pad the identity so the history array starts exactly at a chunk
    // boundary, then insert one message of exactly one chunk at its front:
    // every later chunk's plaintext shifts by exactly one index.
    const marker = '"did:plc:bob":['
    const prefix = JSON.stringify(mk('', [])).indexOf(marker) + marker.length
    const pad = 'A'.repeat(CHUNK_BYTES - prefix)
    const base = Array.from({ length: 60 }, (_, i) => msg(`m${i}`, 'x'.repeat(20000), i))
    const overhead = JSON.stringify(msg('big', '', 999)).length + 1 // +1 for the array comma
    const big = msg('big', 'y'.repeat(CHUNK_BYTES - overhead), 999)
    const p1 = mk(pad, base)
    const p2 = mk(pad, [big, ...base])
    const j1 = JSON.stringify(p1)
    const j2 = JSON.stringify(p2)
    expect(j2.length - j1.length).toBe(CHUNK_BYTES)
    // The probe is real: a chunk of p1 reappears one index later in p2.
    expect(j2.slice(2 * CHUNK_BYTES, 3 * CHUNK_BYTES)).toBe(j1.slice(CHUNK_BYTES, 2 * CHUNK_BYTES))
    // And yet no chunk ciphertext body (ct minus the 16-byte GCM tag)
    // repeats across the two seals: with the index in the IV, the moved
    // chunks encrypt under a different IV. (Without it they share (key,
    // IV) under a different AAD — nonce reuse.)
    const a = await sealBackupParts(p1, backupKey, [wrap])
    const b = await sealBackupParts(p2, backupKey, [wrap])
    // A body may repeat only at the same index (identical input → identical
    // ciphertext is the point of deterministic IVs); a repeat at a
    // different index is (key, IV) reuse under a different AAD.
    const seen = new Map<string, number>()
    for (const p of [a, b]) {
      for (let i = 0; i < p.chunks.length; i++) {
        const ct = p.chunks[i].ct
        const body = await sha256Hex(ct.subarray(0, ct.length - 16))
        const prev = seen.get(body)
        expect(prev === undefined || prev === i, `chunk body reused at index ${prev} and ${i}`).toBe(true)
        seen.set(body, i)
      }
    }
  }, 30000)
})
