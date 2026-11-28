import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// ViewProfilePage presentation (vibe-topics #43): the bio renders as plain
// text (newlines preserved via CSS), the profile-page avatar is the 160px
// .avatar-profile (not the 48px picker class), and clicking it opens the
// stored 400x400 source in an Escape-closable lightbox with focus managed.

const ME = 'did:plc:me'
let profile: Record<string, unknown> | null = null

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => ME,
    api: vi.fn(async (path: string) => {
      if (path.startsWith('/api/v1/profiles')) {
        if (!profile) throw new real.APIError(404, 'not found')
        return { profile }
      }
      return {}
    }),
  }
})

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ setMessage: vi.fn() }),
}))

// The connection/block buttons fire their own API calls on mount; they are
// not under test here.
vi.mock('../components/Connections', () => ({
  ConnectButton: () => null,
  MutualConnections: () => null,
  BlockButton: () => null,
}))

const { ViewProfilePage } = await import('./ViewProfilePage')
const { RouterProvider, Routes } = await import('../lib/router')

function renderPage(handle: string) {
  window.history.pushState(null, '', `/u/${encodeURIComponent(handle)}`)
  render(
    <RouterProvider>
      <Routes routes={[{ path: '/u/:handle', element: <ViewProfilePage /> }]} />
    </RouterProvider>,
  )
}

beforeEach(() => {
  profile = {
    did: 'did:plc:other',
    handle: 'other.topics.test',
    displayName: 'Other',
    avatar: 'data:image/jpeg;base64,AAAA',
    bio: 'line one\nline two',
    roles: ['ROLE_USER'],
  }
})
afterEach(() => {
  cleanup()
  window.history.pushState(null, '', '/')
  profile = null
})

describe('ViewProfilePage bio + avatar presentation (#43)', () => {
  it('renders the bio as plain text and the avatar at profile scale', async () => {
    renderPage('other.topics.test')
    // getByText normalizes newlines; assert on the raw textContent instead.
    await waitFor(() => expect(document.querySelector('.profile-bio')).toBeTruthy())
    const bio = document.querySelector('.profile-bio')
    expect(bio?.textContent).toBe('line one\nline two')
    const img = document.querySelector('img.avatar-profile')
    expect(img).toBeTruthy()
    expect(img?.getAttribute('src')).toBe('data:image/jpeg;base64,AAAA')
    // Not the 48px picker class.
    expect(document.querySelector('img.avatar-preview')).toBeNull()
  })

  it('opens the full-size lightbox on click and closes on Escape, restoring focus', async () => {
    renderPage('other.topics.test')
    const btn = await screen.findByRole('button', { name: 'view full-size avatar' })
    fireEvent.click(btn)
    const dlg = await screen.findByRole('dialog', { name: 'full-size avatar' })
    const full = document.querySelector('img.avatar-full')
    expect(full).toBeTruthy()
    expect(full?.getAttribute('src')).toBe('data:image/jpeg;base64,AAAA')
    // Focus lands on the in-dialog close button (W58), not the backdrop.
    const closeBtn = screen.getByRole('button', { name: 'close' })
    expect(document.activeElement).toBe(closeBtn)
    expect(dlg.contains(closeBtn)).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'full-size avatar' })).toBeNull())
    expect(document.activeElement).toBe(btn)
  })

  it('closes via the in-dialog close button, and resets when the handle changes (W58)', async () => {
    renderPage('other.topics.test')
    const btn = await screen.findByRole('button', { name: 'view full-size avatar' })
    fireEvent.click(btn)
    await screen.findByRole('dialog', { name: 'full-size avatar' })
    fireEvent.click(screen.getByRole('button', { name: 'close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'full-size avatar' })).toBeNull())

    // Open again, then navigate to another profile: the lightbox must not
    // re-open on the next profile's avatar.
    fireEvent.click(btn)
    await screen.findByRole('dialog', { name: 'full-size avatar' })
    profile = { ...profile, did: 'did:plc:third', handle: 'third.topics.test', displayName: 'Third' }
    window.history.pushState(null, '', '/u/third.topics.test')
    fireEvent(window, new PopStateEvent('popstate'))
    await waitFor(() => expect(screen.getByText('Third')).toBeTruthy())
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'full-size avatar' })).toBeNull())
  })

  it('renders no bio element and no avatar button when both are empty', async () => {
    profile = { did: 'did:plc:other', handle: 'other.topics.test', displayName: 'Other', roles: ['ROLE_USER'] }
    renderPage('other.topics.test')
    await waitFor(() => expect(screen.getByText('@other.topics.test')).toBeTruthy())
    expect(document.querySelector('.profile-bio')).toBeNull()
    expect(screen.queryByRole('button', { name: 'view full-size avatar' })).toBeNull()
  })
})
