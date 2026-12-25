import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// vibe-topics #176: the moderators section in topic settings. Everyone
// sees the list; the creator adds by handle and removes.
const ME = 'did:plc:me'
const topic = { uri: 'at://did:plc:me/eu.topicsapp.topic/t', name: 'club', creator: ME }
let listed: string[] = []
let putAnswer: () => unknown = () => ({})
// gate holds the next moderators GET until released (a load in flight).
let gate: Promise<void> | null = null
const calls: { path: string; method: string; body?: unknown }[] = []

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path.startsWith('/api/v1/moderators?')) {
        const snapshot = [...listed]
        if (gate) await gate
        return { moderators: snapshot.map((did) => ({ did })) }
      }
      if (path === '/api/v1/moderators' && method === 'PUT') return putAnswer()
      if (path === '/api/v1/moderators' && method === 'DELETE') return {}
      if (path === '/api/v1/profiles/handle/bob') return { profile: { did: 'did:plc:bob', handle: 'bob' } }
      if (path.startsWith('/api/v1/profiles/handle/')) throw new real.APIError(404, 'not found')
      if (path === `/api/v1/profiles/${encodeURIComponent('did:plc:ann')}`) return { profile: { did: 'did:plc:ann', displayName: 'Ann' } }
      if (path.startsWith('/api/v1/profiles/')) return { profile: { did: 'x' } }
      return {}
    }),
  }
})

const { APIError } = await import('../../api')
const { ModeratorsSection, resetPendingModerators } = await import('./ModeratorsSection')
const { SettingsDialog } = await import('./SettingsDialog')

beforeEach(() => {
  listed = ['did:plc:ann', 'did:plc:bare']
  putAnswer = () => ({})
  calls.length = 0
  gate = null
  resetPendingModerators()
})
afterEach(cleanup)

const writes = () => calls.filter((c) => c.method !== 'GET')

describe('ModeratorsSection', () => {
  it('lists moderators by name, falling back to the DID, read-only for a non-creator', async () => {
    render(<ModeratorsSection topic={{ ...topic, creator: 'did:plc:owner' } as never} />)
    expect(await screen.findByText('Ann')).toBeTruthy()
    expect(screen.getByText('did:plc:bare')).toBeTruthy()
    expect(screen.queryByPlaceholderText('add a moderator by handle')).toBeNull()
    expect(screen.queryByRole('button', { name: /remove .* as moderator/ })).toBeNull()
  })

  it('says so when there are none', async () => {
    listed = []
    render(<ModeratorsSection topic={topic as never} />)
    expect(await screen.findByText('no appointed moderators')).toBeTruthy()
  })

  it('lets the creator add a member by handle', async () => {
    render(<ModeratorsSection topic={topic as never} />)
    await screen.findByText('Ann')
    fireEvent.change(screen.getByPlaceholderText('add a moderator by handle'), { target: { value: '@bob' } })
    fireEvent.click(screen.getByRole('button', { name: 'add' }))
    expect(await screen.findByText('@bob')).toBeTruthy()
    expect(writes()).toEqual([{ path: '/api/v1/moderators', method: 'PUT', body: { topicUri: topic.uri, moderator: 'did:plc:bob' } }])
    expect(screen.getByRole('status').textContent).toBe('@bob is now a moderator of club')
  })

  // #69 R1 W37: the index lists a change a moment after the write.
  it('keeps an add across a reopen until the index lists it, then defers to the index', async () => {
    listed = []
    const first = render(<ModeratorsSection topic={topic as never} />)
    await screen.findByText('no appointed moderators')
    fireEvent.change(screen.getByPlaceholderText('add a moderator by handle'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: 'add' }))
    await screen.findByText('@bob')
    first.unmount()
    // Reopened before the index has it.
    const second = render(<ModeratorsSection topic={topic as never} />)
    expect(await screen.findByText('@bob')).toBeTruthy()
    second.unmount()
    // The index lists it: the pending entry is dropped…
    listed = ['did:plc:bob']
    const third = render(<ModeratorsSection topic={topic as never} />)
    await screen.findByText('did:plc:bob')
    third.unmount()
    // …so a later removal made elsewhere isn't masked.
    listed = []
    render(<ModeratorsSection topic={topic as never} />)
    expect(await screen.findByText('no appointed moderators')).toBeTruthy()
  })

  it('keeps an add made while the list is still loading', async () => {
    listed = []
    let release = () => {}
    gate = new Promise((r) => { release = r })
    render(<ModeratorsSection topic={topic as never} />)
    fireEvent.change(screen.getByPlaceholderText('add a moderator by handle'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: 'add' }))
    await screen.findByText('@bob')
    release()
    await waitFor(() => expect(screen.queryByText('loading…')).toBeNull())
    expect(screen.getByText('@bob')).toBeTruthy()
  })

  it('keeps a removal across a reopen while the index still lists it', async () => {
    const first = render(<ModeratorsSection topic={topic as never} />)
    fireEvent.click(await screen.findByRole('button', { name: 'remove Ann as moderator' }))
    await waitFor(() => expect(screen.queryByText('Ann')).toBeNull())
    first.unmount()
    render(<ModeratorsSection topic={topic as never} />)
    await screen.findByText('did:plc:bare')
    expect(screen.queryByText('Ann')).toBeNull()
  })

  it('reports an unknown handle without writing', async () => {
    render(<ModeratorsSection topic={topic as never} />)
    await screen.findByText('Ann')
    fireEvent.change(screen.getByPlaceholderText('add a moderator by handle'), { target: { value: 'nobody' } })
    fireEvent.click(screen.getByRole('button', { name: 'add' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('user @nobody not found'))
    expect(writes()).toEqual([])
  })

  it("shows the server's refusal, e.g. not a member", async () => {
    putAnswer = () => {
      throw new APIError(409, 'not a member of this topic')
    }
    render(<ModeratorsSection topic={topic as never} />)
    await screen.findByText('Ann')
    fireEvent.change(screen.getByPlaceholderText('add a moderator by handle'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: 'add' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('not a member of this topic'))
    expect(screen.queryByText('@bob')).toBeNull()
  })

  it('lets the creator remove a moderator', async () => {
    render(<ModeratorsSection topic={topic as never} />)
    fireEvent.click(await screen.findByRole('button', { name: 'remove Ann as moderator' }))
    await waitFor(() => expect(screen.queryByText('Ann')).toBeNull())
    expect(writes()).toEqual([{ path: '/api/v1/moderators', method: 'DELETE', body: { topicUri: topic.uri, moderator: 'did:plc:ann' } }])
  })
})

// #69 R2 W40: an entry no load confirmed expires, so a change made
// elsewhere later isn't masked until a page reload.
describe('pending moderator changes', () => {
  afterEach(() => vi.restoreAllMocks())
  async function addBob() {
    const r = render(<ModeratorsSection topic={topic as never} />)
    await screen.findByText('Ann')
    fireEvent.change(screen.getByPlaceholderText('add a moderator by handle'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: 'add' }))
    await screen.findByText('@bob')
    r.unmount()
  }
  it('expire after a minute without a confirming load', async () => {
    const t0 = Date.now()
    await addBob()
    // The index never listed bob while the dialog was closed (or listed
    // him and he was removed elsewhere); a minute later it's authoritative.
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 61_000)
    render(<ModeratorsSection topic={topic as never} />)
    await screen.findByText('Ann')
    expect(screen.queryByText('@bob')).toBeNull()
  })
  it('still bridge the lag within the minute', async () => {
    const t0 = Date.now()
    await addBob()
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 30_000)
    render(<ModeratorsSection topic={topic as never} />)
    expect(await screen.findByText('@bob')).toBeTruthy()
  })
  it('expire for a removal too', async () => {
    const t0 = Date.now()
    const r = render(<ModeratorsSection topic={topic as never} />)
    fireEvent.click(await screen.findByRole('button', { name: 'remove Ann as moderator' }))
    await waitFor(() => expect(screen.queryByText('Ann')).toBeNull())
    r.unmount()
    // Ann was re-appointed elsewhere and the index lists her.
    vi.spyOn(Date, 'now').mockReturnValue(t0 + 61_000)
    render(<ModeratorsSection topic={topic as never} />)
    expect(await screen.findByText('Ann')).toBeTruthy()
  })
})

// #69 R1 W38: the live region exists before its first message, and "@"
// alone isn't a handle.
describe('ModeratorsSection details', () => {
  it('mounts the status region up front and ignores a bare "@"', async () => {
    render(<ModeratorsSection topic={topic as never} />)
    expect(screen.getByRole('status').textContent).toBe('')
    await screen.findByText('Ann')
    fireEvent.change(screen.getByPlaceholderText('add a moderator by handle'), { target: { value: '@' } })
    expect((screen.getByRole('button', { name: 'add' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

// #69 R1 W39: the settings dialog shows the section.
describe('SettingsDialog', () => {
  it('includes the moderators section', async () => {
    render(
      <SettingsDialog
        topic={topic as never}
        popupPos={null}
        settingsVis={{ mode: 'everyone', roles: [] }}
        setSettingsVis={() => {}}
        settingsBusy={false}
        settingsError={null}
        settingsLoaded
        settingsDialog={{ current: null }}
        subscribed
        onClose={() => {}}
        onViewMessages={() => {}}
        onSave={() => {}}
      />,
    )
    expect(screen.getByRole('region', { name: 'moderators of club' })).toBeTruthy()
    expect(await screen.findByText('Ann')).toBeTruthy()
  })
})
