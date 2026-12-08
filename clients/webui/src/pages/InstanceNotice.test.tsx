import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'

// vibe-topics #148: when the instance sets INSTANCE_NOTICE (served at
// GET /api/auth/instance), the auth pages show the notice with a link to the
// trust-model page, and registration can't be submitted without ticking the
// acknowledgement checkbox. With no notice, nothing changes.
const NOTICE =
  'Topics on topicsapp.eu is a proof of concept. Traffic passes through Cloudflare, which can read what you send here, including your password.'

let noticeResponse: { notice: string } = { notice: '' }
// When true, the instance endpoint never resolves (notice still loading).
let noticePending = false
// When true, the app renders signed in, for the password-change form test.
let signedIn = false

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    getToken: () => (signedIn ? 'token' : null),
    currentHandle: () => (signedIn ? 'me.topics.test' : null),
    currentDID: () => (signedIn ? 'did:plc:me' : null),
    api: vi.fn(async (path: string) => {
      if (path === '/api/auth/instance') return noticePending ? new Promise(() => {}) : noticeResponse
      if (signedIn && path.startsWith('/api/v1/profiles'))
        return { profile: { did: 'did:plc:me', handle: 'me.topics.test', displayName: 'me', roles: [] } }
      if (signedIn && path.startsWith('/api/v1/subscriptions')) return { subscriptions: [] }
      return {}
    }),
  }
})

// Each test gets a fresh module graph so the notice cache in lib/instance
// starts empty (it is once per page load in production).
async function renderApp(route: string) {
  vi.resetModules()
  const { default: App } = await import('../App')
  const { TRUST_URL } = await import('../lib/instance')
  const apiMod = (await import('../api')) as typeof import('../api')
  const apiMock = vi.mocked(apiMod.api)
  apiMock.mockClear()
  window.history.pushState({}, '', route)
  const utils = render(<App />)
  return { ...utils, TRUST_URL, api: apiMock }
}

afterEach(() => {
  cleanup()
  noticeResponse = { notice: '' }
  noticePending = false
  signedIn = false
})

describe('instance notice (vibe-topics #148)', () => {
  it('is off by default: no banner on login or register', async () => {
    const { findByRole, queryByRole } = await renderApp('/login')
    await findByRole('heading', { name: 'log in' })
    await waitFor(() => expect(queryByRole('note')).toBeNull())
  })

  it('shows the notice with a docs link on login and register when set', async () => {
    noticeResponse = { notice: NOTICE }
    const { findByRole, findByText, TRUST_URL } = await renderApp('/login')
    const banner = await findByRole('note')
    expect(banner.textContent).toContain('Cloudflare')
    // Rendered as text, with the link to the full explanation.
    const link = banner.querySelector('a')
    expect(link?.getAttribute('href')).toBe(TRUST_URL)
    expect(link?.getAttribute('target')).toBe('_blank')
    fireEvent.click(await findByText('need an account? register'))
    expect((await findByRole('note')).textContent).toContain('proof of concept')
  })

  it('blocks registration until the checkbox is ticked, then sends noticeAcknowledgedAt', async () => {
    noticeResponse = { notice: NOTICE }
    const { findByRole, findByPlaceholderText, findByText, getByText, api } = await renderApp('/register')
    await findByRole('note')
    fireEvent.change(await findByPlaceholderText(/name \(3/), { target: { value: 'alice' } })
    fireEvent.change(await findByPlaceholderText(/password/), { target: { value: 'password123' } })
    fireEvent.change(await findByPlaceholderText(/email/), { target: { value: 'a@b.co' } })
    fireEvent.click(getByText('continue'))
    // Not submitted: the checkbox is unticked.
    await findByText('please confirm you have read the notice')
    expect(api.mock.calls.some(([p]) => p === '/api/auth/register')).toBe(false)
    fireEvent.click(await findByRole('checkbox'))
    fireEvent.click(getByText('continue'))
    await waitFor(() => {
      const call = api.mock.calls.find(([p]) => p === '/api/auth/register')
      expect(call).toBeTruthy()
      const body = JSON.parse(String(call![1]?.body))
      expect(typeof body.noticeAcknowledgedAt).toBe('string')
    })
  })

  it('keeps the register submit disabled while the notice is still loading', async () => {
    noticePending = true
    const { findByPlaceholderText, getByText, queryByRole, api } = await renderApp('/register')
    await findByPlaceholderText(/name \(3/)
    fireEvent.change(await findByPlaceholderText(/name \(3/), { target: { value: 'alice' } })
    fireEvent.change(await findByPlaceholderText(/password/), { target: { value: 'password123' } })
    fireEvent.change(await findByPlaceholderText(/email/), { target: { value: 'a@b.co' } })
    const btn = getByText('continue') as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    fireEvent.click(btn)
    // No submit happened while the notice state was unknown (#90 R1 m1).
    expect(api.mock.calls.some(([p]) => p === '/api/auth/register')).toBe(false)
    expect(queryByRole('note')).toBeNull()
  })

  it('shows the notice on the password-change form and posts both passwords', async () => {
    noticeResponse = { notice: NOTICE }
    signedIn = true
    const { container, findByRole, findByPlaceholderText, findByText, api } = await renderApp('/')
    await waitFor(() => expect(container.querySelector('.my-topics-link')).not.toBeNull())
    fireEvent.click(container.querySelector('.handle-link')!)
    await findByRole('heading', { name: 'change password' })
    // Both passwords cross the edge on this form, so the notice is here too.
    expect((await findByRole('note')).textContent).toContain('proof of concept')
    fireEvent.change(await findByPlaceholderText('current password'), { target: { value: 'old-pass-123' } })
    fireEvent.change(await findByPlaceholderText('new password (min 8 characters)'), { target: { value: 'new-pass-456' } })
    // A mismatched repeat is refused before any API call (#90 R2 m3).
    fireEvent.change(await findByPlaceholderText('repeat new password'), { target: { value: 'new-pass-789' } })
    fireEvent.click(await findByRole('button', { name: 'change password' }))
    await findByText('the new passwords do not match')
    expect(api.mock.calls.some(([p]) => p === '/api/auth/change-password')).toBe(false)
    fireEvent.change(await findByPlaceholderText('repeat new password'), { target: { value: 'new-pass-456' } })
    fireEvent.click(await findByRole('button', { name: 'change password' }))
    await waitFor(() => {
      const call = api.mock.calls.find(([p]) => p === '/api/auth/change-password')
      expect(call).toBeTruthy()
      expect(JSON.parse(String(call![1]?.body))).toEqual({
        oldPassword: 'old-pass-123',
        newPassword: 'new-pass-456',
      })
    })
  })

  it('sends no noticeAcknowledgedAt and shows no checkbox when the instance has no notice', async () => {
    const { findByText, findByPlaceholderText, getByText, queryByRole, api } = await renderApp('/register')
    await findByText('step 1 of 2: account')
    await waitFor(() => expect(queryByRole('note')).toBeNull())
    expect(queryByRole('checkbox')).toBeNull()
    fireEvent.change(await findByPlaceholderText(/name \(3/), { target: { value: 'alice' } })
    fireEvent.change(await findByPlaceholderText(/password/), { target: { value: 'password123' } })
    fireEvent.change(await findByPlaceholderText(/email/), { target: { value: 'a@b.co' } })
    fireEvent.click(getByText('continue'))
    await waitFor(() => {
      const call = api.mock.calls.find(([p]) => p === '/api/auth/register')
      expect(call).toBeTruthy()
      expect(JSON.parse(String(call![1]?.body)).noticeAcknowledgedAt).toBeUndefined()
    })
  })
})
