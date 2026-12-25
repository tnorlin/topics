import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// Hides (vibe-topics #171): what each hide action sends, that
// HIDES_CHANGED fires, the HideButton's drop-the-post callback, and the
// "hidden posts" settings page with unhide. The API is mocked per path;
// the components run as is.

type Call = { path: string; method: string; body?: unknown }
const calls: Call[] = []
let answers: Record<string, unknown>
// Server-side truth for the mock: hides made through the API are excluded
// from subsequent message fetches, like the real service filter.
const hiddenUris = new Set<string>()
const setMessage = vi.fn()

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => 'did:plc:me',
    getToken: () => 'tok',
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path === '/api/v1/hides' && method === 'PUT') hiddenUris.add(JSON.parse(String(opts.body)).uri)
      if (path === '/api/v1/hides' && method === 'DELETE') hiddenUris.delete(JSON.parse(String(opts.body)).uri)
      for (const [prefix, answer] of Object.entries(answers).sort((x, y) => y[0].length - x[0].length)) {
        if (path.startsWith(prefix)) {
          if (prefix === '/api/v1/messages' && answer && typeof answer === 'object' && Array.isArray((answer as { messages?: unknown[] }).messages)) {
            const a = answer as { messages: { uri: string }[] }
            return { ...a, messages: a.messages.filter((m) => !hiddenUris.has(m.uri)) }
          }
          return answer
        }
      }
      return {}
    }),
  }
})

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ setMessage }),
}))

const { HideButton } = await import('./common')
const { HiddenUndoToast } = await import('./HiddenUndoToast')
const { ThreadBlock } = await import('./ThreadBlock')
const { HiddenPostsPage } = await import('../pages/HiddenPostsPage')
const { hideMessage, unhideMessage, listHiddenMessages, HIDES_CHANGED, HIDE_ANNOUNCE } = await import('../lib/hides')

function writes(): Call[] {
  return calls.filter((c) => c.method !== 'GET')
}

beforeEach(() => {
  calls.length = 0
  answers = {}
  hiddenUris.clear()
  setMessage.mockReset()
})
afterEach(() => cleanup())

describe('hide actions', () => {
  it('hideMessage PUTs and announces; unhideMessage DELETEs and announces', async () => {
    const onHide = vi.fn()
    const onUnhide = vi.fn()
    window.addEventListener(HIDES_CHANGED, onHide)
    await hideMessage('at://did:plc:a/eu.topicsapp.post/p1')
    window.removeEventListener(HIDES_CHANGED, onHide)
    window.addEventListener(HIDES_CHANGED, onUnhide)
    await unhideMessage('at://did:plc:a/eu.topicsapp.post/p1')
    window.removeEventListener(HIDES_CHANGED, onUnhide)
    expect(onHide).toHaveBeenCalledOnce()
    expect(onUnhide).toHaveBeenCalledOnce()
    expect(writes()).toEqual([
      { path: '/api/v1/hides', method: 'PUT', body: { uri: 'at://did:plc:a/eu.topicsapp.post/p1' } },
      { path: '/api/v1/hides', method: 'DELETE', body: { uri: 'at://did:plc:a/eu.topicsapp.post/p1' } },
    ])
  })

  it('listHiddenMessages pages and maps the response', async () => {
    answers['/api/v1/hides'] = {
      hides: [
        {
          uri: 'at://x/eu.topicsapp.post/1',
          hiddenAt: 42,
          subject: 'hello',
          contentExcerpt: 'first 140 runes…',
          topicUri: 'at://did:plc:x/eu.topicsapp.topic/t',
          topicName: 'golang',
          authorDid: 'did:plc:x',
          authorName: 'xena',
        },
      ],
      cursor: 'c1',
    }
    const page = await listHiddenMessages(25, 'c0')
    expect(calls[0]).toEqual({ path: '/api/v1/hides?limit=25&cursor=c0', method: 'GET', body: undefined })
    // hiddenAt arrives as an int64 (number or string) and is normalized to
    // a string; missing fields default to ''.
    expect(page).toEqual({
      posts: [
        {
          uri: 'at://x/eu.topicsapp.post/1',
          hiddenAt: '42',
          subject: 'hello',
          contentExcerpt: 'first 140 runes…',
          topicUri: 'at://did:plc:x/eu.topicsapp.topic/t',
          topicName: 'golang',
          authorDid: 'did:plc:x',
          authorName: 'xena',
        },
      ],
      cursor: 'c1',
    })
  })

  it('HideButton hides and reports the hidden URI to drop it locally', async () => {
    const onHidden = vi.fn()
    render(<HideButton uri="at://did:plc:a/eu.topicsapp.post/p9" onHidden={onHidden} onError={setMessage} />)
    fireEvent.click(screen.getByRole('button', { name: 'hide this post' }))
    await waitFor(() => expect(onHidden).toHaveBeenCalledWith('at://did:plc:a/eu.topicsapp.post/p9'))
    expect(writes()).toEqual([
      { path: '/api/v1/hides', method: 'PUT', body: { uri: 'at://did:plc:a/eu.topicsapp.post/p9' } },
    ])
  })

  it('HideButton surfaces an API error and does not call onHidden', async () => {
    const { APIError } = await import('../api')
    const { api } = await import('../api')
    vi.mocked(api).mockRejectedValueOnce(new APIError(0, 'post not found'))
    const onHidden = vi.fn()
    render(<HideButton uri="at://did:plc:a/eu.topicsapp.post/gone" onHidden={onHidden} onError={setMessage} />)
    fireEvent.click(screen.getByRole('button', { name: 'hide this post' }))
    await waitFor(() => expect(setMessage).toHaveBeenCalledWith('post not found'))
    expect(onHidden).not.toHaveBeenCalled()
  })
})

describe('HiddenPostsPage', () => {
  it('lists hidden posts and unhides one', async () => {
    answers['/api/v1/hides'] = {
      hides: [
        { uri: 'at://did:plc:a/eu.topicsapp.post/p1', hiddenAt: 1700000000000000 },
        { uri: 'at://did:plc:b/eu.topicsapp.post/p2', hiddenAt: 1699999999000000 },
      ],
      cursor: '',
    }
    render(<HiddenPostsPage />)
    await waitFor(() => expect(screen.getByText('at://did:plc:a/eu.topicsapp.post/p1')).toBeTruthy())
    expect(screen.getByText('at://did:plc:b/eu.topicsapp.post/p2')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'unhide at://did:plc:a/eu.topicsapp.post/p1' }))
    await waitFor(() =>
      expect(writes()).toEqual([
        { path: '/api/v1/hides', method: 'DELETE', body: { uri: 'at://did:plc:a/eu.topicsapp.post/p1' } },
      ]),
    )
    await waitFor(() => expect(screen.queryByText('at://did:plc:a/eu.topicsapp.post/p1')).toBeNull())
    expect(screen.getByText('at://did:plc:b/eu.topicsapp.post/p2')).toBeTruthy()
  })

  it('shows the empty state', async () => {
    answers['/api/v1/hides'] = { hides: [], cursor: '' }
    render(<HiddenPostsPage />)
    await waitFor(() => expect(screen.getByText("you haven't hidden any posts")).toBeTruthy())
  })

  it('renders the rich row: subject, topic, author', async () => {
    answers['/api/v1/hides'] = {
      hides: [
        {
          uri: 'at://did:plc:a/eu.topicsapp.post/p1',
          hiddenAt: '1700000000000000',
          subject: 'hello world',
          topicName: 'golang',
          authorName: 'xena',
        },
      ],
      cursor: '',
    }
    render(<HiddenPostsPage />)
    await waitFor(() => expect(screen.getByText(/hello world/)).toBeTruthy())
    const name = document.querySelector('.hidden-posts-page .person-name')
    // No "@" before the author: the service returns display_name-or-handle
    // (webui#111 R2 n4).
    expect(name?.textContent).toBe('hello world — #golang — xena')
  })

  it('falls back to the content excerpt for a reply (no subject)', async () => {
    answers['/api/v1/hides'] = {
      hides: [
        {
          uri: 'at://did:plc:a/eu.topicsapp.post/r1',
          hiddenAt: '1700000000000000',
          subject: '',
          contentExcerpt: 'this is a reply excerpt…',
          topicName: 'golang',
          authorName: 'xena',
        },
      ],
      cursor: '',
    }
    render(<HiddenPostsPage />)
    await waitFor(() => expect(screen.getByText(/this is a reply excerpt/)).toBeTruthy())
    const name = document.querySelector('.hidden-posts-page .person-name')
    expect(name?.textContent).toBe('this is a reply excerpt… — #golang — xena')
  })
})

describe('undo toast', () => {
  it('appears on HIDE_ANNOUNCE and undo sends DELETE', async () => {
    render(<HiddenUndoToast onError={setMessage} />)
    fireEvent(
      window,
      new CustomEvent(HIDE_ANNOUNCE, { detail: { uri: 'at://did:plc:a/eu.topicsapp.post/p7' } }),
    )
    await waitFor(() => expect(screen.getByText('post hidden')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'undo' }))
    await waitFor(() =>
      expect(writes()).toEqual([
        { path: '/api/v1/hides', method: 'DELETE', body: { uri: 'at://did:plc:a/eu.topicsapp.post/p7' } },
      ]),
    )
    await waitFor(() => expect(screen.queryByText('post hidden')).toBeNull())
  })

  it('stacks: two hides within the window keep both undos (R2 mi6)', async () => {
    render(<HiddenUndoToast onError={setMessage} />)
    fireEvent(window, new CustomEvent(HIDE_ANNOUNCE, { detail: { uri: 'at://did:plc:a/eu.topicsapp.post/p1' } }))
    fireEvent(window, new CustomEvent(HIDE_ANNOUNCE, { detail: { uri: 'at://did:plc:a/eu.topicsapp.post/p2' } }))
    await waitFor(() => expect(screen.getAllByText('post hidden')).toHaveLength(2))
    const undos = screen.getAllByRole('button', { name: 'undo' })
    fireEvent.click(undos[0])
    await waitFor(() =>
      expect(writes()).toEqual([
        { path: '/api/v1/hides', method: 'DELETE', body: { uri: 'at://did:plc:a/eu.topicsapp.post/p1' } },
      ]),
    )
    // The other toast survives.
    await waitFor(() => expect(screen.getAllByText('post hidden')).toHaveLength(1))
  })
})

describe('ThreadBlock hides', () => {
  const parent = {
    uri: 'at://did:plc:owner/eu.topicsapp.post/parent',
    cid: 'cp',
    topicUri: 'at://did:plc:owner/eu.topicsapp.topic/t',
    topicName: 't',
    authorDid: 'did:plc:owner',
    authorName: 'Owner',
    subject: '',
    content: 'parent post',
    hashtags: [],
    replyCount: 1,
    createdAt: '1',
  }
  const reply = {
    uri: 'at://did:plc:x/eu.topicsapp.post/r0',
    cid: 'c0',
    topicUri: parent.topicUri,
    topicName: 't',
    authorDid: 'did:plc:x',
    authorName: 'Xena',
    subject: '',
    content: 'a reply to hide',
    hashtags: [],
    createdAt: '2',
  }

  it('hiding a reply drops it and decrements the fold count', async () => {
    answers['/api/v1/messages'] = { messages: [reply], cursor: '' }
    // The fold count comes from the parent via onReplied, exactly as the
    // stream wires it: the refetch after HIDES_CHANGED reports 0 replies.
    function Harness() {
      const [count, setCount] = useState(1)
      return (
        <ThreadBlock
          msg={{ ...parent, replyCount: count } as never}
          avatars={{}}
          onReplied={setCount}
          onError={(m) => { throw new Error(m) }}
          onOpenProfile={() => {}}
          initiallyExpanded
        />
      )
    }
    render(<Harness />)
    await waitFor(() => expect(screen.getByText('a reply to hide')).toBeTruthy())
    expect(screen.getByRole('button', { name: 'hide reply' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'hide this post' }))
    await waitFor(() =>
      expect(writes()).toEqual([
        { path: '/api/v1/hides', method: 'PUT', body: { uri: reply.uri } },
      ]),
    )
    // The reply is gone and the fold toggle no longer counts it.
    await waitFor(() => expect(screen.queryByText('a reply to hide')).toBeNull())
    expect(document.querySelector('.thread-toggle:not(.reply-action)')).toBeNull()
    expect(screen.getByText('no replies yet')).toBeTruthy()
  })
})
