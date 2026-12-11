import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// The composer's topic field: the preselected topic is selected as a
// whole when the field is clicked, so typing replaces it.

let lastPost: Record<string, unknown> | null = null

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => 'did:plc:me',
    currentHandle: () => 'me',
    getToken: () => 'tok',
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      if (path === '/api/v1/messages' && opts.method === 'POST') {
        lastPost = JSON.parse(String(opts.body))
        return { message: { uri: 'at://did:plc:me/app.vibe.post/new' } }
      }
      if (path.startsWith('/api/v1/topics')) {
        return { topics: [{ uri: 'at://sys/app.vibe.topic/family', name: 'family' }, { uri: 'at://sys/app.vibe.topic/news', name: 'news' }] }
      }
      if (path.startsWith('/api/v1/subscriptions')) return { subscriptions: [{ topicUri: 'at://sys/app.vibe.topic/news' }] }
      if (path.startsWith('/api/v1/ranks/topics')) return { ranks: [{ topicUri: 'at://sys/app.vibe.topic/family', rank: 200 }] }
      return {}
    }),
  }
})

// An in-memory localStorage stub, installed at module scope so the whole
// file is independent of the runtime's global localStorage (webui#98 R1 n1 /
// R2 n3: Node 26's own global shadows jsdom's without --localstorage-file).
const localStorageMem = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => localStorageMem.get(k) ?? null,
  setItem: (k: string, v: string) => void localStorageMem.set(k, v),
  removeItem: (k: string) => void localStorageMem.delete(k),
  clear: () => localStorageMem.clear(),
})

const { StreamComposer } = await import('./StreamComposer')

afterEach(cleanup)

describe('StreamComposer topic field', () => {
  it('selects the whole preselected topic on the focusing click, then lets clicks place the caret', async () => {
    render(<StreamComposer onPosted={async () => {}} setMessage={() => {}} onOptimistic={() => {}} onSettled={() => {}} />)
    const teaser = (await screen.findByPlaceholderText('write a post…')) as HTMLInputElement
    fireEvent.focus(teaser)
    const field = (await screen.findByPlaceholderText('topic (type to search…)')) as HTMLInputElement
    // Subscribed topics come first, so "news" is preselected.
    await waitFor(() => expect(field.value).toBe('news'))

    fireEvent.mouseDown(field)
    field.focus()
    field.setSelectionRange(2, 2) // what the browser's mouseup does
    fireEvent.click(field)
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 'news'.length])

    // A focusing drag over part of the name keeps that selection (W29).
    field.blur()
    fireEvent.mouseDown(field)
    field.focus()
    field.setSelectionRange(0, 2)
    fireEvent.click(field)
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 2])

    // A second click inside the focused field keeps the caret where it lands.
    fireEvent.mouseDown(field)
    field.setSelectionRange(3, 3)
    fireEvent.click(field)
    expect([field.selectionStart, field.selectionEnd]).toEqual([3, 3])
  })
})

// vibe-topics #217: the composer preselects the topic that is open (the
// prefillTopic prop, e.g. the stream's ?topic= filter) instead of the
// top-ranked subscribed one.
describe('StreamComposer prefill (#217)', () => {
  beforeEach(() => {
    localStorageMem.clear()
    lastPost = null
  })

  it('preselects the open topic when prefillTopic is given', async () => {
    render(
      <StreamComposer
        onPosted={async () => {}}
        setMessage={() => {}}
        onOptimistic={() => {}}
        onSettled={() => {}}
        prefillTopic={{ uri: 'at://sys/app.vibe.topic/family', name: 'family' }}
      />,
    )
    const teaser = await screen.findByPlaceholderText('write a post…')
    fireEvent.focus(teaser)
    const field = (await screen.findByPlaceholderText('topic (type to search…)')) as HTMLInputElement
    // "family" wins over "news" (subscribed, so first without a prefill).
    await waitFor(() => expect(field.value).toBe('family'))
  })

  it('matches a bare prefill name case-insensitively', async () => {
    render(
      <StreamComposer
        onPosted={async () => {}}
        setMessage={() => {}}
        onOptimistic={() => {}}
        onSettled={() => {}}
        prefillTopic={{ name: 'NEWS' }}
      />,
    )
    const teaser = await screen.findByPlaceholderText('write a post…')
    fireEvent.focus(teaser)
    const field = (await screen.findByPlaceholderText('topic (type to search…)')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('news'))
  })

  // webui#98 R1 M1: the filter can change after mount (?topic=family →
  // ?topic=news); the composer must re-preselect the newly open topic.
  it('re-preselects when the prefill changes after mount', async () => {
    const props = {
      onPosted: async () => {},
      setMessage: () => {},
      onOptimistic: () => {},
      onSettled: () => {},
    }
    const view = render(
      <StreamComposer {...props} prefillTopic={{ uri: 'at://sys/app.vibe.topic/family', name: 'family' }} />,
    )
    fireEvent.focus(await screen.findByPlaceholderText('write a post…'))
    const field = (await screen.findByPlaceholderText('topic (type to search…)')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('family'))
    // The stream filter moves to news; the composer re-resolves.
    view.rerender(
      <StreamComposer {...props} prefillTopic={{ uri: 'at://sys/app.vibe.topic/news', name: 'news' }} />,
    )
    await waitFor(() => expect(field.value).toBe('news'))
  })

  // webui#98 R2 M3: clearing the topic field by hand must not refill it
  // with the prefill at once.
  it('keeps the topic field empty when the user clears it (M3)', async () => {
    render(
      <StreamComposer
        onPosted={async () => {}}
        setMessage={() => {}}
        onOptimistic={() => {}}
        onSettled={() => {}}
        prefillTopic={{ uri: 'at://sys/app.vibe.topic/family', name: 'family' }}
      />,
    )
    fireEvent.focus(await screen.findByPlaceholderText('write a post…'))
    const field = (await screen.findByPlaceholderText('topic (type to search…)')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('family'))
    fireEvent.change(field, { target: { value: '' } })
    await waitFor(() => expect(field.value).toBe(''))
    // And typing then works from empty, not "family…".
    fireEvent.change(field, { target: { value: 'n' } })
    expect(field.value).toBe('n')
  })

  // webui#98 R4 M5: with a URI prefill, a same-named topic in the list must
  // NOT win — names are unique only per parent. The post goes to the
  // prefill URI.
  it('a URI prefill never falls back to a same-named topic (M5)', async () => {
    render(
      <StreamComposer
        onPosted={async () => {}}
        setMessage={() => {}}
        onOptimistic={() => {}}
        onSettled={() => {}}
        prefillTopic={{ uri: 'at://sys/app.vibe.topic/family-news-sub', name: 'news' }}
      />,
    )
    fireEvent.focus(await screen.findByPlaceholderText('write a post…'))
    const field = (await screen.findByPlaceholderText('topic (type to search…)')) as HTMLInputElement
    // The list's top-level "news" has the same name; the prefill URI must win.
    await waitFor(() => expect(field.value).toBe('news'))
    fireEvent.change(screen.getByPlaceholderText('subject'), { target: { value: 'sub post' } })
    fireEvent.change(screen.getByPlaceholderText(/content/), { target: { value: 'body' } })
    fireEvent.click(screen.getByRole('button', { name: 'post' }))
    await waitFor(() =>
      expect(lastPost).toMatchObject({ topicUri: 'at://sys/app.vibe.topic/family-news-sub', subject: 'sub post' }),
    )
  })

  // webui#98 R3 M4: an open topic outside the loaded list (older topic,
  // subtopic beyond the first 100) must still beat the last-used topic.
  it('an open topic outside the list beats last-used (M4)', async () => {
    localStorageMem.set('vibe.lastTopic', 'at://sys/app.vibe.topic/news')
    render(
      <StreamComposer
        onPosted={async () => {}}
        setMessage={() => {}}
        onOptimistic={() => {}}
        onSettled={() => {}}
        prefillTopic={{ uri: 'at://sys/app.vibe.topic/family/sub', name: 'family/sub' }}
      />,
    )
    fireEvent.focus(await screen.findByPlaceholderText('write a post…'))
    const field = (await screen.findByPlaceholderText('topic (type to search…)')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('family/sub'))
  })

  // A topic picked by hand survives a filter change.
  it('keeps a manual topic pick when the prefill changes', async () => {
    const props = {
      onPosted: async () => {},
      setMessage: () => {},
      onOptimistic: () => {},
      onSettled: () => {},
    }
    const view = render(
      <StreamComposer {...props} prefillTopic={{ uri: 'at://sys/app.vibe.topic/family', name: 'family' }} />,
    )
    fireEvent.focus(await screen.findByPlaceholderText('write a post…'))
    const field = (await screen.findByPlaceholderText('topic (type to search…)')) as HTMLInputElement
    await waitFor(() => expect(field.value).toBe('family'))
    // Pick "news" by hand from the picker.
    fireEvent.change(field, { target: { value: 'new' } })
    fireEvent.click(await screen.findByRole('button', { name: /news/ }))
    expect(field.value).toBe('news')
    view.rerender(
      <StreamComposer {...props} prefillTopic={{ uri: 'at://sys/app.vibe.topic/family', name: 'family' }} />,
    )
    await waitFor(() => expect(field.value).toBe('news'))
  })
})

// vibe-topics #216: the post form has an optional url field, sent with the
// post (and omitted when empty).
describe('StreamComposer url field (#216)', () => {
  beforeEach(() => {
    localStorageMem.clear()
    lastPost = null
  })

  it('sends url with the post and clears the field', async () => {
    render(<StreamComposer onPosted={async () => {}} setMessage={() => {}} onOptimistic={() => {}} onSettled={() => {}} />)
    fireEvent.focus(await screen.findByPlaceholderText('write a post…'))
    const urlField = (await screen.findByPlaceholderText(/link url/)) as HTMLInputElement
    fireEvent.change(screen.getByPlaceholderText('subject'), { target: { value: 'a link post' } })
    fireEvent.change(urlField, { target: { value: 'https://example.com/x' } })
    fireEvent.change(screen.getByPlaceholderText(/content/), { target: { value: 'body' } })
    fireEvent.click(screen.getByRole('button', { name: 'post' }))
    await waitFor(() => expect(lastPost).toMatchObject({ url: 'https://example.com/x', subject: 'a link post', topicUri: 'at://sys/app.vibe.topic/news' }))
    // The form collapsed; reopening shows an empty url field.
    fireEvent.focus(await screen.findByPlaceholderText('write a post…'))
    const urlAgain = (await screen.findByPlaceholderText(/link url/)) as HTMLInputElement
    expect(urlAgain.value).toBe('')
  })

  it('omits the url key when the field is empty', async () => {
    render(<StreamComposer onPosted={async () => {}} setMessage={() => {}} onOptimistic={() => {}} onSettled={() => {}} />)
    fireEvent.focus(await screen.findByPlaceholderText('write a post…'))
    fireEvent.change(screen.getByPlaceholderText('subject'), { target: { value: 'plain' } })
    fireEvent.change(screen.getByPlaceholderText(/content/), { target: { value: 'body' } })
    fireEvent.click(screen.getByRole('button', { name: 'post' }))
    await waitFor(() => expect(lastPost).toMatchObject({ subject: 'plain' }))
    expect(lastPost).not.toHaveProperty('url')
  })
})
