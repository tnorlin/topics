import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// The landing stream (vibe-topics #162): boosted posts carry the
// "from your connections" marker, and "show more posts" never lists a
// post twice (#62 R1 W26).

let pages: Record<string, unknown>
let subs: unknown
// When set, the stream mock behaves like the real service: it filters
// hidden posts FIRST, then paginates the remainder (page size 2, cursor =
// last URI of the previous page). Used for the mi8 boundary test.
let positional: { uri: string }[] | null = null
const streamCalls: string[] = []
// Server-side truth for the mock: hides made through the API drop the
// post from subsequent stream fetches, like the real service filter
// (vibe-topics #171).
const hiddenUris = new Set<string>()

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => 'did:plc:me',
    getToken: () => 'tok',
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      if (path === '/api/v1/hides' && method === 'PUT') hiddenUris.add(JSON.parse(String(opts.body)).uri)
      if (path === '/api/v1/hides' && method === 'DELETE') hiddenUris.delete(JSON.parse(String(opts.body)).uri)
      if (path.startsWith('/api/v1/stream')) {
        streamCalls.push(path)
        const cursor = new URLSearchParams(path.split('?')[1]).get('cursor') ?? ''
        if (positional) {
          const visible = positional.filter((m) => !hiddenUris.has(m.uri))
          const start = cursor ? visible.findIndex((m) => m.uri === cursor) + 1 : 0
          const slice = visible.slice(start, start + 2)
          const hasMore = start + 2 < visible.length
          return { messages: slice, authorAvatars: {}, cursor: hasMore && slice.length > 0 ? slice[slice.length - 1].uri : '' }
        }
        const page = (pages[cursor] ?? { messages: [], authorAvatars: {}, cursor: '' }) as {
          messages: { uri: string }[]
          authorAvatars: Record<string, string>
          cursor: string
        }
        return { ...page, messages: page.messages.filter((m) => !hiddenUris.has(m.uri)) }
      }
      if (path.startsWith('/api/v1/subscriptions')) return subs ?? { subscriptions: [], cursor: '' }
      return {}
    }),
  }
})

const { StreamPage, countNewPosts } = await import('./StreamPage')
const { RouterProvider } = await import('../lib/router')

afterEach(() => {
  cleanup()
  window.history.pushState(null, '', '/')
  streamCalls.length = 0
  subs = undefined
  hiddenUris.clear()
  positional = null
})

// apiTime is a createdAt as the API sends it: unix microseconds as a
// string (#62 R3 W28), minutesAgo before now.
function apiTime(minutesAgo: number): string {
  return String((Date.now() - minutesAgo * 60000) * 1000)
}

function post(rkey: string, extra: Record<string, unknown> = {}) {
  return {
    uri: `at://did:plc:x/eu.topicsapp.post/${rkey}`, cid: 'c', topicUri: 't', topicName: 'golang', authorDid: 'did:plc:x',
    authorName: 'Xena', subject: '', content: `post ${rkey}`, hashtags: [], createdAt: apiTime(0), ...extra,
  }
}

function renderStream(search = '') {
  window.history.pushState(null, '', `/${search}`)
  render(<RouterProvider><StreamPage setMessage={() => {}} onOpenProfile={() => {}} /></RouterProvider>)
}

describe('StreamPage', () => {
  it('marks boosted posts and only those', async () => {
    pages = { '': { messages: [post('a', { boosted: true }), post('b')], authorAvatars: {}, cursor: '' } }
    renderStream()
    await waitFor(() => expect(screen.getByText('post b')).toBeTruthy())
    const marks = document.querySelectorAll('.boost-ref')
    expect(marks).toHaveLength(1)
    expect(marks[0].textContent).toContain('from your connections')
    expect(screen.getByText('post a').closest('li')?.contains(marks[0])).toBe(true)
  })

  it('show more skips posts already listed', async () => {
    pages = {
      '': { messages: [post('a'), post('b')], authorAvatars: {}, cursor: 'c1' },
      c1: { messages: [post('b'), post('c')], authorAvatars: {}, cursor: '' },
    }
    renderStream()
    await waitFor(() => expect(screen.getByText('post b')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'show more posts' }))
    await waitFor(() => expect(screen.getByText('post c')).toBeTruthy())
    expect(screen.getAllByText('post b')).toHaveLength(1)
  })

  // vibe-topics #220: the delete button is for the author outside news;
  // in news and its subtopics (inNews) it is hidden.
  it('hides delete on my own post in news, keeps it outside news', async () => {
    pages = {
      '': {
        messages: [post('mine', { authorDid: 'did:plc:me' }), post('news', { authorDid: 'did:plc:me', inNews: true })],
        authorAvatars: {},
        cursor: '',
      },
    }
    renderStream()
    await waitFor(() => expect(screen.getByText('post news')).toBeTruthy())
    const deletes = screen.getAllByRole('button', { name: 'delete' })
    expect(deletes).toHaveLength(1)
    expect(deletes[0].closest('li')?.textContent).toContain('post mine')
    expect(deletes[0].closest('li')?.textContent).not.toContain('post news')
  })

  // vibe-topics #171: hide is personal — the button shows on other
  // people's posts only, and hiding drops the post from the list (the
  // HIDES_CHANGED refetch agrees with the local drop).
  it("shows hide on others' posts but not my own, and hiding removes the post", async () => {
    pages = {
      '': {
        messages: [post('mine', { authorDid: 'did:plc:me' }), post('theirs')],
        authorAvatars: {},
        cursor: '',
      },
    }
    renderStream()
    await waitFor(() => expect(screen.getByText('post theirs')).toBeTruthy())
    const hides = screen.getAllByRole('button', { name: 'hide this post' })
    expect(hides).toHaveLength(1)
    expect(hides[0].closest('li')?.textContent).toContain('post theirs')
    expect(hides[0].closest('li')?.textContent).not.toContain('post mine')
    // R2 m2: a hide drops the post locally with NO refetch (page 1 stays).
    const callsBeforeHide = streamCalls.length
    fireEvent.click(hides[0])
    await waitFor(() => expect(screen.queryByText('post theirs')).toBeNull())
    expect(screen.getByText('post mine')).toBeTruthy()
    expect(streamCalls.length).toBe(callsBeforeHide)
    // n5: an unhide re-reads the loaded pages and the post comes back.
    const { unhideMessage } = await import('../lib/hides')
    await unhideMessage('at://did:plc:x/eu.topicsapp.post/theirs')
    await waitFor(() => expect(screen.getByText('post theirs')).toBeTruthy())
  })

  it('R2 m2: hiding after "show more posts" keeps the loaded pages', async () => {
    pages = {
      '': { messages: [post('a'), post('b')], authorAvatars: {}, cursor: 'c1' },
      c1: { messages: [post('c'), post('d')], authorAvatars: {}, cursor: '' },
    }
    renderStream()
    await waitFor(() => expect(screen.getByText('post b')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'show more posts' }))
    await waitFor(() => expect(screen.getByText('post d')).toBeTruthy())
    const before = streamCalls.length
    // Hide post c (on the second page): the feed must NOT reset to page 1.
    const hideBtns = screen.getAllByRole('button', { name: 'hide this post' })
    const cBtn = hideBtns.find((b) => b.closest('li')?.textContent?.includes('post c'))!
    fireEvent.click(cBtn)
    await waitFor(() => expect(screen.queryByText('post c')).toBeNull())
    expect(screen.getByText('post d')).toBeTruthy() // the rest of page 2 survives
    expect(screen.getByText('post a')).toBeTruthy() // and page 1
    expect(streamCalls.length).toBe(before) // no refetch on hide at all
  })

  it('R3 mi8: an unhide refetches with FRESH cursors, so no post drops at a page boundary', async () => {
    // Positional mock: the service filters hidden posts BEFORE paginating
    // (page size 2, cursor = last URI of the previous page), so unhiding
    // moves the page boundaries.
    positional = [post('a'), post('b'), post('c'), post('d'), post('e')]
    hiddenUris.add('at://did:plc:x/eu.topicsapp.post/b') // b hidden before any load
    renderStream()
    await waitFor(() => expect(screen.getByText('post c')).toBeTruthy()) // page 1: a, c
    fireEvent.click(screen.getByRole('button', { name: 'show more posts' }))
    await waitFor(() => expect(screen.getByText('post e')).toBeTruthy()) // page 2: d, e
    // Unhide b. Replaying the OLD page-2 cursor (c) would skip c entirely;
    // the refetch must walk forward with each response's fresh cursor.
    const { unhideMessage } = await import('../lib/hides')
    await unhideMessage('at://did:plc:x/eu.topicsapp.post/b')
    await waitFor(() => expect(screen.getByText('post b')).toBeTruthy())
    expect(screen.getByText('post a')).toBeTruthy()
    expect(screen.getByText('post c')).toBeTruthy() // not dropped at the boundary
    expect(screen.getByText('post d')).toBeTruthy()
    // R5 n7: the refetch keeps loading until the previously last post (e)
    // is back — an unhide must not push it off the end of the loaded list.
    expect(screen.getByText('post e')).toBeTruthy()
  })

  it('R7 m3: the unhide refetch is capped at pageCount + 1 even if the last post is gone', async () => {
    // Positional mock, 8 posts, page size 2; b hidden before any load.
    positional = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((k) => post(k))
    hiddenUris.add('at://did:plc:x/eu.topicsapp.post/b')
    renderStream()
    await waitFor(() => expect(screen.getByText('post c')).toBeTruthy()) // page 1: a, c
    fireEvent.click(screen.getByRole('button', { name: 'show more posts' }))
    await waitFor(() => expect(screen.getByText('post e')).toBeTruthy()) // page 2: d, e
    // The last loaded post (e) disappears server-side (deleted/moderated):
    positional = positional.filter((m) => m.uri !== 'at://did:plc:x/eu.topicsapp.post/e')
    const callsBefore = streamCalls.length
    const { unhideMessage } = await import('../lib/hides')
    await unhideMessage('at://did:plc:x/eu.topicsapp.post/b')
    await waitFor(() => expect(screen.getByText('post b')).toBeTruthy())
    // 2 pages were loaded, so the refetch may fetch at most 3 (pageCount + 1) —
    // an uncapped loop would page through all remaining posts (4 requests).
    expect(streamCalls.length - callsBefore).toBe(3)
    expect(screen.getByText('post c')).toBeTruthy() // mi8 still holds
    expect(screen.queryByText('post h')).toBeNull() // the tail is NOT rendered
  })
})

// service#105 R1 note: the "new posts" banner counts posts, not reorders.
describe('countNewPosts', () => {
  const at = (rkey: string, minutesAgo: number) => post(rkey, { createdAt: apiTime(minutesAgo) })
  const loaded = [at('a', 10), at('b', 30), at('c', 5)]
  it('ignores a reorder of loaded posts', () => {
    expect(countNewPosts(loaded, [at('b', 30), at('a', 10), at('c', 5)])).toBe(0)
  })
  it('ignores an older post that rose to the top, e.g. a newly boosted one', () => {
    expect(countNewPosts(loaded, [at('old', 60), at('a', 10)])).toBe(0)
  })
  it('counts posts newer than everything loaded', () => {
    expect(countNewPosts(loaded, [at('new1', 1), at('a', 10), at('new2', 2)])).toBe(2)
  })
})

describe('the new-posts banner', () => {
  afterEach(() => {
    // Back to jsdom's own visibilityState.
    delete (document as unknown as Record<string, unknown>).visibilityState
  })
  it('announces a newer post the poll finds, and not a reorder', async () => {
    const at = (rkey: string, minutesAgo: number) => post(rkey, { createdAt: apiTime(minutesAgo) })
    pages = { '': { messages: [at('a', 10), at('b', 30)], authorAvatars: {}, cursor: '' } }
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    renderStream()
    await waitFor(() => expect(screen.getByText('post b')).toBeTruthy())
    const poll = async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await new Promise((r) => setTimeout(r, 0))
    }
    // A reorder of the loaded posts: no banner.
    pages = { '': { messages: [at('b', 30), at('a', 10)], authorAvatars: {}, cursor: '' } }
    await poll()
    expect(screen.queryByText(/new post/)).toBeNull()
    // A newer post: one.
    pages = { '': { messages: [at('c', 1), at('a', 10), at('b', 30)], authorAvatars: {}, cursor: '' } }
    await poll()
    await waitFor(() => expect(screen.getByText(/1 new post — click to refresh/)).toBeTruthy())
  })
})

// The topic filter is server-side via topic_uri (#193, webui#72 R1 W55):
// the link carries the URI, a bare ?topic=name is resolved through the
// subscriptions, and an unknown topic falls back to client-side filtering.
describe('the topic filter (#193)', () => {
  const golangUri = 'at://did:plc:x/eu.topicsapp.topic/golang'
  const golangUriParam = encodeURIComponent(golangUri)

  it('sends topic_uri from the link uri param, and showMore keeps it', async () => {
    pages = {
      '': { messages: [post('a')], authorAvatars: {}, cursor: 'c1' },
      c1: { messages: [post('b')], authorAvatars: {}, cursor: '' },
    }
    renderStream(`?topic=golang&uri=${golangUriParam}`)
    await waitFor(() => expect(screen.getByText('post a')).toBeTruthy())
    expect(streamCalls[0]).toContain(`topic_uri=${golangUriParam}`)
    fireEvent.click(screen.getByRole('button', { name: 'show more posts' }))
    await waitFor(() => expect(screen.getByText('post b')).toBeTruthy())
    expect(streamCalls[1]).toContain('cursor=c1')
    expect(streamCalls[1]).toContain(`topic_uri=${golangUriParam}`)
  })

  it('resolves a bare ?topic=name through the subscriptions list', async () => {
    subs = { subscriptions: [{ topic: { uri: golangUri, name: 'golang' } }], cursor: '' }
    pages = { '': { messages: [post('a')], authorAvatars: {}, cursor: '' } }
    renderStream('?topic=golang')
    await waitFor(() => expect(screen.getByText('post a')).toBeTruthy())
    expect(streamCalls[0]).toContain(`topic_uri=${golangUriParam}`)
  })

  it('falls back to client-side filtering when the topic is unknown', async () => {
    subs = { subscriptions: [], cursor: '' }
    pages = { '': { messages: [post('a', { topicName: 'golang' }), post('b', { topicName: 'other' })], authorAvatars: {}, cursor: '' } }
    renderStream('?topic=other')
    await waitFor(() => expect(screen.getByText('post b')).toBeTruthy())
    expect(screen.queryByText('post a')).toBeNull()
    expect(streamCalls[0]).not.toContain('topic_uri')
  })

  it('#210 R1 mi3: a timed-out load leaves "loading…" and surfaces the error instead of hanging', async () => {
    const { APIError, api } = await import('../api')
    const mocked = vi.mocked(api)
    const origImpl = mocked.getMockImplementation()
    pages = { '': { messages: [], authorAvatars: {}, cursor: '' } }
    mocked.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/v1/stream')) {
        throw new APIError(0, 'request timed out after 30 s', 'Timeout')
      }
      return origImpl!(path)
    })
    try {
      const setMessage = vi.fn()
      window.history.pushState(null, '', '/')
      render(
        <RouterProvider>
          <StreamPage setMessage={setMessage} onOpenProfile={() => {}} />
        </RouterProvider>,
      )
      // The page must not sit on "loading…" forever (#210): the failed
      // load settles loaded and reports the readable timeout text through
      // setMessage (the mock spreads the real module, so APIError is the
      // real class and the page shows e.message verbatim).
      await waitFor(() => expect(screen.queryByText('loading…')).toBeNull())
      expect(setMessage).toHaveBeenCalled()
      expect(setMessage.mock.calls[0][0]).toBe('request timed out after 30 s')
    } finally {
      mocked.mockImplementation(origImpl!)
    }
  })
})
