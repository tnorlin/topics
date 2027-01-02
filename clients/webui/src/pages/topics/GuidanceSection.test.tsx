import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Topic } from '../../types'

// vibe-topics #242 slice 3: the GuidanceSection in topic settings.
// The creator edits the three guidance fields and toggles the lock
// (PUT /api/v1/topics/guidance); a moderator edits while unlocked and
// gets a read-only view while locked; a non-creator non-moderator gets
// the read-only display (or nothing when no guidance is set). The server
// enforces every rule; these tests pin the UI's shapes and the exact
// request bodies.
const ME = 'did:plc:me'
const MOD = 'did:plc:mod'
const OTHER = 'did:plc:other'

const baseTopic = {
  uri: 'at://did:plc:me/eu.topicsapp.topic/t',
  name: 'club',
  creator: ME,
  subscriberCount: 1,
} as unknown as Topic

const guidanceTopic = {
  ...baseTopic,
  onTopic: 'golang and postgres',
  offTopic: 'memes',
  rules: 'be kind\nno spam',
  guidanceLocked: false,
} as unknown as Topic

const lockedTopic = { ...guidanceTopic, guidanceLocked: true } as unknown as Topic

let currentDID = ME
let freshByUri: Record<string, Record<string, unknown>> = {}
let moderatorsByUri: Record<string, string[]> = {}
let failPut: { status: number; message: string } | null = null
const calls: { path: string; method: string; body?: Record<string, unknown> }[] = []
let changed = 0

function uriOf(path: string, param: string): string {
  const q = path.slice(path.indexOf('?') + 1)
  return new URLSearchParams(q).get(param) ?? ''
}

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return {
    ...real,
    currentDID: () => currentDID,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path.startsWith('/api/v1/topics/item')) {
        return { topic: freshByUri[uriOf(path, 'uri')] ?? {} }
      }
      if (path.startsWith('/api/v1/moderators')) {
        const uri = uriOf(path, 'topicUri')
        return { moderators: (moderatorsByUri[uri] ?? []).map((did) => ({ did })) }
      }
      if (path === '/api/v1/topics/guidance' && method === 'PUT') {
        if (failPut) throw new real.APIError(failPut.status, failPut.message)
        const body = JSON.parse(String(opts.body)) as Record<string, unknown>
        return {
          onTopic: String(body.onTopic ?? ''),
          offTopic: String(body.offTopic ?? ''),
          rules: String(body.rules ?? ''),
          guidanceLocked: body.guidanceLocked === true,
        }
      }
      return {}
    }),
  }
})

const { GuidanceSection } = await import('./GuidanceSection')

beforeEach(() => {
  cleanup()
  calls.length = 0
  changed = 0
  currentDID = ME
  freshByUri = {}
  moderatorsByUri = {}
  failPut = null
})

describe('GuidanceSection', () => {
  it('creator sees the edit form with current values and the lock toggle', async () => {
    freshByUri[baseTopic.uri] = {
      onTopic: 'golang and postgres',
      offTopic: 'memes',
      rules: 'be kind',
      guidanceLocked: false,
    }
    render(<GuidanceSection topic={guidanceTopic} onGuidanceChanged={() => { changed++ }} />)
    await waitFor(() => expect(screen.getByLabelText('on-topic')).toBeTruthy())
    expect((screen.getByLabelText('on-topic') as HTMLInputElement).value).toBe('golang and postgres')
    expect((screen.getByLabelText('off-topic') as HTMLInputElement).value).toBe('memes')
    expect((screen.getByLabelText('rules') as HTMLTextAreaElement).value).toBe('be kind')
    expect(screen.getByText(/lock guidance/)).toBeTruthy()
  })

  it('creator saves fields via PUT /api/v1/topics/guidance without the lock key', async () => {
    freshByUri[baseTopic.uri] = { onTopic: '', offTopic: '', rules: '', guidanceLocked: false }
    render(<GuidanceSection topic={baseTopic} onGuidanceChanged={() => { changed++ }} />)
    await waitFor(() => expect(screen.getByLabelText('on-topic')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('on-topic'), { target: { value: 'rust' } })
    fireEvent.change(screen.getByLabelText('off-topic'), { target: { value: 'java' } })
    fireEvent.change(screen.getByLabelText('rules'), { target: { value: 'be nice' } })
    fireEvent.click(screen.getByText('save guidance'))
    await waitFor(() => expect(changed).toBe(1))
    const put = calls.find((c) => c.path === '/api/v1/topics/guidance' && c.method === 'PUT')
    expect(put).toBeTruthy()
    expect(put!.body).toEqual({
      topicUri: baseTopic.uri,
      onTopic: 'rust',
      offTopic: 'java',
      rules: 'be nice',
    })
    // Absent guidanceLocked means "no change to the lock" — the key must
    // not be sent on a plain field save.
    expect('guidanceLocked' in put!.body!).toBe(false)
  })

  it('creator toggles the lock via the checkbox, sending guidanceLocked', async () => {
    freshByUri[baseTopic.uri] = { onTopic: 'x', offTopic: '', rules: '', guidanceLocked: false }
    render(<GuidanceSection topic={guidanceTopic} onGuidanceChanged={() => { changed++ }} />)
    await waitFor(() => expect(screen.getByText(/lock guidance/)).toBeTruthy())
    fireEvent.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(changed).toBe(1))
    const put = calls.find((c) => c.path === '/api/v1/topics/guidance' && c.method === 'PUT')
    expect(put).toBeTruthy()
    expect(put!.body!.guidanceLocked).toBe(true)
  })

  it('moderator sees the edit form while unlocked but no lock toggle', async () => {
    currentDID = MOD
    moderatorsByUri[baseTopic.uri] = [MOD]
    freshByUri[baseTopic.uri] = {
      onTopic: 'golang',
      offTopic: '',
      rules: '',
      guidanceLocked: false,
    }
    const modTopic = { ...guidanceTopic, creator: OTHER }
    render(<GuidanceSection topic={modTopic} />)
    await waitFor(() => expect(screen.getByLabelText('on-topic')).toBeTruthy())
    expect(screen.queryByText(/lock guidance/)).toBeNull()
  })

  it('moderator gets the read-only view while locked', async () => {
    currentDID = MOD
    moderatorsByUri[baseTopic.uri] = [MOD]
    freshByUri[baseTopic.uri] = {
      onTopic: 'golang',
      offTopic: 'memes',
      rules: 'be kind',
      guidanceLocked: true,
    }
    const modTopic = { ...lockedTopic, creator: OTHER }
    render(<GuidanceSection topic={modTopic} />)
    await waitFor(() => expect(screen.getByText(/locked/)).toBeTruthy())
    expect(screen.queryByLabelText('on-topic')).toBeNull()
    expect(screen.getByText('golang')).toBeTruthy()
  })

  it('non-creator non-moderator gets the read-only display', async () => {
    currentDID = OTHER
    freshByUri[baseTopic.uri] = {
      onTopic: 'golang',
      offTopic: 'memes',
      rules: 'be kind',
      guidanceLocked: false,
    }
    const otherTopic = { ...guidanceTopic, creator: ME }
    render(<GuidanceSection topic={otherTopic} />)
    await waitFor(() => expect(screen.getByText('golang')).toBeTruthy())
    expect(screen.queryByLabelText('on-topic')).toBeNull()
    expect(screen.queryByText(/lock guidance/)).toBeNull()
  })

  it('renders nothing for a non-creator non-moderator when no guidance is set', async () => {
    currentDID = OTHER
    freshByUri[baseTopic.uri] = { onTopic: '', offTopic: '', rules: '', guidanceLocked: false }
    const { container } = render(<GuidanceSection topic={baseTopic} />)
    await waitFor(() => expect(calls.some((c) => c.path.startsWith('/api/v1/topics/item'))).toBe(true))
    await waitFor(() => expect(container.querySelector('.guidance-section')).toBeNull())
  })

  it('shows read-only on an archived topic even for the creator', async () => {
    freshByUri[baseTopic.uri] = {
      onTopic: 'golang',
      offTopic: '',
      rules: '',
      guidanceLocked: false,
      archived: true,
    }
    const archivedTopic = { ...guidanceTopic, archived: true }
    render(<GuidanceSection topic={archivedTopic} />)
    await waitFor(() => expect(screen.getByText(/archived/)).toBeTruthy())
    expect(screen.queryByLabelText('on-topic')).toBeNull()
    expect(screen.queryByText(/lock guidance/)).toBeNull()
  })

  it('surfaces the server error on a refused save', async () => {
    failPut = { status: 403, message: 'guidance is locked' }
    freshByUri[baseTopic.uri] = { onTopic: '', offTopic: '', rules: '', guidanceLocked: false }
    render(<GuidanceSection topic={baseTopic} />)
    await waitFor(() => expect(screen.getByLabelText('on-topic')).toBeTruthy())
    fireEvent.change(screen.getByLabelText('on-topic'), { target: { value: 'rust' } })
    fireEvent.click(screen.getByText('save guidance'))
    await waitFor(() => expect(screen.getByText('guidance is locked')).toBeTruthy())
  })

  it('falls back to the list snapshot when the fresh fetch fails', async () => {
    // No freshByUri entry and the item fetch returns {} — the section
    // uses the topic prop's fields.
    render(<GuidanceSection topic={guidanceTopic} />)
    await waitFor(() => expect(screen.getByLabelText('on-topic')).toBeTruthy())
    expect((screen.getByLabelText('on-topic') as HTMLInputElement).value).toBe('golang and postgres')
  })
})
