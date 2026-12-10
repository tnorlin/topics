// The end-to-end encrypted messages (vibe-topics #155, part 2b-2): the
// conversation list at /messages, and one conversation at /messages/:did.
// Messages go to connections only (topics-api: contacts), and the keys
// live in this browser (src/dm). Restoring from a backup is part 2c.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, APIError } from '../api'
import { AuthorAvatar } from '../components/common'
import { formatRecoveryKey, parseRecoveryKey } from '../dm/backup'
import { useDm, useDmActive, type DmCore } from '../dm/DmContext'
import type { DeviceList } from '../dm/dmApi'
import { LINK_QR_PREFIX } from '../dm/linking'
import { IdentityChangedError } from '../dm/messaging'
import { startQrScan } from '../dm/scan'
import type { Message } from '../dm/vault'
import { getConnectionState, type Person } from '../lib/connections'
import type { Profile } from '../types'
import { Link, useParams } from '../lib/router'

export const messagesPath = (did: string) => `/messages/${encodeURIComponent(did)}`

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** A device-link error in user words (vibe-topics #205): the PDS answers
 *  every getLink failure the same (404 UnknownLink), so the code can't tell
 *  expired from wrong or used — say all three. */
const linkErrText = (e: unknown) =>
  e instanceof APIError && e.code === 'UnknownLink'
    ? 'That code didn’t work: link codes live 5 minutes and work once — ask for a fresh one on the other device.'
    : e instanceof APIError && e.code === 'TooManyLinks'
      ? 'This account already has 3 pending link codes — cancel one first.'
      : e instanceof APIError && e.code === 'RateLimited'
        ? 'Too many attempts — wait a minute and try again.'
        : errText(e)

/** A chosen file's bytes; FileReader where arrayBuffer isn't implemented. */
async function fileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') return new Uint8Array(await file.arrayBuffer())
  return new Uint8Array(
    await new Promise<ArrayBuffer>((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(r.result as ArrayBuffer)
      r.onerror = () => reject(r.error ?? new Error('the file could not be read'))
      r.readAsArrayBuffer(file)
    }),
  )
}

/** A message time for display; '' for one a Date can't show (a stored
 * message from before #78 R1 U1, when any finite sentAt passed). */
export function showTime(ms: number): { iso: string; text: string } | null {
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? null : { iso: d.toISOString(), text: d.toLocaleString() }
}

/** The 60-digit safety number in twelve groups of five, as Signal shows it. */
export function SafetyNumber({ value }: { value: string }) {
  const groups = value.match(/\d{1,5}/g) ?? []
  return (
    <code className="dm-safety-number" aria-label={`safety number ${groups.join(' ')}`}>
      {groups.map((g, i) => (
        <span key={i}>{g}</span>
      ))}
    </code>
  )
}

/** The recovery key, shown once at setup or after a key change: without it
 *  the backup can't be opened, and anyone with it can read the backed-up
 *  messages — as sensitive as a device. */
function RecoveryKeyDialog({ recoveryKey, onDone }: { recoveryKey: Uint8Array; onDone(): void }) {
  return (
    <div className="dm-confirm" role="alertdialog" aria-label="your recovery key">
      <p>
        Save this recovery key now — it is shown only once. Without it the backup can't be opened, and anyone with it
        can read your backed-up messages, so treat it as sensitive as a device.
      </p>
      <code className="dm-recovery-key" aria-label="recovery key">
        {formatRecoveryKey(recoveryKey)}
      </code>
      <button type="button" onClick={onDone}>
        I saved it
      </button>
    </div>
  )
}

/** Setup, or the reason messages can't be used here yet; null when ready. */
function DeviceGate() {
  const { status, refresh, messenger } = useDm()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmReset, setConfirmReset] = useState(false)
  const [keyInput, setKeyInput] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [shownKey, setShownKey] = useState<Uint8Array | null>(null)
  // Linking this browser from a living device (#205).
  const [linkInput, setLinkInput] = useState('')
  const [scanning, setScanning] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)

  const register = async (resetIdentity: boolean) => {
    setBusy(true)
    setError('')
    try {
      const m = await messenger()
      await m.register({ resetIdentity })
      // Every fresh device sets the backup up at once and shows the
      // recovery key once (2c-2b) — after a reset too, when the old backup
      // was deleted (#81 L6); a failure here just leaves the backup section
      // on the messages page to do it.
      try {
        const key = await m.ensureBackup()
        if (key) setShownKey(key)
      } catch {
        // retried from the backup section
      }
      await refresh()
    } catch (e) {
      setError(
        e instanceof APIError && e.code === 'IdentityResetLocked'
          ? 'Another device of your account was active in the last 7 days, so a reset from here is refused. Reset from that device instead, or wait until it has been unused for 7 days.'
          : errText(e),
      )
    } finally {
      setBusy(false)
    }
  }

  const restore = async () => {
    setBusy(true)
    setError('')
    try {
      // Restoring works from the server backup or from a downloaded backup
      // file (design §6a, #81 L5).
      const source = file ? await fileBytes(file) : undefined
      await (await messenger()).restoreBackup(parseRecoveryKey(keyInput.trim()), source)
      await refresh()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  // Claims a one-time link code from a living device (#205): the session
  // alone is enough — this browser has no device yet.
  const claim = useCallback(
    async (code: string) => {
      setBusy(true)
      setError('')
      try {
        await (await messenger()).claimLink(code)
        await refresh()
      } catch (e) {
        setError(linkErrText(e))
      } finally {
        setBusy(false)
      }
    },
    [messenger, refresh],
  )

  // The camera scan runs while the preview is up; a decoded link code stops
  // it and claims. Any other QR code is ignored.
  useEffect(() => {
    if (!scanning) return
    const video = videoRef.current
    if (!video) return
    let live = true
    let stop: (() => void) | null = null
    void startQrScan(video, (code) => {
      if (!live || !code.startsWith(LINK_QR_PREFIX)) return
      stop?.()
      setScanning(false)
      void claim(code)
    }).then(
      (s) => {
        stop = s
        if (!live) s()
      },
      (e) => {
        if (live) {
          setError(`the camera couldn’t start: ${errText(e)}`)
          setScanning(false)
        }
      },
    )
    return () => {
      live = false
      stop?.()
    }
  }, [scanning, claim])

  if (shownKey) return <RecoveryKeyDialog recoveryKey={shownKey} onDone={() => setShownKey(null)} />
  if (status.state === 'ready') return null
  if (status.state === 'loading') return <div className="empty">loading…</div>
  if (status.state === 'error') {
    return (
      <div className="dm-gate">
        <p className="hint-error">Messages can't start here: {status.message}</p>
        <button type="button" onClick={() => void refresh()}>
          try again
        </button>
      </div>
    )
  }
  return (
    <div className="dm-gate">
      {status.state === 'new' ? (
        <>
          <p>
            Messages are end-to-end encrypted: only you and the person you write to can read them. Their keys are
            made in this browser and stay in it.
          </p>
          <button type="button" disabled={busy} onClick={() => void register(false)}>
            {busy ? 'setting up…' : 'set up messages in this browser'}
          </button>
        </>
      ) : (
        <>
          <p>Your account's message keys are on another device, not in this browser.</p>
          <label>
            recovery key
            <input
              aria-label="recovery key"
              value={keyInput}
              placeholder="64 hex characters"
              disabled={busy}
              onChange={(e) => setKeyInput(e.target.value)}
            />
          </label>
          <button type="button" disabled={busy || !keyInput.trim()} onClick={() => void restore()}>
            {busy ? 'restoring…' : 'restore from backup'}
          </button>
          <label>
            or a downloaded backup file
            <input
              aria-label="backup file"
              type="file"
              accept=".tdbkup"
              disabled={busy}
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </label>
          <details className="dm-link-claim">
            <summary>or link this browser from a device that already has your messages</summary>
            <p>
              On that device, open the devices section and choose “link a new device”, then scan its QR code here or
              paste the code below. The code works once and expires after 5 minutes. Your message history isn’t in
              the link — after linking, restore it from the backup section below with your recovery key.
            </p>
            <label>
              link code
              <input
                aria-label="link code"
                value={linkInput}
                placeholder={`${LINK_QR_PREFIX}…`}
                disabled={busy}
                onChange={(e) => setLinkInput(e.target.value)}
              />
            </label>{' '}
            <button type="button" disabled={busy || !linkInput.trim()} onClick={() => void claim(linkInput.trim())}>
              {busy ? 'linking…' : 'link this browser'}
            </button>{' '}
            <button type="button" className="secondary" disabled={busy || scanning} onClick={() => setScanning(true)}>
              scan the QR code
            </button>
            {scanning && <video ref={videoRef} className="dm-scan" playsInline muted aria-label="camera preview" />}
          </details>
          {!confirmReset ? (
            <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmReset(true)}>
              start over with new keys…
            </button>
          ) : (
            <div className="dm-confirm" role="alertdialog" aria-label="start over with new keys">
              <p>
                New keys sign out your other devices from messages, and the messages kept there stay there. Your
                connections are told your safety number changed.
              </p>
              <button type="button" className="danger" disabled={busy} onClick={() => void register(true)}>
                {busy ? 'starting over…' : 'start over'}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmReset(false)}>
                cancel
              </button>
            </div>
          )}
        </>
      )}
      {error && (
        <p className="hint-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

/** What the loop noticed, until dismissed. */
function Notices() {
  const { persisted, notices, dismiss } = useDm()
  return (
    <>
      {persisted === false && (
        <p className="dm-notice">
          This browser may clear the message keys when it frees up space, and the messages with them. Bookmark the
          site or install it as an app to keep them, or back them up below.
        </p>
      )}
      {notices.ownDevicesChanged > 0 && (
        <p className="dm-notice">
          A device was added to or removed from your account's messages — check the devices list below. If that
          wasn't you, start over with new keys from a device you trust.{' '}
          <button type="button" className="secondary" onClick={() => dismiss('ownDevicesChanged')}>
            ok
          </button>
        </p>
      )}
      {notices.dropped > 0 && (
        <p className="dm-notice">
          {notices.dropped === 1 ? 'A message' : `${notices.dropped} messages`} couldn't be delivered here: the
          inbox was full.{' '}
          <button type="button" className="secondary" onClick={() => dismiss('dropped')}>
            ok
          </button>
        </p>
      )}
      {notices.backupError && (
        <p className="dm-notice" role="alert">
          {notices.backupError}{' '}
          <button type="button" className="secondary" onClick={() => dismiss('backupError')}>
            ok
          </button>
        </p>
      )}
    </>
  )
}

/** The account's encrypted backup (2c-2b, design §6a): set up — the
 *  recovery key is shown once — restore the history into this device with
 *  a recovery key (a browser linked via QR has the identity but no history,
 *  vibe-topics #214), join with a recovery key (when this device's key no
 *  longer opens the server backup, #81 L2), download as a file, change the
 *  recovery key, delete, and replace (only when the current one can't be
 *  opened; destructive, no merge, #80 K1). */
function BackupSection() {
  const { messenger } = useDm()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [shownKey, setShownKey] = useState<Uint8Array | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmReplace, setConfirmReplace] = useState(false)
  const [confirmRotate, setConfirmRotate] = useState(false)
  const [keyInput, setKeyInput] = useState('')
  const [joinInput, setJoinInput] = useState('')
  const [restoreInput, setRestoreInput] = useState('')
  const [restoreFile, setRestoreFile] = useState<File | null>(null)
  // The file input is uncontrolled; clearing the state alone leaves the old
  // filename showing, so the next restore would silently use the server
  // backup while the UI still names a file (#214 review R1 m2).
  const restoreFileRef = useRef<HTMLInputElement>(null)

  const run = async (fn: (m: DmCore) => Promise<Uint8Array | null | void>) => {
    setBusy(true)
    setError('')
    setNote('')
    try {
      const key = await fn(await messenger())
      if (key instanceof Uint8Array) setShownKey(key)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const setup = () =>
    run(async (m) => {
      const key = await m.ensureBackup()
      if (!key) setNote('a backup is already set up')
      return key
    })
  const download = () =>
    run(async (m) => {
      const blob = await m.downloadBackup()
      if (!blob) {
        setNote('no backup on the server yet — set one up first')
        return
      }
      const url = URL.createObjectURL(new Blob([blob as BlobPart]))
      const a = document.createElement('a')
      a.href = url
      a.download = 'topics-dm-backup.tdbkup'
      a.click()
      // Revoked a tick later: revoking in the same tick as click() has
      // cancelled downloads in some browsers (#81 L7).
      setTimeout(() => URL.revokeObjectURL(url))
    })
  const rotate = () =>
    run(async (m) => {
      const key = await m.rotateBackupKey(parseRecoveryKey(keyInput.trim()))
      setKeyInput('')
      setConfirmRotate(false)
      return key
    })
  const join = () =>
    run(async (m) => {
      await m.joinBackup(parseRecoveryKey(joinInput.trim()))
      setJoinInput('')
      setNote('joined the account’s backup with the recovery key')
    })
  const restoreHistory = () =>
    run(async (m) => {
      // The blob comes from the server, or from a downloaded file when one is picked.
      const source = restoreFile ? await fileBytes(restoreFile) : undefined
      await m.restoreHistory(parseRecoveryKey(restoreInput.trim()), source)
      setRestoreInput('')
      setRestoreFile(null)
      if (restoreFileRef.current) restoreFileRef.current.value = ''
      setNote('history restored from the backup — anything this browser already had is kept')
    })
  const del = () =>
    run(async (m) => {
      await m.deleteBackup()
      setConfirmDelete(false)
      setNote('the backup was deleted')
    })
  const replace = () =>
    run(async (m) => {
      const key = await m.replaceBackup()
      setConfirmReplace(false)
      if (!key) setNote('another device set up a backup first')
      return key
    })

  return (
    <details className="dm-backup">
      <summary>backup</summary>
      <p>
        A backup keeps an encrypted copy of your messages on the server. It opens only with the recovery key, which
        is shown once and then only you hold. Downloading it as a file gives the same encrypted format — restoring
        works from the server or from the file.
      </p>
      {shownKey && <RecoveryKeyDialog recoveryKey={shownKey} onDone={() => setShownKey(null)} />}
      <p>
        <button type="button" disabled={busy} onClick={() => void setup()}>
          set up backup
        </button>{' '}
        <button type="button" disabled={busy} onClick={() => void download()}>
          download backup file
        </button>
      </p>
      <p>
        Linked this browser from another device? The link carries your message identity, not your history —
        restore it from the backup with your recovery key:{' '}
        <label>
          recovery key to restore with
          <input
            value={restoreInput}
            placeholder="64 hex characters"
            disabled={busy}
            onChange={(e) => setRestoreInput(e.target.value)}
          />
        </label>{' '}
        <button type="button" disabled={busy || !restoreInput.trim()} onClick={() => void restoreHistory()}>
          restore history
        </button>{' '}
        <label>
          or a backup file
          <input
            ref={restoreFileRef}
            aria-label="backup file to restore history from"
            type="file"
            accept=".tdbkup"
            disabled={busy}
            onChange={(e) => setRestoreFile(e.target.files?.[0] ?? null)}
          />
        </label>{' '}
        <span className="hint">using: {restoreFile ? restoreFile.name : 'server backup'}</span>
      </p>
      <p>
        If this device can't reach the server backup — its upload says the backup was sealed with a different key,
        because the recovery key was changed on another device — join with the current recovery key:{' '}
        <label>
          recovery key to join with
          <input
            aria-label="recovery key to join with"
            value={joinInput}
            placeholder="64 hex characters"
            disabled={busy}
            onChange={(e) => setJoinInput(e.target.value)}
          />
        </label>{' '}
        <button type="button" disabled={busy || !joinInput.trim()} onClick={() => void join()}>
          join with recovery key
        </button>
      </p>
      <p>
        <label>
          current recovery key
          <input
            aria-label="current recovery key"
            value={keyInput}
            placeholder="64 hex characters"
            disabled={busy}
            onChange={(e) => setKeyInput(e.target.value)}
          />
        </label>{' '}
        {!confirmRotate ? (
          <button type="button" disabled={busy || !keyInput.trim()} onClick={() => setConfirmRotate(true)}>
            change recovery key…
          </button>
        ) : (
          <span className="dm-confirm" role="alertdialog" aria-label="change recovery key">
            The backup is re-sealed under a new key and the old recovery key stops working. Your other devices must
            join with the new key to keep backing up, and the new key is shown only once.{' '}
            <button type="button" disabled={busy} onClick={() => void rotate()}>
              change recovery key
            </button>{' '}
            <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmRotate(false)}>
              cancel
            </button>
          </span>
        )}
      </p>
      <p>
        {!confirmDelete ? (
          <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmDelete(true)}>
            delete backup…
          </button>
        ) : (
          <span className="dm-confirm" role="alertdialog" aria-label="delete backup">
            The backup on the server is deleted; its messages are gone from every device that hasn't stored them,
            and your other devices can't back up until one of them sets up or joins a new backup.{' '}
            <button type="button" className="danger" disabled={busy} onClick={() => void del()}>
              delete backup
            </button>{' '}
            <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmDelete(false)}>
              cancel
            </button>
          </span>
        )}{' '}
        {!confirmReplace ? (
          <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmReplace(true)}>
            replace backup…
          </button>
        ) : (
          <span className="dm-confirm" role="alertdialog" aria-label="replace backup">
            The existing backup — including any other device's history in it — is deleted with no merge, and a new
            recovery key is made. Only for when you can't open the current backup.{' '}
            <button type="button" className="danger" disabled={busy} onClick={() => void replace()}>
              replace backup
            </button>{' '}
            <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmReplace(false)}>
              cancel
            </button>
          </span>
        )}
      </p>
      {note && <p className="dm-notice">{note}</p>}
      {error && (
        <p className="hint-error" role="alert">
          {error}
        </p>
      )}
    </details>
  )
}

/** The account's devices (design §6): every listInbox's deviceListVersion
 *  makes the client fetch listDevices, and a change shows a notice; this
 *  section lists them so a device the user doesn't recognize can be
 *  removed. Removing this browser deletes its keys and history here, and
 *  the gate then shows the restore path again. */
function DevicesSection() {
  const { status, notices, messenger, refresh } = useDm()
  const [open, setOpen] = useState(false)
  const [list, setList] = useState<DeviceList | null>(null)
  // Whether a backup is set up: the self-removal confirm says so (#82 K1).
  const [hasBackup, setHasBackup] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [confirmId, setConfirmId] = useState<number | null>(null)
  const ownId = status.state === 'ready' ? status.deviceId : null

  // Loads can overlap (open, a deviceListVersion notice, a removal's
  // re-list); only the latest answer may be applied, or a stale list
  // would overwrite a fresh one (#82 R1 L1).
  const loadReq = useRef(0)
  const load = useCallback(async () => {
    const req = ++loadReq.current
    setBusy(true)
    setError('')
    try {
      const m = await messenger()
      const [l, hb] = await Promise.all([m.listDevices(), m.hasBackup()])
      if (req === loadReq.current) {
        setList(l)
        setHasBackup(hb)
      }
    } catch (e) {
      if (req === loadReq.current) setError(errText(e))
    } finally {
      if (req === loadReq.current) setBusy(false)
    }
  }, [messenger])

  // Read when opened, and again on every device-list change (design §6: a
  // change makes the client fetch listDevices; the notice is a counter, so
  // a change while it shows still fetches — #82 K3).
  useEffect(() => {
    if (open || notices.ownDevicesChanged > 0) void load()
  }, [open, notices.ownDevicesChanged, load])

  const remove = async (id: number) => {
    setBusy(true)
    setError('')
    setNote('')
    setConfirmId(null)
    try {
      await (await messenger()).removeDevice(id)
      if (id === ownId) await refresh() // the vault is gone: the gate restores
      else {
        setNote(`device ${id} was removed`)
        await load()
      }
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const devices = [...(list?.devices ?? [])].sort((a, b) => a.deviceId - b.deviceId)
  return (
    <details className="dm-devices" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>devices</summary>
      <p>
        Every browser or app holding your account's message keys is a device. If you don't recognize one, remove it —
        and if that wasn't you, start over with new keys from a device you trust.
      </p>
      {devices.length > 0 && (
        <ul className="dm-device-list">
          {devices.map((d) => (
            <li key={d.deviceId}>
              <span className="dm-device">
                device {d.deviceId}
                {d.deviceId === ownId && <span className="dm-badge">this browser</span>} · added {d.createdAt} · last
                seen {d.lastSeenAt}
              </span>
              {confirmId !== d.deviceId ? (
                <button
                  type="button"
                  className="secondary"
                  aria-label={`remove device ${d.deviceId}`}
                  disabled={busy}
                  onClick={() => setConfirmId(d.deviceId)}
                >
                  remove…
                </button>
              ) : (
                <span className="dm-confirm" role="alertdialog" aria-label={`confirm removing device ${d.deviceId}`}>
                  {d.deviceId === ownId ? (
                    <p>
                      {hasBackup === false
                        ? 'This browser is signed out of messages, and its keys and stored history are deleted from this browser. No backup is set up, so that history can’t be restored — set one up first if you want to keep it.'
                        : 'This browser is signed out of messages: its keys are deleted from this browser, and it can’t read messages until you restore here with the recovery key. A backup upload still pending is flushed first; only messages not in any backup are lost with this browser.'}
                    </p>
                  ) : (
                    <p>
                      That device is signed out of messages: its inbox and prekeys on the server are deleted,
                      messages already stored on it stay there, and it can't receive new ones until it's restored
                      with the recovery key.
                    </p>
                  )}{' '}
                  <button type="button" className="danger" disabled={busy} onClick={() => void remove(d.deviceId)}>
                    remove device {d.deviceId}
                  </button>{' '}
                  <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmId(null)}>
                    cancel
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {open && !list && !error && <p className="empty">loading…</p>}
      {note && <p className="dm-notice">{note}</p>}
      {error && (
        <p className="hint-error" role="alert">
          {error}
        </p>
      )}
    </details>
  )
}

/** Link a new device from this one (vibe-topics #205): a one-time QR code
 *  that provisions a new browser of this account with the account identity
 *  key — but not the history: message history reaches the new device only
 *  via the recovery key (backup section below). The code lives 5 minutes and
 *  works once; the PDS stores only its hash and an encrypted payload it can't
 *  decrypt — but the code itself is a bearer secret: anyone signed in to this
 *  account who sees it can claim it, so treat it like a password. */
function LinkSection() {
  const { messenger } = useDm()
  const [link, setLink] = useState<{ code: string; linkId: string; expiresAt: number } | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [left, setLeft] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')

  const create = async () => {
    setBusy(true)
    setError('')
    setNote('')
    try {
      const l = await (await messenger()).createLink()
      // qrcode loads with this action, not with the messages page.
      const { default: QRCode } = await import('qrcode')
      setQr(await QRCode.toDataURL(l.code, { margin: 1, width: 224 }))
      setLink(l)
    } catch (e) {
      setError(linkErrText(e))
    } finally {
      setBusy(false)
    }
  }

  const cancel = async () => {
    if (!link) return
    setBusy(true)
    setError('')
    try {
      await (await messenger()).cancelLink(link.linkId)
      setLink(null)
      setQr(null)
      setNote('the link code was cancelled')
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  // An empty link id cancels every pending link of the account — for after
  // a reload, when this browser no longer remembers its link ids (#205).
  const cancelAll = async () => {
    setBusy(true)
    setError('')
    try {
      await (await messenger()).cancelLink('')
      setLink(null)
      setQr(null)
      setNote('all pending link codes were cancelled')
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  // The countdown to the code's expiry (topics-api DMLinkTTLSeconds).
  useEffect(() => {
    if (!link) {
      setLeft(null)
      return
    }
    const tick = () => setLeft(Math.max(0, link.expiresAt - Date.now()))
    tick()
    const t = setInterval(tick, 1000)
    return () => clearInterval(t)
  }, [link])

  const expired = link !== null && (left ?? 0) <= 0
  return (
    <details className="dm-link">
      <summary>link a new device</summary>
      <p>
        Show this QR code on another browser of your account to give that device your message identity — the code
        lives 5 minutes and works once, and the server only ever sees a claim token and an encrypted payload it
        can’t decrypt. Treat the code like a password: anyone signed in to your account who sees it in the next 5
        minutes can link a device, so don’t show it on a screen share. The link does not carry your message history:
        after linking, the new device restores history from the backup section below with your recovery key.
      </p>
      {!link || expired ? (
        <p>
          <button type="button" disabled={busy} onClick={() => void create()}>
            {busy ? 'making a code…' : link ? 'make a new code' : 'show a link code'}
          </button>{' '}
          <button type="button" className="secondary" disabled={busy} onClick={() => void cancelAll()}>
            cancel all pending codes
          </button>
        </p>
      ) : (
        <>
          {qr && <img className="dm-link-qr" src={qr} alt="link QR code" />}
          <code className="dm-link-code" aria-label="link code">
            {link.code}
          </code>
          <p className="dm-notice">
            expires in {Math.ceil((left ?? 0) / 1000)} s{' '}
            <button type="button" className="secondary" disabled={busy} onClick={() => void cancel()}>
              cancel the code
            </button>{' '}
            <button type="button" className="secondary" disabled={busy} onClick={() => void cancelAll()}>
              cancel all pending codes
            </button>
          </p>
        </>
      )}
      {note && <p className="dm-notice">{note}</p>}
      {error && (
        <p className="hint-error" role="alert">
          {error}
        </p>
      )}
    </details>
  )
}

/** /messages: the connections, with the latest message of each. */
export function MessagesPage() {
  useDmActive()
  const { status, contacts: read, version, messenger, notices } = useDm()
  // One array while unread: a fresh [] each render would rerun the
  // previews effect, which sets state, on every render.
  const contacts = useMemo(() => read ?? [], [read])
  const [latest, setLatest] = useState<Record<string, Message | undefined>>({})
  // Set only by the previews effect below, which doesn't depend on it.
  const [unread, setUnread] = useState<Record<string, number>>({})
  const ready = status.state === 'ready'

  useEffect(() => {
    if (!ready) return
    let live = true
    ;(async () => {
      const m = await messenger()
      const out: Record<string, Message | undefined> = {}
      for (const p of contacts) {
        try {
          const c = await m.conversation(p.did)
          out[p.did] = c[c.length - 1]
        } catch {
          // an unreadable conversation shows as empty
        }
      }
      // The unread badges come from the vault-stored read state (2d-2),
      // re-read whenever messages were stored; a failed read shows none.
      const counts = await m.unreadCounts().catch(() => ({}) as Record<string, number>)
      if (live) {
        setLatest(out)
        setUnread(counts)
      }
    })()
    return () => {
      live = false
    }
  }, [ready, contacts, version, messenger])

  // Conversations with messages first, the newest on top.
  const at = (p: Person) => latest[p.did]?.receivedAt ?? latest[p.did]?.sentAt ?? 0
  const sorted = [...contacts].sort((a, b) => at(b) - at(a))

  return (
    <div className="dm-page">
      <h1>messages</h1>
      <DeviceGate />
      {ready && (
        <>
          <Notices />
          {read === null ? (
            <p className="empty">loading…</p>
          ) : contacts.length === 0 ? (
            <p className="empty">Messages go to your connections. Connect with someone to write to them.</p>
          ) : (
            <ul className="dm-list">
              {sorted.map((p) => {
                const last = latest[p.did]
                return (
                  <li key={p.did}>
                    <Link to={messagesPath(p.did)} className="dm-row">
                      <AuthorAvatar name={p.name} avatar={p.avatar} />
                      <span className="dm-row-text">
                        <span className="person-name">{p.name || p.did}</span>
                        {notices.identityChanged.includes(p.did) && (
                          <span className="dm-badge">safety number changed</span>
                        )}
                        {unread[p.did] ? (
                          <span className="dm-badge dm-unread" aria-label={`${unread[p.did]} unread messages`}>
                            {unread[p.did]} new
                          </span>
                        ) : null}
                        <span className="dm-preview">
                          {last ? `${last.outgoing ? 'you: ' : ''}${last.text}` : 'no messages yet'}
                        </span>
                      </span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
          <DevicesSection />
          <LinkSection />
          <BackupSection />
        </>
      )}
    </div>
  )
}

function MessageTime({ ms }: { ms: number }) {
  const t = showTime(ms)
  return t ? <time dateTime={t.iso}>{t.text}</time> : null
}

/** The changed-identity prompt: compare the new safety number, then accept. */
function IdentityBanner({ peer, name, onAccepted }: { peer: string; name: string; onAccepted(): void }) {
  const { messenger, contacts, changed, dismiss } = useDm()
  const [check, setCheck] = useState<{ identityKey: string; safetyNumber: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const show = async () => {
    setError('')
    try {
      setCheck(await (await messenger()).checkIdentity(peer))
    } catch (e) {
      setError(errText(e))
    }
  }
  const accept = async () => {
    if (!check) return
    setBusy(true)
    try {
      await (await messenger()).acceptIdentity(
        peer,
        check.identityKey,
        (contacts ?? []).map((p) => p.did),
      )
      dismiss('identityChanged')
      changed()
      onAccepted()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dm-notice dm-identity" role="alert">
      <p>
        {name}'s safety number changed: they set up messages again, or someone is pretending to be them. Sending is
        paused until you accept the new one. Compare it with {name} in person or on a call.
      </p>
      {!check ? (
        <button type="button" onClick={() => void show()}>
          show the new safety number
        </button>
      ) : (
        <>
          <SafetyNumber value={check.safetyNumber} />
          <button type="button" disabled={busy} onClick={() => void accept()}>
            {busy ? 'accepting…' : 'they match, accept'}
          </button>
        </>
      )}
      {error && <p className="hint-error">{error}</p>}
    </div>
  )
}

/**
 * The conversation's contact: from the shown contacts, or else asked of
 * the server (a contact past the first CONTACTS_SHOWN, #78 R1 U3).
 * undefined while unknown; null: not a contact.
 */
function usePerson(peer: string, contacts: Person[] | null): Person | null | undefined {
  const listed = contacts?.find((p) => p.did === peer)
  const [looked, setLooked] = useState<{ peer: string; person: Person | null } | null>(null)
  const lookup = contacts !== null && !listed
  useEffect(() => {
    if (!lookup || !peer) return
    let live = true
    ;(async () => {
      let person: Person | null = null
      try {
        const st = await getConnectionState(peer)
        if (st.connectedRoles.length) {
          const p = await api<{ profile: Profile }>(`/api/v1/profiles/${encodeURIComponent(peer)}`).catch(() => null)
          person = { did: peer, name: p?.profile?.displayName ?? '', avatar: p?.profile?.avatar }
        }
      } catch {
        // unknown: stays not writable
      }
      if (live) setLooked({ peer, person })
    })()
    return () => {
      live = false
    }
  }, [lookup, peer])
  if (listed) return listed
  return looked?.peer === peer ? looked.person : undefined
}

/** /messages/:did: one conversation. */
export function ThreadPage() {
  useDmActive()
  const { did: peer = '' } = useParams()
  const { status, contacts, version, messenger, changed } = useDm()
  const ready = status.state === 'ready'
  const person = usePerson(peer, contacts)
  const name = person?.name || peer
  const [messages, setMessages] = useState<Message[]>([])
  const [blocked, setBlocked] = useState(false)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [safety, setSafety] = useState<string | null | undefined>(undefined)
  const [identityVersion, setIdentityVersion] = useState(0)
  const end = useRef<HTMLLIElement>(null)
  // Only a visible tab marks a conversation read: a hidden one (background
  // tab, locked phone) must not mark arrivals read (#83 U2).
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible')
  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  useEffect(() => {
    if (!ready || !peer) return
    let live = true
    ;(async () => {
      try {
        const m = await messenger()
        const [c, b] = await Promise.all([m.conversation(peer), m.identityChanged(peer)])
        if (!live) return
        setMessages(c)
        setBlocked(b)
        // Viewing the conversation reads it (2d-2), only while visible. The
        // conversation just loaded is passed in, so markRead doesn't read it
        // again (#83 R1 L1). The list re-reads its badges when it mounts, so
        // no change bump is needed here (#83 U3).
        if (visible) await m.markRead(peer, c)
      } catch (e) {
        if (live) setError(errText(e))
      }
    })()
    return () => {
      live = false
    }
  }, [ready, peer, version, identityVersion, messenger, visible])

  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' })
  }, [messages.length])

  const send = async (e: { preventDefault(): void }) => {
    e.preventDefault()
    const t = text.trim()
    if (!t || sending) return
    setSending(true)
    setError('')
    try {
      await (await messenger()).sendText(peer, t)
      setText('')
      changed()
    } catch (err) {
      if (err instanceof IdentityChangedError) setBlocked(true)
      else setError(errText(err))
    } finally {
      setSending(false)
    }
  }

  const showSafety = async () => {
    try {
      setSafety(await (await messenger()).safetyNumber(peer))
    } catch (e) {
      setError(errText(e))
    }
  }

  return (
    <div className="dm-page">
      <p>
        <Link to="/messages">← messages</Link>
      </p>
      <h1>{name}</h1>
      <DeviceGate />
      {ready && (
        <>
          <Notices />
          {person === null && (
            <p className="dm-notice">You can write only to your connections: {name} isn't one.</p>
          )}
          {blocked && <IdentityBanner peer={peer} name={name} onAccepted={() => setIdentityVersion((v) => v + 1)} />}
          <ul className="dm-thread" aria-live="polite">
            {messages.map((m) => (
              <li key={`${m.outgoing ? 'o' : 'i'}:${m.id}`} className={`dm-msg${m.outgoing ? ' out' : ''}`}>
                <p>{m.text}</p>
                <MessageTime ms={m.sentAt} />
              </li>
            ))}
            {messages.length === 0 && <li className="empty">no messages yet</li>}
            <li ref={end} aria-hidden="true" />
          </ul>
          <form className="dm-composer" onSubmit={(e) => void send(e)}>
            <textarea
              aria-label={`message to ${name}`}
              value={text}
              disabled={blocked || !person}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void send(e)
                }
              }}
              placeholder={blocked ? 'paused: the safety number changed' : 'write a message'}
              rows={2}
            />
            <button type="submit" disabled={sending || blocked || !person || !text.trim()}>
              {sending ? 'sending…' : 'send'}
            </button>
          </form>
          {error && (
            <p className="hint-error" role="alert">
              {error}
            </p>
          )}
          <details className="dm-safety" onToggle={(e) => (e.currentTarget.open ? void showSafety() : undefined)}>
            <summary>safety number</summary>
            {safety === undefined ? null : safety === null ? (
              <p>No safety number yet: it appears once you've written to each other.</p>
            ) : (
              <>
                <p>Compare this with {name}'s; if they match, your messages reach only {name}.</p>
                <SafetyNumber value={safety} />
              </>
            )}
          </details>
        </>
      )}
    </div>
  )
}
