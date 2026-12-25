import { StrictMode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Topic } from '../../types'

// vibe-topics #87 slice 3: the Ownership section in topic settings. The
// creator offers ownership to an appointed moderator (PUT /api/v1/handover)
// and cancels a pending offer (DELETE); the addressed member gets an
// accept (POST /api/v1/handover/accept) / decline (DELETE) banner. Anyone
// else gets nothing (the API 404s and the section stays hidden).
//
// State values are the protojson enum names (api#147 R1 n1): the proto
// Handover.state field is a HandoverState enum, so the wire carries
// HANDOVER_STATE_PENDING / HANDOVER_STATE_ACCEPTED, not the record's
// lowercase encoding.
const ME = 'did:plc:me'
const MOD = 'did:plc:mod'
const PENDING = 'HANDOVER_STATE_PENDING'
const ACCEPTED = 'HANDOVER_STATE_ACCEPTED'
const topic = { uri: 'at://did:plc:me/eu.topicsapp.topic/t', name: 'club', creator: ME } as unknown as Topic

// Per-topic fixtures: the SettingsDialog switch tests (webui#113 R1 m1)
// need two topics with different moderators side by side.
let handoverByTopic: Record<string, unknown> = {}
let moderatorsByTopic: Record<string, { did: string }[]> = {}
let profiles: Record<string, { displayName?: string }> = {}
const calls: { path: string; method: string; body?: Record<string, unknown> }[] = []

function topicUriOf(path: string): string {
  const q = path.slice(path.indexOf('?') + 1)
  return new URLSearchParams(q).get('topicUri') ?? ''
}

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path.startsWith('/api/v1/handover?')) {
        const uri = topicUriOf(path)
        if (!(uri in handoverByTopic)) throw new real.APIError(404, 'not found')
        return { handover: handoverByTopic[uri] }
      }
      if (path === '/api/v1/handover' && method === 'PUT') return {}
      if (path === '/api/v1/handover' && method === 'DELETE') return {}
      if (path === '/api/v1/handover/accept' && method === 'POST') return {}
      if (path.startsWith('/api/v1/moderators?')) {
        return { moderators: moderatorsByTopic[topicUriOf(path)] ?? [] }
      }
      if (path.startsWith('/api/v1/profiles/')) {
        const did = decodeURIComponent(path.slice('/api/v1/profiles/'.length))
        return { profile: { did, ...(profiles[did] ?? {}) } }
      }
      if (path.startsWith('/api/v1/topics/item')) {
        // webui#113 R2 n5: the accept flow polls the topic until the index
        // shows the caller as creator — answer immediately so the poll
        // succeeds on its first attempt.
        return { topic: { creator: ME } }
      }
      return {}
    }),
  }
})

const { OwnershipSection } = await import('./OwnershipSection')
const { SettingsDialog } = await import('./SettingsDialog')

beforeEach(() => {
  cleanup()
  calls.length = 0
  handoverByTopic = { [topic.uri]: null }
  moderatorsByTopic = { [topic.uri]: [{ did: MOD }] }
  profiles = { [MOD]: { displayName: 'Mod' } }
})

function settingsEl(t: Topic, onOwnershipChanged?: () => void) {
  return (
    <SettingsDialog
      topic={t}
      popupPos={null}
      settingsVis={{ mode: 'everyone', roles: [] }}
      setSettingsVis={() => {}}
      settingsBusy={false}
      settingsError={null}
      settingsLoaded={true}
      settingsDialog={{ current: null }}
      subscribed={true}
      onClose={() => {}}
      onViewMessages={() => {}}
      onSave={() => {}}
      onOwnershipChanged={onOwnershipChanged}
    />
  )
}

describe('OwnershipSection', () => {
  it('creator: offers ownership to a moderator via PUT handover', async () => {
    render(<OwnershipSection topic={topic} />)
    const btn = await screen.findByRole('button', { name: 'hand over ownership' })
    fireEvent.click(btn)
    await waitFor(() => {
      const put = calls.find((c) => c.path === '/api/v1/handover' && c.method === 'PUT')
      expect(put?.body).toEqual({ topicUri: topic.uri, newOwner: MOD })
    })
    expect(await screen.findByText(/offer sent/)).toBeTruthy()
  })

  it('creator: cancels a pending offer via DELETE handover', async () => {
    handoverByTopic[topic.uri] = { uri: 'at://did:plc:me/eu.topicsapp.handover/h1', topicUri: topic.uri, newOwner: MOD, state: PENDING, createdAt: '1', acceptedAt: '' }
    render(<OwnershipSection topic={topic} />)
    const btn = await screen.findByRole('button', { name: 'cancel offer' })
    fireEvent.click(btn)
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/api/v1/handover' && c.method === 'DELETE')).toBe(true)
    })
    expect(await screen.findByText(/handover cancelled/)).toBeTruthy()
  })

  it('target sees the accept banner, POSTs accept and refreshes ownership', async () => {
    handoverByTopic[topic.uri] = { uri: 'at://did:plc:owner/eu.topicsapp.handover/h1', topicUri: topic.uri, newOwner: ME, state: PENDING, createdAt: '1', acceptedAt: '' }
    const otherTopic = { ...topic, creator: 'did:plc:owner' }
    const onOwnershipChanged = vi.fn()
    render(<OwnershipSection topic={otherTopic} onOwnershipChanged={onOwnershipChanged} />)
    const btn = await screen.findByRole('button', { name: 'accept' })
    fireEvent.click(btn)
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/api/v1/handover/accept' && c.method === 'POST')).toBe(true)
    })
    // webui#113 R2 n5 + R3 n9: the refresh fires once the poll sees the
    // index move the creator; the success status also says to reopen
    // settings (the open dialog still renders member-mode sections).
    expect(onOwnershipChanged).toHaveBeenCalled()
    expect(await screen.findByText(/you now own club/)).toBeTruthy()
    expect(await screen.findByText(/reopen settings for the owner controls/)).toBeTruthy()
  })

  it('accept flow works under React.StrictMode (webui#113 R4 mi5)', async () => {
    // StrictMode (enabled in main.tsx, so `npm run dev`) double-runs
    // effects: mount→cleanup→mount. The alive guard must survive that
    // cycle, or the accept poll returns early and onOwnershipChanged
    // never fires.
    handoverByTopic[topic.uri] = { uri: 'at://did:plc:owner/eu.topicsapp.handover/h1', topicUri: topic.uri, newOwner: ME, state: PENDING, createdAt: '1', acceptedAt: '' }
    const otherTopic = { ...topic, creator: 'did:plc:owner' }
    const onOwnershipChanged = vi.fn()
    render(<StrictMode><OwnershipSection topic={otherTopic} onOwnershipChanged={onOwnershipChanged} /></StrictMode>)
    const btn = await screen.findByRole('button', { name: 'accept' })
    fireEvent.click(btn)
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/api/v1/handover/accept' && c.method === 'POST')).toBe(true)
    })
    expect(onOwnershipChanged).toHaveBeenCalled()
    expect(await screen.findByText(/you now own club/)).toBeTruthy()
  })

  it('declines via DELETE handover and says so (webui#113 R1 n1)', async () => {
    handoverByTopic[topic.uri] = { uri: 'at://did:plc:owner/eu.topicsapp.handover/h1', topicUri: topic.uri, newOwner: ME, state: PENDING, createdAt: '1', acceptedAt: '' }
    const otherTopic = { ...topic, creator: 'did:plc:owner' }
    render(<OwnershipSection topic={otherTopic} />)
    const btn = await screen.findByRole('button', { name: 'decline' })
    fireEvent.click(btn)
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/api/v1/handover' && c.method === 'DELETE')).toBe(true)
    })
    expect(await screen.findByText(/offer declined/)).toBeTruthy()
  })

  it('stranger: the API 404s and the section renders nothing', async () => {
    handoverByTopic = {}
    const otherTopic = { ...topic, creator: 'did:plc:owner' }
    const { container } = render(<OwnershipSection topic={otherTopic} />)
    await waitFor(() => {
      expect(calls.some((c) => c.path.startsWith('/api/v1/handover?'))).toBe(true)
    })
    expect(container.querySelector('section.ownership')).toBeNull()
  })

  it('member without a pending handover sees no section', async () => {
    const otherTopic = { ...topic, creator: 'did:plc:owner' }
    const { container } = render(<OwnershipSection topic={otherTopic} />)
    await waitFor(() => {
      expect(calls.some((c) => c.path.startsWith('/api/v1/handover?'))).toBe(true)
    })
    expect(container.querySelector('section.ownership')).toBeNull()
  })

  it('creator without moderators sees the policy hint (webui#113 R1 n2)', async () => {
    moderatorsByTopic[topic.uri] = []
    render(<OwnershipSection topic={topic} />)
    expect(await screen.findByText(/ownership can be offered to one of your moderators/)).toBeTruthy()
  })

  it('a stale accepted record does not hide a just-sent offer (webui#113 R1 mi1)', async () => {
    // The index still serves the previous accepted handover after the PUT.
    handoverByTopic[topic.uri] = { uri: 'at://did:plc:me/eu.topicsapp.handover/h0', topicUri: topic.uri, newOwner: 'did:plc:someone', state: ACCEPTED, createdAt: '1', acceptedAt: '2' }
    render(<OwnershipSection topic={topic} />)
    const btn = await screen.findByRole('button', { name: 'hand over ownership' })
    fireEvent.click(btn)
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/api/v1/handover' && c.method === 'PUT')).toBe(true)
    })
    // The optimistic pending overlay wins over the stale accepted record.
    expect(await screen.findByRole('button', { name: 'cancel offer' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'hand over ownership' })).toBeNull()
  })
})

describe('OwnershipSection across a topic switch in the settings popup (webui#113 R1 m1)', () => {
  const topicX = { uri: 'at://did:plc:me/eu.topicsapp.topic/x', name: 'x', creator: ME } as unknown as Topic
  const topicY = { uri: 'at://did:plc:me/eu.topicsapp.topic/y', name: 'y', creator: ME } as unknown as Topic
  const MOD_X = 'did:plc:modx'
  const MOD_Y = 'did:plc:mody'

  beforeEach(() => {
    handoverByTopic = { [topicX.uri]: null, [topicY.uri]: null }
    moderatorsByTopic = { [topicX.uri]: [{ did: MOD_X }], [topicY.uri]: [{ did: MOD_Y }] }
    profiles = { [MOD_X]: { displayName: 'ModX' }, [MOD_Y]: { displayName: 'ModY' } }
  })

  it('sends the offer to the new topic’s moderator, not the previous one (P1)', async () => {
    const { rerender } = render(settingsEl(topicX))
    await screen.findByRole('button', { name: 'hand over ownership' })
    await waitFor(() => {
      expect((screen.getByRole('combobox', { name: 'hand over to' }) as HTMLSelectElement).value).toBe(MOD_X)
    })
    // The popup stays open and another topic's settings replace it.
    rerender(settingsEl(topicY))
    await waitFor(() => {
      expect((screen.getByRole('combobox', { name: 'hand over to' }) as HTMLSelectElement).value).toBe(MOD_Y)
    })
    fireEvent.click(screen.getByRole('button', { name: 'hand over ownership' }))
    await waitFor(() => {
      const put = calls.find((c) => c.path === '/api/v1/handover' && c.method === 'PUT')
      expect(put?.body).toEqual({ topicUri: topicY.uri, newOwner: MOD_Y })
    })
  })

  it('renders nothing for a stranger topic after an owned one (P2)', async () => {
    const stranger = { uri: 'at://did:plc:other/eu.topicsapp.topic/z', name: 'z', creator: 'did:plc:other' } as unknown as Topic
    const { container, rerender } = render(settingsEl(topicX))
    await waitFor(() => {
      expect(container.querySelector('section.ownership')).not.toBeNull()
    })
    rerender(settingsEl(stranger))
    await waitFor(() => {
      expect(calls.some((c) => c.path.startsWith('/api/v1/handover?') && c.path.includes(encodeURIComponent(stranger.uri)))).toBe(true)
    })
    expect(container.querySelector('section.ownership')).toBeNull()
  })
})
