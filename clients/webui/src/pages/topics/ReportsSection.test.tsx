import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Topic } from '../../types'

// ReportsSection (vibe-topics #42 slice 3): the topic settings' moderator
// inbox. Hidden on 403 (not crew); lists the queue with resolved names;
// resolve actions PUT and reload; the status filter re-queries; escalate
// is NOT offered here (platform admins only).
const ME = 'did:plc:me'
const topic = { uri: 'at://did:plc:me/eu.topicsapp.topic/t', name: 'club', creator: ME } as unknown as Topic
let listStatus = 200
let putStatus = 200
let reports: unknown[] = []
let page2Reports: unknown[] = []
let listCursor = ''
const calls: { path: string; method: string; body?: Record<string, unknown> }[] = []
const profileFetches: string[] = []

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path.startsWith('/api/v1/reports?')) {
        if (listStatus !== 200) throw new real.APIError(listStatus, 'forbidden')
        const q = new URLSearchParams(path.split('?')[1])
        const cur = q.get('cursor') ?? ''
        if (cur === '') return { reports: [...reports], cursor: listCursor }
        return { reports: [...page2Reports], cursor: '' }
      }
      if (path.startsWith('/api/v1/reports/') && method === 'PUT') {
        if (putStatus !== 200) throw new real.APIError(putStatus, 'conflict')
        return { status: 'REPORT_STATUS_DISMISSED', resolvedCount: 1 }
      }
      if (path.startsWith('/api/v1/profiles/')) {
        const did = decodeURIComponent(path.split('/').pop() ?? '')
        profileFetches.push(did)
        return { profile: { did, displayName: `name-of-${did}` } }
      }
      return {}
    }),
  }
})

const { ReportsSection } = await import('./ReportsSection')

const openReport = {
  id: 'r1',
  topicUri: topic.uri,
  topicName: 'club',
  targetUri: '',
  targetDid: 'did:plc:bob',
  category: 'REPORT_CATEGORY_HARASSMENT',
  note: 'being rude',
  status: 'REPORT_STATUS_OPEN',
  reporterDid: 'did:plc:reporter',
  createdAt: '1798657098280005',
}

const postReport = {
  ...openReport,
  id: 'r2',
  targetUri: 'at://did:plc:author/eu.topicsapp.post/p9',
  targetDid: '',
  category: 'REPORT_CATEGORY_SPAM',
  note: 'link spam',
  reporterDid: 'did:plc:reporter2',
}

beforeEach(() => {
  cleanup()
  calls.length = 0
  profileFetches.length = 0
  listStatus = 200
  putStatus = 200
  listCursor = ''
  page2Reports = []
  reports = [openReport, postReport]
  vi.stubGlobal('confirm', vi.fn(() => true))
})

describe('ReportsSection', () => {
  it('stays hidden when the API 403s (not crew)', async () => {
    listStatus = 403
    const { container } = render(<ReportsSection topic={topic} />)
    await waitFor(() => expect(calls.some((c) => c.path.startsWith('/api/v1/reports?'))).toBe(true))
    expect(container.textContent).toBe('')
  })

  it('lists the queue with resolved names and the note', async () => {
    render(<ReportsSection topic={topic} />)
    await waitFor(() => expect(screen.getByText('being rude')).toBeTruthy())
    expect(screen.getByText('harassment')).toBeTruthy()
    expect(screen.getByText('spam')).toBeTruthy()
    expect(screen.getByText(/^reported by name-of-did:plc:reporter$/)).toBeTruthy()
    // person target shows the resolved name; post target shows its author
    expect(screen.getByText(/person: name-of-did:plc:bob/)).toBeTruthy()
    expect(screen.getByText(/post: name-of-did:plc:author/)).toBeTruthy()
  })

  it('offers delete post only on post targets, and never escalate', async () => {
    render(<ReportsSection topic={topic} />)
    await waitFor(() => expect(screen.getByText('being rude')).toBeTruthy())
    expect(screen.getAllByRole('button', { name: 'delete post' })).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'escalate' })).toBeNull()
  })

  it('dismisses a report and reloads the queue', async () => {
    render(<ReportsSection topic={topic} />)
    await waitFor(() => expect(screen.getByText('being rude')).toBeTruthy())
    const before = calls.filter((c) => c.path.startsWith('/api/v1/reports?')).length
    fireEvent.click(screen.getAllByRole('button', { name: 'dismiss' })[0])
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'PUT' && c.body?.resolution === 'REPORT_RESOLUTION_DISMISS')).toBe(true),
    )
    await waitFor(() => expect(calls.filter((c) => c.path.startsWith('/api/v1/reports?')).length).toBe(before + 1))
    expect(screen.getByText(/resolved 1 report/)).toBeTruthy()
  })

  it('re-queries when the status filter changes', async () => {
    render(<ReportsSection topic={topic} />)
    await waitFor(() => expect(screen.getByText('being rude')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'dismissed' }))
    await waitFor(() =>
      expect(calls.some((c) => c.path.includes('status=REPORT_STATUS_DISMISSED'))).toBe(true),
    )
  })

  it('shows the resolved row with its resolution and resolver', async () => {
    reports = [
      {
        ...openReport,
        status: 'REPORT_STATUS_DISMISSED',
        resolution: 'REPORT_RESOLUTION_DISMISS',
        resolvedByDid: ME,
      },
    ]
    render(<ReportsSection topic={topic} />)
    fireEvent.click(await screen.findByRole('button', { name: 'dismissed' }))
    await waitFor(() => expect(screen.getByText(/dismissed by name-of-did:plc:me/)).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'dismiss' })).toBeNull()
  })

  it('merges names across pages and never refetches known DIDs (R1 F1, R2 K1a)', async () => {
    listCursor = 'c1'
    // Page 2 REUSES a page-1 DID (did:plc:reporter) on purpose (R2 K1a):
    // with disjoint DIDs the no-refetch assertion would be vacuous —
    // removing the namesRef.has() filter would still pass.
    page2Reports = [
      { ...openReport, id: 'r3', targetDid: 'did:plc:carol', reporterDid: 'did:plc:reporter', note: 'page two' },
    ]
    render(<ReportsSection topic={topic} />)
    await waitFor(() => expect(screen.getByText('being rude')).toBeTruthy())
    const fetchesAfterPage1 = profileFetches.length
    expect(fetchesAfterPage1).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'more' }))
    await waitFor(() => expect(screen.getByText('page two')).toBeTruthy())
    // Page-1 rows keep their resolved names after the merge, and the
    // page-2 row renders the REUSED reporter from cache (r1 + r3 = 2 rows):
    expect(screen.getAllByText(/^reported by name-of-did:plc:reporter$/)).toHaveLength(2)
    expect(screen.getByText(/person: name-of-did:plc:bob/)).toBeTruthy()
    // …and only the genuinely new DID was fetched: the reused reporter
    // was NOT refetched (this is the assertion that bites).
    expect(profileFetches.slice(fetchesAfterPage1)).toEqual(['did:plc:carol'])
  })

  it('treats a 409 on resolve as already-handled and reloads (R1 F3)', async () => {
    putStatus = 409
    render(<ReportsSection topic={topic} />)
    await waitFor(() => expect(screen.getByText('being rude')).toBeTruthy())
    const before = calls.filter((c) => c.path.startsWith('/api/v1/reports?')).length
    fireEvent.click(screen.getAllByRole('button', { name: 'dismiss' })[0])
    await waitFor(() => expect(screen.getByText('that report was already handled')).toBeTruthy())
    await waitFor(() => expect(calls.filter((c) => c.path.startsWith('/api/v1/reports?')).length).toBe(before + 1))
  })
})
