import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'

// vibe-topics #200: AGPL §13 covers everyone who uses the client, so the
// signed-out pages (sign in, register) link to the source too.
vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    getToken: () => null,
    currentHandle: () => null,
    currentDID: () => null,
    api: vi.fn(async () => ({})),
  }
})

const { default: App } = await import('../App')
const { SOURCE_URL } = await import('../lib/source')

afterEach(cleanup)

describe('source link signed out', () => {
  it('is on the sign-in page and the register page', async () => {
    window.history.pushState({}, '', '/login')
    const { findByRole, findByText } = render(<App />)
    expect((await findByRole('link', { name: /source code/ })).getAttribute('href')).toBe(SOURCE_URL)
    fireEvent.click(await findByText('need an account? register'))
    expect((await findByRole('link', { name: /source code/ })).getAttribute('href')).toBe(SOURCE_URL)
  })
})
