import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'

// vibe-topics #147: passkey login (discoverable, no username), passkey at
// signup, and list/rename/remove/add in settings. navigator.credentials is
// faked; the api mock answers the BFF passkey doors.

const LOGIN_OPTIONS = {
  publicKey: {
    challenge: 'bG9naW4tY2hhbGxlbmdl', // base64url "login-challenge"
    rpId: 'topics.test',
    timeout: 60000,
    userVerification: 'required',
    allowCredentials: [],
  },
}
const CREATION_OPTIONS = {
  publicKey: {
    challenge: 'cmVnaXN0ZXItY2hhbGxlbmdl', // "register-challenge"
    rp: { id: 'topics.test', name: 'Topics' },
    user: { id: 'ZGlkOnBsdDphbGljZQ', name: 'alice.topics.test', displayName: 'alice.topics.test' }, // "did:plc:alice"
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    excludeCredentials: [],
    authenticatorSelection: { residentKey: 'required' },
  },
}
const PK = {
  id: 'Y3JlZGVudGlhbC1pZA',
  name: 'laptop',
  createdAt: '2026-12-05T10:00:00Z',
}

let passkeysList = [PK]
let signedIn = false
let listFails = false // GET /api/auth/passkeys answers 500
let profileDisplay = 'me' // empty displayName forces the setup page

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    getToken: () => (signedIn ? 'token' : null),
    currentHandle: () => (signedIn ? 'me.topics.test' : null),
    currentDID: () => (signedIn ? 'did:plc:me' : null),
    api: vi.fn(async (path: string, opts?: RequestInit) => {
      if (path === '/api/auth/instance') return { notice: '' }
      // Open-mode register: a session comes back (a pending answer, #145,
      // carries status:'pending' and no token instead).
      if (path === '/api/auth/register') return { did: 'did:plc:alice', handle: 'alice.topics.test', accessJwt: 'reg-token' }
      if (path === '/api/auth/passkey/login-options') return LOGIN_OPTIONS
      if (path === '/api/auth/passkey/login')
        return { did: 'did:plc:alice', handle: 'alice.topics.test', accessJwt: 'pk-token' }
      if (path === '/api/auth/passkey/register-options') return CREATION_OPTIONS
      if (path === '/api/auth/passkey/register') return { passkey: { ...PK, name: JSON.parse(String(opts?.body)).name } }
      if (path === '/api/auth/passkeys') {
        if (listFails) throw new real.APIError(500, 'boom')
        return { passkeys: passkeysList }
      }
      if (path === '/api/auth/passkey/rename' || path === '/api/auth/passkey/delete') return {}
      if (signedIn && path.startsWith('/api/v1/profiles'))
        return { profile: { did: 'did:plc:me', handle: 'me.topics.test', displayName: profileDisplay, roles: [] } }
      if (signedIn && path.startsWith('/api/v1/subscriptions')) return { subscriptions: [] }
      return {}
    }),
  }
})

// Fake WebAuthn client: the classes jsdom lacks, plus navigator.credentials.
class FakeAttestationResponse {
  clientDataJSON = new Uint8Array([1, 2, 3]).buffer
  attestationObject = new Uint8Array([4, 5, 6]).buffer
}
class FakeAssertionResponse {
  clientDataJSON = new Uint8Array([1, 2, 3]).buffer
  authenticatorData = new Uint8Array([7, 8, 9]).buffer
  signature = new Uint8Array([10, 11]).buffer
  userHandle = new Uint8Array([12]).buffer
}
class FakeCredential {
  id = 'Y3JlZGVudGlhbC1pZA'
  rawId = new Uint8Array([65, 66, 67]).buffer
  type = 'public-key'
  authenticatorAttachment = 'platform'
  constructor(public response: FakeAttestationResponse | FakeAssertionResponse) {}
  getClientExtensionResults() {
    return {}
  }
}

const getMock = vi.fn(async (opts: { publicKey: unknown; mediation?: string }) => {
  void opts
  return new FakeCredential(new FakeAssertionResponse())
})
const createMock = vi.fn(async (opts: { publicKey: unknown }) => {
  void opts
  return new FakeCredential(new FakeAttestationResponse())
})

async function renderApp(route: string) {
  vi.resetModules()
  ;(window as unknown as { PublicKeyCredential: unknown }).PublicKeyCredential = FakeCredential
  ;(window as unknown as { AuthenticatorAttestationResponse: unknown }).AuthenticatorAttestationResponse = FakeAttestationResponse
  ;(window as unknown as { AuthenticatorAssertionResponse: unknown }).AuthenticatorAssertionResponse = FakeAssertionResponse
  Object.defineProperty(window.navigator, 'credentials', {
    value: { get: getMock, create: createMock },
    configurable: true,
  })
  const { default: App } = await import('../App')
  const apiMod = (await import('../api')) as typeof import('../api')
  const apiMock = vi.mocked(apiMod.api)
  apiMock.mockClear()
  getMock.mockClear()
  createMock.mockClear()
  window.history.pushState({}, '', route)
  const utils = render(<App />)
  return { ...utils, api: apiMock }
}

afterEach(() => {
  cleanup()
  passkeysList = [PK]
  signedIn = false
  listFails = false
  profileDisplay = 'me'
  sessionStorage.clear()
  delete (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential
})

describe('passkeys (vibe-topics #147)', () => {
  it('logs in with a passkey from /login, no username', async () => {
    const { findByRole, api, container } = await renderApp('/login')
    fireEvent.click(await findByRole('button', { name: 'sign in with a passkey' }))
    await waitFor(() => {
      expect(api.mock.calls.some(([p]) => p === '/api/auth/passkey/login-options')).toBe(true)
      expect(getMock).toHaveBeenCalledTimes(1)
      // the challenge crossed as an ArrayBuffer, not a string
      const arg = getMock.mock.calls[0][0] as { publicKey: { challenge: ArrayBuffer } }
      expect(arg.publicKey.challenge).toBeInstanceOf(ArrayBuffer)
      const loginCall = api.mock.calls.find(([p]) => p === '/api/auth/passkey/login')
      expect(loginCall).toBeTruthy()
      const body = JSON.parse(String(loginCall![1]?.body))
      expect(body.credential.rawId).toBe('QUJD') // base64url of [65,66,67]
      expect(typeof body.credential.response.signature).toBe('string')
      expect(body.credential.response.signature.length).toBeGreaterThan(0)
    })
    // signed in: the shell renders with the account's handle
    await waitFor(() => expect(container.querySelector('.handle-link')?.textContent).toContain('alice.topics.test'))
  })

  it('carries the signup passkey choice to step 2 and creates it there with a fresh click', async () => {
    profileDisplay = '' // no profile yet -> the shell forces the setup page
    const { findByRole, findByPlaceholderText, findByText, getByText, api } = await renderApp('/register')
    await findByText('step 1 of 2: account')
    fireEvent.change(await findByPlaceholderText(/name \(3/), { target: { value: 'alice' } })
    fireEvent.change(await findByPlaceholderText(/password/), { target: { value: 'password123' } })
    fireEvent.change(await findByPlaceholderText(/email/), { target: { value: 'a@b.co' } })
    fireEvent.click(await findByRole('checkbox', { name: /also create a passkey/ }))
    fireEvent.click(getByText('continue'))
    signedIn = true // the register door set the session; the mock reads this live
    await waitFor(() => expect(api.mock.calls.some(([p]) => p === '/api/auth/register')).toBe(true))
    // No ceremony on step 1: the click's transient user activation is gone
    // after the register round trip (CAPTCHA proof of work included), and
    // Safari/iOS would refuse credentials.create — #91 R1 m2.
    expect(api.mock.calls.some(([p]) => p === '/api/auth/passkey/register-options')).toBe(false)
    expect(createMock).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('topics.wantPasskey')).toBe('1')
    // Step 2 (profile setup) offers a button; a fresh click provides the
    // activation.
    fireEvent.click(await findByRole('button', { name: 'create a passkey on this device' }))
    await waitFor(() => {
      expect(api.mock.calls.some(([p]) => p === '/api/auth/passkey/register-options')).toBe(true)
      const reg = api.mock.calls.find(([p]) => p === '/api/auth/passkey/register')
      expect(reg).toBeTruthy()
      expect(JSON.parse(String(reg![1]?.body)).name).toBe('this device')
      expect(createMock).toHaveBeenCalledTimes(1)
    })
    expect(sessionStorage.getItem('topics.wantPasskey')).toBeNull()
  })

  it('lists, renames, removes and adds passkeys in settings', async () => {
    signedIn = true
    const { container, findByText, findByRole, findByPlaceholderText, findAllByRole, api } = await renderApp('/')
    await waitFor(() => expect(container.querySelector('.my-topics-link')).not.toBeNull())
    fireEvent.click(container.querySelector('.handle-link')!)
    await findByText('passkeys')
    // listed from GET /api/auth/passkeys
    await waitFor(() => expect(api.mock.calls.some(([p]) => p === '/api/auth/passkeys')).toBe(true))
    expect(await findByText(/laptop|added/)).toBeTruthy()
    // rename: change the row's name input and click rename
    const nameInput = await findByRole('textbox', { name: /name of passkey/ })
    fireEvent.change(nameInput, { target: { value: 'phone' } })
    fireEvent.click(await findByRole('button', { name: 'rename' }))
    await waitFor(() => {
      const call = api.mock.calls.find(([p]) => p === '/api/auth/passkey/rename')
      expect(call).toBeTruthy()
      expect(JSON.parse(String(call![1]?.body))).toEqual({ id: PK.id, name: 'phone' })
    })
    // remove is two-step (immediate effect, so no silent misclick)
    fireEvent.click(await findByRole('button', { name: 'remove' }))
    expect(api.mock.calls.some(([p]) => p === '/api/auth/passkey/delete')).toBe(false)
    fireEvent.click(await findByRole('button', { name: 'confirm remove?' }))
    await waitFor(() => {
      const call = api.mock.calls.find(([p]) => p === '/api/auth/passkey/delete')
      expect(call).toBeTruthy()
      expect(JSON.parse(String(call![1]?.body))).toEqual({ id: PK.id })
    })
    // add: fill the name and submit
    fireEvent.change(await findByPlaceholderText(/new passkey name/), { target: { value: 'tablet' } })
    fireEvent.click(await findByRole('button', { name: 'add a passkey' }))
    await waitFor(() => {
      expect(api.mock.calls.some(([p]) => p === '/api/auth/passkey/register-options')).toBe(true)
      const reg = api.mock.calls.find(([p]) => p === '/api/auth/passkey/register')
      expect(reg).toBeTruthy()
      expect(JSON.parse(String(reg![1]?.body)).name).toBe('tablet')
      expect(createMock).toHaveBeenCalledTimes(1)
    })
    // no checkbox label conflict: the settings list re-rendered
    expect((await findAllByRole('button', { name: 'remove' })).length).toBe(1)
  })

  it('shows a load error, not an empty list, when the passkey list fails (#91 R1 m1)', async () => {
    signedIn = true
    listFails = true
    const { container, findByText, findByRole, api } = await renderApp('/')
    await waitFor(() => expect(container.querySelector('.my-topics-link')).not.toBeNull())
    fireEvent.click(container.querySelector('.handle-link')!)
    await findByText('could not load passkeys')
    // an error must not render as "no passkeys yet" (duplicate registrations)
    expect(container.textContent).not.toContain('no passkeys yet')
    // the add form stays hidden until the list has loaded
    expect(container.querySelector('input[placeholder*="new passkey name"]')).toBeNull()
    // retry reloads (the row name is an input value, not text)
    listFails = false
    fireEvent.click(await findByRole('button', { name: 'retry' }))
    await waitFor(() => {
      expect(api.mock.calls.filter(([p]) => p === '/api/auth/passkeys').length).toBeGreaterThanOrEqual(2)
      const row = container.querySelector('.passkey-row input') as HTMLInputElement | null
      expect(row?.value).toBe('laptop')
    })
  })
})
