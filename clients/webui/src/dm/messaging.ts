// End-to-end encrypted messaging for one account's device (vibe-topics
// #155, part 2b-1): sending, receiving, self-copies to the account's other
// devices, and identity changes. The UI (2b-2) drives it.
//
// What travels inside each sealed envelope (padded by the bridge):
//   {"v":1,"type":"text","id":<uuid>,"sentAt":<ms>,"text":<string>}
// plus "peer": <did> in a self-copy, naming the conversation it belongs to.
// Unknown types are ignored, so later message kinds stay compatible.
import { APIError } from '../api'
import { fromB64, toB64 } from './b64'
import { buildPayload, deleteBackup, downloadBackup, ensureBackup, importBackup, importBackupInner, joinBackup, openBackupBlob, replaceBackup, rotateRecoveryKey, uploadBackup, type BackupHost } from './backupSync'
import { mergeBackups, type BackupPayload } from './backup'
import { didForSender, DMError, DmClient, checkServerKeyId, type Device } from './client'
import type { DeviceMismatch, Outgoing } from './dmApi'
import type { DeviceRecord, Held, Message, PeerState } from './vault'

/** Self-copies go out 2–30 s after the message, as their own send, so the
 * two sends share neither a transaction nor an arrival time (design §5,
 * R1 M2). */
export const SELF_COPY_MIN_MS = 2_000
export const SELF_COPY_MAX_MS = 30_000
/** topics-api DMInboxMaxLimit. */
export const INBOX_PAGE = 40
/** Envelopes held back at most; the oldest go first (#77 R1 M3). */
export const HELD_MAX = 200
/** How long checkIdentity's answer is reused: each getBundles claims one
 * one-time prekey per device of the contact (#77 R1 M3). */
export const CHECK_IDENTITY_TTL_MS = 10 * 60 * 1000

/** The largest time a Date holds, in ms either side of the epoch. */
const MAX_DATE_MS = 8.64e15

/** A time in ms that a Date can hold: an integer within its range. */
export function validTime(t: unknown): t is number {
  return typeof t === 'number' && Number.isSafeInteger(t) && Math.abs(t) <= MAX_DATE_MS
}

/** An envelope's server time (createdHour, the arrival hour truncated) in
 *  ms, when it parses. The backup's keySince comes from it where an
 *  envelope showed the key, so a wrong client clock can't age a key wrongly
 *  in a merge (2e); the hour granularity is the price of the PDS keeping no
 *  finer time (design §3). */
export function envelopeServerTime(createdHour: string | undefined): number | undefined {
  if (!createdHour) return undefined
  const t = Date.parse(createdHour)
  return validTime(t) ? t : undefined
}

/** The first-sighting time for an envelope sighting: the client clock
 *  clamped into the envelope's arrival hour [H, H+1h−1] (#84 R1 E2). An
 *  honest clock keeps the real sighting time; a wrong one is bounded to that
 *  hour, on the "at or after the key existed" side where the ms-precision
 *  bundle sightings live, so the newer key wins the backup merge. With no
 *  usable hour in the page, the client clock. */
export function envelopeSightTime(createdHour: string | undefined, now: number): number {
  const h = envelopeServerTime(createdHour)
  if (h === undefined) return now
  return Math.min(Math.max(now, h), h + 3_600_000 - 1)
}

/** Sending to this contact is blocked: its identity key changed. */
export class IdentityChangedError extends DMError {
  constructor(readonly peer: string) {
    super(`${peer}'s safety number changed: verify and accept it before sending`)
  }
}

type Content = { v: 1; type: 'text'; id: string; sentAt: number; text: string; peer?: string }

export type FetchResult = {
  /** Messages stored by this fetch, in arrival order. */
  received: Message[]
  /** Contacts whose identity changed (their messages are held). */
  identityChanged: string[]
  /** Envelopes held for a sender the contacts don't name. */
  unknownSenders: number
  /** Envelopes refused: undecryptable, or under a server key below the floor. */
  rejected: number
  /** Envelopes the PDS dropped from a full inbox, since the last fetch. */
  dropped: number
  /** The account's device list changed: a device was added or removed. */
  ownDevicesChanged: boolean
}

const random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32

export class Messenger extends DmClient {
  private readonly checked = new Map<string, { at: number; value: { identityKey: string; safetyNumber: string; trusted: boolean } }>()

  /**
   * Sends a text to a contact: one sealed envelope per device of theirs,
   * then a delayed self-copy for this account's other devices. Throws
   * IdentityChangedError while the contact's changed identity hasn't been
   * accepted.
   */
  async sendText(peer: string, text: string): Promise<Message> {
    if (peer === this.did) throw new DMError('a message to yourself goes to your other devices as a self-copy')
    const content: Content = { v: 1, type: 'text', id: crypto.randomUUID(), sentAt: this.now(), text }
    const bytes = new TextEncoder().encode(JSON.stringify(content))
    if (bytes.length > this.deps.bridge.maxPlaintextBytes()) throw new DMError('the message is too long')
    return this.lock(() =>
      this.withDevice(async (dev, rec) => {
        await this.deliver(dev, rec, peer, bytes)
        const msg: Message = { id: content.id, peer, outgoing: true, text, sentAt: content.sentAt }
        await this.store(rec, [msg])
        const due = this.now() + SELF_COPY_MIN_MS + random() * (SELF_COPY_MAX_MS - SELF_COPY_MIN_MS)
        ;(rec.selfCopies ??= []).push({ due, content: JSON.stringify({ ...content, peer }) })
        return msg
      }),
    )
  }

  /** When the next self-copy is due, for the UI's timer (null: none). */
  async nextSelfCopyAt(): Promise<number | null> {
    const rec = await this.deps.vault.load(this.did)
    const due = (rec?.selfCopies ?? []).map((s) => s.due)
    return due.length ? Math.min(...due) : null
  }

  /**
   * Sends the self-copies that are due to this account's other devices.
   * A copy that fails stays queued; a tab closed before one was due sends
   * it on its next load (design §5, R2 P6). Returns how many went out.
   */
  async flushSelfCopies(): Promise<number> {
    return this.lock(() =>
      this.withDevice(async (dev, rec) => {
        const now = this.now()
        const keep: { due: number; content: string }[] = []
        let sent = 0
        for (const s of rec.selfCopies ?? []) {
          if (s.due > now) {
            keep.push(s)
            continue
          }
          try {
            await this.deliver(dev, rec, this.did, new TextEncoder().encode(s.content))
            sent++
          } catch {
            keep.push(s)
          }
        }
        rec.selfCopies = keep
        return sent
      }),
    )
  }

  /**
   * Fetches this device's envelopes: long-polls up to wait seconds outside
   * the lock (a held poll mustn't block sending), then decrypts and stores
   * under it. `contacts` are the DIDs a sealed sender's UUID can map back
   * to. Envelopes are acked only after the result is saved; an ack that
   * fails is retried on the next fetch.
   */
  async fetch({ contacts, wait = 0, signal }: { contacts: Iterable<string>; wait?: number; signal?: AbortSignal }): Promise<FetchResult> {
    const before = await this.deps.vault.load(this.did)
    if (!before) throw new DMError('this browser has no DM device for the account')
    // signal ends a long-poll nobody waits for any more (#78 R1 U2).
    const page = await this.deps.api.listInbox(before.auth, before.cursor ?? 0, INBOX_PAGE, wait, signal)
    const dids = [...contacts]
    const { result, ack } = await this.lock(() =>
      this.withDevice(async (dev, rec) => {
        const result: FetchResult = {
          received: [],
          identityChanged: [],
          unknownSenders: 0,
          rejected: 0,
          dropped: page.dropped,
          ownDevicesChanged: false,
        }
        const cursor = rec.cursor ?? 0
        const ack = [...(rec.unacked ?? [])]
        for (const env of page.envelopes) {
          ack.push(env.id)
          // Another tab may already have processed this page.
          if (env.seq <= cursor) continue
          this.open(dev, rec, fromB64(env.body), dids, result, env.createdHour)
        }
        rec.cursor = Math.max(cursor, page.cursor)
        rec.dropped = (rec.dropped ?? 0) + page.dropped
        // Device-list versions only grow: a long-poll held since before a
        // change returns the version read when the hold began (the PDS's
        // hold answers with its starting page on timeout), so compare with
        // > and store the max — a stale page must neither raise the notice
        // nor rewind the stored version (#82 K2).
        if (rec.deviceListVersion !== undefined && page.deviceListVersion > rec.deviceListVersion) {
          result.ownDevicesChanged = true
          // Learn the account's devices again before the next self-copy.
          delete (rec.peers ??= {})[this.did]
        }
        rec.deviceListVersion = Math.max(rec.deviceListVersion ?? 0, page.deviceListVersion)
        rec.unacked = ack
        await this.commit(rec, result.received)
        return { result, ack }
      }),
    )
    if (ack.length) {
      try {
        await this.deps.api.ack(before.auth, ack)
        await this.lock(() =>
          this.withDevice(async (_dev, rec) => {
            rec.unacked = (rec.unacked ?? []).filter((id) => !ack.includes(id))
          }),
        )
      } catch {
        // Kept in rec.unacked: the next fetch acks them again.
      }
    }
    return result
  }

  /** A conversation's messages on this device, oldest first. */
  conversation(peer: string): Promise<Message[]> {
    return this.deps.vault.loadConversation(this.did, peer)
  }

  /**
   * Marks a conversation read on this device. Returns whether that changed
   * anything — an incoming message was newer than the last read — so the
   * UI re-reads the unread counts only when it did (and the caller's
   * change bump then can't loop). `messages`, when given, are the
   * conversation as the caller just read it. readAt is stamped with that
   * conversation's newest incoming message, never with now(): a message
   * stored after the caller read it must stay unread (#83 U1).
   */
  async markRead(peer: string, messages?: Message[]): Promise<boolean> {
    return this.lock(async () => {
      const rec = await this.deps.vault.load(this.did)
      if (!rec) throw new DMError('this browser has no DM device for the account')
      const at = (rec.readAt ??= {})[peer] ?? 0
      const conv = messages ?? (await this.deps.vault.loadConversation(this.did, peer))
      const newest = conv.reduce((n, m) => (!m.outgoing ? Math.max(n, m.receivedAt ?? m.sentAt) : n), 0)
      if (newest <= at) return false
      rec.readAt[peer] = Math.max(at, newest)
      await this.deps.vault.save(rec)
      return true
    })
  }

  /**
   * Unread counts per conversation on this device: incoming messages after
   * the conversation's last read. The count lives in this vault, never on
   * the server (design §8/§9); only conversations with unread messages
   * appear.
   */
  async unreadCounts(): Promise<Record<string, number>> {
    const rec = await this.deps.vault.load(this.did)
    if (!rec) return {}
    const out: Record<string, number> = {}
    for (const peer of rec.conversations ?? []) {
      const at = rec.readAt?.[peer] ?? 0
      const conv = await this.deps.vault.loadConversation(this.did, peer)
      const n = conv.filter((m) => !m.outgoing && (m.receivedAt ?? m.sentAt) > at).length
      if (n > 0) out[peer] = n
    }
    return out
  }

  /** Whether sending to the contact is blocked by an identity change. */
  async identityChanged(peer: string): Promise<boolean> {
    return !!(await this.deps.vault.load(this.did))?.peers?.[peer]?.identityChanged
  }

  /**
   * The contact's current identity key from the PDS and the safety number
   * it would give, for the "safety number changed" prompt. Claims one
   * one-time prekey per device of the contact (getBundles).
   */
  async checkIdentity(peer: string): Promise<{ identityKey: string; safetyNumber: string; trusted: boolean }> {
    const hit = this.checked.get(peer)
    if (hit && this.now() - hit.at < CHECK_IDENTITY_TTL_MS) return hit.value
    const res = await this.deps.api.getBundles(peer)
    if (!res.identityKey) throw new DMError(`${peer} has no DM device`)
    return this.lock(() =>
      this.withDevice(async (dev, rec) => {
        // First sighting of this key via its bundle: the backup's keySince.
        // A bundle carries no envelope, so no server time — the client
        // clock (2e); an envelope sighting bounds it to the arrival hour.
        const state = this.peer(rec, peer)
        if (res.identityKey && state.identityKey !== res.identityKey) {
          state.identityKey = res.identityKey
          state.keySince = this.now()
        }
        const trusted = dev.trustedIdentity(peer)
        const value = {
          identityKey: res.identityKey!,
          safetyNumber: this.deps.bridge.safetyNumber(this.did, dev.identityKey(), peer, fromB64(res.identityKey!)),
          trusted: !trusted || toB64(trusted) === res.identityKey,
        }
        this.checked.set(peer, { at: this.now(), value })
        return value
      }),
    )
  }

  /** The safety number with a contact, over the identity key trusted for it. */
  async safetyNumber(peer: string): Promise<string | null> {
    return this.lock(() =>
      this.withDevice(async (dev) => {
        const key = dev.trustedIdentity(peer)
        return key ? this.deps.bridge.safetyNumber(this.did, dev.identityKey(), peer, key) : null
      }),
    )
  }

  /**
   * The user verified and accepted a contact's new identity key: trust it,
   * start the contact's sessions over, and read the envelopes held while
   * it was unaccepted. Returns the messages that were held.
   */
  async acceptIdentity(peer: string, identityKey: string, contacts: Iterable<string>): Promise<Message[]> {
    const dids = [...contacts]
    return this.lock(() =>
      this.withDevice(async (dev, rec) => {
        const received = this.acceptIdentityOnDevice(dev, rec, peer, identityKey, dids)
        await this.commit(rec, received)
        return received
      }),
    )
  }

  /** The release half of accepting a contact's identity key, on an already
   *  loaded device and record: trust the key, drop the sessions built
   *  against the old key, and open the envelopes held for that sender into
   *  the conversation (never just drop them — they were acked at fetch time,
   *  so they can't be fetched again). The caller holds the account lock and
   *  owns saving rec: withDevice in acceptIdentity, the restore's lock in
   *  restoreHistory (#214 review R3 M1). Returns the released messages. */
  private acceptIdentityOnDevice(dev: Device, rec: DeviceRecord, peer: string, identityKey: string, dids: string[]): Message[] {
    dev.acceptIdentity(peer, fromB64(identityKey))
    const state = this.peer(rec, peer)
    for (const d of state.devices) dev.deleteSession(peer, d.deviceId)
    rec.peers![peer] = { devices: [], identityKey: state.identityKey, keySince: state.keySince }
    const uuid = this.deps.bridge.senderUuid(peer)
    const held = rec.held ?? []
    rec.held = held.filter((h) => !(h.reason === 'identity' && h.senderUuid === uuid))
    const result = { received: [], identityChanged: [], unknownSenders: 0, rejected: 0, dropped: 0, ownDevicesChanged: false } as FetchResult
    for (const h of held) {
      if (h.reason === 'identity' && h.senderUuid === uuid) this.open(dev, rec, fromB64(h.body), dids, result)
    }
    this.checked.delete(peer)
    return result.received
  }

  /** How many envelopes are held from senders no contact list named yet:
   * while any are, the UI looks for them among all contacts (#78 R1 U3). */
  async heldUnknown(): Promise<number> {
    return ((await this.deps.vault.load(this.did))?.held ?? []).filter((h) => h.reason === 'unknown').length
  }

  /** A mark that only grows as unknown senders are held (filing and
   * eviction don't lower it), so a scan can be skipped only while no new
   * one arrived — a plain count can't tell them apart at HELD_MAX or when
   * identity holds evict unknown ones (#78 R3 Y1). */
  async heldUnknownMark(): Promise<number> {
    return (await this.deps.vault.load(this.did))?.heldUnknownTotal ?? 0
  }

  /**
   * Files messages from senders the contacts didn't name before (a new
   * connection). Returns the messages filed.
   */
  async fileHeld(contacts: Iterable<string>): Promise<Message[]> {
    const dids = [...contacts]
    return this.lock(() =>
      this.withDevice(async (dev, rec) => {
        const out: Message[] = []
        const keep: Held[] = []
        for (const h of rec.held ?? []) {
          const did = h.reason === 'unknown' ? didForSender(this.deps.bridge, h.senderUuid, dids) : null
          // The held envelope showed this key; its server hour bounds the
          // sighting's keySince (2e).
          if (did && h.reason === 'unknown') this.sightKey(dev, rec, did, h.createdHour)
          const msg = did && h.reason === 'unknown' ? this.toMessage(JSON.parse(h.content), did, h.receivedAt) : null
          if (msg) out.push(msg)
          else keep.push(h)
        }
        rec.held = keep
        await this.commit(rec, out)
        return out
      }),
    )
  }

  private peer(rec: DeviceRecord, did: string): PeerState {
    return ((rec.peers ??= {})[did] ??= { devices: [] })
  }

  /**
   * Encrypts bytes for every known device of recipient and sends them. On
   * a stale device list (409 DeviceMismatch) it drops the extra and stale
   * devices, starts sessions with the missing and stale ones from fresh
   * bundles, and tries once more. For the own account, this device is left
   * out (excludeDeviceId), and with no other device there's nothing to do.
   */
  private async deliver(dev: Device, rec: DeviceRecord, recipient: string, bytes: Uint8Array): Promise<void> {
    const own = recipient === this.did
    const state = this.peer(rec, recipient)
    if (state.identityChanged) throw new IdentityChangedError(recipient)
    if (!state.devices.length) await this.fetchBundles(dev, rec, recipient)
    const cert = await this.certFor(dev, rec)
    for (let attempt = 0; ; attempt++) {
      const targets = state.devices.filter((d) => !(own && d.deviceId === rec.auth.deviceId))
      if (own && !targets.length) return
      const now = this.now()
      const messages: Outgoing[] = targets.map((d) => ({
        deviceId: d.deviceId,
        registrationId: d.registrationId,
        body: toB64(dev.encrypt(recipient, d.deviceId, cert, bytes, now)),
      }))
      try {
        await this.deps.api.send(recipient, messages, own ? rec.auth.deviceId : undefined)
        return
      } catch (e) {
        if (attempt > 0 || !(e instanceof APIError) || e.status !== 409 || e.code !== 'DeviceMismatch') throw e
        const m = (e.body ?? {}) as DeviceMismatch
        const gone = new Set([...(m.extraDevices ?? []), ...(m.staleDevices ?? [])])
        for (const id of gone) dev.deleteSession(recipient, id)
        state.devices = state.devices.filter((d) => !gone.has(d.deviceId))
        const need = [...(m.missingDevices ?? []), ...(m.staleDevices ?? [])]
        if (need.length) await this.fetchBundles(dev, rec, recipient, need)
      }
    }
  }

  /**
   * Starts sessions with did's devices (only those in `only`, if given)
   * from getBundles. A key other than the one trusted for did blocks
   * sending until it's accepted; for the own account it's refused outright
   * (the bridge pins the own key).
   */
  private async fetchBundles(dev: Device, rec: DeviceRecord, did: string, only?: number[]): Promise<void> {
    const res = await this.deps.api.getBundles(did)
    if (!res.identityKey) throw new DMError(`${did} has no DM device`)
    const trusted = dev.trustedIdentity(did)
    const state = this.peer(rec, did)
    const now = this.now()
    // First sighting of this key: the backup's keySince (2c/2e). A bundle
    // carries no server time, so the client clock; an envelope sighting in
    // open() bounds it to the arrival hour instead, and isn't overwritten here.
    if (res.identityKey && state.identityKey !== res.identityKey) {
      state.identityKey = res.identityKey
      state.keySince = now
    }
    if (trusted && toB64(trusted) !== res.identityKey) {
      if (did === this.did) throw new DMError("the account's identity was reset on another device")
      state.identityChanged = true
      throw new IdentityChangedError(did)
    }
    for (const b of res.bundles) {
      if (did === this.did && b.deviceId === rec.auth.deviceId) continue
      if (only && !only.includes(b.deviceId)) continue
      dev.processBundle(did, fromB64(res.identityKey), JSON.stringify(b), now)
      state.devices = [
        ...state.devices.filter((d) => d.deviceId !== b.deviceId),
        { deviceId: b.deviceId, registrationId: b.registrationId },
      ]
    }
  }

  /** Decrypts one envelope and files it into result (or holds it).
   *  `createdHour` is the envelope's server time, when the page carried it:
   *  a first key sighting on this path is bounded to that hour (2e). */
  private open(dev: Device, rec: DeviceRecord, body: Uint8Array, contacts: string[], result: FetchResult, createdHour?: string): void {
    let got: { senderUuid: string; deviceId: number; serverKeyId: number; plaintext: string }
    try {
      got = JSON.parse(dev.decrypt(body, this.deps.trustRoot, this.now()))
    } catch (e) {
      // A contact's changed identity: hold the envelope, undecrypted,
      // until the user accepts the new key (decrypting needs that trust).
      const m = /untrusted identity for address ([0-9a-f-]{36})\./i.exec(String((e as Error)?.message ?? e))
      if (m && m[1] !== this.deps.bridge.senderUuid(this.did)) {
        this.hold(rec, { reason: 'identity', senderUuid: m[1], body: toB64(body) })
        const did = didForSender(this.deps.bridge, m[1], contacts)
        if (did) {
          this.peer(rec, did).identityChanged = true
          if (!result.identityChanged.includes(did)) result.identityChanged.push(did)
        }
      } else {
        result.rejected++
      }
      return
    }
    try {
      rec.highestServerKeyId = checkServerKeyId(rec.highestServerKeyId, got.serverKeyId)
    } catch {
      result.rejected++
      return
    }
    let content: Content
    try {
      content = JSON.parse(new TextDecoder().decode(fromB64(got.plaintext)))
    } catch {
      result.rejected++
      return
    }
    const fromSelf = got.senderUuid === this.deps.bridge.senderUuid(this.did)
    const sender = fromSelf ? this.did : didForSender(this.deps.bridge, got.senderUuid, contacts)
    if (!sender) {
      this.hold(rec, { reason: 'unknown', senderUuid: got.senderUuid, content: JSON.stringify(content), receivedAt: this.now(), createdHour })
      result.unknownSenders++
      return
    }
    // The envelope showed this key (first sighting on a receive-only peer):
    // keySince within its server hour where available (2e).
    this.sightKey(dev, rec, sender, createdHour)
    const msg = this.toMessage(content, sender)
    if (msg) result.received.push(msg)
  }

  /** Records the peer's identity key on its first sighting only (#84 R1 E1:
   *  a stale in-flight envelope signed with a superseded key must not write
   *  that key back over the newer one the bundle path already recorded).
   *  keySince comes from the envelope's arrival hour when the sighting is an
   *  envelope (2e), from the client clock otherwise — the bundle paths have
   *  no envelope to date it by. */
  private sightKey(dev: Device, rec: DeviceRecord, did: string, createdHour?: string): void {
    const trusted = dev.trustedIdentity(did)
    if (!trusted) return
    const state = this.peer(rec, did)
    if (state.identityKey !== undefined) return
    state.identityKey = toB64(trusted)
    state.keySince = envelopeSightTime(createdHour, this.now())
  }

  /** A received content as a message of its conversation, or null. */
  private toMessage(c: Content, sender: string, receivedAt = this.now()): Message | null {
    if (c?.v !== 1 || c.type !== 'text' || typeof c.text !== 'string' || typeof c.id !== 'string') return null
    // The sender's clock: shown, never trusted for ordering (receivedAt is).
    // A time a Date can't hold (#78 R1 U1: 1e300 is finite, but toISOString
    // throws on it) counts as missing.
    if (!validTime(c.sentAt)) c = { ...c, sentAt: receivedAt }
    // A self-copy belongs to the conversation it names; anything else to
    // its sender's.
    if (sender === this.did) {
      if (typeof c.peer !== 'string' || c.peer === this.did) return null
      return { id: c.id, peer: c.peer, outgoing: true, text: c.text, sentAt: c.sentAt, receivedAt }
    }
    return { id: c.id, peer: sender, outgoing: false, text: c.text, sentAt: c.sentAt, receivedAt }
  }

  /**
   * Files decrypted messages into their conversations, through rec.inbound:
   * they're in the device record (saved with the cursor) until every
   * conversation write succeeds, and a failure leaves them there for the
   * next call. A message whose keys are spent is never lost (#77 R1 M2).
   */
  private async commit(rec: DeviceRecord, messages: Message[]): Promise<void> {
    const inbound = [...(rec.inbound ?? []), ...messages]
    rec.inbound = inbound
    if (!inbound.length) return
    // Per conversation: one whose write keeps failing (a corrupt record)
    // holds back only its own messages, not everyone else's (#77 R2 H1).
    const failed = await this.store(rec, inbound)
    rec.inbound = inbound.filter((m) => failed.has(m.peer))
  }

  /** Holds an envelope for later, keeping at most HELD_MAX. */
  private hold(rec: DeviceRecord, h: Held): void {
    const held = [...(rec.held ?? []), h]
    rec.held = held.slice(Math.max(0, held.length - HELD_MAX))
    if (h.reason === 'unknown') rec.heldUnknownTotal = (rec.heldUnknownTotal ?? 0) + 1
  }

  /**
   * Adds messages to their conversations, once each, and returns the
   * conversations whose write failed. A message is known by
   * its direction as well as its id: ids come from the sender, so a
   * contact who reused the id of a message I sent could otherwise replace
   * my message in my other devices' history (#77 R1 M1).
   */
  private async store(rec: DeviceRecord, messages: Message[]): Promise<Set<string>> {
    const key = (m: Message) => `${m.outgoing ? 'out' : 'in'}:${m.id}`
    // Stored messages make the backup dirty: the earliest unsaved change,
    // on the record being saved, so the upload schedule is a vault-stored
    // fact that survives page changes and closed tabs, and covers sends
    // as well as receives (#81 L1). The counter lets an upload clear the
    // flag only when nothing was stored since its payload was built
    // (#81 N2).
    if (messages.length) {
      rec.backupPendingAt ??= this.now()
      rec.backupDirtySeq = (rec.backupDirtySeq ?? 0) + 1
      // The conversations this device has stored, so a backup can enumerate
      // the history (2c) — a send-only conversation counts too.
      for (const m of messages) {
        if (!rec.conversations?.includes(m.peer)) rec.conversations = [...(rec.conversations ?? []), m.peer]
      }
    }
    const byPeer = new Map<string, Message[]>()
    for (const m of messages) byPeer.set(m.peer, [...(byPeer.get(m.peer) ?? []), m])
    const failed = new Set<string>()
    for (const [peer, add] of byPeer) {
      try {
        const conv = await this.deps.vault.loadConversation(this.did, peer)
        const seen = new Set(conv.map(key))
        for (const m of add) {
          if (seen.has(key(m))) continue
          conv.push(m)
          seen.add(key(m))
        }
        await this.deps.vault.saveConversation(this.did, peer, conv)
      } catch {
        failed.add(peer)
      }
    }
    return failed
  }

  // --- backup (2c, design §6a) ----------------------------------------------

  private backupHost(): BackupHost {
    return {
      did: this.did,
      api: this.deps.api,
      vault: this.deps.vault,
      bridge: this.deps.bridge,
      now: () => this.now(),
      lock: <T>(fn: () => Promise<T>) => this.lock(fn),
    }
  }

  /** The backup payload built from this device's vault. */
  async buildBackupPayload(): Promise<BackupPayload> {
    return buildPayload(this.backupHost())
  }

  /** Sets the backup up if this device hasn't yet; returns the recovery key
   *  to show once, or null when a backup already exists. */
  async ensureBackup(): Promise<Uint8Array | null> {
    return ensureBackup(this.backupHost())
  }

  /** Uploads the backup (on 412: fetch the newer blob, merge, retry once).
   *  Returns the stored version. Throws BackupKeyMismatchError when the
   *  server blob is sealed under another key (#81 L2). */
  async uploadBackup(): Promise<number> {
    return uploadBackup(this.backupHost())
  }

  /** The pending backup upload, if any: when the stored messages last
   *  changed without an upload following, and when the last upload was.
   *  Null when no backup is set up or nothing changed since the last
   *  upload — the vault-stored dirty flag behind the upload schedule
   *  (#81 L1). */
  async backupPending(): Promise<{ pendingAt: number; lastUploadAt: number; key: string } | null> {
    const rec = await this.deps.vault.load(this.did)
    if (!rec?.backup || rec.backupPendingAt == null) return null
    return { pendingAt: rec.backupPendingAt, lastUploadAt: rec.backup.lastUploadAt ?? 0, key: rec.backup.key }
  }

  /** Joins this device to the account's server backup with the current
   *  recovery key: adopts its backup key (no re-key), merges the local
   *  payload in, and uploads (#81 L2). */
  async joinBackup(recoveryKey: Uint8Array): Promise<void> {
    return joinBackup(this.backupHost(), recoveryKey)
  }

  /** Replaces a server backup this device can't open (delete, then a fresh
   *  setup); returns the new recovery key. Refuses when this device's key
   *  opens the server backup (#80 J2). */
  async replaceBackup(): Promise<Uint8Array | null> {
    return replaceBackup(this.backupHost())
  }

  /** The account's backup blob from the PDS, for a file download; null when
   *  none is stored. */
  async downloadBackup(): Promise<Uint8Array | null> {
    return downloadBackup(this.backupHost())
  }

  /** Whether this device has a backup (set up or joined): a self-removal
   *  without one loses this browser's history for good (#82 K1). */
  async hasBackup(): Promise<boolean> {
    return !!(await this.deps.vault.load(this.did))?.backup
  }

  /** Removes one of the account's devices. Removing this browser first
   *  flushes a pending backup upload — messages stored since the last
   *  upload exist only in this vault, and the removal deletes it — and
   *  stops, throwing, when the upload fails, so nothing is lost silently
   *  (#82 K1). */
  async removeDevice(targetDeviceId: number): Promise<void> {
    const rec = await this.deps.vault.load(this.did)
    if (rec && targetDeviceId === rec.auth.deviceId && (await this.backupPending())) await this.uploadBackup()
    await super.removeDevice(targetDeviceId)
  }

  /** Rotates the recovery key; returns the new recovery key to show once. */
  async rotateBackupKey(oldRecoveryKey: Uint8Array): Promise<Uint8Array> {
    return rotateRecoveryKey(this.backupHost(), oldRecoveryKey)
  }

  /** Deletes the account's backup and this device's backup state. */
  async deleteBackup(): Promise<void> {
    return deleteBackup(this.backupHost())
  }

  /** Restores this browser from the account's backup with the recovery key:
   *  opens the blob, registers this browser as a new device of the backed-up
   *  identity, and imports the history and contact verification state.
   *  The blob comes from the PDS, or from `source` (a downloaded backup
   *  file) — restoring works from either source (design §6a, #81 L5). */
  async restoreBackup(recoveryKey: Uint8Array, source?: Uint8Array): Promise<void> {
    let blob: Uint8Array
    let version: number
    let chunkHashes: string[] | undefined
    if (source) {
      blob = source
      version = 0 // a file carries no server version; it is adopted as-is
    } else {
      const remote = await this.deps.api.getBackup()
      if (!remote.blob) throw new DMError('the account has no backup to restore')
      blob = fromB64(remote.blob)
      version = remote.version
      chunkHashes = remote.chunkHashes // the have-set for the next delta upload (#204)
    }
    const { payload, backupKey, wrap } = await openBackupBlob(blob, recoveryKey)
    await this.register({ restoreIdentity: payload.identity })
    await importBackup(this.backupHost(), payload, backupKey, wrap, version, chunkHashes)
  }

  /** Imports the account's backup history into THIS already-registered
   *  device with the recovery key (vibe-topics #214): a browser linked from
   *  a living device (#205) has the account identity but no history — the
   *  link payload deliberately carries no backup key — so it restores the
   *  history from the backup here (design "Switching browsers"). No
   *  register call: the device exists. Opens the blob (the PDS's, or
   *  `source`, a downloaded file), refuses one sealed for another account
   *  identity (e.g. after a reset elsewhere), merges anything already
   *  stored locally in (so messages sent after linking aren't lost), and
   *  imports; the backup key/wrap/version are adopted so later uploads
   *  delta-merge (#204). */
  async restoreHistory(recoveryKey: Uint8Array, source?: Uint8Array): Promise<void> {
    const rec = await this.deps.vault.load(this.did)
    if (!rec?.identity) throw new DMError('this browser has no DM device for the account')
    let blob: Uint8Array
    let version: number
    let chunkHashes: string[] | undefined
    if (source) {
      blob = source
      version = 0 // a file carries no server version; it is adopted as-is
    } else {
      const remote = await this.deps.api.getBackup()
      if (!remote.blob) throw new DMError('the account has no backup to restore')
      blob = fromB64(remote.blob)
      version = remote.version
      chunkHashes = remote.chunkHashes // the have-set for the next delta upload (#204)
    }
    // The network and KDF work stays outside the account lock; build, merge
    // and import run inside ONE lock acquisition (the lock is not
    // reentrant, so importBackupInner, not the locking importBackup): a
    // fetch or send queued on the lock must not land between the build and
    // the import, or its message would be overwritten (#214 review R1 M1).
    const { payload, backupKey, wrap } = await openBackupBlob(blob, recoveryKey) // throws on a wrong key
    if (payload.identity !== rec.identity) {
      throw new DMError('this backup belongs to a different message identity — it can’t be restored on this device')
    }
    await this.lock(async () => {
      const local = await buildPayload(this.backupHost())
      const current = await this.deps.vault.load(this.did)
      // A file restore on a device that already joined the current server
      // backup keeps that config: the file can be older, and re-adopting its
      // key would break uploads (#214 review R1 m1).
      const keepExistingBackup = !!source && !!current?.backup
      const accepted = await importBackupInner(this.backupHost(), mergeBackups(local, payload), backupKey, wrap, version, chunkHashes, { keepExistingBackup })
      // Contacts whose key the backup just verified (the accepted list):
      // run the release half of acceptIdentity for them under this same lock,
      // so their held envelopes are opened into the conversation, not dropped
      // — they were acked at fetch time and can't be fetched again
      // (#214 review R3 M1).
      if (accepted.length) {
        // withDevice saves rec after fn (commit included), so the dirty
        // flags, conversations and inbound that commit writes are persisted
        // too — saving before commit would lose them (#214 review R4 m1).
        await this.withDevice(async (dev, rec) => {
          const dids = [...accepted, this.did]
          const received: Message[] = []
          for (const did of accepted) {
            const key = rec.peers?.[did]?.identityKey
            if (key) received.push(...this.acceptIdentityOnDevice(dev, rec, did, key, dids))
          }
          await this.commit(rec, received)
        })
      }
    })
  }
}
