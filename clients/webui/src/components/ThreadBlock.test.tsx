import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

// vibe-topics #180: an expanded thread must pick up new replies on its own
// (the stream poll only counts top-level posts), and its own reply must
// land via the bounded post-reply poll — both without a reload. The poll
// merges by URI so "show more" pages survive, never rewinds the cursor
// once paged (#67 R1 W33), and never strands "show more" on loading…
// (#67 R1 W34).
const msg = {
  uri: 'at://did:plc:owner/eu.topicsapp.post/parent', cid: 'cp', topicUri: 'at://did:plc:owner/eu.topicsapp.topic/t',
  topicName: 't', authorDid: 'did:plc:owner', authorName: 'Owner', subject: '', content: 'parent post',
  hashtags: [], replyCount: 1, createdAt: '1',
}
const existing = { uri: 'at://did:plc:x/eu.topicsapp.post/r0', cid: 'c0', topicUri: msg.topicUri, topicName: 't', authorDid: 'did:plc:x', authorName: 'Xena', subject: '', content: 'existing reply', hashtags: [], createdAt: '2' }
const incoming = { uri: 'at://did:plc:y/eu.topicsapp.post/r9', cid: 'c9', topicUri: msg.topicUri, topicName: 't', authorDid: 'did:plc:y', authorName: 'Yuri', subject: '', content: 'incoming reply mentioning you', hashtags: [], createdAt: '9' }
const mine = { uri: 'at://did:plc:me/eu.topicsapp.post/r1', cid: 'c1', topicUri: msg.topicUri, topicName: 't', authorDid: 'did:plc:me', authorName: 'Me', subject: '', content: 'my own reply', hashtags: [], createdAt: '3' }
const page2 = { uri: 'at://did:plc:z/eu.topicsapp.post/r5', cid: 'c5', topicUri: msg.topicUri, topicName: 't', authorDid: 'did:plc:z', authorName: 'Zed', subject: '', content: 'older paged reply', hashtags: [], createdAt: '1' }
const page3 = { uri: 'at://did:plc:z/eu.topicsapp.post/r6', cid: 'c6', topicUri: msg.topicUri, topicName: 't', authorDid: 'did:plc:z', authorName: 'Zed', subject: '', content: 'third paged reply', hashtags: [], createdAt: '0' }

type Page = { messages: unknown[]; cursor?: string }
// Cursor-aware mock: no-cursor fetches consume a queue of first pages,
// cursor fetches resolve from a map — like the server. Nested threads
// (parentUri = a reply's URI) resolve from nestedPages.
let firstPages: Page[] = []
let cursorPages: Record<string, Page> = {}
let nestedPages: Record<string, Page> = {}
let nestedFetches = 0
let postReplyUri = ''
let gate: Promise<void> | null = null

let lastPostBody: Record<string, unknown> | null = null

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      if (path === '/api/v1/messages' && opts.method === 'POST') {
        lastPostBody = JSON.parse(String(opts.body))
        return { message: { uri: postReplyUri } }
      }
      if (path.startsWith('/api/v1/messages?')) {
        if (gate) await gate
        const q = new URLSearchParams(path.split('?')[1])
        const cursor = q.get('cursor')
        const parent = q.get('parentUri')
        // Nested threads fetch by the reply's own URI (vibe-topics #215).
        if (parent && parent !== msg.uri) {
          nestedFetches++
          return nestedPages[parent] ?? { messages: [], cursor: '' }
        }
        if (cursor) return cursorPages[cursor] ?? { messages: [], cursor: '' }
        return firstPages.length > 1 ? firstPages.shift() : firstPages[0]
      }
      return {}
    }),
  }
})

const { ThreadBlock } = await import('./ThreadBlock')

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function renderBlock() {
  return render(
    <ThreadBlock
      msg={msg as never}
      avatars={{}}
      onReplied={() => {}}
      onError={(m) => { throw new Error(m) }}
      onOpenProfile={() => {}}
    />,
  )
}

async function expand() {
  fireEvent.click(screen.getByRole('button', { name: /1 reply/ }))
  await flush()
  expect(screen.getByText('existing reply')).toBeTruthy()
}

// The first "reply" button is the top-level composer's; each rendered
// comment has its own (vibe-topics #215).
function topReplyButton() {
  return screen.getAllByRole('button', { name: 'reply' })[0]
}

beforeEach(() => {
  vi.useFakeTimers()
  firstPages = [{ messages: [existing] }]
  cursorPages = {}
  nestedPages = {}
  nestedFetches = 0
  postReplyUri = ''
  lastPostBody = null
  gate = null
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('ThreadBlock', () => {
  it('shows the own reply in the open thread via the post-reply poll (no reload)', async () => {
    renderBlock()
    await expand()
    postReplyUri = mine.uri
    firstPages = [{ messages: [existing] }, { messages: [existing, mine] }]
    fireEvent.click(topReplyButton())
    fireEvent.change(screen.getByPlaceholderText(/reply to/), { target: { value: 'my own reply' } })
    fireEvent.click(screen.getByRole('button', { name: 'post reply' }))
    await flush(2000)
    expect(screen.getByText('my own reply', { selector: 'ul.thread-replies p' })).toBeTruthy()
    expect(lastPostBody).toMatchObject({ replyTo: msg.uri })
  })

  it('shows an incoming reply while the thread stays expanded (#180)', async () => {
    renderBlock()
    await expand()
    expect(screen.queryByText('incoming reply mentioning you')).toBeNull()
    firstPages = [{ messages: [existing, incoming] }]
    await flush(12_000)
    expect(screen.getByText('incoming reply mentioning you', { selector: 'ul.thread-replies p' })).toBeTruthy()
  })

  it('keeps "show more" pages when the poll refreshes and applies updates', async () => {
    firstPages = [{ messages: [existing], cursor: 'c2' }]
    cursorPages = { c2: { messages: [page2], cursor: '' } }
    renderBlock()
    await expand()
    fireEvent.click(screen.getByRole('button', { name: 'show more replies' }))
    await flush()
    expect(screen.getByText('older paged reply', { selector: 'ul.thread-replies p' })).toBeTruthy()
    // next poll: first page with the existing reply tombstoned
    firstPages = [{ messages: [{ ...existing, deleted: true }], cursor: 'c2' }]
    await flush(12_000)
    expect(screen.getByText('[deleted]', { selector: 'ul.thread-replies p' })).toBeTruthy()
    expect(screen.getByText('older paged reply', { selector: 'ul.thread-replies p' })).toBeTruthy()
  })

  // #67 R1 W33: a tick must not rewind the cursor to page 1's after the
  // reader paged, or the next "show more" re-fetches page 2 (duplicates).
  it('does not rewind the cursor after "show more" when a tick lands', async () => {
    firstPages = [{ messages: [existing], cursor: 'c2' }]
    cursorPages = { c2: { messages: [page2], cursor: 'c3' }, c3: { messages: [page3], cursor: '' } }
    renderBlock()
    await expand()
    fireEvent.click(screen.getByRole('button', { name: 'show more replies' }))
    await flush()
    expect(screen.getByText('older paged reply', { selector: 'ul.thread-replies p' })).toBeTruthy()
    // a tick fetches page 1 again (cursor c2) — the cursor must stay c3
    firstPages = [{ messages: [existing], cursor: 'c2' }]
    await flush(12_000)
    fireEvent.click(screen.getByRole('button', { name: 'show more replies' }))
    await flush()
    expect(screen.getAllByText('older paged reply', { selector: 'ul.thread-replies p' })).toHaveLength(1)
    expect(screen.getByText('third paged reply', { selector: 'ul.thread-replies p' })).toBeTruthy()
  })

  // #67 R1 W34: a tick landing while "show more" is in flight must not
  // strand the button on "loading…" (disabled) forever.
  it('does not get stuck on "loading…" when a tick fires mid-show-more', async () => {
    firstPages = [{ messages: [existing], cursor: 'c2' }]
    cursorPages = { c2: { messages: [page2], cursor: 'c3' } }
    renderBlock()
    await expand()
    let release!: () => void
    gate = new Promise((r) => { release = r })
    fireEvent.click(screen.getByRole('button', { name: 'show more replies' }))
    await flush(0)
    await flush(12_000) // tick fires while the page-2 fetch is held
    release()
    gate = null
    await flush(0)
    await flush(30_000) // later ticks must not wedge it either
    const btn = screen.getByRole('button', { name: 'show more replies' }) as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    expect(btn.textContent).toBe('show more replies')
  })

  // vibe-topics #215: any comment can be answered — its own reply composer
  // posts with replyTo set to the comment's URI.
  it('replies to a comment, not just to the post (#215)', async () => {
    renderBlock()
    await expand()
    // The comment's own reply button is the second "reply" button.
    const commentReply = screen.getAllByRole('button', { name: 'reply' })[1]
    fireEvent.click(commentReply)
    fireEvent.change(screen.getByPlaceholderText(/reply to/), { target: { value: 'a reply to a comment' } })
    fireEvent.click(screen.getByRole('button', { name: 'post reply' }))
    await flush(2000)
    expect(lastPostBody).toMatchObject({ replyTo: existing.uri, content: 'a reply to a comment' })
  })

  // #215: a comment with its own replies shows a nested "N replies" toggle
  // that loads the subthread (parentUri = the comment).
  it('expands a nested subthread under a comment (#215)', async () => {
    const withChild = { ...existing, replyCount: 1 }
    firstPages = [{ messages: [withChild] }]
    const child = { ...mine, uri: 'at://did:plc:me/eu.topicsapp.post/r2', content: 'nested child reply' }
    nestedPages = { [existing.uri]: { messages: [child], cursor: '' } }
    renderBlock()
    await expand()
    // Exact name: the outer toggle now reads "hide 1 reply".
    fireEvent.click(screen.getByRole('button', { name: '1 reply' }))
    await flush()
    expect(screen.getByText('nested child reply', { selector: 'ul.thread-replies ul.thread-replies p' })).toBeTruthy()
  })

  // #215: fold collapses a comment's whole subtree (body + nested thread);
  // unfold brings it back.
  it('folds and unfolds a comment thread (#215)', async () => {
    const withChild = { ...existing, replyCount: 1 }
    firstPages = [{ messages: [withChild] }]
    const child = { ...mine, uri: 'at://did:plc:me/eu.topicsapp.post/r2', content: 'nested child reply' }
    nestedPages = { [existing.uri]: { messages: [child], cursor: '' } }
    renderBlock()
    await expand()
    fireEvent.click(screen.getByRole('button', { name: '1 reply' }))
    await flush()
    expect(screen.getByText('nested child reply')).toBeTruthy()
    // Fold the comment (its own toggle is the first; the child has one too):
    // the body unmounts, the nested subtree hides but stays mounted, and
    // the hint shows.
    fireEvent.click(screen.getAllByRole('button', { name: 'fold thread' })[0])
    expect(screen.queryByText('existing reply')).toBeNull()
    expect(screen.getByText(/folded · 1 reply/)).toBeTruthy()
    expect(screen.getByText('nested child reply').closest('.thread-subtree')?.hasAttribute('hidden')).toBe(true)
    // Unfold: the body is back and the subthread is visible again without
    // a refetch (it stayed mounted).
    fireEvent.click(screen.getAllByRole('button', { name: /unfold thread/ })[0])
    expect(screen.getByText('existing reply')).toBeTruthy()
    expect(screen.getByText('nested child reply').closest('.thread-subtree')?.hasAttribute('hidden')).toBe(false)
  })

  // webui#98 R1 m3: a folded subtree's poll stops firing; unfolding runs one
  // refresh so replies that arrived while folded show up.
  it('pauses the nested poll while folded and refreshes once on unfold (m3)', async () => {
    const withChild = { ...existing, replyCount: 1 }
    firstPages = [{ messages: [withChild] }]
    const child = { ...mine, uri: 'at://did:plc:me/eu.topicsapp.post/r2', content: 'nested child reply' }
    nestedPages = { [existing.uri]: { messages: [child], cursor: '' } }
    renderBlock()
    await expand()
    fireEvent.click(screen.getByRole('button', { name: '1 reply' }))
    await flush()
    const afterExpand = nestedFetches
    expect(afterExpand).toBeGreaterThan(0)
    // Fold the comment: ticks must not hit the nested thread anymore.
    fireEvent.click(screen.getAllByRole('button', { name: 'fold thread' })[0])
    await flush(36_000) // three poll ticks
    expect(nestedFetches).toBe(afterExpand)
    // Unfold: exactly one refresh fires.
    fireEvent.click(screen.getAllByRole('button', { name: /unfold thread/ })[0])
    await flush()
    expect(nestedFetches).toBe(afterExpand + 1)
  })
})
