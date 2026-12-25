import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// vibe-topics #87 slice 4: the handover history section in topic settings.
// The creator and appointed moderators see the accepted ownership chain plus
// the current pending offer, newest first; anyone else (former owners
// included) gets a 403 and the section stays hidden.
const ME = 'did:plc:me'
const topic = { uri: 'at://did:plc:me/eu.topicsapp.topic/t', name: 'club', creator: ME }

interface Page {
  handovers: unknown[]
  cursor?: string
}
let pages: Page[] = []
let getStatus = 200
let hangCursor: string | null = null
let rejectHang: ((e: unknown) => void) | null = null
const calls: { path: string }[] = []

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string) => {
      calls.push({ path })
      if (path.startsWith('/api/v1/handovers?')) {
        if (getStatus !== 200) throw new real.APIError(getStatus, 'boom')
        const cursor = new URLSearchParams(path.split('?')[1]).get('cursor') ?? ''
        if (hangCursor !== null && cursor === hangCursor) {
          // Hold the request until the test rejects it (topic-switch probes).
          return new Promise((_, rej) => {
            rejectHang = rej
          })
        }
        return pages[cursor === '' ? 0 : Number(cursor)] ?? { handovers: [] }
      }
      if (path.startsWith('/api/v1/profiles/')) {
        const did = decodeURIComponent(path.slice('/api/v1/profiles/'.length))
        const names: Record<string, string> = { 'did:plc:alice': 'Alice', 'did:plc:bob': 'Bob' }
        return { profile: { did, displayName: names[did] } }
      }
      return {}
    }),
  }
})

const { APIError } = await import('../../api')
const { HandoverHistorySection } = await import('./HandoverHistorySection')

// Newest first: the pending offer (Jan 3) ahead of the accepted handover
// (Jan 2). createdAt/acceptedAt are protojson int64 strings (unix micros).
const pending = {
  uri: 'at://did:plc:me/eu.topicsapp.handover/handover-p1',
  fromOwner: ME,
  newOwner: 'did:plc:bob',
  state: 'HANDOVER_STATE_PENDING',
  createdAt: '1767398400000000',
  acceptedAt: '0',
}
const accepted = {
  uri: 'at://did:plc:alice/eu.topicsapp.handover/handover-a1',
  fromOwner: 'did:plc:alice',
  newOwner: ME,
  state: 'HANDOVER_STATE_ACCEPTED',
  createdAt: '1767225600000000',
  acceptedAt: '1767312000000000',
}

beforeEach(() => {
  pages = [{ handovers: [pending, accepted], cursor: '' }]
  getStatus = 200
  hangCursor = null
  rejectHang = null
  calls.length = 0
})
afterEach(cleanup)

describe('HandoverHistorySection', () => {
  it('stays hidden for a non-moderator (GET 403)', async () => {
    getStatus = 403
    const { container } = render(<HandoverHistorySection topic={topic as never} />)
    await waitFor(() => expect(calls.some((c) => c.path.startsWith('/api/v1/handovers?'))).toBe(true))
    await waitFor(() => expect(container.firstChild).toBeNull())
  })

  it('lists the chain newest first with resolved names and an explicit limit', async () => {
    render(<HandoverHistorySection topic={topic as never} />)
    const items = await screen.findAllByRole('listitem')
    expect(items).toHaveLength(2)
    // Newest first: the pending offer ahead of the accepted handover.
    expect(items[0].textContent).toContain('→ Bob')
    expect(items[0].textContent).toContain('offer pending since')
    expect(items[1].textContent).toContain('Alice →')
    expect(items[1].textContent).toContain('accepted')
    expect(calls[0].path).toContain('limit=100')
    expect(calls[0].path).toContain(`topicUri=${encodeURIComponent(topic.uri)}`)
  })

  it('show more appends the next page with the cursor', async () => {
    pages = [
      { handovers: [pending], cursor: '1' },
      { handovers: [accepted], cursor: '' },
    ]
    render(<HandoverHistorySection topic={topic as never} />)
    await screen.findAllByRole('listitem')
    fireEvent.click(screen.getByRole('button', { name: 'show more' }))
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2))
    const listCalls = calls.filter((c) => c.path.startsWith('/api/v1/handovers?'))
    expect(listCalls).toHaveLength(2)
    expect(listCalls[1].path).toContain('cursor=1')
    // The button disappears once the last page carries no cursor.
    expect(screen.queryByRole('button', { name: 'show more' })).toBeNull()
  })

  it('shows the error message on a non-403 failure', async () => {
    getStatus = 500
    render(<HandoverHistorySection topic={topic as never} />)
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('boom'))
  })

  it('hides immediately on a topic switch until the new topic loads (R1 n1)', async () => {
    const topicB = { uri: 'at://did:plc:me/eu.topicsapp.topic/b', name: 'b', creator: ME }
    const { container, rerender } = render(<HandoverHistorySection topic={topic as never} />)
    await screen.findAllByRole('listitem')
    expect(container.querySelector('section.handovers')).not.toBeNull()
    getStatus = 403
    rerender(<HandoverHistorySection topic={topicB as never} />)
    // The effect resets allowed within act: no flash of B's section while
    // B's 403 is still in flight.
    expect(container.querySelector('section.handovers')).toBeNull()
    await waitFor(() => expect(calls.some((c) => c.path.includes(encodeURIComponent(topicB.uri)))).toBe(true))
    expect(container.querySelector('section.handovers')).toBeNull()
  })

  it('drops a stale show-more error from the previous topic (R1 mi1)', async () => {
    const topicB = { uri: 'at://did:plc:me/eu.topicsapp.topic/b', name: 'b', creator: ME }
    pages = [
      { handovers: [pending], cursor: '1' },
      { handovers: [accepted], cursor: '' },
    ]
    hangCursor = '1'
    const view = render(<HandoverHistorySection topic={topic as never} />)
    await screen.findAllByRole('listitem')
    fireEvent.click(screen.getByRole('button', { name: 'show more' }))
    // A's next page is now in flight (the mock holds it). Switch to B,
    // which loads empty but keeps a cursor of its own, so its show-more
    // button observes the busy flag.
    pages = [{ handovers: [], cursor: '1' }]
    view.rerender(<HandoverHistorySection topic={topicB as never} />)
    await screen.findByText('no handovers yet')
    hangCursor = null
    rejectHang?.(new APIError(500, 'stale page error from alpha'))
    // A's rejection settles: busy clears (finally), and the guarded catch
    // must not have written the error into B's status.
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'show more' }) as HTMLButtonElement).disabled).toBe(false),
    )
    expect(screen.getByRole('status').textContent).not.toContain('stale page error')
    expect(screen.getByText('no handovers yet')).toBeTruthy()
  })
})
