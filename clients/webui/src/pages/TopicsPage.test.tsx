import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// The invite row's page wiring (#48 review R2 F9–F12): the API is mocked
// per path, the rest of the page runs as is.
const ME = 'did:plc:me'
const invited = {
  uri: 'at://did:plc:owner/eu.topicsapp.topic/t1',
  name: 'club',
  level: 'LEVEL_INVITED',
  creator: 'did:plc:owner',
  subscriberCount: 3,
}
let subscribed: string[] = []
let listed: Record<string, unknown>[] = [invited]
let inviteAnswer: () => Promise<unknown>
let searchFail = false
const calls: string[] = []

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string) => {
      calls.push(path)
      if (path.startsWith('/api/v1/invites/topic')) return inviteAnswer()
      if (path.startsWith('/api/v1/subscriptions')) return { subscriptions: subscribed.map((topicUri) => ({ topicUri })) }
      if (path.startsWith('/api/v1/topics/active')) return { topics: [] }
      if (searchFail && path.startsWith('/api/v1/topics?limit=25&q=')) throw new real.APIError(400, 'invalid query')
      if (path.startsWith('/api/v1/topics?limit=25&q=zz')) return { topics: [] }
      if (path.startsWith('/api/v1/topics?limit=25&q=')) return { topics: listed }
      if (path.startsWith('/api/v1/topics')) return { topics: [] }
      return {}
    }),
  }
})

const { APIError } = await import('../api')
const { TopicsPage } = await import('./TopicsPage')

function renderPage(setMessage = vi.fn()) {
  render(<TopicsPage setMessage={setMessage} onSubscriptionsChanged={() => {}} onOpenProfile={() => {}} />)
  return setMessage
}

// jsdom has no scrollIntoView; the panel-open effect calls it (#92).
const scrollIntoViewMock = vi.fn()
beforeEach(() => {
  calls.length = 0
  subscribed = [invited.uri]
  listed = [invited]
  inviteAnswer = async () => ({ canGenerate: true, code: '', codeExpiresAt: '' })
  searchFail = false
  scrollIntoViewMock.mockClear()
  Element.prototype.scrollIntoView = scrollIntoViewMock
})
afterEach(cleanup)

describe('TopicsPage invite row', () => {
  it('makes no invite request for a search, one per click', async () => {
    renderPage()
    const button = await screen.findByRole('button', { name: 'invite to club' })
    expect(calls.some((c) => c.startsWith('/api/v1/invites/topic'))).toBe(false)
    fireEvent.click(button)
    // R2 F11: the result takes focus from the button it replaced.
    const generate = await screen.findByRole('button', { name: 'generate an invite code for club' })
    expect(document.activeElement).toBe(generate)
    expect(calls.filter((c) => c.startsWith('/api/v1/invites/topic'))).toHaveLength(1)
  })

  it('is not offered to a non-member (R2 F10)', async () => {
    subscribed = []
    renderPage()
    await screen.findByText('club')
    expect(screen.queryByRole('button', { name: 'invite to club' })).toBeNull()
  })

  // R3 F15: the creator may invite without being subscribed.
  it('is offered to the creator even when not subscribed', async () => {
    subscribed = []
    listed = [{ ...invited, creator: ME }]
    renderPage()
    await screen.findByRole('button', { name: 'invite to club' })
  })

  // R3 F15: aria-disabled doesn't block clicks; the guard does.
  it('makes one request when clicked again while loading', async () => {
    let release: (v: unknown) => void = () => {}
    inviteAnswer = () => new Promise((r) => (release = r))
    renderPage()
    const button = await screen.findByRole('button', { name: 'invite to club' })
    fireEvent.click(button)
    await waitFor(() => expect(button.textContent).toBe('loading…'))
    fireEvent.click(button)
    release({ canGenerate: true, code: '', codeExpiresAt: '' })
    await screen.findByRole('button', { name: 'generate an invite code for club' })
    expect(calls.filter((c) => c.startsWith('/api/v1/invites/topic'))).toHaveLength(1)
  })

  // R3 F14: the user moved into the search box while the lookup ran; the
  // answer must not pull focus back to the row.
  it('leaves focus where the user moved it during the load', async () => {
    let release: (v: unknown) => void = () => {}
    inviteAnswer = () => new Promise((r) => (release = r))
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'invite to club' }))
    const search = screen.getByPlaceholderText(/search topics/)
    search.focus()
    release({ canGenerate: true, code: '', codeExpiresAt: '' })
    await screen.findByRole('button', { name: 'generate an invite code for club' })
    expect(document.activeElement).toBe(search)
  })

  it('treats a failed lookup as a failure, not as "can\'t invite" (R2 F9)', async () => {
    inviteAnswer = async () => {
      throw new APIError(503, 'service unavailable')
    }
    const setMessage = renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'invite to club' }))
    await waitFor(() => expect(setMessage).toHaveBeenCalledWith('service unavailable'))
    expect(screen.queryByText("you can't invite to this topic")).toBeNull()
    expect(screen.getByRole('button', { name: 'invite to club' }).textContent).toBe('invite…')
  })

  it('says "can\'t invite" only for the server\'s canGenerate: false', async () => {
    inviteAnswer = async () => ({ canGenerate: false, code: '', codeExpiresAt: '' })
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'invite to club' }))
    const note = await screen.findByText("you can't invite to this topic")
    expect(document.activeElement).toBe(note)
  })

  it('moves focus only after a click, not when a loaded row comes back', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'invite to club' }))
    await screen.findByRole('button', { name: 'generate an invite code for club' })
    // The user goes on typing: the row leaves the results and comes back,
    // with its invite info still cached. Focus must stay in the search box.
    const search = screen.getByPlaceholderText(/search topics/)
    search.focus()
    fireEvent.change(search, { target: { value: 'zz' } })
    await waitFor(() => expect(screen.queryByText('club')).toBeNull())
    fireEvent.change(search, { target: { value: 'cl' } })
    await screen.findByRole('button', { name: 'generate an invite code for club' })
    expect(document.activeElement).toBe(search)
  })

  it('keeps the focused button while loading', async () => {
    let release: (v: unknown) => void = () => {}
    inviteAnswer = () => new Promise((r) => (release = r))
    renderPage()
    const button = await screen.findByRole('button', { name: 'invite to club' })
    button.focus()
    fireEvent.click(button)
    await waitFor(() => expect(button.textContent).toBe('loading…'))
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect(document.activeElement).toBe(button)
    release({ canGenerate: true, code: '', codeExpiresAt: '' })
    await screen.findByRole('button', { name: 'generate an invite code for club' })
  })
})

// vibe-topics #54 (R1 W42–W45): a uuid-shaped search with no result offers
// the neutral invitation-code hint and prefills the hidden-topic form's id;
// a failed search never shows another query's results.
describe('TopicsPage search dead ends (#54)', () => {
  const UUID_A = '123e4567-e89b-42d3-a456-426614174000'
  const UUID_C = '123e4567-e89b-42d3-a456-426614174002'
  const UUID_B = '123e4567-e89b-42d3-a456-426614174001'
  const uuidInput = () => screen.getByLabelText(/topic id \(uuid\)/i) as HTMLInputElement

  it('hints at the hidden-topic form and prefills the id for an empty uuid search', async () => {
    renderPage()
    const search = screen.getByPlaceholderText(/search topics/)
    search.focus()
    fireEvent.change(search, { target: { value: UUID_A } })
    await screen.findByText(/have an invitation code/i)
    await waitFor(() => expect(uuidInput().value).toBe(UUID_A))
    // W45: the completed search must not move focus out of the search box…
    expect(document.activeElement).toBe(search)
    // …only the hint click does, landing on the code field (W43/W44).
    fireEvent.click(screen.getByRole('button', { name: 'hidden topic' }))
    expect(document.activeElement).toBe(document.getElementById('preview-code'))
    expect(scrollIntoViewMock).toHaveBeenCalled()
    expect(uuidInput().value).toBe(UUID_A)
  })

  it('shows no hint for a name query with no result', async () => {
    renderPage()
    fireEvent.change(screen.getByPlaceholderText(/search topics/), { target: { value: 'zz' } })
    await screen.findByText(/no topics found/)
    expect(screen.queryByText(/have an invitation code/i)).toBeNull()
    expect(uuidInput().value).toBe('')
  })

  it('clears stale results and surfaces the error when a search fails', async () => {
    renderPage()
    const search = screen.getByPlaceholderText(/search topics/)
    fireEvent.change(search, { target: { value: 'cl' } })
    await screen.findByText('club')
    searchFail = true
    fireEvent.change(search, { target: { value: 'clubx' } })
    await screen.findByText(/search failed/)
    expect(screen.queryByText('club')).toBeNull()
  })

  it('moves the auto-filled id to a new uuid dead-end while the field is untouched', async () => {
    renderPage()
    const search = screen.getByPlaceholderText(/search topics/)
    fireEvent.change(search, { target: { value: UUID_A } })
    await waitFor(() => expect(uuidInput().value).toBe(UUID_A))
    fireEvent.change(search, { target: { value: UUID_C } })
    await waitFor(() => expect(calls.filter((c) => c.includes(`uuid=${UUID_C}`))).toHaveLength(1))
    await waitFor(() => expect(uuidInput().value).toBe(UUID_C))
  })

  // W42: once the user typed their own id into the form, a later search
  // (e.g. re-run by create/join/subscribe) must not wipe it.
  it('never overwrites a manually typed topic id (W42)', async () => {
    renderPage()
    const search = screen.getByPlaceholderText(/search topics/)
    fireEvent.change(search, { target: { value: UUID_A } })
    await waitFor(() => expect(uuidInput().value).toBe(UUID_A))
    fireEvent.change(uuidInput(), { target: { value: UUID_B } })
    expect(uuidInput().value).toBe(UUID_B)
    fireEvent.change(search, { target: { value: UUID_C } })
    await waitFor(() => expect(calls.filter((c) => c.includes(`uuid=${UUID_C}`))).toHaveLength(1))
    await screen.findByText(/have an invitation code/i)
    expect(uuidInput().value).toBe(UUID_B)
  })

  // W44: the hint click fills the uuid from the completed search, not a
  // search box edited within the debounce window.
  it('fills the search-time uuid on hint click, not a half-edited box (W44)', async () => {
    renderPage()
    const search = screen.getByPlaceholderText(/search topics/)
    fireEvent.change(search, { target: { value: UUID_A } })
    await screen.findByText(/have an invitation code/i)
    fireEvent.change(search, { target: { value: 'edited' } })
    fireEvent.click(screen.getByRole('button', { name: 'hidden topic' }))
    expect(uuidInput().value).toBe(UUID_A)
  })
})

// #50 review R1 F1: the list runs to the bottom of the window, so the
// composer comes before it, as on the stream.
describe('TopicsPage topic panel', () => {
  it('puts the composer above the message list', async () => {
    renderPage()
    fireEvent.click((await screen.findAllByText('topic settings'))[0])
    fireEvent.click(await screen.findByRole('button', { name: 'view messages' }))
    const subject = await screen.findByPlaceholderText('subject')
    const list = document.querySelector('.messages-panel ul.messages')!
    expect(list).not.toBeNull()
    expect(subject.closest('form')!.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  // vibe-topics #92: "view messages" deep in a long list renders the panel
  // below the viewport; opening it must scroll the panel heading into view.
  it('scrolls the panel heading into view when the panel opens', async () => {
    renderPage()
    fireEvent.click((await screen.findAllByText('topic settings'))[0])
    fireEvent.click(await screen.findByRole('button', { name: 'view messages' }))
    const heading = await screen.findByRole('heading', { name: 'club' })
    await waitFor(() => expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: 'start' }))
    expect(document.activeElement).toBe(heading)
  })
})
