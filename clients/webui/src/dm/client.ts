// One account's DM device in this browser (vibe-topics #155): setting it
// up with the PDS, keeping its one-time prekeys topped up, and its sender
// certificate. Messages come in part 2b; backup and restore in 2c.
//
// Every operation runs under one lock per account (lock.ts), loads the
// device from the vault, changes it and saves it back, so tabs never
// overwrite each other's state.
import { fromB64, toB64 } from './b64'
import type { Bridge } from './bridge'
import type { DeviceAuth, DeviceList, DmApi, SignedKey } from './dmApi'
import { claimOf, generateLinkSecret, linkIdOfClaim, linkUri, LINK_TTL_MS, parseLinkCode, unwrapLinkPayload, wrapLinkPayload, type LinkPayload } from './linking'
import { withLock } from './lock'
import type { DeviceRecord, Vault } from './vault'

export type Device = InstanceType<Bridge['Device']>

/** One-time prekeys of each kind: refill below LOW, up to TARGET. */
export const PREKEYS_LOW = 50
export const PREKEYS_TARGET = 200 // topics-api DMMaxPrekeysStored
export const PREKEYS_PER_UPLOAD = 100 // topics-api DMMaxPrekeysPerUpload
/** A cached sender certificate is renewed this long before it expires. */
export const CERT_RENEW_MS = 60 * 60 * 1000

export type Status =
  | { state: 'ready'; deviceId: number }
  /** The account has no DM identity yet, or one this browser created in an
   * unfinished registration: register() sets the device up. */
  | { state: 'new' }
  /** The account has an identity, but this browser has no device: restore
   * it from a backup (2c), or reset the identity. */
  | { state: 'needs-restore' }

export type Deps = {
  bridge: Bridge
  api: DmApi
  vault: Vault
  /** The trust root's public key. */
  trustRoot: Uint8Array
  now?: () => number
  /** A new account identity key pair (tests pass a fixture). */
  newIdentity?: () => Uint8Array
  /** navigator.storage.persist(); false where it isn't granted. */
  persist?: () => Promise<boolean>
}

export class DMError extends Error {}

/**
 * The key-id floor (#69 R1 K1): a server key id more than one rotation
 * behind the highest seen is refused, so a leaked past server key can't
 * mint certificates that pass. Returns the new highest.
 */
export function checkServerKeyId(highest: number, id: number): number {
  if (id < highest - 1) {
    throw new DMError(`server key ${id} is more than one rotation behind ${highest}`)
  }
  return Math.max(highest, id)
}

export class DmClient {
  protected readonly now: () => number
  constructor(
    readonly did: string,
    protected readonly deps: Deps,
  ) {
    this.now = deps.now ?? Date.now
  }

  protected lock<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(`topics-dm:${this.did}`, fn)
  }

  /**
   * Runs fn on the stored device and saves what it changed, also when fn
   * fails: an encrypt has advanced the ratchet even if the send after it
   * failed, and restoring the old state would reuse its message keys.
   */
  protected async withDevice<T>(fn: (dev: Device, rec: DeviceRecord) => Promise<T>): Promise<T> {
    const rec = await this.deps.vault.load(this.did)
    if (!rec) throw new DMError('this browser has no DM device for the account')
    const dev = this.deps.bridge.Device.restore(rec.snapshot)
    try {
      return await fn(dev, rec)
    } finally {
      try {
        rec.snapshot = dev.snapshot()
        await this.deps.vault.save(rec)
      } finally {
        dev.free()
      }
    }
  }

  async status(): Promise<Status> {
    const rec = await this.deps.vault.load(this.did)
    if (rec) return { state: 'ready', deviceId: rec.auth.deviceId }
    const list = await this.deps.api.listDevices()
    if (!list.identityKey) return { state: 'new' }
    // An unfinished registration of this browser: register resumes it.
    const pending = await this.deps.vault.loadPending(this.did)
    if (pending && this.publicKeyOf(fromB64(pending.identity)) === list.identityKey) return { state: 'new' }
    return { state: 'needs-restore' }
  }

  /**
   * Sets this browser up as a device of the account: the account's first
   * device creates its identity key. With resetIdentity, a new identity
   * replaces the account's, and every other device is removed; without
   * device auth the PDS refuses that while another device is active (409
   * IdentityResetLocked). Then the one-time prekeys are uploaded.
   *
   * The identity is saved as pending before putDevice. If the answer is
   * lost (or the save after it fails, or the tab closes), the account holds
   * an identity this browser still has: the next register sees it on the
   * account and adds a fresh device under it, an ordinary registration. The
   * orphaned device ages out on the PDS (#76 R1 V1).
   *
   * With restoreIdentity (a backup's identity key pair, 2c), the browser
   * registers as a new device of the account's existing identity.
   */
  async register({ resetIdentity = false, restoreIdentity }: { resetIdentity?: boolean; restoreIdentity?: string } = {}): Promise<{ deviceId: number; persisted: boolean }> {
    const deviceId = await this.lock(async () => {
      if (await this.deps.vault.load(this.did)) throw new DMError('this browser is already a DM device of the account')
      const b = this.deps.bridge
      const account = (await this.deps.api.listDevices()).identityKey
      const pending = await this.deps.vault.loadPending(this.did)
      let identity: Uint8Array
      // Whether this attempt creates the account's identity (#76 R2 W1).
      let created: boolean
      if (resetIdentity) {
        identity = this.deps.newIdentity ? this.deps.newIdentity() : b.generateIdentity()
        created = true
      } else if (restoreIdentity) {
        identity = fromB64(restoreIdentity)
        created = false
      } else if (account) {
        // Only an identity this browser created in an unfinished
        // registration: its own pending one.
        const mine = pending && this.publicKeyOf(fromB64(pending.identity))
        if (!pending || mine !== account) {
          throw new DMError('the account has a DM identity: restore it from a backup, or reset it')
        }
        identity = fromB64(pending.identity)
        created = pending.created
      } else {
        identity = pending ? fromB64(pending.identity) : this.deps.newIdentity ? this.deps.newIdentity() : b.generateIdentity()
        created = true
      }
      await this.deps.vault.savePending({ did: this.did, identity: toB64(identity), created })

      // Always fresh device keys: an orphaned device may already hold the
      // last attempt's signed prekey (409 DuplicatePreKey).
      const dev = new b.Device(this.did, identity, b.generateRegistrationId())
      try {
        const now = this.now()
        const signed: SignedKey = JSON.parse(dev.newSignedPreKey(1, now))
        const kyber: SignedKey = JSON.parse(dev.newKyberPreKey(1, true, now))
        const proofTime = Math.floor(now / 1000)
        const proof = b.proofMessage(
          this.did,
          dev.registrationId,
          signed.keyId,
          fromB64(signed.publicKey),
          kyber.keyId,
          fromB64(kyber.publicKey),
          proofTime,
          false,
          resetIdentity,
        )
        const res = await this.deps.api.putDevice({
          registrationId: dev.registrationId,
          identityKey: toB64(dev.identityKey()),
          signedPreKey: signed,
          kyberLastResort: kyber,
          proofTime,
          identityProof: toB64(dev.sign(proof)),
          ...(resetIdentity ? { resetIdentity: true } : {}),
        })
        if (!res.deviceSecret) throw new DMError('putDevice returned no device secret')
        dev.setDeviceId(res.deviceId)
        await this.deps.vault.save({
          did: this.did,
          snapshot: dev.snapshot(),
          identity: toB64(identity),
          auth: { deviceId: res.deviceId, deviceSecret: res.deviceSecret },
          nextPreKeyId: 1,
          nextKyberPreKeyId: 2, // 1 is the last-resort key
          highestServerKeyId: 0,
          // Write-ahead (#80 J3): the reset-time backup delete below may
          // never run (closed tab), so the pending flag is saved with the
          // record and cleared only once the delete succeeds.
          ...(resetIdentity ? { backupDeletePending: true } : {}),
        })
        await this.deps.vault.removePending(this.did)
        if (created) await this.removeOrphans({ deviceId: res.deviceId, deviceSecret: res.deviceSecret })
        if (resetIdentity) {
          // The old backup holds the previous identity: after a reset it can
          // neither be restored (409 IdentityMismatch) nor merged, so remove
          // it and let this device set up a fresh one (#80 F4). The record
          // was saved with backupDeletePending set (write-ahead, #80 J3), so
          // a failed or never-run delete is retried from ensureBackup (#80
          // H4); the flag is cleared only once the delete succeeded.
          try {
            await this.deps.api.deleteBackup({ deviceId: res.deviceId, deviceSecret: res.deviceSecret })
            const r = await this.deps.vault.load(this.did)
            if (r?.backupDeletePending) {
              delete r.backupDeletePending
              await this.deps.vault.save(r)
            }
          } catch {
            // still pending; ensureBackup retries
          }
        }
        return res.deviceId
      } finally {
        dev.free()
      }
    })
    // Safari deletes unpersisted storage after a week unused (design §6):
    // the UI warns, and recommends backup, when this is false.
    const persisted = this.deps.persist ? await this.deps.persist().catch(() => false) : false
    await this.topUp()
    return { deviceId, persisted }
  }

  /**
   * After a registration that created the account's identity, removes any
   * other device under it: only this browser holds that identity, so they
   * are orphans of an earlier attempt whose answer was lost. Otherwise each
   * would hold one of the account's device slots, and receive envelopes no
   * one can read, until the PDS retires it after 30 days unseen
   * (#76 R2 W1). Best effort: the registration itself has succeeded.
   */
  private async removeOrphans(auth: DeviceAuth): Promise<void> {
    try {
      const list = await this.deps.api.listDevices()
      for (const d of list.devices) {
        if (d.deviceId !== auth.deviceId) await this.deps.api.deleteDevice(auth, d.deviceId)
      }
    } catch {
      // The PDS retires them anyway.
    }
  }

  /** The public identity key (base64) of a serialized identity key pair. */
  private publicKeyOf(identity: Uint8Array): string {
    const dev = new this.deps.bridge.Device(this.did, identity, 1)
    try {
      return toB64(dev.identityKey())
    } finally {
      dev.free()
    }
  }

  /**
   * Refills the one-time prekeys of each kind that's below PREKEYS_LOW, up
   * to PREKEYS_TARGET, at most PREKEYS_PER_UPLOAD a call. The new private
   * keys are saved before the upload, so an upload that succeeds but whose
   * answer is lost never leaves the PDS offering keys this device lacks.
   */
  async topUp(): Promise<{ preKeys: number; kyberPreKeys: number }> {
    return this.lock(() =>
      this.withDevice(async (dev, rec) => {
        const count = await this.deps.api.getPrekeyCount(rec.auth)
        const want = (have: number) =>
          have >= PREKEYS_LOW ? 0 : Math.min(PREKEYS_PER_UPLOAD, PREKEYS_TARGET - have)
        const nPre = want(count.preKeys)
        const nKyber = want(count.kyberPreKeys)
        if (nPre === 0 && nKyber === 0) return { preKeys: 0, kyberPreKeys: 0 }
        const now = this.now()
        const preKeys = nPre ? JSON.parse(dev.newPreKeys(rec.nextPreKeyId, nPre)) : []
        rec.nextPreKeyId += nPre
        const kyberPreKeys: SignedKey[] = []
        for (let i = 0; i < nKyber; i++) {
          kyberPreKeys.push(JSON.parse(dev.newKyberPreKey(rec.nextKyberPreKeyId + i, false, now)))
        }
        rec.nextKyberPreKeyId += nKyber
        rec.snapshot = dev.snapshot()
        await this.deps.vault.save(rec)
        await this.deps.api.uploadPrekeys(rec.auth, preKeys, kyberPreKeys)
        return { preKeys: nPre, kyberPreKeys: nKyber }
      }),
    )
  }

  /**
   * This device's sender certificate, cached until CERT_RENEW_MS before it
   * expires (its verified expiry). A new one must chain to the trust root and name this account,
   * device and identity key, and its server key id must pass the floor.
   */
  async senderCertificate(): Promise<Uint8Array> {
    return this.lock(() => this.withDevice((dev, rec) => this.certFor(dev, rec)))
  }

  /** senderCertificate inside an operation that already holds the lock. */
  protected async certFor(dev: Device, rec: DeviceRecord): Promise<Uint8Array> {
    const now = this.now()
    if (rec.cert && (rec.certExpiresMs ?? 0) - now > CERT_RENEW_MS) return fromB64(rec.cert.certificate)
    const got = await this.deps.api.getSenderCertificate(rec.auth)
    const cert = fromB64(got.certificate)
    const info = JSON.parse(this.deps.bridge.verifySenderCertificate(cert, this.deps.trustRoot, now))
    if (
      info.senderUuid !== this.deps.bridge.senderUuid(this.did) ||
      info.deviceId !== rec.auth.deviceId ||
      info.identityKey !== toB64(dev.identityKey())
    ) {
      throw new DMError("the sender certificate isn't this device's")
    }
    rec.highestServerKeyId = checkServerKeyId(rec.highestServerKeyId, info.serverKeyId)
    rec.cert = got
    // The cache ends at the earlier of the certificate's own verified
    // expiry and the server's expiresAt, never later than the
    // certificate (#76 R1 V2).
    const stated = Date.parse(got.expiresAt)
    rec.certExpiresMs = Number.isFinite(stated) ? Math.min(stated, info.expiresMs) : info.expiresMs
    return cert
  }

  /** The account's identity key and devices (a session call, design §6:
   *  every listInbox's deviceListVersion makes the client fetch this, so an
   *  unrecognized device can be spotted and removed). */
  async listDevices(): Promise<DeviceList> {
    return this.deps.api.listDevices()
  }

  /** Removes one of the account's other devices (or this one). */
  async removeDevice(targetDeviceId: number): Promise<void> {
    await this.lock(async () => {
      const rec = await this.deps.vault.load(this.did)
      if (!rec) throw new DMError('this browser has no DM device for the account')
      await this.deps.api.deleteDevice(rec.auth, targetDeviceId)
      if (targetDeviceId === rec.auth.deviceId) {
        await this.deps.vault.remove(this.did)
        return
      }
      // The PDS bumps the device-list version on every delete (#82 K2): when
      // this delete is the only change since the last fetch, learn the new
      // version here, so the next listInbox doesn't raise the "wasn't you"
      // alarm for our own removal. A higher version means another change
      // happened in between — leave it, and the notice fires.
      const list = await this.deps.api.listDevices().catch(() => null)
      if (list && rec.deviceListVersion !== undefined && list.deviceListVersion === rec.deviceListVersion + 1) {
        rec.deviceListVersion = list.deviceListVersion
        await this.deps.vault.save(rec)
      }
    })
  }

  /** The device auth for per-device calls (2b: inbox, ack, send). */
  async auth(): Promise<DeviceAuth> {
    const rec = await this.deps.vault.load(this.did)
    if (!rec) throw new DMError('this browser has no DM device for the account')
    return rec.auth
  }

  /**
   * Creates a one-time device link (vibe-topics #205): wraps this browser's
   * account identity — never the backup key (api#135 R2 L3) — under a fresh
   * QR secret, and stores the ciphertext with putLink. Key separation
   * (api#135 R1 L1): the QR carries only the secret; the PDS keeps just
   * linkId = SHA-256(claim) and the ciphertext, and the payload key is a
   * derivation the server never receives. Returns the code to show as a QR
   * (and for manual entry), the link id to cancel with, and when the code
   * expires (DMLinkTTLSeconds).
   */
  async createLink(): Promise<{ code: string; linkId: string; expiresAt: number }> {
    return this.lock(async () => {
      const rec = await this.deps.vault.load(this.did)
      if (!rec) throw new DMError('this browser has no DM device for the account')
      if (!rec.identity) throw new DMError('this browser has no DM identity to share')
      const payload: LinkPayload = { v: 1, identity: rec.identity }
      const secret = generateLinkSecret()
      const linkId = await linkIdOfClaim(await claimOf(secret))
      const stored = await wrapLinkPayload(secret, this.did, payload)
      await this.deps.api.putLink({ auth: rec.auth, linkId: toB64(linkId), payload: toB64(stored) })
      return { code: linkUri(secret), linkId: toB64(linkId), expiresAt: this.now() + LINK_TTL_MS }
    })
  }

  /** Cancels a pending link this device created (#205); idempotent. An
   *  empty linkId cancels every pending link of the account (a living
   *  device that lost its ids after a reload). */
  async cancelLink(linkId: string): Promise<void> {
    await this.lock(async () => {
      const rec = await this.deps.vault.load(this.did)
      if (!rec) throw new DMError('this browser has no DM device for the account')
      await this.deps.api.deleteLink({ auth: rec.auth, linkId })
    })
  }

  /**
   * Links this browser as a new device of the account from a living device's
   * link code (#205): claims the one-time link — the session alone, this
   * browser has no device yet, and only the derived claim token is sent —
   * unwraps the identity key pair, and registers with it, so putDevice's
   * identity proof still guarantees only an identity-key holder can add a
   * device. The payload deliberately carries no backup key (api#135 R2
   * L3): history restores from the backup with the recovery key afterwards.
   */
  async claimLink(code: string): Promise<void> {
    const { secret } = parseLinkCode(code)
    const claim = await claimOf(secret)
    const linkId = await linkIdOfClaim(claim)
    const res = await this.deps.api.getLink({ linkId: toB64(linkId), claimToken: toB64(claim) })
    const payload = await unwrapLinkPayload(secret, this.did, fromB64(res.payload))
    await this.register({ restoreIdentity: payload.identity })
  }
}

/** The DID behind a sealed sender's UUID, among the given DIDs (contacts). */
export function didForSender(bridge: Bridge, senderUuid: string, dids: Iterable<string>): string | null {
  for (const did of dids) if (bridge.senderUuid(did) === senderUuid) return did
  return null
}
