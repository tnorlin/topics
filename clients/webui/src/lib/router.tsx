import {
  Component,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ErrorInfo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'

// A small history-API router (vibe-topics #152): real URLs with no new
// dependency. The BFF (topics-frontend spaHandler) and the vite dev server
// both serve index.html for any path that is not a static file, so a
// deep link reloads into the right page.
//
// The hooks tolerate a missing provider (components rendered standalone in
// tests): useLocation reads window.location, useNavigate falls back to a
// plain pushState, useParams returns {}.

interface RouterState {
  path: string
  search: string
}

interface RouterCtx {
  loc: RouterState
  navigate: (to: string, opts?: { replace?: boolean }) => void
  // navigated is true once at least one in-app navigate() happened —
  // history.back() then stays inside the app (review W15).
  navigated: boolean
}

const RouterContext = createContext<RouterCtx | null>(null)
const ParamsContext = createContext<Record<string, string>>({})

function readLocation(): RouterState {
  return { path: window.location.pathname, search: window.location.search }
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [loc, setLoc] = useState<RouterState>(readLocation)
  const [navigated, setNavigated] = useState(false)
  useEffect(() => {
    const onPop = () => setLoc(readLocation())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const navigate = useCallback((to: string, opts?: { replace?: boolean }) => {
    const url = new URL(to, window.location.href)
    const next = { path: url.pathname, search: url.search }
    // Identical navigation is a full no-op (review W18): no state change
    // and no pushState, so repeated clicks on the same link don't pile up
    // duplicate history entries ("back" would seem stuck).
    const cur = readLocation()
    if (next.path === cur.path && next.search === cur.search) return
    setLoc(next)
    setNavigated(true)
    if (opts?.replace) window.history.replaceState(null, '', next.path + next.search)
    else window.history.pushState(null, '', next.path + next.search)
  }, [])
  const value = useMemo(() => ({ loc, navigate, navigated }), [loc, navigate, navigated])
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>
}

export function useLocation(): RouterState {
  const ctx = useContext(RouterContext)
  if (ctx) return ctx.loc
  return readLocation()
}

export function useNavigate(): (to: string, opts?: { replace?: boolean }) => void {
  const ctx = useContext(RouterContext)
  // Fallback for components rendered without a provider: plain history
  // writes, no context state.
  const fallback = useCallback((to: string, opts?: { replace?: boolean }) => {
    const url = new URL(to, window.location.href)
    if (opts?.replace) window.history.replaceState(null, '', url.pathname + url.search)
    else window.history.pushState(null, '', url.pathname + url.search)
  }, [])
  return ctx ? ctx.navigate : fallback
}

export function useParams(): Record<string, string> {
  return useContext(ParamsContext)
}

// useNavigated reports whether any in-app navigation happened yet; a post
// page opened directly (new tab, shared link) has none, so "back" must
// fall back to navigate('/') instead of leaving the app (review W15).
export function useNavigated(): boolean {
  return useContext(RouterContext)?.navigated ?? false
}

// decodeSegment decodes one path segment; a malformed % sequence must not
// blank the whole app (review W14), so it yields null and the route simply
// doesn't match.
function decodeSegment(seg: string): string | null {
  try {
    return decodeURIComponent(seg)
  } catch {
    return null
  }
}

// matchPath matches a pattern like "/t/:name" (or "/p/*" with a splat)
// against a path and returns the params, or null.
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const pSegs = pattern.split('/').filter(Boolean)
  const aSegs = path.split('/').filter(Boolean)
  const params: Record<string, string> = {}
  for (let i = 0; i < pSegs.length; i++) {
    const seg = pSegs[i]
    if (seg === '*') {
      params['*'] = aSegs.slice(i).join('/')
      return params
    }
    if (i >= aSegs.length) return null
    if (seg.startsWith(':')) {
      const decoded = decodeSegment(aSegs[i])
      if (decoded === null) return null
      params[seg.slice(1)] = decoded
    } else if (seg !== aSegs[i]) {
      return null
    }
  }
  return pSegs.length === aSegs.length ? params : null
}

export interface Route {
  path: string
  element: ReactNode
}

// Routes renders the first route whose pattern matches the current path,
// providing its params to useParams.
export function Routes({ routes, notFound }: { routes: Route[]; notFound?: ReactNode }) {
  const { path } = useLocation()
  for (const r of routes) {
    const params = matchPath(r.path, path)
    if (params) {
      return <ParamsContext.Provider value={params}>{r.element}</ParamsContext.Provider>
    }
  }
  return <>{notFound ?? null}</>
}

// ErrorBoundary is the root boundary (review W14): a render error shows a
// fallback with reload / home links instead of unmounting the whole tree.
// Pass `location` (see RoutedErrorBoundary) and the boundary clears itself
// when the route changes, so the fallback's links recover in place
// instead of leaving the fallback on screen (review W17).
export class ErrorBoundary extends Component<
  { children: ReactNode; location?: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('router error boundary caught', error, info.componentStack)
  }
  componentDidUpdate(prevProps: { location?: string }) {
    if (this.state.error && prevProps.location !== this.props.location) {
      this.setState({ error: null })
    }
  }
  render() {
    if (this.state.error) {
      return (
        <div className="auth">
          <h1>topics</h1>
          <p className="message">something went wrong rendering this page</p>
          <p className="hint">
            <a href={window.location.pathname + window.location.search}>reload</a> or{' '}
            <Link to="/">go to the stream</Link>
          </p>
        </div>
      )
    }
    return this.props.children
  }
}

// RoutedErrorBoundary wires the boundary to the current route so that a
// navigation after a render error resets it and the page re-renders
// (review W17).
export function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const { path, search } = useLocation()
  return <ErrorBoundary location={path + search}>{children}</ErrorBoundary>
}

// Navigate redirects on render (used for unknown paths and auth-gated
// routes).
export function Navigate({ to }: { to: string }) {
  const navigate = useNavigate()
  useEffect(() => {
    navigate(to, { replace: true })
  }, [navigate, to])
  return null
}

// Link is an anchor that navigates client-side; modified clicks (new tab,
// etc.) fall through to the browser.
export function Link({
  to,
  onClick,
  children,
  ...rest
}: {
  to: string
  onClick?: (e: ReactMouseEvent<HTMLAnchorElement>) => void
  children: ReactNode
} & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'onClick' | 'children'>) {
  const navigate = useNavigate()
  return (
    <a
      href={to}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        e.preventDefault()
        onClick?.(e)
        navigate(to)
      }}
      {...rest}
    >
      {children}
    </a>
  )
}
