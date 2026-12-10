// The DM state the messages pages share (vibe-topics #155, part 2b-2):
// the account's messenger, loaded on first use only (the libsignal module
// and the messenger code cost nothing on other pages, #78 R1 U4), the
// contacts, and what the receive loop has seen.
//
// The provider runs one receive loop while any messages page is open
// (useDmActive), so moving between pages never leaves a second long-poll
// behind to take an envelope the open page then misses (#78 R1 U2).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { APIError } from '../api'
import { CONNECTIONS_CHANGED, listContacts, type Person } from '../lib/connections'
import type { Status } from './client'
import type { FetchResult, Messenger } from './messaging'

/** What the pages use of a Messenger; tests pass a fake. */
export type DmCore = Pick<
  Messenger,
  | 'status'
  | 'register'
  | 'sendText'
  | 'fetch'
  | 'conversation'
  | 'flushSelfCopies'
  | 'nextSelfCopyAt'
  | 'identityChanged'
  | 'checkIdentity'
  | 'acceptIdentity'
  | 'safetyNumber'
  | 'topUp'
  | 'fileHeld'
  | 'heldUnknown'
  | 'heldUnknownMark'
  | 'listDevices'
  | 'removeDevice'
  | 'hasBackup'
  | 'markRead'
  | 'unreadCounts'
  | 'buildBackupPayload'
  | 'ensureBackup'
  | 'uploadBackup'
  | 'backupPending'
  | 'joinBackup'
  | 'replaceBackup'
  | 'downloadBackup'
  | 'rotateBackupKey'
  | 'deleteBackup'
  | 'restoreBackup'
  | 'restoreHistory'
  | 'createLink'
  | 'cancelLink'
  | 'claimLink'
>

export type DmFactory = (did: string) => Promise<DmCore>

/** The real messenger: the bridge, the PDS through the BFF, IndexedDB. */
export const defaultFactory: DmFactory = async (did) => {
  const [{ loadBridge }, { Messenger }, { dmApi }, { indexedDbKV, vault }, { fromB64 }, { TRUST_ROOT }] =
    await Promise.all([
      import('./bridge'),
      import('./messaging'),
      import('./dmApi'),
      import('./vault'),
      import('./b64'),
      import('./config'),
    ])
  return new Messenger(did, {
    bridge: await loadBridge(),
    api: dmApi,
    vault: vault(indexedDbKV()),
    trustRoot: fromB64(TRUST_ROOT),
    persist: async () => (await navigator.storage?.persist?.()) ?? false,
  })
}

/** The account's devices are this browser only (no backup yet): whether
 * the browser keeps its storage, or may delete it (Safari after a week). */
async function persisted(): Promise<boolean | null> {
  try {
    return (await navigator.storage?.persisted?.()) ?? null
  } catch {
    return null
  }
}

export type DmNotices = {
  /** How many device-list changes the loop has seen since dismissed: a
   *  counter, not a boolean, so a change while the notice is showing still
   *  fetches the device list again (#82 K3). Zero: none showing. */
  ownDevicesChanged: number
  /** Envelopes the PDS dropped from a full inbox. */
  dropped: number
  /** Contacts whose safety number changed (sending is blocked). */
  identityChanged: string[]
  /** A backup upload failed in a way the user must act on (the server blob
   *  is sealed under a different key); shown until dismissed (#81 L2). */
  backupError: string | null
}

type DmState = {
  did: string
  status: Status | { state: 'loading' } | { state: 'error'; message: string }
  /** null while unknown; false: the browser may delete the DM keys. */
  persisted: boolean | null
  /** The contacts the pages show; null until read. */
  contacts: Person[] | null
  /** Bumped whenever messages were stored, so lists re-read. */
  version: number
  notices: DmNotices
  /** The messenger, loaded on first use. */
  messenger(): Promise<DmCore>
  /** Re-reads the status (after setup, or a retry). */
  refresh(): Promise<void>
  /** A change happened here (a send): lists re-read. */
  changed(r?: FetchResult): void
  dismiss(n: keyof DmNotices): void
  /** Shows (or clears) the backup notice, e.g. a different-key server blob. */
  noteBackupError(msg: string | null): void
  /** A messages page is open; returns its release (useDmActive). */
  activate(): () => void
}

const DmCtx = createContext<DmState | null>(null)

/** The contacts the pages list: the newest first, up to CONTACTS_SHOWN.
 * A sender past them is found by the resolver below. */
const CONTACTS_SHOWN = 200
/** A contacts page; each row can carry a ~44 KB avatar (topics-api). */
const CONTACTS_PAGE = 30
/** The waits after a failure, in ms (tests shorten them): the next
 * contacts read, and the next inbox poll. */
export const dmRetry = { contacts: 10_000, poll: 5000 }

async function readContacts(): Promise<Person[]> {
  const out: Person[] = []
  let cursor: string | undefined
  do {
    const page = await listContacts(CONTACTS_PAGE, cursor)
    out.push(...page.people)
    cursor = page.cursor || undefined
  } while (cursor && out.length < CONTACTS_SHOWN)
  return out
}

const merge = (a: Person[] | null, b: Person[]) => {
  const known = new Set((a ?? []).map((p) => p.did))
  return [...(a ?? []), ...b.filter((p) => !known.has(p.did))]
}

/** How often the prekeys are topped up while a messages page is open. */
const TOP_UP_EVERY_MS = 15 * 60 * 1000
/** The inbox long-poll, in seconds (topics-api DMInboxMaxWaitSeconds). */
const POLL_WAIT = 20
/** The backup upload window: the minimum interval between uploads and the
 *  maximum wait from the first unsaved change — BACKUP_DEBOUNCE_MS in
 *  backupSync.ts, kept as a local constant so this module doesn't pull the
 *  backup code into every page's chunk (#78 R1 U4). Tests shorten it. */
export const dmBackup = { uploadAfter: 15 * 60 * 1000 }

/** The longest a failed backup upload waits before being retried: the
 *  window doubles per consecutive failure, up to this (#81 N1). */
const BACKUP_MAX_BACKOFF_MS = 60 * 60 * 1000

export function DmProvider({ did, factory = defaultFactory, children }: { did: string; factory?: DmFactory; children: ReactNode }) {
  const loaded = useRef<{ did: string; m: Promise<DmCore> } | null>(null)
  const [status, setStatus] = useState<DmState['status']>({ state: 'loading' })
  const [persist, setPersist] = useState<boolean | null>(null)
  const [contacts, setContacts] = useState<Person[] | null>(null)
  const [version, setVersion] = useState(0)
  const [notices, setNotices] = useState<DmNotices>({ ownDevicesChanged: 0, dropped: 0, identityChanged: [], backupError: null })
  const [pages, setPages] = useState(0)
  const active = pages > 0
  const ready = status.state === 'ready'

  const messenger = useCallback(() => {
    if (loaded.current?.did !== did) {
      const m = factory(did)
      // A failed load (offline, a refused module) can be retried.
      m.catch(() => {
        if (loaded.current?.m === m) loaded.current = null
      })
      loaded.current = { did, m }
    }
    return loaded.current.m
  }, [did, factory])

  const refresh = useCallback(async () => {
    try {
      const m = await messenger()
      setStatus(await m.status())
      setPersist(await persisted())
    } catch (e) {
      setStatus({ state: 'error', message: (e as Error).message })
    }
  }, [messenger])

  // Set by the receive loop: the backup check to re-run when a page reports
  // a change (a send), so sends schedule an upload too (#81 L1). A no-op
  // while no messages page is open — the dirty flag is in the vault, and the
  // next loop start flushes it.
  const backupKick = useRef<() => void>(() => {})

  const changed = useCallback((r?: FetchResult) => {
    setVersion((v) => v + 1)
    backupKick.current()
    if (!r) return
    setNotices((n) => ({
      ...n,
      ownDevicesChanged: n.ownDevicesChanged + (r.ownDevicesChanged ? 1 : 0),
      dropped: n.dropped + r.dropped,
      identityChanged: [...new Set([...n.identityChanged, ...r.identityChanged])],
    }))
  }, [])

  const dismiss = useCallback((k: keyof DmNotices) => {
    setNotices((n) => ({
      ...n,
      [k]: k === 'identityChanged' ? [] : k === 'dropped' || k === 'ownDevicesChanged' ? 0 : k === 'backupError' ? null : false,
    }))
  }, [])

  const noteBackupError = useCallback((msg: string | null) => {
    setNotices((n) => (n.backupError === msg ? n : { ...n, backupError: msg }))
  }, [])

  // Page mounts and unmounts in one commit (a route change) batch, so the
  // count never passes through 0 and the loop keeps running.
  const activate = useCallback(() => {
    setPages((n) => n + 1)
    return () => setPages((n) => n - 1)
  }, [])

  // The contacts, read on the first messages page and retried until read
  // (#78 R1 U3): the loop waits for them, so no sender is held as unknown
  // only because the read failed. Read again on a connection change.
  const [contactsTry, setContactsTry] = useState(0)
  // Contacts past the shown ones that the resolver found: kept over a
  // re-read, which otherwise replaces the list (a removed connection goes).
  const found = useRef<Person[]>([])
  // The resolver's mark (heldUnknownMark) at the start of its last full
  // scan: while no new unknown sender has been held and the contacts are
  // unchanged, another scan can't name a held sender (#78 R2 X1, #78 R3
  // Y1). A contacts re-read resets it.
  const scanned = useRef(-1)
  useEffect(() => {
    if (!active) return
    let live = true
    let retry: ReturnType<typeof setTimeout> | undefined
    readContacts().then(
      (people) => {
        if (live) {
          scanned.current = -1
          setContacts(merge(people, found.current))
        }
      },
      () => {
        if (live) retry = setTimeout(() => setContactsTry((n) => n + 1), dmRetry.contacts)
      },
    )
    return () => {
      live = false
      clearTimeout(retry)
    }
  }, [active, contactsTry])
  useEffect(() => {
    if (!active) return
    const again = () => setContactsTry((n) => n + 1)
    window.addEventListener(CONNECTIONS_CHANGED, again)
    return () => window.removeEventListener(CONNECTIONS_CHANGED, again)
  }, [active])

  // Messages held from senders the shown contacts don't name: the
  // resolver looks for them among all contacts, a page at a time, while
  // any are held (#78 R1 U3) — but not again while no new one has been
  // held since the last full scan, so a sender no contact names (they
  // disconnected, or blocked) doesn't cost a scan on every visit
  // (#78 R2 X1). One run at a time; a request during a run runs it again
  // after.
  const resolving = useRef(false)
  const resolveAgain = useRef(false)
  const resolveUnknown = useCallback(async () => {
    if (resolving.current) {
      resolveAgain.current = true
      return
    }
    resolving.current = true
    try {
      const m = await messenger()
      do {
        resolveAgain.current = false
        if (!(await m.heldUnknown())) break
        // The mark only grows as unknown senders are held, so it tells a
        // new one from an old one the last full scan already looked for —
        // a plain count can't at HELD_MAX, or when identity holds evict
        // unknown ones (#78 R3 Y1).
        const mark = await m.heldUnknownMark()
        // Nothing new since the last full scan: skip until a sender is
        // added or the contacts change (#78 R2 X1).
        if (mark <= scanned.current) break
        const filedFrom: Person[] = []
        let cursor: string | undefined
        do {
          const page = await listContacts(CONTACTS_PAGE, cursor)
          const filed = new Set((await m.fileHeld(page.people.map((p) => p.did))).map((x) => x.peer))
          filedFrom.push(...page.people.filter((p) => filed.has(p.did)))
          cursor = page.cursor || undefined
        } while (cursor && (await m.heldUnknown()))
        // Mark the scan's start, and only when nothing asked for a rerun:
        // a hold that arrived while this scan read past its page grows the
        // mark, and the rerun then scans again instead of skipping it
        // (#78 R3 Y1).
        if (!resolveAgain.current) scanned.current = mark
        if (filedFrom.length) {
          found.current = merge(found.current, filedFrom)
          setContacts((c) => merge(c, filedFrom))
          changed()
        }
      } while (resolveAgain.current)
    } catch {
      // tried again at the next unknown sender, or the next page visit
    } finally {
      resolving.current = false
    }
  }, [messenger, changed])

  const known = contacts !== null
  const contactsRef = useRef(contacts)
  contactsRef.current = contacts

  // The receive loop: long-polls the inbox, stores what arrives, sends
  // self-copies when due, and tops up the prekeys now and then. Stopping
  // aborts the poll in flight.
  useEffect(() => {
    if (!ready || !active || !known) return
    let live = true
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let backupTimer: ReturnType<typeof setTimeout> | undefined
    let backupBusy = false
    // Failure state of the backup upload, in this loop's closure: a backoff
    // (the window, doubling per consecutive failure up to an hour, and
    // never less than the server's Retry-After on a 503) so a failing
    // upload isn't retried in a tight loop, and a stop on a different-key
    // server blob until this device joins, sets up or replaces — which
    // changes the stored key (#81 N1).
    let backupBackoffMs = 0
    let backupRetryAt = 0
    let backupMismatchKey: string | null = null
    const dids = () => (contactsRef.current ?? []).map((p) => p.did)
    // The backup upload is a throttle over the vault-stored dirty flag, not
    // a page-lifetime timer: upload once the window since the last upload
    // — or since the first unsaved change, whichever is later — has passed,
    // so at most one upload per window (the PDS caps writes at 4 an hour)
    // and never more than one window after a change, however busy the
    // conversation (#81 L1). Checked at loop start and every iteration, so
    // a pending upload is flushed whenever the loop next runs, independent
    // of which page scheduled it.
    const checkBackup = (m: DmCore) => {
      clearTimeout(backupTimer)
      m.backupPending()
        .then((st) => {
          if (!live || !st) return
          if (backupMismatchKey) {
            if (st.key === backupMismatchKey) return // stopped until the key changes (join/setup/replace)
            backupMismatchKey = null
          }
          const now = Date.now()
          if (now < backupRetryAt) {
            backupTimer = setTimeout(() => {
              if (live) checkBackup(m)
            }, backupRetryAt - now)
            return
          }
          const wait = Math.max(st.pendingAt, st.lastUploadAt) + dmBackup.uploadAfter - now
          if (wait <= 0) {
            if (backupBusy) return
            backupBusy = true
            m.uploadBackup()
              .then(() => {
                backupBackoffMs = 0
                backupRetryAt = 0
              })
              .catch((e) => {
                const msg = String((e as Error)?.message ?? e)
                if (/different key/.test(msg)) {
                  // Surfaced, not swallowed, and not retried: this device
                  // must join with the current recovery key first (#81 L2).
                  backupMismatchKey = st.key
                  if (live) {
                    noteBackupError(
                      'The backup on the server was sealed with a different key — the recovery key was changed on another device. Join with the current recovery key in the backup section below.',
                    )
                  }
                } else {
                  // Back off instead of retrying at once (#81 N1).
                  const retryAfter = e instanceof APIError && e.status === 503 ? e.retryAfterMs : undefined
                  backupBackoffMs = Math.min(Math.max(backupBackoffMs * 2, dmBackup.uploadAfter), BACKUP_MAX_BACKOFF_MS)
                  backupRetryAt = Date.now() + Math.max(backupBackoffMs, retryAfter ?? 0)
                }
              })
              .finally(() => {
                backupBusy = false
                if (live) checkBackup(m) // clean now, backed off, or re-armed
              })
          } else {
            backupTimer = setTimeout(() => {
              if (live) checkBackup(m)
            }, wait)
          }
        })
        .catch(() => {}) // vault read failed: retried at the next iteration
    }
    backupKick.current = () => {
      void messenger().then(checkBackup)
    }
    const scheduleCopies = async (m: DmCore) => {
      clearTimeout(timer)
      const at = await m.nextSelfCopyAt()
      if (!live || at === null) return
      timer = setTimeout(async () => {
        try {
          await m.flushSelfCopies()
        } catch {
          // retried at the next schedule
        }
        if (live) void scheduleCopies(m)
      }, Math.max(0, at - Date.now()))
    }
    ;(async () => {
      const m = await messenger()
      let toppedUp = 0
      // Copies queued by a tab that closed first (design §5, R2 P6), and
      // messages held from earlier visits.
      void scheduleCopies(m)
      void resolveUnknown()
      checkBackup(m) // flush a pending upload at loop start (#81 L1)
      while (live) {
        try {
          if (Date.now() - toppedUp > TOP_UP_EVERY_MS) {
            toppedUp = Date.now()
            // A failed top-up doesn't hold up receiving: the next is due
            // in TOP_UP_EVERY_MS, and the PDS has PREKEYS_LOW to spare.
            await m.topUp().catch(() => {})
          }
          checkBackup(m) // every iteration: receives and sends both land here
          const r = await m.fetch({ contacts: dids(), wait: POLL_WAIT, signal: abort.signal })
          // Stored even if this loop stopped meanwhile: tell the pages.
          if (r.received.length || r.identityChanged.length || r.ownDevicesChanged || r.dropped) changed(r)
          if (r.unknownSenders) void resolveUnknown()
          if (live) void scheduleCopies(m)
        } catch {
          if (!live) return
          // Offline or the PDS busy: wait, then poll again.
          await new Promise((r) => setTimeout(r, dmRetry.poll))
        }
      }
    })()
    return () => {
      live = false
      abort.abort()
      backupKick.current = () => {}
      clearTimeout(timer)
      clearTimeout(backupTimer)
    }
  }, [ready, active, known, messenger, changed, resolveUnknown, noteBackupError])

  // The shown contacts changed (read, re-read, or found by the resolver):
  // file what they name.
  useEffect(() => {
    if (!ready || !contacts?.length) return
    let live = true
    ;(async () => {
      try {
        const m = await messenger()
        const filed = await m.fileHeld(contacts.map((p) => p.did))
        if (live && filed.length) changed()
      } catch {
        // filed by the resolver at the next unknown sender
      }
    })()
    return () => {
      live = false
    }
  }, [ready, contacts, messenger, changed])

  const value = useMemo<DmState>(
    () => ({ did, status, persisted: persist, contacts, version, notices, messenger, refresh, changed, dismiss, noteBackupError, activate }),
    [did, status, persist, contacts, version, notices, messenger, refresh, changed, dismiss, noteBackupError, activate],
  )
  return <DmCtx.Provider value={value}>{children}</DmCtx.Provider>
}

export function useDm(): DmState {
  const ctx = useContext(DmCtx)
  if (!ctx) throw new Error('useDm outside DmProvider')
  return ctx
}

/** For a messages page: reads the status, and keeps the provider's
 * receive loop running while the page is mounted. */
export function useDmActive(): void {
  const { refresh, activate } = useDm()
  useEffect(() => activate(), [activate])
  useEffect(() => {
    void refresh()
  }, [refresh])
}
