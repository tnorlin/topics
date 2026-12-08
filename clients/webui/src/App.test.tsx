import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'

// #50 review R1 F3: the window is the one scroll container, so switching
// views starts the new view at the top. The API is mocked; a signed-in
// user with a profile lands on the stream.
vi.mock('./api', async (orig) => {
  const real = await orig<typeof import('./api')>()
  return {
    ...real,
    getToken: () => 'token',
    currentHandle: () => 'me.topics.test',
    currentDID: () => 'did:plc:me',
    api: vi.fn(async (path: string) =>
      path === '/api/auth/instance'
        ? { notice: '' } // #148: no instance notice in tests
        : path.startsWith('/api/v1/profiles')
        ? { profile: { did: 'did:plc:me', handle: 'me.topics.test', displayName: 'me', roles: [] } }
        : path.startsWith('/api/v1/subscriptions')
          ? { subscriptions: [{ topic: { uri: 'at://did:plc:x/app.vibe.topic/golang', name: 'golang' } }] }
          : {},
    ),
  }
})

const { default: App } = await import('./App')

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('App view switch', () => {
  it('scrolls to the top when the view changes', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    const { container } = render(<App />)
    await waitFor(() => expect(container.querySelector('.my-topics-link')).not.toBeNull())
    // Once on mount, not again on the profile load's re-render (R2 F8).
    expect(scrollTo).toHaveBeenCalledTimes(1)
    scrollTo.mockClear()
    fireEvent.click(container.querySelector('.my-topics-link')!)
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
    // Same view again: no reset (the key didn't change).
    scrollTo.mockClear()
    fireEvent.click(container.querySelector('.my-topics-link')!)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  // A sidebar topic or a post search changes only the stream filter, not
  // the page; the new list still starts at the top (#50 review R2 F7).
  it('scrolls to the top when the stream filter changes', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    const { container, findByText } = render(<App />)
    const topic = await findByText('golang')
    scrollTo.mockClear()
    fireEvent.click(topic)
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
    scrollTo.mockClear()
    const search = container.querySelector('.post-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: '#go' } })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
  })
})

// vibe-topics #79: the profile page's danger zone deletes the account only
// after the handle is typed back, then signs out; a wrong confirmation never
// calls the API.
describe('delete account (danger zone)', () => {
  async function openProfile(container: HTMLElement) {
    const { screen } = await import('@testing-library/react')
    fireEvent.click(container.querySelector('.handle-link')!)
    await screen.findByText('danger zone')
  }

  it('requires the handle typed back, then deletes and signs out', async () => {
    const { api } = await import('./api')
    const apiMock = vi.mocked(api)
    const { container, findByRole, findByPlaceholderText } = render(<App />)
    await waitFor(() => expect(container.querySelector('.my-topics-link')).not.toBeNull())
    await openProfile(container)

    fireEvent.click(await findByRole('button', { name: 'delete my account' }))
    const confirm = await findByRole('button', { name: 'permanently delete my account' })
    expect((confirm as HTMLButtonElement).disabled).toBe(true) // nothing typed yet

    // Wrong handle: still disabled, no API call.
    fireEvent.change(await findByPlaceholderText('@me.topics.test'), { target: { value: '@someone-else' } })
    expect((confirm as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(await findByPlaceholderText('@me.topics.test'), { target: { value: 'me.topics.test' } })
    expect((confirm as HTMLButtonElement).disabled).toBe(false)
    // Count only deleteAccount calls: after sign-out the login page mounts
    // and fetches the instance notice (#148), which is a different call.
    const deleteCalls = () =>
      apiMock.mock.calls.filter(([p]) => p === '/xrpc/com.atproto.server.deleteAccount').length
    const before = deleteCalls()
    fireEvent.click(confirm)
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/xrpc/com.atproto.server.deleteAccount', { method: 'DELETE' })
    })
    expect(deleteCalls()).toBe(before + 1)
    // Signed out: back on the login page.
    await waitFor(() => expect(container.querySelector('.handle-link')).toBeNull())
  })

  it('cancel keeps the account', async () => {
    const { api } = await import('./api')
    const apiMock = vi.mocked(api)
    apiMock.mockClear()
    const { container, findByRole, findByText } = render(<App />)
    await waitFor(() => expect(container.querySelector('.my-topics-link')).not.toBeNull())
    await openProfile(container)
    fireEvent.click(await findByRole('button', { name: 'delete my account' }))
    fireEvent.click(await findByRole('button', { name: 'cancel' }))
    await findByText('danger zone')
    expect(apiMock.mock.calls.some((c) => c[0] === '/xrpc/com.atproto.server.deleteAccount')).toBe(false)
  })
})

// vibe-topics #200: signed-in users find the source of the running
// release in the settings menu (the sign-in and register pages carry the
// same link for everyone else).
describe('source link in the settings menu', () => {
  it('links to the published source of this version', async () => {
    const { findByText, findByRole } = render(<App />)
    fireEvent.click(await findByText('settings ▾'))
    const link = await findByRole('menuitem', { name: /source code/ })
    const { SOURCE_URL } = await import('./lib/source')
    expect(link.getAttribute('href')).toBe(SOURCE_URL)
  })
})
