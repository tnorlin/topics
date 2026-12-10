import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { DmCore } from '../dm/DmContext'
import type { Status } from '../dm/client'
import type { DeviceList } from '../dm/dmApi'
import type { FetchResult } from '../dm/messaging'
import type { Message } from '../dm/vault'

// The messages pages (vibe-topics #155, part 2b-2), over a fake messenger:
// setup and reset, the conversation list, a conversation with sending and
// the changed-identity prompt, and the receive loop. The messenger itself
// is tested in src/dm; here it's what the pages call, and with what.

const ME = 'did:plc:me'
const BOB = 'did:plc:bob'
const CAROL = 'did:plc:carol'
const DAVE = 'did:plc:dave'
const EVE = 'did:plc:eve'
type P = { did: string; name: string; avatar?: string }
// The contacts, as pages of the listing (the cursor is the page index).
let pages: P[][]
let contactsFail: number
let contactReads: number
let connected: Record<string, string[]>
// A gate holding one page's read, to stop a resolver scan mid-way (#78 R3 Y1).
let gate: { cursor: string; release: () => void } | null

vi.mock('../lib/connections', async (orig) => {
  const real = await orig<typeof import('../lib/connections')>()
  return {
    ...real,
    listContacts: vi.fn(async (_limit: number, cursor?: string) => {
      contactReads++
      if (contactsFail > 0) {
        contactsFail--
        throw new Error('offline')
      }
      if (gate && cursor === gate.cursor) await new Promise<void>((r) => (gate!.release = r))
      const i = Number(cursor ?? 0)
      return { people: pages[i] ?? [], cursor: i + 1 < pages.length ? String(i + 1) : '' }
    }),
    getConnectionState: vi.fn(async (did: string) => ({
      did, outgoingRoles: [], incomingRoles: [], connectedRoles: connected[did] ?? [], declinedRoles: [],
    })),
  }
})
vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    api: vi.fn(async (path: string) => {
      if (path === `/api/v1/profiles/${encodeURIComponent(DAVE)}`) return { profile: { did: DAVE, handle: 'dave', displayName: 'Dave' } }
      throw new Error(`unexpected ${path}`)
    }),
  }
})
// The link QR (#205) is rendered by qrcode; pin the call, not the pixels.
vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn(async (text: string) => `data:image/png;base64,qr:${encodeURIComponent(text)}`) },
}))

const { APIError } = await import('../api')
const { formatRecoveryKey } = await import('../dm/backup')
const { DmProvider, dmBackup, dmRetry } = await import('../dm/DmContext')
const { IdentityChangedError } = await import('../dm/messaging')
const { Link, RouterProvider, Routes } = await import('../lib/router')
const { CONNECTIONS_CHANGED } = await import('../lib/connections')
const { MessagesPage, ThreadPage, SafetyNumber } = await import('./MessagesPage')

const empty = (): FetchResult => ({
  received: [], identityChanged: [], unknownSenders: 0, rejected: 0, dropped: 0, ownDevicesChanged: false,
})

/** A fake messenger: conversations in a map, fetch answers from a queue
 * and otherwise waits, like the long-poll. */
function fake(status: Status) {
  const convs = new Map<string, Message[]>()
  const changed = new Set<string>()
  const queue: FetchResult[] = []
  let wake: (() => void) | null = null
  const calls: { fn: string; args: unknown[] }[] = []
  // The signal of each fetch, in order.
  const signals: (AbortSignal | undefined)[] = []
  // Held from senders no contact list named: did -> message.
  const unknown = new Map<string, Message>()
  // How many unknown holds were ever added: the real mark only grows.
  let unknownEver = 0
  const log = (fn: string, ...args: unknown[]) => calls.push({ fn, args })
  const m: DmCore & {
    calls: typeof calls
    signals: typeof signals
    unknown: typeof unknown
    addUnknown(did: string, message: Message): void
    push(r: FetchResult): void
    convs: typeof convs
    changed: typeof changed
    /** The vault-stored backup dirty flag / last upload / key the fake reports. */
    backup: { pendingAt: number | null; lastUploadAt: number; key: string }
    /** The account's devices, as listDevices returns them. */
    deviceList: { deviceId: number; createdAt: string; lastSeenAt: string }[]
    /** Whether the fake reports a backup set up. */
    backupSet: boolean
    /** Per conversation, when it was last read (the fake's read state). */
    readAt: Record<string, number>
  } = {
    calls,
    signals,
    unknown,
    addUnknown(did, message) {
      unknown.set(did, message)
      unknownEver++
    },
    convs,
    changed,
    backup: { pendingAt: null, lastUploadAt: 0, key: 'k1' },
    deviceList: [
      { deviceId: 1, createdAt: '2026-11-01', lastSeenAt: '2026-11-30' },
      { deviceId: 2, createdAt: '2026-11-20', lastSeenAt: '2026-11-29' },
    ],
    backupSet: true,
    readAt: {},
    push(r) {
      queue.push(r)
      // The real messenger marks the backup dirty when it stores received
      // messages (#81 L1).
      if (r.received.length) m.backup.pendingAt ??= Date.now()
      wake?.()
    },
    async status() {
      return status
    },
    async register(opts) {
      log('register', opts)
      status = { state: 'ready', deviceId: 1 }
      return { deviceId: 1, persisted: true }
    },
    async sendText(peer, text) {
      log('sendText', peer, text)
      if (changed.has(peer)) throw new IdentityChangedError(peer)
      const msg = { id: `s${calls.length}`, peer, outgoing: true, text, sentAt: 1_000 + calls.length }
      convs.set(peer, [...(convs.get(peer) ?? []), msg])
      m.backup.pendingAt ??= Date.now() // a stored send makes the backup dirty (#81 L1)
      return msg
    },
    async fetch(opts) {
      log('fetch', [...opts.contacts], opts.wait)
      signals.push(opts.signal)
      while (!queue.length) {
        await new Promise<void>((resolve, reject) => {
          wake = resolve
          opts.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })
        if (opts.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      }
      return queue.shift()!
    },
    async conversation(peer) {
      return convs.get(peer) ?? []
    },
    async flushSelfCopies() {
      return 0
    },
    async nextSelfCopyAt() {
      return null
    },
    async identityChanged(peer) {
      return changed.has(peer)
    },
    async checkIdentity(peer) {
      log('checkIdentity', peer)
      return { identityKey: 'NEWKEY', safetyNumber: '1'.repeat(30) + '2'.repeat(30), trusted: false }
    },
    async acceptIdentity(peer, key, contacts) {
      log('acceptIdentity', peer, key, [...contacts])
      changed.delete(peer)
      return []
    },
    async safetyNumber() {
      return '0123456789'.repeat(6)
    },
    async topUp() {
      log('topUp')
      return { preKeys: 0, kyberPreKeys: 0 }
    },
    async fileHeld(contacts) {
      const dids = [...contacts]
      log('fileHeld', dids)
      const out: Message[] = []
      for (const d of dids) {
        const got = unknown.get(d)
        if (!got) continue
        unknown.delete(d)
        convs.set(d, [...(convs.get(d) ?? []), got])
        out.push(got)
      }
      return out
    },
    async heldUnknown() {
      return unknown.size
    },
    async heldUnknownMark() {
      return unknownEver
    },
    // Backup is tested in backupSync.test.ts.
    async buildBackupPayload() {
      throw new Error('not in these tests')
    },
    async ensureBackup() {
      log('ensureBackup')
      return null
    },
    async uploadBackup() {
      log('uploadBackup')
      m.backup.pendingAt = null // uploaded: clean again
      m.backup.lastUploadAt = Date.now()
      return 1
    },
    async backupPending() {
      log('backupPending')
      return m.backup.pendingAt == null
        ? null
        : { pendingAt: m.backup.pendingAt, lastUploadAt: m.backup.lastUploadAt, key: m.backup.key }
    },
    async joinBackup(key) {
      log('joinBackup', key)
    },
    async replaceBackup() {
      log('replaceBackup')
      return null
    },
    async downloadBackup() {
      log('downloadBackup')
      return null
    },
    async rotateBackupKey(key) {
      log('rotateBackupKey', key)
      return new Uint8Array(32).fill(1)
    },
    async deleteBackup() {
      log('deleteBackup')
    },
    async restoreBackup(key, source) {
      log('restoreBackup', key, source)
      throw new Error('not in these tests')
    },
    async restoreHistory(key, source) {
      log('restoreHistory', key, source)
    },
    // Device linking (#205): the client side is tested in client.test.ts.
    async createLink() {
      log('createLink')
      return { code: 'topics://dm-link/v1/QUJD', linkId: 'QUJD', expiresAt: Date.now() + 300_000 }
    },
    async cancelLink(linkId) {
      log('cancelLink', linkId)
    },
    async claimLink(code) {
      log('claimLink', code)
      status = { state: 'ready', deviceId: 1 }
    },
    async listDevices() {
      log('listDevices')
      return { deviceListVersion: 1, devices: m.deviceList.map((d) => ({ ...d })) }
    },
    async hasBackup() {
      log('hasBackup')
      return m.backupSet
    },
    async removeDevice(id) {
      log('removeDevice', id)
      m.deviceList = m.deviceList.filter((d) => d.deviceId !== id)
      if (id === 1) status = { state: 'needs-restore' } // the vault is gone
    },
    async markRead(peer, messages) {
      log('markRead', peer, messages?.length)
      const conv = convs.get(peer) ?? []
      const newest = conv.reduce((n, x) => (!x.outgoing ? Math.max(n, x.receivedAt ?? x.sentAt) : n), 0)
      const at = m.readAt[peer] ?? 0
      if (newest <= at) return false
      m.readAt[peer] = Math.max(at, newest)
      return true
    },
    async unreadCounts() {
      log('unreadCounts')
      const out: Record<string, number> = {}
      for (const [peer, conv] of convs) {
        const at = m.readAt[peer] ?? 0
        const n = conv.filter((x) => !x.outgoing && (x.receivedAt ?? x.sentAt) > at).length
        if (n) out[peer] = n
      }
      return out
    },
  }
  return m
}

function show(path: string, m: DmCore) {
  window.history.pushState(null, '', path)
  return render(
    <RouterProvider>
      <Link to="/elsewhere">elsewhere</Link>
      <Link to="/messages">back to messages</Link>
      <DmProvider did={ME} factory={async () => m}>
        <Routes
          routes={[
            { path: '/messages', element: <MessagesPage /> },
            { path: '/messages/:did', element: <ThreadPage /> },
          ]}
          notFound={<div>another page</div>}
        />
      </DmProvider>
    </RouterProvider>,
  )
}

const fetches = (m: { calls: { fn: string }[] }) => m.calls.filter((c) => c.fn === 'fetch').length

const msg = (peer: string, text: string, sentAt: number, outgoing = false): Message => ({
  id: `${peer}-${sentAt}`, peer, text, sentAt, outgoing, ...(outgoing ? {} : { receivedAt: sentAt }),
})

beforeEach(() => {
  pages = [[
    { did: BOB, name: 'Bob' },
    { did: CAROL, name: 'Carol' },
  ]]
  contactsFail = 0
  contactReads = 0
  connected = {}
  gate = null
})
afterEach(cleanup)

describe('SafetyNumber', () => {
  it('shows twelve groups of five', () => {
    render(<SafetyNumber value={'12345'.repeat(12)} />)
    const code = screen.getByLabelText(/^safety number/)
    expect(code.querySelectorAll('span')).toHaveLength(12)
    expect(code.getAttribute('aria-label')).toBe(`safety number ${Array(12).fill('12345').join(' ')}`)
  })
})

describe('MessagesPage', () => {
  it('sets up a new device, then lists the connections', async () => {
    const m = fake({ state: 'new' })
    show('/messages', m)
    fireEvent.click(await screen.findByRole('button', { name: /set up messages/ }))
    expect(await screen.findByText('Bob')).toBeTruthy()
    expect(m.calls.find((c) => c.fn === 'register')?.args).toEqual([{ resetIdentity: false }])
    // The loop starts once ready, with the contacts and the long-poll wait.
    await waitFor(() => expect(m.calls.some((c) => c.fn === 'fetch')).toBe(true))
  })

  it('resets only after confirming, and explains a locked reset', async () => {
    const m = fake({ state: 'needs-restore' })
    m.register = async (opts) => {
      m.calls.push({ fn: 'register', args: [opts] })
      throw new APIError(409, 'locked', 'IdentityResetLocked')
    }
    show('/messages', m)
    fireEvent.click(await screen.findByRole('button', { name: /start over with new keys/ }))
    expect(m.calls.filter((c) => c.fn === 'register')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'start over' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/active in the last 7 days/)
    expect(m.calls.find((c) => c.fn === 'register')?.args).toEqual([{ resetIdentity: true }])
    // Not ready: no loop, no list.
    expect(m.calls.some((c) => c.fn === 'fetch')).toBe(false)
    expect(screen.queryByText('Bob')).toBeNull()
  })

  it('lists the newest conversation first, with its last message', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.convs.set(BOB, [msg(BOB, 'old', 10)])
    m.convs.set(CAROL, [msg(CAROL, 'hi', 20), msg(CAROL, 'see you', 30, true)])
    // both conversations already read, so no unread badges in the rows
    m.readAt = { [BOB]: 100, [CAROL]: 100 }
    show('/messages', m)
    await screen.findByText('you: see you')
    const rows = within(screen.getByRole('list')).getAllByRole('link')
    expect(rows.map((r) => r.textContent)).toEqual(['CCarolyou: see you', 'BBobold'])
    expect(rows[0].getAttribute('href')).toBe(`/messages/${encodeURIComponent(CAROL)}`)
  })

  it('re-reads the list when the loop receives, and shows its notices', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await waitFor(() => expect(m.calls.some((c) => c.fn === 'fetch')).toBe(true))
    const fetch = m.calls.find((c) => c.fn === 'fetch')!
    expect(fetch.args).toEqual([[BOB, CAROL], 20])
    const got = msg(BOB, 'new one', 50)
    m.convs.set(BOB, [got])
    act(() => m.push({ ...empty(), received: [got], identityChanged: [CAROL], dropped: 2, ownDevicesChanged: true }))
    expect(await screen.findByText('new one')).toBeTruthy()
    expect(screen.getByText('safety number changed')).toBeTruthy()
    expect(screen.getByText(/2 messages couldn't be delivered/)).toBeTruthy()
    expect(screen.getByText(/A device was added to or removed/)).toBeTruthy()
  })

  it('warns when the browser may clear the keys', async () => {
    const storage = { persisted: async () => false }
    vi.stubGlobal('navigator', { ...navigator, storage })
    try {
      show('/messages', fake({ state: 'ready', deviceId: 1 }))
      expect(await screen.findByText(/may clear the message keys/)).toBeTruthy()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps receiving when a prekey top-up fails', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.topUp = async () => {
      m.calls.push({ fn: 'topUp', args: [] })
      throw new Error('offline')
    }
    show('/messages', m)
    await waitFor(() => expect(m.calls.map((c) => c.fn)).toContain('fetch'))
    expect(m.calls.map((c) => c.fn)).toContain('topUp')
  })

  it('tells how to get contacts when there are none', async () => {
    pages = [[]]
    show('/messages', fake({ state: 'ready', deviceId: 1 }))
    expect(await screen.findByText(/Messages go to your connections/)).toBeTruthy()
  })
})

describe('backup UI (vibe-topics #155 part 2c-2b)', () => {
  const openBackupSection = async () => {
    const details = (await screen.findByText('backup')).closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
  }

  it('shows the recovery key once when a new device sets up', async () => {
    const key = new Uint8Array(32).fill(3)
    const m = fake({ state: 'new' })
    m.ensureBackup = async () => {
      m.calls.push({ fn: 'ensureBackup', args: [] })
      return key
    }
    show('/messages', m)
    fireEvent.click(await screen.findByRole('button', { name: /set up messages/ }))
    const dialog = await screen.findByRole('alertdialog', { name: 'your recovery key' })
    expect(dialog.textContent).toMatch(/shown only once/)
    expect(screen.getByLabelText('recovery key').textContent).toBe(formatRecoveryKey(key))
    expect(m.calls.find((c) => c.fn === 'register')?.args).toEqual([{ resetIdentity: false }])
    expect(m.calls.some((c) => c.fn === 'ensureBackup')).toBe(true)
    // Shown once: dismissed, the list shows.
    fireEvent.click(within(dialog).getByRole('button', { name: 'I saved it' }))
    expect(screen.queryByRole('alertdialog', { name: 'your recovery key' })).toBeNull()
    expect(await screen.findByText('Bob')).toBeTruthy()
  })

  it('restores on needs-restore with the recovery key', async () => {
    const key = new Uint8Array(32).fill(7)
    let restored: unknown = null
    const m = fake({ state: 'needs-restore' })
    m.restoreBackup = async (k, source) => {
      m.calls.push({ fn: 'restoreBackup', args: [k, source] })
      restored = k
      m.status = async () => ({ state: 'ready', deviceId: 1 })
    }
    show('/messages', m)
    fireEvent.change(await screen.findByLabelText('recovery key', { selector: 'input' }), {
      target: { value: formatRecoveryKey(key) },
    })
    fireEvent.click(screen.getByRole('button', { name: /restore from backup/ }))
    expect(await screen.findByText('Bob')).toBeTruthy()
    expect(restored).toEqual(key)
    // No file chosen: the blob comes from the server (source undefined).
    expect(m.calls.find((c) => c.fn === 'restoreBackup')?.args).toEqual([key, undefined])
    expect(m.calls.some((c) => c.fn === 'fetch')).toBe(true)
  })

  it('restores from a downloaded backup file too (#81 L5)', async () => {
    const key = new Uint8Array(32).fill(8)
    const bytes = new Uint8Array([9, 8, 7])
    let got: unknown[] = []
    const m = fake({ state: 'needs-restore' })
    m.restoreBackup = async (k, source) => {
      m.calls.push({ fn: 'restoreBackup', args: [k, source] })
      got = [k, source]
      m.status = async () => ({ state: 'ready', deviceId: 1 })
    }
    show('/messages', m)
    fireEvent.change(await screen.findByLabelText('recovery key', { selector: 'input' }), {
      target: { value: formatRecoveryKey(key) },
    })
    fireEvent.change(screen.getByLabelText('backup file'), {
      target: { files: [new File([bytes], 'topics-dm-backup.tdbkup')] },
    })
    fireEvent.click(screen.getByRole('button', { name: /restore from backup/ }))
    expect(await screen.findByText('Bob')).toBeTruthy()
    expect(got[0]).toEqual(key)
    expect(got[1]).toEqual(bytes)
  })

  it('sets the backup up after starting over with new keys, and shows the key once (#81 L6)', async () => {
    const key = new Uint8Array(32).fill(4)
    const m = fake({ state: 'needs-restore' })
    m.ensureBackup = async () => {
      m.calls.push({ fn: 'ensureBackup', args: [] })
      return key
    }
    show('/messages', m)
    fireEvent.click(await screen.findByRole('button', { name: /start over with new keys/ }))
    fireEvent.click(screen.getByRole('button', { name: 'start over' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'your recovery key' })
    expect(m.calls.find((c) => c.fn === 'register')?.args).toEqual([{ resetIdentity: true }])
    expect(m.calls.some((c) => c.fn === 'ensureBackup')).toBe(true)
    expect(screen.getByLabelText('recovery key').textContent).toBe(formatRecoveryKey(key))
    fireEvent.click(within(dialog).getByRole('button', { name: 'I saved it' }))
    expect(await screen.findByText('Bob')).toBeTruthy()
  })

  it('sets up from the backup section, and says when one is already set up', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openBackupSection()
    fireEvent.click(screen.getByRole('button', { name: 'set up backup' }))
    expect(await screen.findByText('a backup is already set up')).toBeTruthy()
    expect(m.calls.some((c) => c.fn === 'ensureBackup')).toBe(true)
  })

  it('restores history into this (linked) device from the backup section with the recovery key (#214)', async () => {
    const key = new Uint8Array(32).fill(9)
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openBackupSection()
    fireEvent.change(screen.getByLabelText('recovery key to restore with'), {
      target: { value: formatRecoveryKey(key) },
    })
    fireEvent.click(screen.getByRole('button', { name: 'restore history' }))
    // No file chosen: the blob comes from the server (source undefined).
    await waitFor(() =>
      expect(m.calls.find((c) => c.fn === 'restoreHistory')?.args).toEqual([key, undefined]),
    )
    expect(await screen.findByText(/history restored from the backup/)).toBeTruthy()
    expect(screen.getByText(/using: server backup/)).toBeTruthy()
  })

  it('restores history from a picked backup file too (#214)', async () => {
    const key = new Uint8Array(32).fill(10)
    const bytes = new Uint8Array([5, 6, 7])
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openBackupSection()
    fireEvent.change(screen.getByLabelText('recovery key to restore with'), {
      target: { value: formatRecoveryKey(key) },
    })
    fireEvent.change(screen.getByLabelText('backup file to restore history from'), {
      target: { files: [new File([bytes], 'topics-dm-backup.tdbkup')] },
    })
    // The source hint names the picked file before the restore runs (#214 R1 n2).
    expect(screen.getByText(/using: topics-dm-backup\.tdbkup/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'restore history' }))
    await waitFor(() =>
      expect(m.calls.find((c) => c.fn === 'restoreHistory')?.args).toEqual([key, bytes]),
    )
    // The input is cleared after the restore, so the next one uses the server
    // backup again (#214 R1 m2).
    expect((screen.getByLabelText('backup file to restore history from') as HTMLInputElement).value).toBe('')
    expect(screen.getByText(/using: server backup/)).toBeTruthy()
  })

  it('downloads the backup file', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.downloadBackup = async () => {
      m.calls.push({ fn: 'downloadBackup', args: [] })
      return new Uint8Array([1, 2, 3])
    }
    const createObjectURL = vi.fn(() => 'blob:fake')
    const revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const had = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL }
    Object.assign(URL, { createObjectURL, revokeObjectURL })
    try {
      show('/messages', m)
      await screen.findByText('Bob')
      await openBackupSection()
      fireEvent.click(screen.getByRole('button', { name: 'download backup file' }))
      await waitFor(() => expect(m.calls.some((c) => c.fn === 'downloadBackup')).toBe(true))
      expect(createObjectURL).toHaveBeenCalledOnce()
      expect(click).toHaveBeenCalledOnce()
      // Revoked a tick after the click, not in the same tick (#81 L7).
      await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake'))
    } finally {
      click.mockRestore()
      Object.assign(URL, had)
    }
  })

  it('changes the recovery key only after confirming, and shows the new one once (#81 L2)', async () => {
    const oldKey = new Uint8Array(32).fill(5)
    const newKey = new Uint8Array(32).fill(1)
    const m = fake({ state: 'ready', deviceId: 1 })
    m.rotateBackupKey = async (k) => {
      m.calls.push({ fn: 'rotateBackupKey', args: [k] })
      return newKey
    }
    show('/messages', m)
    await screen.findByText('Bob')
    await openBackupSection()
    fireEvent.change(screen.getByLabelText('current recovery key', { selector: 'input' }), {
      target: { value: formatRecoveryKey(oldKey) },
    })
    fireEvent.click(screen.getByRole('button', { name: 'change recovery key…' }))
    expect(m.calls.some((c) => c.fn === 'rotateBackupKey')).toBe(false)
    const confirm = await screen.findByRole('alertdialog', { name: 'change recovery key' })
    expect(confirm.textContent).toMatch(/other devices must join with the new key/i)
    fireEvent.click(within(confirm).getByRole('button', { name: 'change recovery key' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'your recovery key' })
    expect(screen.getByLabelText('recovery key').textContent).toBe(formatRecoveryKey(newKey))
    expect(m.calls.find((c) => c.fn === 'rotateBackupKey')?.args).toEqual([oldKey])
    fireEvent.click(within(dialog).getByRole('button', { name: 'I saved it' }))
    expect(screen.queryByRole('alertdialog', { name: 'your recovery key' })).toBeNull()
  })

  it('joins with the recovery key from the backup section (#81 L2)', async () => {
    const key = new Uint8Array(32).fill(6)
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openBackupSection()
    fireEvent.change(screen.getByLabelText('recovery key to join with', { selector: 'input' }), {
      target: { value: formatRecoveryKey(key) },
    })
    fireEvent.click(screen.getByRole('button', { name: 'join with recovery key' }))
    expect(await screen.findByText(/joined the account/)).toBeTruthy()
    expect(m.calls.find((c) => c.fn === 'joinBackup')?.args).toEqual([key])
  })

  it('deletes the backup only after confirming, saying what other devices lose (#81 L2)', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openBackupSection()
    fireEvent.click(screen.getByRole('button', { name: 'delete backup…' }))
    expect(m.calls.some((c) => c.fn === 'deleteBackup')).toBe(false)
    const confirm = screen.getByRole('alertdialog', { name: 'delete backup' })
    expect(confirm.textContent).toMatch(/other devices can't back up/)
    fireEvent.click(within(confirm).getByRole('button', { name: 'delete backup' }))
    expect(await screen.findByText('the backup was deleted')).toBeTruthy()
    expect(m.calls.some((c) => c.fn === 'deleteBackup')).toBe(true)
  })

  it('replaces the backup only after confirming it deletes the old one', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openBackupSection()
    fireEvent.click(screen.getByRole('button', { name: 'replace backup…' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'replace backup' })
    expect(confirm.textContent).toMatch(/deleted with no merge/)
    fireEvent.click(within(confirm).getByRole('button', { name: 'replace backup' }))
    await waitFor(() => expect(m.calls.some((c) => c.fn === 'replaceBackup')).toBe(true))
  })

  it('uploads the backup at most once per window, the window a max wait, not a trailing debounce (#81 L1)', async () => {
    const saved = dmBackup.uploadAfter
    dmBackup.uploadAfter = 150
    try {
      const m = fake({ state: 'ready', deviceId: 1 })
      show('/messages', m)
      await waitFor(() => expect(fetches(m)).toBe(1))
      // Nothing changed since the last upload: no upload.
      await new Promise((r) => setTimeout(r, 200))
      expect(m.calls.some((c) => c.fn === 'uploadBackup')).toBe(false)
      // A message arrives: the upload is due one window after the change.
      const got = msg(BOB, 'back me up', 50)
      m.convs.set(BOB, [got])
      act(() => m.push({ ...empty(), received: [got] }))
      await new Promise((r) => setTimeout(r, 60))
      expect(m.calls.some((c) => c.fn === 'uploadBackup')).toBe(false) // not yet due
      // A second message inside the window does not push the upload back:
      // at t0+180 it has fired (max wait from the first change at t0), where
      // a trailing debounce would fire only at t0+210.
      act(() => m.push({ ...empty(), received: [msg(BOB, 'and me', 51)] }))
      await new Promise((r) => setTimeout(r, 120))
      expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(1)
      // At most one per window: a message right after waits for the next
      // (due at max(pendingAt, lastUploadAt) + window).
      act(() => m.push({ ...empty(), received: [msg(BOB, 'third', 52)] }))
      await new Promise((r) => setTimeout(r, 60))
      expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(1)
      await waitFor(() => expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(2), { timeout: 300 })
    } finally {
      dmBackup.uploadAfter = saved
    }
  })

  it('flushes a pending upload when a messages page opens again, not while none is open (#81 L1)', async () => {
    const saved = dmBackup.uploadAfter
    dmBackup.uploadAfter = 60
    try {
      const m = fake({ state: 'ready', deviceId: 1 })
      show('/messages', m)
      await waitFor(() => expect(fetches(m)).toBe(1))
      const got = msg(BOB, 'back me up', 50)
      m.convs.set(BOB, [got])
      act(() => m.push({ ...empty(), received: [got] }))
      // Leave before the window ends: no upload while no messages page is open.
      await new Promise((r) => setTimeout(r, 20))
      fireEvent.click(screen.getByRole('link', { name: 'elsewhere' }))
      await screen.findByText('another page')
      await new Promise((r) => setTimeout(r, 100))
      expect(m.calls.some((c) => c.fn === 'uploadBackup')).toBe(false)
      // Back on a messages page: the loop start flushes the pending upload.
      fireEvent.click(screen.getByRole('link', { name: 'back to messages' }))
      await screen.findByText('Bob')
      await waitFor(() => expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(1), { timeout: 500 })
    } finally {
      dmBackup.uploadAfter = saved
    }
  })

  it('schedules an upload after a send too (#81 L1)', async () => {
    const saved = dmBackup.uploadAfter
    dmBackup.uploadAfter = 50
    try {
      const m = fake({ state: 'ready', deviceId: 1 })
      show(`/messages/${encodeURIComponent(BOB)}`, m)
      const box = (await screen.findByLabelText('message to Bob')) as HTMLTextAreaElement
      await waitFor(() => expect(box.disabled).toBe(false))
      fireEvent.change(box, { target: { value: 'hi' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => expect(m.calls.some((c) => c.fn === 'sendText')).toBe(true))
      // The send kicked the backup check: due one window later.
      await waitFor(() => expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(1), { timeout: 500 })
    } finally {
      dmBackup.uploadAfter = saved
    }
  })

  it('shows a notice when the upload says the server backup was sealed with a different key (#81 L2)', async () => {
    const saved = dmBackup.uploadAfter
    dmBackup.uploadAfter = 40
    try {
      const m = fake({ state: 'ready', deviceId: 1 })
      let fail = true
      m.uploadBackup = async () => {
        m.calls.push({ fn: 'uploadBackup', args: [] })
        if (fail) {
          fail = false // a failed upload leaves the backup dirty
          throw new Error('the server’s backup was sealed with a different key; join this device with the current recovery key, or restore from it')
        }
        m.backup.pendingAt = null
        m.backup.lastUploadAt = Date.now()
        return 1
      }
      show('/messages', m)
      await waitFor(() => expect(fetches(m)).toBe(1))
      const got = msg(BOB, 'hi', 50)
      m.convs.set(BOB, [got])
      act(() => m.push({ ...empty(), received: [got] }))
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toMatch(/sealed with a different key/)
      expect(alert.textContent).toMatch(/join with the current recovery key/i)
      // Dismissable.
      fireEvent.click(within(alert).getByRole('button', { name: 'ok' }))
      expect(screen.queryByRole('alert')).toBeNull()
      // Stopped on the mismatch: no retry until the key changes (#81 N1).
      await new Promise((r) => setTimeout(r, 100))
      expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(1)
    } finally {
      dmBackup.uploadAfter = saved
    }
  })

  it('backs off after a failed upload instead of retrying at once (#81 N1)', async () => {
    const saved = dmBackup.uploadAfter
    dmBackup.uploadAfter = 100
    try {
      const m = fake({ state: 'ready', deviceId: 1 })
      m.uploadBackup = async () => {
        m.calls.push({ fn: 'uploadBackup', args: [Date.now()] }) // fails; stays dirty
        throw new APIError(503, 'busy', 'TooManyRequests')
      }
      show('/messages', m)
      await waitFor(() => expect(fetches(m)).toBe(1))
      const got = msg(BOB, 'hi', 50)
      m.convs.set(BOB, [got])
      act(() => m.push({ ...empty(), received: [got] }))
      // The upload fires at the end of the window and fails; the retry waits
      // at least the window again — a tight loop would retry within ms.
      await waitFor(() => expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(2), { timeout: 1500 })
      const [t1, t2] = m.calls.filter((c) => c.fn === 'uploadBackup').map((c) => c.args[0] as number)
      expect(t2 - t1).toBeGreaterThanOrEqual(50) // half the window; a tight loop is ~0
    } finally {
      dmBackup.uploadAfter = saved
    }
  })

  it('stops uploading on a different-key server blob until the key changes (join/setup/replace), showing a notice (#81 N1/L2)', async () => {
    const saved = dmBackup.uploadAfter
    dmBackup.uploadAfter = 60
    try {
      const m = fake({ state: 'ready', deviceId: 1 })
      m.uploadBackup = async () => {
        m.calls.push({ fn: 'uploadBackup', args: [] })
        if (m.backup.key === 'k1') {
          throw new Error('the server’s backup was sealed with a different key; join this device with the current recovery key, or restore from it')
        }
        m.backup.pendingAt = null
        m.backup.lastUploadAt = Date.now()
        return 1
      }
      show('/messages', m)
      await waitFor(() => expect(fetches(m)).toBe(1))
      const got = msg(BOB, 'hi', 50)
      m.convs.set(BOB, [got])
      act(() => m.push({ ...empty(), received: [got] }))
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toMatch(/sealed with a different key/)
      await waitFor(() => expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(1), { timeout: 300 })
      // No retry while the stored key is still the mismatching one, even
      // past the window.
      await new Promise((r) => setTimeout(r, 150))
      expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(1)
      // A join changed the stored key: the next change uploads again.
      m.backup.key = 'k2'
      act(() => m.push({ ...empty(), received: [msg(BOB, 'again', 51)] }))
      await waitFor(() => expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(2), { timeout: 400 })
    } finally {
      dmBackup.uploadAfter = saved
    }
  })

  it('honours Retry-After on a 503 over the window backoff (#81 O1)', async () => {
    const saved = dmBackup.uploadAfter
    dmBackup.uploadAfter = 60
    try {
      const m = fake({ state: 'ready', deviceId: 1 })
      m.uploadBackup = async () => {
        m.calls.push({ fn: 'uploadBackup', args: [Date.now()] })
        const e = new APIError(503, 'busy', 'TooManyRequests')
        e.retryAfterMs = 250
        throw e
      }
      show('/messages', m)
      await waitFor(() => expect(fetches(m)).toBe(1))
      const got = msg(BOB, 'hi', 50)
      m.convs.set(BOB, [got])
      act(() => m.push({ ...empty(), received: [got] }))
      // Fires at the end of the window and fails; the retry gap is the
      // Retry-After (250 ms), not the window backoff (60 ms) alone.
      await waitFor(() => expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(2), { timeout: 1500 })
      const [t1, t2] = m.calls.filter((c) => c.fn === 'uploadBackup').map((c) => c.args[0] as number)
      expect(t2 - t1).toBeGreaterThanOrEqual(150)
    } finally {
      dmBackup.uploadAfter = saved
    }
  })

  it('resets the failure backoff after a successful upload (#81 O1)', async () => {
    const saved = dmBackup.uploadAfter
    dmBackup.uploadAfter = 50
    try {
      const m = fake({ state: 'ready', deviceId: 1 })
      let n = 0
      m.uploadBackup = async () => {
        n++
        m.calls.push({ fn: 'uploadBackup', args: [Date.now()] })
        if (n === 3) {
          m.backup.pendingAt = null
          m.backup.lastUploadAt = Date.now()
          return 1
        }
        throw new APIError(503, 'busy', 'TooManyRequests')
      }
      show('/messages', m)
      await waitFor(() => expect(fetches(m)).toBe(1))
      const got = msg(BOB, 'hi', 50)
      m.convs.set(BOB, [got])
      act(() => m.push({ ...empty(), received: [got] }))
      // Attempts 1 and 2 fail (backoff 50, then 100); attempt 3 succeeds and
      // resets the backoff.
      await waitFor(() => expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(3), { timeout: 1500 })
      // A later failure (attempt 4) retries one window later (50 ms), not
      // the 200 ms an un-reset backoff would give.
      act(() => m.push({ ...empty(), received: [msg(BOB, 'again', 51)] }))
      await waitFor(() => expect(m.calls.filter((c) => c.fn === 'uploadBackup')).toHaveLength(5), { timeout: 1500 })
      const ts = m.calls.filter((c) => c.fn === 'uploadBackup').map((c) => c.args[0] as number)
      expect(ts[4] - ts[3]).toBeLessThan(120)
    } finally {
      dmBackup.uploadAfter = saved
    }
  })
})

describe('devices UI (vibe-topics #155 part 2d-1)', () => {
  const openDevicesSection = async () => {
    const details = (await screen.findByText('devices')).closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
  }

  it('lists the account’s devices when opened, marking this browser, and not before', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    expect(m.calls.some((c) => c.fn === 'listDevices')).toBe(false)
    await openDevicesSection()
    expect(await screen.findByText(/device 1 · added 2026-11-01/)).toBeTruthy()
    expect(screen.getByText('this browser')).toBeTruthy()
    expect(screen.getByText(/device 2 · added 2026-11-20 · last seen 2026-11-29/)).toBeTruthy()
    expect(m.calls.filter((c) => c.fn === 'listDevices')).toHaveLength(1)
  })

  it('removes another device only after confirming, saying what it loses, then lists again', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openDevicesSection()
    await screen.findByText(/device 2 ·/)
    fireEvent.click(screen.getByRole('button', { name: 'remove device 2' }))
    expect(m.calls.some((c) => c.fn === 'removeDevice')).toBe(false)
    const confirm = await screen.findByRole('alertdialog', { name: 'confirm removing device 2' })
    expect(confirm.textContent).toMatch(/inbox and prekeys on the server are deleted/)
    fireEvent.click(within(confirm).getByRole('button', { name: 'remove device 2' }))
    expect(await screen.findByText('device 2 was removed')).toBeTruthy()
    expect(m.calls.find((c) => c.fn === 'removeDevice')?.args).toEqual([2])
    // The list is fetched again and no longer shows device 2.
    await waitFor(() => expect(m.calls.filter((c) => c.fn === 'listDevices').length).toBeGreaterThanOrEqual(2))
    await waitFor(() => expect(screen.queryByText(/device 2 ·/)).toBeNull())
    expect(screen.getByText(/device 1 ·/)).toBeTruthy()
  })

  it('removes this browser after a stronger confirm, and shows the restore gate again', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openDevicesSection()
    await screen.findByText(/device 1 ·/)
    fireEvent.click(screen.getByRole('button', { name: 'remove device 1' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'confirm removing device 1' })
    expect(confirm.textContent).toMatch(/deleted from this browser/)
    fireEvent.click(within(confirm).getByRole('button', { name: 'remove device 1' }))
    await waitFor(() => expect(m.calls.some((c) => c.fn === 'removeDevice' && c.args[0] === 1)).toBe(true))
    // The vault is gone: the gate offers restoring with the recovery key.
    expect(await screen.findByText(/message keys are on another device/)).toBeTruthy()
  })

  it('fetches the device list again when the account’s device list changes (design §6)', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openDevicesSection()
    await screen.findByText(/device 2 ·/)
    const before = m.calls.filter((c) => c.fn === 'listDevices').length
    act(() => m.push({ ...empty(), ownDevicesChanged: true }))
    expect(await screen.findByText(/check the devices list below/)).toBeTruthy()
    await waitFor(() => expect(m.calls.filter((c) => c.fn === 'listDevices').length).toBeGreaterThan(before))
  })

  it('fetches the device list on every change while the notice is still showing (#82 K3)', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openDevicesSection()
    await screen.findByText(/device 2 ·/)
    const base = m.calls.filter((c) => c.fn === 'listDevices').length
    act(() => m.push({ ...empty(), ownDevicesChanged: true }))
    await waitFor(() => expect(m.calls.filter((c) => c.fn === 'listDevices').length).toBe(base + 1))
    // A second change before the notice is dismissed fetches again too.
    act(() => m.push({ ...empty(), ownDevicesChanged: true }))
    await waitFor(() => expect(m.calls.filter((c) => c.fn === 'listDevices').length).toBe(base + 2))
  })

  it('says a self-removal flushes a pending backup first, and plainly when there is none (#82 K1)', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openDevicesSection()
    await screen.findByText(/device 1 ·/)
    fireEvent.click(screen.getByRole('button', { name: 'remove device 1' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'confirm removing device 1' })
    expect(confirm.textContent).toMatch(/flushed first/)
    fireEvent.click(within(confirm).getByRole('button', { name: 'cancel' }))
    // Without a backup, the confirm says the history can't be restored.
    m.backupSet = false
    act(() => m.push({ ...empty(), ownDevicesChanged: true })) // re-load the section
    await waitFor(() => expect(m.calls.filter((c) => c.fn === 'hasBackup').length).toBeGreaterThanOrEqual(2))
    fireEvent.click(screen.getByRole('button', { name: 'remove device 1' }))
    const confirm2 = await screen.findByRole('alertdialog', { name: 'confirm removing device 1' })
    expect(confirm2.textContent).toMatch(/No backup is set up/)
    expect(confirm2.textContent).toMatch(/can’t be restored/)
  })

  it('stops a self-removal when it fails (e.g. the pending upload), showing the error (#82 K1)', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.removeDevice = async (id) => {
      m.calls.push({ fn: 'removeDevice', args: [id] })
      throw new Error('the pending backup upload failed')
    }
    show('/messages', m)
    await screen.findByText('Bob')
    await openDevicesSection()
    await screen.findByText(/device 1 ·/)
    fireEvent.click(screen.getByRole('button', { name: 'remove device 1' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'confirm removing device 1' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'remove device 1' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/pending backup upload failed/)
    // Not removed: still ready, still listed, no restore gate.
    expect(screen.getByText('Bob')).toBeTruthy()
    expect(screen.getByText(/device 1 ·/)).toBeTruthy()
    expect(screen.queryByText(/message keys are on another device/)).toBeNull()
  })

  it('applies only the latest device-list response when loads overlap (#82 R1 L1)', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    // Every listDevices call pends until the test resolves it, in any order.
    const resolvers: ((l: DeviceList) => void)[] = []
    m.listDevices = (() => {
      m.calls.push({ fn: 'listDevices', args: [] })
      return new Promise<DeviceList>((r) => resolvers.push(r))
    }) as DmCore['listDevices']
    show('/messages', m)
    await screen.findByText('Bob')
    await openDevicesSection() // load #1
    act(() => m.push({ ...empty(), ownDevicesChanged: true })) // load #2, from the notice
    await waitFor(() => expect(m.calls.filter((c) => c.fn === 'listDevices')).toHaveLength(2))
    // The newer answer lands first, without device 2.
    act(() =>
      resolvers[1]({ deviceListVersion: 2, devices: [{ deviceId: 1, createdAt: '2026-11-01', lastSeenAt: '2026-11-30' }] }),
    )
    expect(await screen.findByText(/device 1 ·/)).toBeTruthy()
    expect(screen.queryByText(/device 2 ·/)).toBeNull()
    // The stale answer lands last: it must not overwrite the fresh list.
    act(() => resolvers[0]({ deviceListVersion: 1, devices: m.deviceList.map((d) => ({ ...d })) }))
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByText(/device 2 ·/)).toBeNull()
    expect(screen.getByText(/device 1 ·/)).toBeTruthy()
  })

  it('shows an error and keeps the list when a removal fails (#82 R1 L3)', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.removeDevice = async (id) => {
      m.calls.push({ fn: 'removeDevice', args: [id] })
      throw new Error('the PDS is busy')
    }
    show('/messages', m)
    await screen.findByText('Bob')
    await openDevicesSection()
    await screen.findByText(/device 2 ·/)
    fireEvent.click(screen.getByRole('button', { name: 'remove device 2' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'confirm removing device 2' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'remove device 2' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/the PDS is busy/)
    // The device is still listed, and the confirm is closed.
    expect(screen.getByText(/device 2 ·/)).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('shows an error when the device list fails to load', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.listDevices = async () => {
      m.calls.push({ fn: 'listDevices', args: [] })
      throw new Error('offline')
    }
    show('/messages', m)
    await screen.findByText('Bob')
    await openDevicesSection()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/offline/)
  })
})

describe('unread counts (vibe-topics #155 part 2d-2)', () => {
  it('shows a badge per unread conversation, cleared by opening the thread, and counts arrivals while open', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.convs.set(BOB, [msg(BOB, 'hi', 10), msg(BOB, 'again', 20)])
    show('/messages', m)
    // Two unread from Bob, none from Carol.
    expect(await screen.findByText('2 new')).toBeTruthy()
    expect(screen.getByLabelText('2 unread messages')).toBeTruthy()
    // A message arriving while the list is open bumps the badge.
    const got = msg(BOB, 'ping', 50)
    m.convs.set(BOB, [...(m.convs.get(BOB) ?? []), got])
    act(() => m.push({ ...empty(), received: [got] }))
    expect(await screen.findByText('3 new')).toBeTruthy()
    // Opening the thread marks it read…
    fireEvent.click(screen.getByText('Bob'))
    await waitFor(() => expect(m.calls.some((c) => c.fn === 'markRead' && c.args[0] === BOB)).toBe(true))
    // …and back on the list, once its counts re-read, the badge is gone.
    const beforeBack = m.calls.filter((c) => c.fn === 'unreadCounts').length
    fireEvent.click(await screen.findByText('back to messages'))
    await waitFor(() => expect(m.calls.filter((c) => c.fn === 'unreadCounts').length).toBeGreaterThan(beforeBack))
    await screen.findByText('Bob')
    expect(screen.queryByText(/new$/)).toBeNull()
  })

  it('marks the thread read when a message arrives while it is open', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.convs.set(BOB, [msg(BOB, 'hi', 10)])
    show(`/messages/${encodeURIComponent(BOB)}`, m)
    await screen.findByText('hi')
    await waitFor(() => expect(m.calls.some((c) => c.fn === 'markRead')).toBe(true))
    // The conversation the effect just loaded is passed in (#83 U3).
    expect(m.calls.find((c) => c.fn === 'markRead')?.args).toEqual([BOB, 1])
    const reads = m.calls.filter((c) => c.fn === 'markRead').length
    // A new message while the thread is open: read again, and only once more.
    const got = msg(BOB, 'there', 60)
    m.convs.set(BOB, [...(m.convs.get(BOB) ?? []), got])
    act(() => m.push({ ...empty(), received: [got] }))
    expect(await screen.findByText('there')).toBeTruthy()
    await waitFor(() => expect(m.calls.filter((c) => c.fn === 'markRead').length).toBeGreaterThan(reads))
    // Settled: no further markRead calls.
    const settled = m.calls.filter((c) => c.fn === 'markRead').length
    await new Promise((r) => setTimeout(r, 50))
    expect(m.calls.filter((c) => c.fn === 'markRead').length).toBe(settled)
  })

  it('does not mark a thread read while the tab is hidden (#83 U2)', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.convs.set(BOB, [msg(BOB, 'hi', 10)])
    let hidden = true
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') })
    try {
      show(`/messages/${encodeURIComponent(BOB)}`, m)
      await screen.findByText('hi')
      await new Promise((r) => setTimeout(r, 50))
      // Hidden: arrivals are not marked read.
      expect(m.calls.some((c) => c.fn === 'markRead')).toBe(false)
      // Becoming visible marks the conversation read.
      hidden = false
      fireEvent(document, new Event('visibilitychange'))
      await waitFor(() => expect(m.calls.some((c) => c.fn === 'markRead' && c.args[0] === BOB)).toBe(true))
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState
    }
  })
})

describe('ThreadPage', () => {
  it('shows the conversation and sends', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.convs.set(BOB, [msg(BOB, 'hello <b>there</b>', 10)])
    show(`/messages/${encodeURIComponent(BOB)}`, m)
    // Text, never markup.
    expect(await screen.findByText('hello <b>there</b>')).toBeTruthy()
    const box = await screen.findByLabelText('message to Bob')
    await waitFor(() => expect((box as HTMLTextAreaElement).disabled).toBe(false))
    fireEvent.change(box, { target: { value: '  hi bob  ' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(await screen.findByText('hi bob')).toBeTruthy()
    expect(m.calls.find((c) => c.fn === 'sendText')?.args).toEqual([BOB, 'hi bob'])
    expect((box as HTMLTextAreaElement).value).toBe('')
  })

  it('pauses on a changed identity until the new safety number is accepted', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show(`/messages/${encodeURIComponent(BOB)}`, m)
    const box = (await screen.findByLabelText('message to Bob')) as HTMLTextAreaElement
    await waitFor(() => expect(box.disabled).toBe(false))
    m.changed.add(BOB)
    fireEvent.change(box, { target: { value: 'hi' } })
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    const banner = await screen.findByRole('alert')
    expect(banner.textContent).toMatch(/Bob's safety number changed/)
    expect(box.disabled).toBe(true)
    fireEvent.click(within(banner).getByRole('button', { name: /show the new safety number/ }))
    fireEvent.click(await within(banner).findByRole('button', { name: /accept/ }))
    await waitFor(() => expect(box.disabled).toBe(false))
    expect(m.calls.find((c) => c.fn === 'acceptIdentity')?.args).toEqual([BOB, 'NEWKEY', [BOB, CAROL]])
    expect(screen.queryByText(/safety number changed/)).toBeNull()
  })

  it("won't write to someone who isn't a connection", async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show(`/messages/${encodeURIComponent('did:plc:stranger')}`, m)
    expect(await screen.findByText(/isn't one/)).toBeTruthy()
    expect((screen.getByLabelText(/^message to/) as HTMLTextAreaElement).disabled).toBe(true)
  })

  it('shows the safety number on request', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show(`/messages/${encodeURIComponent(BOB)}`, m)
    const details = (await screen.findByText('safety number')).closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
    expect((await screen.findByLabelText(/^safety number 01234/)).querySelectorAll('span')).toHaveLength(12)
  })
})

describe('a stored message with an out-of-range time (#78 R1 U1)', () => {
  it('still renders, without the time', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    m.convs.set(BOB, [{ ...msg(BOB, 'boom', 10), sentAt: 1e300 }, msg(BOB, 'after', 20)])
    const { container } = show(`/messages/${encodeURIComponent(BOB)}`, m)
    expect(await screen.findByText('boom')).toBeTruthy()
    expect(screen.getByText('after')).toBeTruthy()
    expect(container.querySelectorAll('.dm-msg time')).toHaveLength(1)
  })
})

describe('the receive loop (#78 R1 U2)', () => {
  it('keeps one long-poll across page changes, and shows what it receives', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    fireEvent.click(await screen.findByText('Bob'))
    await screen.findByLabelText('message to Bob')
    await waitFor(() => expect(fetches(m)).toBe(1))
    expect(m.signals[0]?.aborted).toBe(false)
    const got = msg(BOB, 'while switching', 50)
    m.convs.set(BOB, [got])
    act(() => m.push({ ...empty(), received: [got] }))
    expect(await screen.findByText('while switching')).toBeTruthy()
  })

  it('aborts the long-poll when no messages page is open', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await waitFor(() => expect(fetches(m)).toBe(1))
    fireEvent.click(screen.getByText('elsewhere'))
    await screen.findByText('another page')
    expect(m.signals[0]?.aborted).toBe(true)
    // And none starts again until one is.
    await new Promise((r) => setTimeout(r, 20))
    expect(fetches(m)).toBe(1)
  })
})

describe('contacts (#78 R1 U3)', () => {
  it("doesn't poll until the contacts are read, and retries a failed read", async () => {
    const saved = dmRetry.contacts
    dmRetry.contacts = 300
    try {
      contactsFail = 1
      const m = fake({ state: 'ready', deviceId: 1 })
      show('/messages', m)
      await waitFor(() => expect(contactReads).toBe(1))
      await new Promise((r) => setTimeout(r, 100))
      expect(fetches(m)).toBe(0)
      expect(screen.queryByText('Bob')).toBeNull()
      expect(await screen.findByText('Bob')).toBeTruthy()
      expect(contactReads).toBe(2)
      await waitFor(() => expect(fetches(m)).toBe(1))
      expect(m.calls.find((c) => c.fn === 'fetch')?.args[0]).toEqual([BOB, CAROL])
    } finally {
      dmRetry.contacts = saved
    }
  })

  it('reads them again after a connection change', async () => {
    show('/messages', fake({ state: 'ready', deviceId: 1 }))
    await screen.findByText('Bob')
    pages = [[{ did: CAROL, name: 'Carol' }, { did: DAVE, name: 'Dave' }]]
    act(() => {
      window.dispatchEvent(new Event(CONNECTIONS_CHANGED))
    })
    expect(await screen.findByText('Dave')).toBeTruthy()
    expect(screen.queryByText('Bob')).toBeNull()
  })

  it('finds a held sender past the shown contacts', async () => {
    // 200 shown contacts, then Dave on a later page.
    const many = Array.from({ length: 200 }, (_, i) => ({ did: `did:plc:p${i}`, name: `P${i}` }))
    pages = [many.slice(0, 100), many.slice(100), [{ did: DAVE, name: 'Dave' }]]
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('P0')
    expect(screen.queryByText('Dave')).toBeNull()
    m.addUnknown(DAVE, msg(DAVE, 'from dave', 60))
    act(() => m.push({ ...empty(), unknownSenders: 1 }))
    expect(await screen.findByText('from dave')).toBeTruthy()
    expect(screen.getByText('Dave')).toBeTruthy()
    expect(m.unknown.size).toBe(0)
  })

  it("doesn't rescan all contacts while the held senders haven't grown (#78 R2 X1)", async () => {
    // Two pages of contacts; the held sender matches none (they disconnected).
    pages = [[{ did: BOB, name: 'Bob' }], [{ did: CAROL, name: 'Carol' }]]
    const m = fake({ state: 'ready', deviceId: 1 })
    m.addUnknown(DAVE, msg(DAVE, 'boo', 60))
    show('/messages', m)
    await screen.findByText('Bob')
    await waitFor(() => expect(fetches(m)).toBe(1))
    // The first visit: 2 reads for the list, 2 for one full scan.
    await waitFor(() => expect(contactReads).toBe(4))
    // Another unknown-sender report with nothing new held: no rescan.
    act(() => m.push({ ...empty(), unknownSenders: 1 }))
    await new Promise((r) => setTimeout(r, 50))
    expect(contactReads).toBe(4)
    // A new held sender: scanned again.
    m.addUnknown('did:plc:ghost', msg('did:plc:ghost', 'boo2', 61))
    act(() => m.push({ ...empty(), unknownSenders: 1 }))
    await waitFor(() => expect(contactReads).toBe(6))
    // A connection change resets the mark: the next report scans again.
    act(() => {
      window.dispatchEvent(new Event(CONNECTIONS_CHANGED))
    })
    await waitFor(() => expect(contactReads).toBe(8))
    act(() => m.push({ ...empty(), unknownSenders: 1 }))
    await waitFor(() => expect(contactReads).toBe(10))
  })

  it('rescans for a hold that arrives while a scan is running (#78 R3 Y1)', async () => {
    // Two pages; a held sender matches no contact.
    pages = [[{ did: BOB, name: 'Bob' }], [{ did: CAROL, name: 'Carol' }]]
    const m = fake({ state: 'ready', deviceId: 1 })
    m.addUnknown(DAVE, msg(DAVE, 'ghost', 60))
    show('/messages', m)
    await screen.findByText('Bob')
    await waitFor(() => expect(contactReads).toBe(4)) // the list, plus one full scan
    // A new hold starts a scan; hold the scan after the first page.
    m.addUnknown('did:plc:ghost2', msg('did:plc:ghost2', 'ghost2', 61))
    gate = { cursor: '1', release: () => {} }
    act(() => m.push({ ...empty(), unknownSenders: 1 }))
    await waitFor(() => expect(contactReads).toBe(6)) // blocked on the second page
    // Bob (on the page already read) sends while the scan is held up.
    m.addUnknown(BOB, msg(BOB, 'mid-scan', 62))
    act(() => m.push({ ...empty(), unknownSenders: 1 }))
    gate.release()
    gate = null
    // The rerun the report asked for scans again and files Bob's message.
    expect(await screen.findByText('mid-scan')).toBeTruthy()
    expect(m.unknown.has(BOB)).toBe(false)
    expect(m.unknown.size).toBe(2) // the two ghosts stay held
    await waitFor(() => expect(contactReads).toBe(8))
  })

  it('files a new hold even when the held count is back at the last scan’s start (#78 T1)', async () => {
    // 200 shown contacts, then Carol and Eve past them. A ghost no contact
    // names stays held; the first full scan files Carol, so the held count
    // falls — then a third hold brings it right back.
    const many = Array.from({ length: 200 }, (_, i) => ({ did: `did:plc:p${i}`, name: `P${i}` }))
    pages = [many.slice(0, 100), many.slice(100), [{ did: CAROL, name: 'Carol' }, { did: EVE, name: 'Eve' }]]
    const m = fake({ state: 'ready', deviceId: 1 })
    m.addUnknown('did:plc:ghost', msg('did:plc:ghost', 'ghost', 60))
    m.addUnknown(CAROL, msg(CAROL, 'from carol', 61))
    show('/messages', m)
    await screen.findByText('P0')
    // The first scan pages past the shown 200 and files Carol.
    expect(await screen.findByText('from carol')).toBeTruthy()
    await waitFor(() => expect(contactReads).toBe(5)) // 2 for the list + 3 for the scan
    expect(m.unknown.has(CAROL)).toBe(false)
    expect(m.unknown.size).toBe(1) // only the ghost
    // Eve's hold brings the held count back to where that scan started (2):
    // a count-based mark skips the scan and her message stays held. The
    // ever-growing mark doesn't.
    m.addUnknown(EVE, msg(EVE, 'from eve', 62))
    act(() => m.push({ ...empty(), unknownSenders: 1 }))
    expect(await screen.findByText('from eve')).toBeTruthy()
    expect(m.unknown.size).toBe(1) // still only the ghost
    await waitFor(() => expect(contactReads).toBe(8))
  })

  it('opens a conversation with a contact past the shown ones', async () => {
    connected = { [DAVE]: ['ROLE_PROFESSIONAL'] }
    const m = fake({ state: 'ready', deviceId: 1 })
    show(`/messages/${encodeURIComponent(DAVE)}`, m)
    const box = (await screen.findByLabelText('message to Dave')) as HTMLTextAreaElement
    await waitFor(() => expect(box.disabled).toBe(false))
    expect(screen.queryByText(/isn't one/)).toBeNull()
  })
})

describe('device linking UI (vibe-topics #205)', () => {
  const openSection = async (summary: string | RegExp) => {
    const details = (await screen.findByText(summary)).closest('details')!
    details.open = true
    fireEvent(details, new Event('toggle'))
  }

  it('shows a one-time QR code with the code, and cancels it (or all pending)', async () => {
    const m = fake({ state: 'ready', deviceId: 1 })
    show('/messages', m)
    await screen.findByText('Bob')
    await openSection('link a new device')
    fireEvent.click(await screen.findByRole('button', { name: 'show a link code' }))
    // qrcode was asked for the code, and the code is shown for manual entry.
    const img = await screen.findByAltText('link QR code')
    expect(img.getAttribute('src')).toContain(`qr:${encodeURIComponent('topics://dm-link/v1/QUJD')}`)
    expect(screen.getByLabelText('link code').textContent).toBe('topics://dm-link/v1/QUJD')
    expect(screen.getByText(/expires in \d+ s/)).toBeTruthy()
    expect(m.calls.some((c) => c.fn === 'createLink')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'cancel the code' }))
    expect(await screen.findByText('the link code was cancelled')).toBeTruthy()
    expect(m.calls.find((c) => c.fn === 'cancelLink')?.args).toEqual(['QUJD'])
    // An empty id cancels every pending code (after a reload, say).
    fireEvent.click(await screen.findByRole('button', { name: 'cancel all pending codes' }))
    expect(await screen.findByText('all pending link codes were cancelled')).toBeTruthy()
    expect(m.calls.filter((c) => c.fn === 'cancelLink').map((c) => c.args[0])).toEqual(['QUJD', ''])
  })

  it('links this browser from a pasted code on the restore gate', async () => {
    const m = fake({ state: 'needs-restore' })
    show('/messages', m)
    await openSection(/link this browser from a device/)
    fireEvent.change(await screen.findByLabelText('link code'), { target: { value: 'topics://dm-link/v1/QUJD' } })
    fireEvent.click(screen.getByRole('button', { name: 'link this browser' }))
    await waitFor(() => expect(m.calls.find((c) => c.fn === 'claimLink')?.args).toEqual(['topics://dm-link/v1/QUJD']))
    // Registered: the gate is gone and the conversation list shows.
    expect(await screen.findByText('Bob')).toBeTruthy()
  })

  it('says a used or expired code didn’t work, in plain words', async () => {
    const m = fake({ state: 'needs-restore' })
    m.claimLink = async () => {
      throw new APIError(404, 'nope', 'UnknownLink')
    }
    show('/messages', m)
    await openSection(/link this browser from a device/)
    fireEvent.change(await screen.findByLabelText('link code'), { target: { value: 'topics://dm-link/v1/QUJD' } })
    fireEvent.click(screen.getByRole('button', { name: 'link this browser' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/live 5 minutes and work once/)
  })
})
