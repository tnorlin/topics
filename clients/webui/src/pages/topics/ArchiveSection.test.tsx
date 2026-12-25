import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Topic } from '../../types'

// vibe-topics #91 step 4 slice C: the ArchiveSection in topic settings.
// The creator archives (two-step confirm, PUT /api/v1/topics/archive),
// unarchives, and deletes an archived topic past the 7-day freeze with a
// type-the-name confirmName (DELETE /api/v1/topics); a non-creator member
// gets a read-only note on an archived topic and nothing otherwise. The
// server enforces every rule; these tests pin the UI's shapes and the
// exact request bodies.
//
// archivedAt is unix MICROSECONDS as protojson emits int64 (a string).
const ME = 'did:plc:me'
const OTHER = 'did:plc:other'
const DAY_MS = 24 * 60 * 60 * 1000
const micros = (ms: number) => String(Math.round(ms * 1000))

const liveTopic = { uri: 'at://did:plc:me/eu.topicsapp.topic/t', name: 'club', creator: ME, subscriberCount: 1 } as unknown as Topic
const otherTopic = { ...liveTopic, creator: OTHER } as unknown as Topic
const topicB = { uri: 'at://did:plc:me/eu.topicsapp.topic/b', name: 'other', creator: ME, subscriberCount: 1 } as unknown as Topic

// Per-uri fresh state for the mount fetch (the switch test needs A and B
// side by side); `freshDefault` answers any uri without an entry.
let freshByUri: Record<string, Record<string, unknown>> = {}
let freshDefault: Record<string, unknown> = {}
let deleted = false
// neverGone: the delete succeeds but the item GET never 404s — pins the
// bounded-poll fallback (webui#116 R1 n3).
let neverGone = false
let failDelete: { status: number; message: string } | null = null
// holdPut: the archive PUT stays open until the test releases it — pins
// the stale-action-across-a-topic-switch guard (webui#116 R1 mi1).
let holdPut = false
let releasePut: ((v: unknown) => void) | null = null
const calls: { path: string; method: string; body?: Record<string, unknown> }[] = []
let changed = 0

function uriOf(path: string): string {
  const q = path.slice(path.indexOf('?') + 1)
  return new URLSearchParams(q).get('uri') ?? ''
}

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path.startsWith('/api/v1/topics/item')) {
        if (deleted && !neverGone) throw new real.APIError(404, 'topic not found')
        return { topic: freshByUri[uriOf(path)] ?? freshDefault }
      }
      if (path === '/api/v1/topics/archive' && method === 'PUT') {
        const body = JSON.parse(String(opts.body)) as { archived: boolean }
        const answer = { archived: body.archived, archivedAt: body.archived ? micros(Date.now()) : '0' }
        if (holdPut) return new Promise((resolve) => { releasePut = resolve })
        return answer
      }
      if (path === '/api/v1/topics' && method === 'DELETE') {
        if (failDelete) throw new real.APIError(failDelete.status, failDelete.message)
        deleted = true
        return {}
      }
      return {}
    }),
  }
})

const { ArchiveSection } = await import('./ArchiveSection')

beforeEach(() => {
  cleanup()
  calls.length = 0
  changed = 0
  deleted = false
  neverGone = false
  failDelete = null
  holdPut = false
  releasePut = null
  freshByUri = {}
  freshDefault = { archived: false, archivedAt: '0', subscriberCount: 1 }
})

const onChanged = () => { changed++ }

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('ArchiveSection', () => {
  it('non-creator on a live topic: nothing renders', async () => {
    render(<ArchiveSection topic={otherTopic} subscribed={true} onArchiveChanged={onChanged} />)
    // Wait for the mount fetch to settle, then assert nothing appeared.
    await waitFor(() => expect(calls.some((c) => c.path.startsWith('/api/v1/topics/item'))).toBe(true))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'archive topic' })).toBeNull())
    expect(screen.queryByText(/archived/)).toBeNull()
  })

  it('non-creator on an archived topic: read-only note, no controls', async () => {
    freshDefault = { archived: true, archivedAt: micros(Date.now() - 8 * DAY_MS), subscriberCount: 3 }
    render(<ArchiveSection topic={otherTopic} subscribed={true} onArchiveChanged={onChanged} />)
    expect(await screen.findByText(/this topic is archived — read-only/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'archive topic' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'unarchive topic' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'delete topic permanently' })).toBeNull()
  })

  it('creator on a live topic: two-step archive confirm sends PUT archive', async () => {
    render(<ArchiveSection topic={liveTopic} subscribed={true} onArchiveChanged={onChanged} />)
    fireEvent.click(await screen.findByRole('button', { name: 'archive topic' }))
    // The first click only asks for confirmation — no request yet.
    expect(calls.some((c) => c.path === '/api/v1/topics/archive')).toBe(false)
    fireEvent.click(await screen.findByRole('button', { name: 'confirm archive' }))
    await waitFor(() => {
      const put = calls.find((c) => c.path === '/api/v1/topics/archive' && c.method === 'PUT')
      expect(put?.body).toEqual({ topicUri: liveTopic.uri, archived: true })
    })
    expect(await screen.findByText(/topic archived — it is now read-only/)).toBeTruthy()
    expect(changed).toBe(1)
  })

  it('creator on an archived topic inside the freeze: delete stays disabled, unarchive works', async () => {
    freshDefault = { archived: true, archivedAt: micros(Date.now() - 1 * DAY_MS), subscriberCount: 1 }
    render(<ArchiveSection topic={liveTopic} subscribed={true} onArchiveChanged={onChanged} />)
    expect(await screen.findByText(/can be deleted in \d+ day/)).toBeTruthy()
    const input = await screen.findByLabelText('confirm topic name')
    fireEvent.change(input, { target: { value: 'club' } })
    const del = screen.getByRole('button', { name: 'delete topic permanently' }) as HTMLButtonElement
    expect(del.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'unarchive topic' }))
    await waitFor(() => {
      const put = calls.find((c) => c.path === '/api/v1/topics/archive' && c.method === 'PUT')
      expect(put?.body).toEqual({ topicUri: liveTopic.uri, archived: false })
    })
    expect(await screen.findByText(/topic unarchived — writes are open again/)).toBeTruthy()
  })

  it('creator past the freeze: delete requires the exact name, then DELETE + poll + refresh, and the controls end', async () => {
    freshDefault = { archived: true, archivedAt: micros(Date.now() - 8 * DAY_MS), subscriberCount: 1 }
    render(<ArchiveSection topic={liveTopic} subscribed={true} onArchiveChanged={onChanged} />)
    expect(await screen.findByText(/the 7-day freeze has elapsed/)).toBeTruthy()
    const input = await screen.findByLabelText('confirm topic name')
    const del = screen.getByRole('button', { name: 'delete topic permanently' }) as HTMLButtonElement
    // Wrong name: disabled, and no request is sent.
    fireEvent.change(input, { target: { value: 'clu' } })
    expect(del.disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'club' } })
    expect(del.disabled).toBe(false)
    fireEvent.click(del)
    await waitFor(() => {
      const del2 = calls.find((c) => c.path === '/api/v1/topics' && c.method === 'DELETE')
      expect(del2?.body).toEqual({ topicUri: liveTopic.uri, confirmName: 'club' })
    })
    // The poll sees the 404 (deleted=true) and the refresh fires.
    expect(await screen.findByText('topic deleted')).toBeTruthy()
    expect(changed).toBe(1)
    // webui#116 R1 n2: terminal state — no controls stay offered on a
    // gone topic (both would answer 404).
    expect(screen.queryByRole('button', { name: 'unarchive topic' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'delete topic permanently' })).toBeNull()
    expect(screen.getByText(/no longer exists — close the dialog/)).toBeTruthy()
  })

  it('creator: a server refusal is shown as-is, with the exact other-subscriber count', async () => {
    freshDefault = { archived: true, archivedAt: micros(Date.now() - 8 * DAY_MS), subscriberCount: 5 }
    failDelete = { status: 412, message: 'the topic still has subscribers — they must unsubscribe first' }
    render(<ArchiveSection topic={liveTopic} subscribed={true} onArchiveChanged={onChanged} />)
    const input = await screen.findByLabelText('confirm topic name')
    fireEvent.change(input, { target: { value: 'club' } })
    fireEvent.click(screen.getByRole('button', { name: 'delete topic permanently' }))
    expect(await screen.findByText(/still has subscribers/)).toBeTruthy()
    expect(changed).toBe(0)
    // 5 subscribers minus the creator's own = 4 others (webui#116 R1 n1).
    expect(screen.getByText(/4 other subscriber/)).toBeTruthy()
  })

  it('creator not subscribed: the hint counts every subscriber as other (webui#116 R1 n1)', async () => {
    // After a handover to an owner who never subscribed, subs=1 is one
    // OTHER subscriber — the old subs>1 trigger showed no hint at all.
    freshDefault = { archived: true, archivedAt: micros(Date.now() - 8 * DAY_MS), subscriberCount: 1 }
    render(<ArchiveSection topic={liveTopic} subscribed={false} onArchiveChanged={onChanged} />)
    expect(await screen.findByText(/1 other subscriber\(s\) must unsubscribe first/)).toBeTruthy()
  })

  it('a stale action result does not leak into the next topic after a switch (webui#116 R1 mi1)', async () => {
    holdPut = true
    freshByUri = {
      [liveTopic.uri]: { archived: false, archivedAt: '0', subscriberCount: 1 },
      [topicB.uri]: { archived: false, archivedAt: '0', subscriberCount: 1 },
    }
    const { rerender } = render(<ArchiveSection topic={liveTopic} subscribed={true} onArchiveChanged={onChanged} />)
    fireEvent.click(await screen.findByRole('button', { name: 'archive topic' }))
    fireEvent.click(await screen.findByRole('button', { name: 'confirm archive' }))
    // A's PUT is in flight; the popup switches to topic B in place.
    await waitFor(() => expect(releasePut).not.toBeNull())
    rerender(<ArchiveSection topic={topicB} subscribed={true} onArchiveChanged={onChanged} />)
    // B's mount fetch settles and shows B's live UI.
    expect(await screen.findByRole('button', { name: 'archive topic' })).toBeTruthy()
    // Release A's PUT: its result must be dropped, not applied to B.
    await act(async () => {
      releasePut?.({ archived: true, archivedAt: micros(Date.now()) })
      await Promise.resolve()
    })
    expect(screen.queryByRole('button', { name: 'unarchive topic' })).toBeNull()
    expect(screen.queryByText(/topic archived/)).toBeNull()
    expect(screen.getByRole('button', { name: 'archive topic' })).toBeTruthy()
    expect(changed).toBe(0)
  })

  it('the bounded poll gives up with the index-catch-up message (webui#116 R1 n3)', async () => {
    vi.useFakeTimers()
    try {
      neverGone = true
      freshDefault = { archived: true, archivedAt: micros(Date.now() - 8 * DAY_MS), subscriberCount: 1 }
      render(<ArchiveSection topic={liveTopic} subscribed={true} onArchiveChanged={onChanged} />)
      await flush(0)
      const input = screen.getByLabelText('confirm topic name')
      fireEvent.change(input, { target: { value: 'club' } })
      fireEvent.click(screen.getByRole('button', { name: 'delete topic permanently' }))
      // DELETE + 10 poll iterations with 500 ms sleeps between them.
      await flush(10000)
      expect(screen.getByText(/once the index catches up/)).toBeTruthy()
      expect(changed).toBe(1)
      // Still the terminal state: no controls on the gone topic.
      expect(screen.queryByRole('button', { name: 'unarchive topic' })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
