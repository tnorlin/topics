import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// vibe-topics #87 slice 2: the Moderation section in topic settings. Only
// the creator and appointed moderators get the list (the API 403s others and
// the section stays hidden); they warn/restrict/block a member by handle and
// lift restrict/block.
const ME = 'did:plc:me'
const topic = { uri: 'at://did:plc:me/eu.topicsapp.topic/t', name: 'club', creator: ME }
let actions: unknown[] = []
let getStatus = 200
let putError: (() => never) | null = null
let listCursor = ''
let hangNextList = false
let rejectList: ((e: unknown) => void) | null = null
const calls: { path: string; method: string; body?: Record<string, unknown> }[] = []

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path.startsWith('/api/v1/moderation?')) {
        if (getStatus !== 200) throw new real.APIError(getStatus, 'forbidden')
        const cur = new URLSearchParams(path.split('?')[1]).get('cursor') ?? ''
        if (hangNextList && cur !== '') {
          // Hold the request until the test rejects it (topic-switch probes).
          return new Promise((_, rej) => {
            rejectList = rej
          })
        }
        return { actions: [...actions], cursor: cur === '' ? listCursor : '' }
      }
      if (path === '/api/v1/moderation' && method === 'PUT') {
        if (putError) putError()
        return {}
      }
      if (path === '/api/v1/moderation' && method === 'DELETE') return {}
      if (path === '/api/v1/profiles/handle/bob') return { profile: { did: 'did:plc:bob', handle: 'bob' } }
      if (path.startsWith('/api/v1/profiles/handle/')) throw new real.APIError(404, 'not found')
      if (path === `/api/v1/profiles/${encodeURIComponent('did:plc:bob')}`) return { profile: { did: 'did:plc:bob', displayName: 'Bob' } }
      if (path.startsWith('/api/v1/profiles/')) return { profile: { did: 'x' } }
      return {}
    }),
  }
})

const { APIError } = await import('../../api')
const { ModerationSection, resetPendingModeration } = await import('./ModerationSection')

beforeEach(() => {
  actions = [
    {
      uri: 'at://did:plc:me/eu.topicsapp.moderation/r1',
      did: 'did:plc:bob',
      action: 'MODERATION_ACTION_RESTRICT',
      reason: 'read-only for now',
      expiresAt: '1893456000000000',
      moderatorDid: ME,
    },
    {
      uri: 'at://did:plc:me/eu.topicsapp.moderation/w1',
      did: 'did:plc:bob',
      action: 'MODERATION_ACTION_WARN',
      reason: 'watch your tone',
      moderatorDid: ME,
    },
  ]
  getStatus = 200
  putError = null
  listCursor = ''
  hangNextList = false
  rejectList = null
  calls.length = 0
  resetPendingModeration()
})
afterEach(cleanup)

const writes = () => calls.filter((c) => c.method !== 'GET')

describe('ModerationSection', () => {
  it('stays hidden for a non-moderator (GET 403)', async () => {
    getStatus = 403
    const { container } = render(<ModerationSection topic={topic as never} />)
    await waitFor(() => expect(calls.some((c) => c.path.startsWith('/api/v1/moderation?'))).toBe(true))
    await waitFor(() => expect(container.firstChild).toBeNull())
  })

  it('lists actions by member name; warns have no lift button', async () => {
    render(<ModerationSection topic={topic as never} />)
    expect(await screen.findByText(/Bob — restrict/)).toBeTruthy()
    expect(screen.getByText(/Bob — warn/)).toBeTruthy()
    expect(screen.getByText(/read-only for now/)).toBeTruthy()
    expect(screen.getByText(/watch your tone/)).toBeTruthy()
    // One lift button, on the restrict row only.
    expect(screen.getAllByRole('button', { name: /lift restrict/ })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /lift warn/ })).toBeNull()
  })

  it('applies a warn by handle: PUT with the enum name, no expiresAt', async () => {
    render(<ModerationSection topic={topic as never} />)
    await screen.findByText(/Bob — warn/)
    fireEvent.change(screen.getByLabelText('handle of the member to sanction'), { target: { value: '@bob' } })
    fireEvent.change(screen.getByLabelText('reason'), { target: { value: 'one more and you are out' } })
    fireEvent.click(screen.getByRole('button', { name: 'apply' }))
    await waitFor(() => expect(writes().some((c) => c.method === 'PUT')).toBe(true))
    const put = writes().find((c) => c.method === 'PUT')
    expect(put?.path).toBe('/api/v1/moderation')
    expect(put?.body).toMatchObject({
      topicUri: topic.uri,
      did: 'did:plc:bob',
      action: 'MODERATION_ACTION_WARN',
      reason: 'one more and you are out',
    })
    expect(put?.body).not.toHaveProperty('expiresAt') // warn ignores expiry
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('warn applied to @bob'))
  })

  it('applies a block with an expiry: expiresAt is a unix-micros string', async () => {
    render(<ModerationSection topic={topic as never} />)
    await screen.findByText(/Bob — warn/)
    fireEvent.change(screen.getByLabelText('handle of the member to sanction'), { target: { value: 'bob' } })
    fireEvent.change(screen.getByLabelText('action'), { target: { value: 'MODERATION_ACTION_BLOCK' } })
    fireEvent.change(screen.getByLabelText('expires'), { target: { value: '86400' } })
    fireEvent.click(screen.getByRole('button', { name: 'apply' }))
    await waitFor(() => expect(writes().some((c) => c.method === 'PUT')).toBe(true))
    const put = writes().find((c) => c.method === 'PUT')
    expect(put?.body?.action).toBe('MODERATION_ACTION_BLOCK')
    const exp = Number(put?.body?.expiresAt)
    expect(Number.isFinite(exp)).toBe(true)
    expect(exp).toBeGreaterThan(Date.now() * 1000) // micros, in the future
    expect(exp).toBeLessThan((Date.now() + 86400 * 1000 + 60_000) * 1000)
  })

  it('lifts a restrict: DELETE with topicUri/did/action', async () => {
    render(<ModerationSection topic={topic as never} />)
    const btn = await screen.findByRole('button', { name: /lift restrict for Bob/ })
    fireEvent.click(btn)
    await waitFor(() => expect(writes().some((c) => c.method === 'DELETE')).toBe(true))
    const del = writes().find((c) => c.method === 'DELETE')
    expect(del?.body).toEqual({
      topicUri: topic.uri,
      did: 'did:plc:bob',
      action: 'MODERATION_ACTION_RESTRICT',
    })
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('restrict lifted for Bob'))
  })

  it('reconciles a pending apply once the index lists the real row (no duplicate)', async () => {
    actions = [] // index has nothing yet
    const { unmount } = render(<ModerationSection topic={topic as never} />)
    await screen.findByText('no moderation actions yet')
    fireEvent.change(screen.getByLabelText('handle of the member to sanction'), { target: { value: 'bob' } })
    fireEvent.change(screen.getByLabelText('action'), { target: { value: 'MODERATION_ACTION_BLOCK' } })
    fireEvent.click(screen.getByRole('button', { name: 'apply' }))
    await screen.findByText(/@bob — block/)
    unmount()
    // The index caught up: the real row (same did+action) is served.
    actions = [
      {
        uri: 'at://did:plc:me/eu.topicsapp.moderation/real-block',
        did: 'did:plc:bob',
        action: 'MODERATION_ACTION_BLOCK',
        moderatorDid: ME,
        createdAt: String(Date.now() * 1000),
      },
    ]
    render(<ModerationSection topic={topic as never} />)
    await screen.findByText(/Bob — block/)
    expect(screen.getAllByText(/— block/).length).toBe(1)
  })

  it('lifting an indexed row keeps it hidden while the index still lists it (R2 m2)', async () => {
    // The default actions include the indexed r1 restrict, and the GET
    // keeps returning it (index lag right after the lift).
    const { unmount } = render(<ModerationSection topic={topic as never} />)
    const btn = await screen.findByRole('button', { name: /lift restrict for Bob/ })
    fireEvent.click(btn)
    await waitFor(() => expect(screen.queryByRole('button', { name: /lift restrict/ })).toBeNull())
    expect(screen.queryByText(/Bob — restrict/)).toBeNull()
    unmount()
    // Reopen with the index still lagging: still hidden.
    render(<ModerationSection topic={topic as never} />)
    await screen.findByText(/Bob — warn/)
    expect(screen.queryByText(/— restrict/)).toBeNull()
    expect(screen.queryByRole('button', { name: /lift restrict/ })).toBeNull()
  })

  it('reconciles a pending warn against the real row without clock comparison (R2 n3)', async () => {
    actions = [] // index has nothing yet
    const { unmount } = render(<ModerationSection topic={topic as never} />)
    await screen.findByText('no moderation actions yet')
    fireEvent.change(screen.getByLabelText('handle of the member to sanction'), { target: { value: 'bob' } })
    fireEvent.change(screen.getByLabelText('reason'), { target: { value: 'watch your tone' } })
    fireEvent.click(screen.getByRole('button', { name: 'apply' }))
    await screen.findByText(/@bob — warn/)
    unmount()
    // The index caught up with the real warn row (different URI, same
    // did+reason): exactly one warn row shows.
    actions = [
      {
        uri: 'at://did:plc:me/eu.topicsapp.moderation/real-warn',
        did: 'did:plc:bob',
        action: 'MODERATION_ACTION_WARN',
        reason: 'watch your tone',
        moderatorDid: ME,
        createdAt: '1', // deliberately "older" than the client clock: no clock comparison
      },
    ]
    render(<ModerationSection topic={topic as never} />)
    await screen.findByText(/Bob — warn/)
    expect(screen.getAllByText(/— warn/).length).toBe(1)
  })

  it('lifting a just-applied pending row removes it for good', async () => {
    actions = []
    const { unmount } = render(<ModerationSection topic={topic as never} />)
    await screen.findByText('no moderation actions yet')
    fireEvent.change(screen.getByLabelText('handle of the member to sanction'), { target: { value: 'bob' } })
    fireEvent.change(screen.getByLabelText('action'), { target: { value: 'MODERATION_ACTION_BLOCK' } })
    fireEvent.click(screen.getByRole('button', { name: 'apply' }))
    const liftBtn = await screen.findByRole('button', { name: /lift block for @bob/ })
    fireEvent.click(liftBtn)
    await waitFor(() => expect(screen.queryByText(/— block/)).toBeNull())
    unmount()
    // Reopen with the index still empty: the lifted pending row must not
    // reappear (webui#112 R1 m1).
    render(<ModerationSection topic={topic as never} />)
    await screen.findByText('no moderation actions yet')
    expect(screen.queryByText(/— block/)).toBeNull()
  })

  it('a pending lift stays hidden when the index lists the real row mid-lag (R3 mi3)', async () => {
    actions = []
    const { unmount } = render(<ModerationSection topic={topic as never} />)
    await screen.findByText('no moderation actions yet')
    fireEvent.change(screen.getByLabelText('handle of the member to sanction'), { target: { value: 'bob' } })
    fireEvent.change(screen.getByLabelText('action'), { target: { value: 'MODERATION_ACTION_BLOCK' } })
    fireEvent.click(screen.getByRole('button', { name: 'apply' }))
    const liftBtn = await screen.findByRole('button', { name: /lift block for @bob/ })
    fireEvent.click(liftBtn)
    await waitFor(() => expect(screen.queryByText(/— block/)).toBeNull())
    unmount()
    // Reopen while the index lists the put but not yet the delete: the real
    // row has the deterministic rkey URI, never the synthetic pending-… one,
    // so the mark must still hold.
    actions = [
      {
        uri: 'at://did:plc:me/eu.topicsapp.moderation/modact-aaa-bbb-block',
        did: 'did:plc:bob',
        action: 'MODERATION_ACTION_BLOCK',
        moderatorDid: ME,
        createdAt: String(Date.now() * 1000),
      },
    ]
    const getsBefore = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/v1/moderation?')).length
    render(<ModerationSection topic={topic as never} />)
    // Wait for the second mount's load to complete, then the real row must
    // still be hidden by the pending lift's mark.
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/v1/moderation?')).length).toBeGreaterThan(getsBefore),
    )
    await waitFor(() => expect(screen.queryByText(/— block/)).toBeNull())
    expect(screen.queryByRole('button', { name: /lift block/ })).toBeNull()
  })

  it('shows the server error when the member gate refuses (409)', async () => {
    putError = () => {
      throw new APIError(409, 'subject is not a member of the topic')
    }
    render(<ModerationSection topic={topic as never} />)
    await screen.findByText(/Bob — warn/)
    fireEvent.change(screen.getByLabelText('handle of the member to sanction'), { target: { value: 'bob' } })
    fireEvent.click(screen.getByRole('button', { name: 'apply' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('subject is not a member of the topic'))
  })

  it('hides immediately on a topic switch until the new topic loads (webui#114 R1 n1)', async () => {
    const topicB = { uri: 'at://did:plc:me/eu.topicsapp.topic/b', name: 'b', creator: ME }
    const { container, rerender } = render(<ModerationSection topic={topic as never} />)
    await screen.findByText(/Bob — warn/)
    expect(container.querySelector('section.moderation')).not.toBeNull()
    getStatus = 403
    rerender(<ModerationSection topic={topicB as never} />)
    // The effect resets allowed within act: no flash of B's section while
    // B's 403 is still in flight.
    expect(container.querySelector('section.moderation')).toBeNull()
    await waitFor(() => expect(calls.some((c) => c.path.includes(encodeURIComponent(topicB.uri)))).toBe(true))
    expect(container.querySelector('section.moderation')).toBeNull()
  })

  it('drops a stale show-more error from the previous topic (webui#114 R1 mi1)', async () => {
    const topicB = { uri: 'at://did:plc:me/eu.topicsapp.topic/b', name: 'b', creator: ME }
    listCursor = '1'
    hangNextList = true
    const view = render(<ModerationSection topic={topic as never} />)
    await screen.findByText(/Bob — warn/)
    fireEvent.click(screen.getByRole('button', { name: 'show more' }))
    // A's next page is in flight (the mock holds it). Switch to B, which
    // loads the same actions and keeps a cursor, so its show-more button
    // observes the busy flag.
    view.rerender(<ModerationSection topic={topicB as never} />)
    await screen.findByText(/Bob — warn/)
    hangNextList = false
    rejectList?.(new APIError(500, 'stale page error'))
    // A's rejection settles: busy clears (finally), and the guarded catch
    // must not have written the error into B's status.
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'show more' }) as HTMLButtonElement).disabled).toBe(false),
    )
    expect(screen.getByRole('status').textContent).not.toContain('stale page error')
  })
})
