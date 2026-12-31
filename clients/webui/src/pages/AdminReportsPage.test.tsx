import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// AdminReportsPage (vibe-topics #42 slice 3): the platform-admin inbox at
// /admin/reports. 403 shows an access note (the door is never probed
// silently — denials are audited); rows render the topic name or
// "topic deleted"; escalate is offered and requires the private note.
const ME = 'did:plc:admin'
let listStatus = 200
let reports: unknown[] = []
let page2Reports: unknown[] = []
let listCursor = ''
const calls: { path: string; method: string; body?: Record<string, unknown> }[] = []
const profileFetches: string[] = []
const failProfiles = new Set<string>()
let confirmMock = vi.fn(() => true)

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path.startsWith('/api/v1/admin/reports')) {
        if (listStatus !== 200) throw new real.APIError(listStatus, 'forbidden')
        const q = new URLSearchParams(path.split('?')[1] ?? '')
        const cur = q.get('cursor') ?? ''
        if (cur === '') return { reports: [...reports], cursor: listCursor }
        return { reports: [...page2Reports], cursor: '' }
      }
      if (path.startsWith('/api/v1/reports/') && method === 'PUT') {
        return { status: 'REPORT_STATUS_ACTIONED', resolvedCount: 1 }
      }
      if (path.startsWith('/api/v1/profiles/')) {
        const did = decodeURIComponent(path.split('/').pop() ?? '')
        profileFetches.push(did)
        if (failProfiles.has(did)) throw new real.APIError(500, 'transient')
        return { profile: { did, displayName: `name-of-${did}` } }
      }
      return {}
    }),
  }
})

vi.mock('../lib/router', async (orig) => {
  const real = await orig<typeof import('../lib/router')>()
  return { ...real, useNavigate: () => () => {} }
})

const { AdminReportsPage } = await import('./AdminReportsPage')

const adminReport = {
  id: 'r1',
  topicUri: 'at://did:plc:creator/eu.topicsapp.topic/t',
  topicName: 'club',
  targetUri: '',
  targetDid: 'did:plc:creator',
  category: 'REPORT_CATEGORY_THREATS',
  note: 'threatening messages',
  status: 'REPORT_STATUS_OPEN',
  reporterDid: 'did:plc:reporter',
  createdAt: '1798657098280005',
}

const deletedTopicReport = { ...adminReport, id: 'r2', topicName: '', note: '' }

beforeEach(() => {
  cleanup()
  calls.length = 0
  profileFetches.length = 0
  failProfiles.clear()
  listStatus = 200
  listCursor = ''
  page2Reports = []
  reports = [adminReport, deletedTopicReport]
  confirmMock = vi.fn(() => true)
  vi.stubGlobal('confirm', confirmMock)
})

describe('AdminReportsPage', () => {
  it('shows an access note on 403', async () => {
    listStatus = 403
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('you are not a platform admin on this instance')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'dismiss' })).toBeNull()
  })

  it('renders the topic name, or "topic deleted" when it dangles', async () => {
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    expect(screen.getByText(/· club/)).toBeTruthy()
    expect(screen.getByText(/· topic deleted/)).toBeTruthy()
  })

  it('offers escalate and requires the private note', async () => {
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    fireEvent.click(screen.getAllByRole('button', { name: 'escalate' })[0])
    await waitFor(() => expect(screen.getByText(/escalate needs a private note/)).toBeTruthy())
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
    expect(confirmMock).not.toHaveBeenCalled()
  })

  it('escalates with the note after confirmation', async () => {
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('private escalation note'), { target: { value: 'takedown requested' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'escalate' })[0])
    await waitFor(() =>
      expect(
        calls.some(
          (c) => c.method === 'PUT' && c.body?.resolution === 'REPORT_RESOLUTION_ESCALATE' && c.body?.resolutionNote === 'takedown requested',
        ),
      ).toBe(true),
    )
    expect(confirmMock).toHaveBeenCalled()
  })

  it('asks before blocking', async () => {
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    fireEvent.click(screen.getAllByRole('button', { name: 'block' })[0])
    expect(confirmMock).toHaveBeenCalled()
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'PUT' && c.body?.resolution === 'REPORT_RESOLUTION_BLOCK')).toBe(true),
    )
  })

  it('names the topic in the block confirm (R1 F8)', async () => {
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    fireEvent.click(screen.getAllByRole('button', { name: 'block' })[0])
    expect(confirmMock).toHaveBeenCalledWith(expect.stringContaining('in club'))
  })

  it('sends expiresAt in µs for restrict and omits it for warn (R1 F3)', async () => {
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    // warn first: the expiry field must not leak into a warn PUT
    fireEvent.change(screen.getByLabelText('expiry in seconds'), { target: { value: '60' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'warn' })[0])
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'PUT' && c.body?.resolution === 'REPORT_RESOLUTION_WARN')).toBe(true),
    )
    const warnPut = calls.find((c) => c.method === 'PUT' && c.body?.resolution === 'REPORT_RESOLUTION_WARN')
    expect(warnPut?.body?.expiresAt).toBeUndefined()
    // then restrict: expiresAt = now + 60 s in microseconds
    fireEvent.change(screen.getByLabelText('expiry in seconds'), { target: { value: '60' } })
    const before = Date.now()
    fireEvent.click(screen.getAllByRole('button', { name: 'restrict' })[0])
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'PUT' && c.body?.resolution === 'REPORT_RESOLUTION_RESTRICT')).toBe(true),
    )
    const restrictPut = calls.find((c) => c.method === 'PUT' && c.body?.resolution === 'REPORT_RESOLUTION_RESTRICT')
    const expiresAt = Number(restrictPut?.body?.expiresAt)
    expect(expiresAt).toBeGreaterThan(before * 1000)
    expect(expiresAt).toBeLessThanOrEqual((Date.now() + 61_000) * 1000)
  })

  it('forwards the reason on warn (R1 F3)', async () => {
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('moderation reason'), { target: { value: 'keep it neutral' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'warn' })[0])
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'PUT' && c.body?.reason === 'keep it neutral')).toBe(true),
    )
  })

  it('refuses a negative expiry client-side and sends nothing (R1 F5)', async () => {
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('expiry in seconds'), { target: { value: '-5' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'block' })[0])
    await waitFor(() => expect(screen.getByText('expiry must be a whole number of seconds (1 or more)')).toBeTruthy())
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
    expect(confirmMock).not.toHaveBeenCalled()
  })

  it('refuses fractional seconds (R2 K3: non-integer µs would 400)', async () => {
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('expiry in seconds'), { target: { value: '1.5' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'restrict' })[0])
    await waitFor(() => expect(screen.getByText('expiry must be a whole number of seconds (1 or more)')).toBeTruthy())
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
  })

  it('merges names across pages and never refetches known DIDs (R2 K1b)', async () => {
    listCursor = 'c1'
    // Page 2 reuses the page-1 reporter so the no-refetch assertion bites.
    page2Reports = [
      { ...adminReport, id: 'r3', targetDid: 'did:plc:carol', note: 'page two' },
    ]
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    const fetchesAfterPage1 = profileFetches.length
    expect(fetchesAfterPage1).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'more' }))
    await waitFor(() => expect(screen.getByText('page two')).toBeTruthy())
    // Three rows now (two from page 1 + page 2), all with the reused reporter.
    expect(screen.getAllByText(/^reported by name-of-did:plc:reporter$/)).toHaveLength(3)
    expect(profileFetches.slice(fetchesAfterPage1)).toEqual(['did:plc:carol'])
  })

  it('does not cache a failed profile lookup — it heals on the next load (R2 K2)', async () => {
    failProfiles.add('did:plc:reporter')
    render(<AdminReportsPage />)
    await waitFor(() => expect(screen.getByText('threatening messages')).toBeTruthy())
    // The failed lookup renders the raw DID on both rows…
    expect(screen.getAllByText(/^reported by did:plc:reporter$/)).toHaveLength(2)
    // …and a fresh load (status filter switch) retries and heals it.
    failProfiles.delete('did:plc:reporter')
    fireEvent.click(screen.getByRole('button', { name: 'dismissed' }))
    await waitFor(() => expect(screen.getAllByText(/^reported by name-of-did:plc:reporter$/)).toHaveLength(2))
  })
})
