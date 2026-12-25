import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'

// vibe-topics #152: a router test that loads each route. Rendering <App />
// at a given URL (as a deep-link reload would, since the BFF and the vite
// dev server both serve index.html for any non-file path) must render
// that route's page.

let signedIn = true
vi.mock('./api', async (orig) => {
  const real = await orig<typeof import('./api')>()
  return {
    ...real,
    getToken: () => (signedIn ? 'token' : null),
    currentHandle: () => (signedIn ? 'me.topics.test' : null),
    currentDID: () => (signedIn ? 'did:plc:me' : null),
    api: vi.fn(async (path: string) => {
      if (path.startsWith('/api/v1/profiles/handle/')) {
        return { profile: { did: 'did:plc:bob', handle: 'bob', displayName: 'Bob', roles: [] } }
      }
      if (path.startsWith('/api/v1/profiles')) {
        return { profile: { did: 'did:plc:me', handle: 'me.topics.test', displayName: 'me', roles: [] } }
      }
      if (path.startsWith('/api/v1/subscriptions')) {
        return { subscriptions: [{ topic: { uri: 'at://did:plc:x/eu.topicsapp.topic/golang', name: 'golang' } }] }
      }
      if (path.startsWith('/api/v1/topics/active')) return { topics: [] }
      if (path.startsWith('/api/v1/topics?limit=25&q=')) {
        return { topics: [{ uri: 'at://did:plc:owner/eu.topicsapp.topic/club', name: 'club', level: 'public', creator: 'did:plc:owner', subscriberCount: 3 }] }
      }
      if (path.startsWith('/api/v1/topics')) return { topics: [] }
      if (path.startsWith('/api/v1/messages/item')) {
        return {
          message: {
            uri: 'at://did:plc:x/eu.topicsapp.post/p1',
            cid: 'cid',
            topicUri: 'at://did:plc:x/eu.topicsapp.topic/golang',
            topicName: 'golang',
            authorDid: 'did:plc:x',
            authorName: 'x',
            subject: 'hello',
            content: 'a post',
            createdAt: new Date().toISOString(),
          },
          authorAvatars: {},
        }
      }
      if (path.startsWith('/api/v1/messages')) return { messages: [], authorAvatars: {}, cursor: null }
      if (path.startsWith('/api/v1/notifications')) return { notifications: [], unreadCount: 0 }
      if (path.startsWith('/api/v1/stream')) return { messages: [], authorAvatars: {}, cursor: null }
      return {}
    }),
  }
})

const { default: App, postPath } = await import('./App')
const { matchPath, Navigate, RoutedErrorBoundary, RouterProvider, Routes, useNavigate } =
  await import('./lib/router')

beforeEach(() => {
  // jsdom has no scrollIntoView; the topic panel's open effect calls it (#92).
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  signedIn = true
  window.history.replaceState(null, '', '/')
})

async function renderAt(route: string) {
  window.history.replaceState(null, '', route)
  return render(<App />)
}

describe('matchPath', () => {
  it('matches static and param segments, rejects the rest', () => {
    expect(matchPath('/', '/')).toEqual({})
    expect(matchPath('/t/:name', '/t/club')).toEqual({ name: 'club' })
    expect(matchPath('/t/:name', '/t/a%20b')).toEqual({ name: 'a b' })
    expect(matchPath('/t/:name', '/topics')).toBeNull()
    expect(matchPath('/t/:name', '/t')).toBeNull()
    expect(matchPath('/t/:name', '/t/a/b')).toBeNull()
  })
})

describe('App routes (deep-link render)', () => {
  it('loads / as the stream when signed in', async () => {
    const { container } = await renderAt('/')
    await waitFor(() => expect(container.querySelector('.my-topics-link')).not.toBeNull())
  })

  it('loads /login when signed out', async () => {
    signedIn = false
    const { findByRole } = await renderAt('/login')
    expect(await findByRole('heading', { name: 'log in' })).toBeTruthy()
  })

  it('loads /register when signed out', async () => {
    signedIn = false
    const { findByRole } = await renderAt('/register')
    expect(await findByRole('heading', { name: 'register' })).toBeTruthy()
  })

  it('loads /topics', async () => {
    const { findByPlaceholderText } = await renderAt('/topics')
    expect(await findByPlaceholderText('search topics… (topic id for hidden topics)')).toBeTruthy()
  })

  it('loads /t/:name with the topic panel open', async () => {
    const { findByRole } = await renderAt('/t/club')
    expect(await findByRole('heading', { name: 'club' })).toBeTruthy()
  })

  it('loads /p/:did/:coll/:rkey as the post page, with no %2F in the generated path (W13)', async () => {
    // The gateway un-escapes %2F and 307-redirects, so a post URL must
    // never contain it — an at:// URI in one segment always would.
    const path = postPath('at://did:plc:x/eu.topicsapp.post/p1', 'at://did:plc:x/eu.topicsapp.post/parent')
    // The gateway only normalizes the path; ?parent= is a query value and
    // is not un-escaped (review W13).
    expect(path.split('?')[0]).not.toContain('%2F')
    expect(path).toContain('?parent=')
    const { container } = await renderAt(path)
    await waitFor(() => expect(container.querySelector('.post-page')).not.toBeNull())
    expect(window.location.pathname).toBe('/p/did%3Aplc%3Ax/eu.topicsapp.post/p1')
  })

  it('a malformed % sequence falls through to the stream instead of blanking the app (W14)', async () => {
    const { container } = await renderAt('/u/%E0%A4%A')
    await waitFor(() => expect(container.querySelector('.my-topics-link')).not.toBeNull())
    // Navigate redirects in an effect, after the shell renders: wait for
    // the path too, not only the sidebar (a flake under load).
    await waitFor(() => expect(window.location.pathname).toBe('/'))
  })

  it('loads /u/:handle as the profile page (deep link)', async () => {
    const { findByText } = await renderAt('/u/bob')
    expect(await findByText('@bob')).toBeTruthy()
  })

  it('loads /profile and /settings as the profile page', async () => {
    const a = await renderAt('/profile')
    expect(await a.findByText('danger zone')).toBeTruthy()
    cleanup()
    const b = await renderAt('/settings')
    expect(await b.findByText('danger zone')).toBeTruthy()
  })

  it('redirects an unknown path to /', async () => {
    const { container } = await renderAt('/no-such-page')
    await waitFor(() => expect(container.querySelector('.my-topics-link')).not.toBeNull())
    // Navigate redirects in an effect, after the shell renders: wait for
    // the path too, not only the sidebar (a flake under load).
    await waitFor(() => expect(window.location.pathname).toBe('/'))
  })
})

describe('router edge cases (W17, W18)', () => {
  function Thrower(): never {
    throw new Error('boom')
  }

  it('identical navigation adds no duplicate history entries (W18)', () => {
    window.history.replaceState(null, '', '/')
    function Go() {
      const navigate = useNavigate()
      return <button onClick={() => navigate('/topics')}>go</button>
    }
    const { getByText } = render(
      <RouterProvider>
        <Go />
      </RouterProvider>,
    )
    const before = window.history.length
    fireEvent.click(getByText('go'))
    fireEvent.click(getByText('go'))
    fireEvent.click(getByText('go'))
    expect(window.location.pathname).toBe('/topics')
    expect(window.history.length).toBe(before + 1)
  })

  it('the error fallback recovers in place when the route changes (W17)', async () => {
    window.history.replaceState(null, '', '/bad')
    const { getByText, queryByText, findByText } = render(
      <RouterProvider>
        <RoutedErrorBoundary>
          <Routes
            routes={[
              { path: '/bad', element: <Thrower /> },
              { path: '/', element: <div>home-page</div> },
            ]}
            notFound={<Navigate to="/" />}
          />
        </RoutedErrorBoundary>
      </RouterProvider>,
    )
    expect(getByText('something went wrong rendering this page')).toBeTruthy()
    fireEvent.click(getByText('go to the stream'))
    expect(await findByText('home-page')).toBeTruthy()
    expect(queryByText('something went wrong rendering this page')).toBeNull()
    expect(window.location.pathname).toBe('/')
  })
})
