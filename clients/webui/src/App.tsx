import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api, currentDID, listRegistrations } from './api'
import type { PostLink, Topic } from './types'
import { topicFromWire } from './lib/topics'
import { openProfileCard, SourceLink } from './components/common'
import { NotificationsMenu } from './components/NotificationsMenu'
import { PostPage } from './components/PostPage'
import { ProfileCardOverlay } from './components/ProfileCardOverlay'
import { HiddenUndoToast } from './components/HiddenUndoToast'
import { TopicsPage } from './pages/TopicsPage'
import { StreamPage, type StreamFilter } from './pages/StreamPage'
import { LoginPage } from './pages/LoginPage'
import { RegisterPage } from './pages/RegisterPage'
import { ProfileSetupPage } from './pages/ProfileSetupPage'
import { ProfilePage } from './pages/ProfilePage'
import { ViewProfilePage } from './pages/ViewProfilePage'
import { RequestsPage } from './pages/RequestsPage'
import { BlocksPage } from './pages/BlocksPage'
import { HiddenPostsPage } from './pages/HiddenPostsPage'
import { RegistrationsPage } from './pages/RegistrationsPage'
import { AdminReportsPage } from './pages/AdminReportsPage'
import { ConnectionsSidebar } from './components/Connections'
import { AuthProvider, useAuth } from './context/AuthContext'
import { DmProvider } from './dm/DmContext'
import {
  Link,
  Navigate,
  RouterProvider,
  RoutedErrorBoundary,
  Routes,
  useLocation,
  useNavigate,
  useNavigated,
  useParams,
} from './lib/router'

// The messages pages and the messenger under them load on first use
// (#78 R1 U4): other pages don't carry the DM code.
const MessagesPage = lazy(() => import('./pages/MessagesPage').then((m) => ({ default: m.MessagesPage })))
const ThreadPage = lazy(() => import('./pages/MessagesPage').then((m) => ({ default: m.ThreadPage })))
const loading = <div className="empty">loading…</div>

// The app shell (vibe-topics #152): header, sidebar and the route table.
// Pages live in src/pages/, auth state in AuthContext, and the router in
// lib/router.tsx gives every page a real URL.

// postPath builds the slash-free URL for a post (review W13): the gateway
// un-escapes %2F in a path segment and 307-redirects, so an at:// URI
// encoded into one segment breaks on reload/shared links. Split it into
// per-segment encoding instead — no %2F anywhere. ?parent= stays in the
// query, which the gateway does not path-normalize.
export function postPath(postUri: string, parentUri?: string): string {
  const parts = postUri.replace(/^at:\/\//, '').split('/')
  const path = `/p/${parts.map((p) => encodeURIComponent(p)).join('/')}`
  return parentUri ? `${path}?parent=${encodeURIComponent(parentUri)}` : path
}

function PostRoute() {
  const { did, coll, rkey } = useParams()
  const { search } = useLocation()
  const navigate = useNavigate()
  const navigated = useNavigated()
  const { setMessage } = useAuth()
  const parent = new URLSearchParams(search).get('parent')
  const link: PostLink = {
    postUri: `at://${did}/${coll}/${rkey}`,
    parentUri: parent || undefined,
  }
  return (
    <PostPage
      key={link.postUri}
      link={link}
      // A post opened directly (new tab, shared link) has no in-app
      // history: back would leave the app, so go to the stream (W15).
      onBack={() => { if (navigated) window.history.back(); else navigate('/') }}
      onOpenProfile={(d) => navigate(`/u/${encodeURIComponent(d)}`)}
      setMessage={setMessage}
    />
  )
}

function TopicRoute() {
  const { name } = useParams()
  const { setMessage } = useAuth()
  const navigate = useNavigate()
  return (
    <TopicsPage
      setMessage={setMessage}
      onSubscriptionsChanged={() => {}}
      onOpenProfile={(did) => navigate(`/u/${encodeURIComponent(did)}`)}
      routeTopicName={name}
    />
  )
}

function AppShell() {
  const { auth, profile, profileLoaded, message, setMessage, logout } = useAuth()
  const { path, search } = useLocation()
  const navigate = useNavigate()
  const [settingsOpen, setSettingsOpen] = useState(false)
  // Registration approval (vibe-topics #145, webui#92 R1 m3): the
  // "pending registrations" menu item shows only for approvers — probed
  // once per sign-in via the list door (403 = not an approver). The PDS
  // no longer audits GET-list denials, so this probe is free.
  const [isApprover, setIsApprover] = useState(false)
  const settingsBtn = useRef<HTMLButtonElement>(null)
  const [subscribedTopics, setSubscribedTopics] = useState<Topic[]>([])

  const refreshSubscribedTopics = useCallback(async () => {
    const did = currentDID()
    if (!did) return
    try {
      // includeTopics embeds each topic in the subscriptions response, so
      // this is one request instead of 1 + N.
      const res = await api<{
        subscriptions: { topic?: Topic }[]
      }>(`/api/v1/subscriptions?did=${encodeURIComponent(did)}&includeTopics=true`)
      const subs = res.subscriptions || []
      const topics: Topic[] = []
      let embedded = false
      for (const sub of subs) {
        if (sub.topic) {
          embedded = true
          topics.push(topicFromWire(sub.topic))
        }
      }
      if (embedded) {
        setSubscribedTopics(topics)
        return
      }
      // Fallback for older topics-service deployments that ignore the
      // includeTopics param: fetch each subscribed topic per-URI.
      const uris = await api<{ subscriptions: { topicUri: string }[] }>(
        `/api/v1/subscriptions?did=${encodeURIComponent(did)}`,
      )
      const fetched: Topic[] = []
      for (const sub of uris.subscriptions || []) {
        try {
          const t = await api<{ topic: Topic }>(
            `/api/v1/topics/item?uri=${encodeURIComponent(sub.topicUri)}`,
          )
          if (t.topic) fetched.push(topicFromWire(t.topic))
        } catch {
          // topic may not be indexed yet
        }
      }
      setSubscribedTopics(fetched)
    } catch {
      // not logged in / transient
    }
  }, [])

  useEffect(() => {
    if (auth && profile) void refreshSubscribedTopics()
  }, [auth, profile, refreshSubscribedTopics])

  // Approver probe for the "pending registrations" menu item (#145).
  // Any failure — 403 (not an approver) included — clears the flag: it
  // must never survive a logout/login switch on the same tab (R3).
  useEffect(() => {
    if (!auth) { setIsApprover(false); return }
    let dead = false
    listRegistrations()
      .then(() => { if (!dead) setIsApprover(true) })
      .catch(() => { if (!dead) setIsApprover(false) })
    return () => { dead = true }
  }, [auth])

  // hashtag chips in the stream dispatch this to filter the stream; with
  // real URLs the filter is the query string, so the filtered stream is
  // linkable.
  useEffect(() => {
    const onFilter = (e: Event) => {
      const d = (e as CustomEvent).detail as StreamFilter
      if (d && (d.kind === 'topic' || d.kind === 'hashtag') && d.value) {
        navigate(`/?${d.kind}=${encodeURIComponent(d.value)}`)
      }
    }
    window.addEventListener('topics-filter', onFilter)
    return () => window.removeEventListener('topics-filter', onFilter)
  }, [navigate])

  // The window is the one scroll container (vibe-topics #74), so a new
  // view starts at the top instead of inheriting the last view's offset
  // (#50 review R1 F3). The view key is the URL: page AND stream filter
  // changes scroll to top; re-clicking the same link does not (the router
  // treats identical navigation as a no-op). A layout effect runs before
  // every passive effect, so ThreadBlock's scrollIntoView on the post
  // page still wins.
  const viewKey = path + search
  useLayoutEffect(() => {
    window.scrollTo(0, 0)
  }, [viewKey])

  // Dropdown dismissal: click outside or Escape. (Mouse-leave is not
  // used — hover-gated menus are hostile to touch and to pointer users
  // who click to open.)
  useEffect(() => {
    if (!settingsOpen) return
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.('.settings-menu')) setSettingsOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSettingsOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      // Restore focus on dismissal (this cleanup runs when settingsOpen
      // leaves true — Escape or outside click — not on open).
      settingsBtn.current?.focus()
    }
  }, [settingsOpen])

  if (!auth) {
    return (
      <Routes
        routes={[
          { path: '/login', element: <LoginPage /> },
          { path: '/register', element: <RegisterPage /> },
        ]}
        notFound={<LoginPage />}
      />
    )
  }

  // Force profile creation: no profile record -> setup page regardless of page.
  if (profileLoaded && !profile) {
    return <ProfileSetupPage />
  }

  const onOpenProfile = (did: string) => navigate(`/u/${encodeURIComponent(did)}`)

  return (
    <div className="app">
      <header className="header">
        <Link className="logo" to="/" title="stream">
          topics
        </Link>
        <div className="nav-spacer" />
        <div className="header-right">
          {/* The @handle link is back as a visible profile link (#40);
              settings stays as its own affordance. */}
          <Link
            to="/profile"
            className={`handle-link${path === '/profile' || path === '/settings' ? ' active' : ''}`}
            title="your profile"
          >
            @{auth.handle}
          </Link>
          <Link
            to="/messages"
            className={`messages-link${path.startsWith('/messages') ? ' active' : ''}`}
            title="end-to-end encrypted messages"
          >
            messages
          </Link>
          <NotificationsMenu
            onOpenProfile={openProfileCard}
            onOpenProfilePage={onOpenProfile}
            onError={setMessage}
            onOpenPost={(link) => navigate(postPath(link.postUri, link.parentUri))}
            onOpenRegistrations={() => navigate('/admin/registrations')}
            onOpenTopic={(uri, name) => navigate(`/?topic=${encodeURIComponent(name)}&uri=${encodeURIComponent(uri)}`)}
            onJoined={() => void refreshSubscribedTopics()}
          />
          <div className="settings-menu">
            <button
              type="button"
              ref={settingsBtn}
              className="settings-link"
              title="settings"
              aria-haspopup="true"
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((o) => !o)}
            >
              settings ▾
            </button>
            {settingsOpen && (
              <div className="settings-dropdown" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setSettingsOpen(false); navigate('/profile') }}
                >
                  profile settings
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setSettingsOpen(false); navigate('/blocks') }}
                >
                  blocked users
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setSettingsOpen(false); navigate('/hidden') }}
                >
                  hidden posts
                </button>
                {isApprover && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setSettingsOpen(false); navigate('/admin/registrations') }}
                  >
                    pending registrations
                  </button>
                )}
                {/* The report inbox entry is NOT gated on a sign-in probe
                    (unlike pending registrations): every admin-inbox call
                    and 403 denial is audited server-side (api#162 R1 F6),
                    so probing would write a denial row per sign-in. The
                    page answers 403 with an access note instead. The label
                    says who it is for (webui#122 R1 F4) so curious clicks
                    are expectation-set rather than signal-training. */}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setSettingsOpen(false); navigate('/admin/reports') }}
                >
                  report inbox (platform admins)
                </button>
                <SourceLink className="settings-source" role="menuitem" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setSettingsOpen(false); logout() }}
                >
                  logout
                </button>
              </div>
            )}
          </div>
        </div>
      </header>
      <ProfileCardOverlay />
      <HiddenUndoToast onError={setMessage} />
      {message && <div className="message">{message}</div>}
      {!profileLoaded && <div className="empty">loading…</div>}
      {profileLoaded && profile && (
        <div className="layout">
          <aside className="sidebar">
            <input
              className="post-search"
              placeholder="search posts…"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  const q = (e.target as HTMLInputElement).value.trim()
                  if (q) {
                    navigate(`/?hashtag=${encodeURIComponent(q.replace(/^#/, ''))}`)
                  }
                }
              }}
            />
            <Link to="/topics" className="my-topics-link">
              <h3>topics</h3>
            </Link>
            <ul className="sidebar-topics">
              {subscribedTopics.map((t) => (
                <li key={t.uri}>
                  <Link to={`/?topic=${encodeURIComponent(t.name)}&uri=${encodeURIComponent(t.uri)}`}>{t.name}</Link>
                </li>
              ))}
              {subscribedTopics.length === 0 && (
                <li className="empty">no subscriptions yet</li>
              )}
            </ul>
            <ConnectionsSidebar />
          </aside>
          <main className="content">
            {/* Keyed by account: another login starts a fresh messenger. */}
            <DmProvider key={auth.did} did={auth.did}>
            <Routes
              routes={[
                { path: '/', element: <StreamPage setMessage={setMessage} onOpenProfile={onOpenProfile} /> },
                {
                  path: '/topics',
                  element: (
                    <TopicsPage
                      setMessage={setMessage}
                      onOpenProfile={onOpenProfile}
                      onSubscriptionsChanged={refreshSubscribedTopics}
                    />
                  ),
                },
                { path: '/t/:name', element: <TopicRoute /> },
                { path: '/p/:did/:coll/:rkey', element: <PostRoute /> },
                { path: '/u/:handle', element: <ViewProfilePage /> },
                { path: '/connections/requests', element: <RequestsPage /> },
                { path: '/blocks', element: <BlocksPage /> },
                { path: '/hidden', element: <HiddenPostsPage /> },
                // Registration approval backlog (vibe-topics #145); the
                // page itself shows an access note on 403 (non-approver).
                { path: '/admin/registrations', element: <RegistrationsPage /> },
                // Platform-admin report inbox (vibe-topics #42 slice 3);
                // like registrations, the page shows an access note on 403.
                { path: '/admin/reports', element: <AdminReportsPage /> },
                { path: '/profile', element: <ProfilePage /> },
                { path: '/settings', element: <ProfilePage /> },
                { path: '/messages', element: <Suspense fallback={loading}><MessagesPage /></Suspense> },
                { path: '/messages/:did', element: <Suspense fallback={loading}><ThreadPage /></Suspense> },
              ]}
              notFound={<Navigate to="/" />}
            />
            </DmProvider>
          </main>
        </div>
      )}
    </div>
  )
}

export default function App() {
  return (
    <RouterProvider>
      <RoutedErrorBoundary>
        <AuthProvider>
          <AppShell />
        </AuthProvider>
      </RoutedErrorBoundary>
    </RouterProvider>
  )
}
