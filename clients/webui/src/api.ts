const TOKEN_KEY = 'vibe.token'

// Cross-tab auth channel (#128): when one tab refreshes, the new access
// token is broadcast so the other tabs update their sessionStorage instead
// of each rotating the shared refresh cookie (which would trip the
// server's reuse detection).
const AUTH_CHANNEL = 'vibe:auth'
// Lock serializing refresh across tabs (navigator.locks). The refresh
// cookie is shared per origin: two tabs refreshing at once would present
// the same already-rotated token.
const REFRESH_LOCK = 'vibe:refresh'

export interface Session {
  did: string
  handle: string
  token: string
}

export function getToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY)
}

export function setSession(s: Session): void {
  sessionStorage.setItem(TOKEN_KEY, s.token)
  sessionStorage.setItem('vibe.did', s.did)
  sessionStorage.setItem('vibe.handle', s.handle)
}

export function clearSession(): void {
  sessionStorage.removeItem(TOKEN_KEY)
  sessionStorage.removeItem('vibe.did')
  sessionStorage.removeItem('vibe.handle')
}

export function currentHandle(): string | null {
  return sessionStorage.getItem('vibe.handle')
}

export function currentDID(): string | null {
  return sessionStorage.getItem('vibe.did')
}

export class APIError extends Error {
  status: number
  // The machine-readable error name from the body, e.g. "CaptchaInvalid".
  code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

// onAuthChange subscribes to cross-tab auth changes (a refresh in another
// tab, or a logout broadcast): listeners re-read the session and should
// update their React auth state, so a tab never renders as logged in with
// no token (#128, review W6). Returns the unsubscribe function.
export function onAuthChange(fn: () => void): () => void {
  authListeners.add(fn)
  return () => {
    authListeners.delete(fn)
  }
}

const authListeners = new Set<() => void>()

function notifyAuthChange(): void {
  authListeners.forEach((fn) => fn())
}

const authChannel: BroadcastChannel | null =
  typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(AUTH_CHANNEL) : null

if (authChannel) {
  authChannel.onmessage = (ev: MessageEvent) => {
    const d = ev.data
    if (!d || typeof d !== 'object') return
    if (d.type === 'session' && typeof d.token === 'string' && d.token) {
      // W7b: never adopt another account over the channel — the cookie is
      // per origin, this tab's identity is per tab. If the broadcast names
      // a different DID than this tab holds, ignore it (this tab's own
      // refresh will hit the mismatch guard and clear locally).
      const cur = currentDID()
      if (typeof d.did === 'string' && d.did && cur && d.did !== cur) return
      sessionStorage.setItem(TOKEN_KEY, d.token)
      if (typeof d.did === 'string' && d.did) sessionStorage.setItem('vibe.did', d.did)
      if (typeof d.handle === 'string' && d.handle) sessionStorage.setItem('vibe.handle', d.handle)
      notifyAuthChange()
    } else if (d.type === 'clear') {
      // W11: a logout clear carries the logging-out account's DID; a tab
      // holding a different account (two accounts in one browser share the
      // origin cookie) ignores it — that account's session is not the one
      // being revoked.
      const cur = currentDID()
      if (typeof d.did === 'string' && d.did && cur && d.did !== cur) return
      clearSession()
      notifyAuthChange()
    }
  }
}

function broadcast(msg: unknown): void {
  authChannel?.postMessage(msg)
}

// RefreshResult: 'ok' = new token stored, 'dead' = the refresh cookie is
// rejected (401) — clear everywhere; 'mismatch' = the cookie names a
// different account — clear THIS tab only, no broadcast (W7a);
// 'transient' = 429 rotation floor, 502 during a PDS rollout, gateway cap
// or network error — keep the session and let the next call retry (#128,
// review W3: only a 401 means the cookie is dead).
type RefreshResult = 'ok' | 'dead' | 'mismatch' | 'transient'

// doRefresh calls the BFF refresh door once. The HttpOnly refresh cookie
// rides along automatically (same-origin); the response carries the new
// access token and rotates the cookie.
async function doRefresh(): Promise<RefreshResult> {
  let res: Response
  try {
    res = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      credentials: 'same-origin',
    })
  } catch {
    return 'transient'
  }
  if (res.status === 401) return 'dead'
  if (!res.ok) return 'transient'
  let body: {
    did?: string
    handle?: string
    accessJwt?: string
    access_token?: string
  }
  try {
    body = await res.json()
  } catch {
    return 'transient'
  }
  const token = body.accessJwt || body.access_token || ''
  if (!token) return 'transient'
  // W5/W7a: the refresh cookie is per origin while the UI identity is per
  // tab. If the cookie now names a different account (another tab logged
  // in as someone else), do not adopt it — signal mismatch so the caller
  // clears THIS tab only, without broadcasting (the other tab legitimately
  // holds the cookie's account).
  const cur = currentDID()
  if (body.did && cur && body.did !== cur) return 'mismatch'
  setSession({
    did: body.did || cur || '',
    handle: body.handle || currentHandle() || '',
    token,
  })
  broadcast({ type: 'session', token, did: body.did, handle: body.handle })
  return 'ok'
}

// In-tab serialization fallback when navigator.locks is unavailable.
let inflightRefresh: Promise<RefreshResult> | null = null

// refreshOnce runs one refresh, serialized across tabs (navigator.locks,
// held until the refresh settles) and within the tab. sentToken is the
// token the 401'd request was actually sent with: a tab that waited on the
// lock and sees a different stored token was already refreshed by another
// tab's broadcast and must NOT refresh again — a second rotation inside
// the PDS's 10s floor answers 429 and would log every tab out (#128,
// review W2).
async function refreshOnce(sentToken: string | null): Promise<RefreshResult> {
  const run = async (): Promise<RefreshResult> => {
    if (sentToken !== null && getToken() !== sentToken) return 'ok'
    return doRefresh()
  }
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(REFRESH_LOCK, run)
  }
  if (!inflightRefresh) {
    inflightRefresh = run().finally(() => {
      inflightRefresh = null
    })
  }
  return inflightRefresh
}

async function fetchWithAuth(path: string, opts: RequestInit, token: string | null): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(opts.headers as Record<string, string> | undefined),
  }
  if (token) headers['Authorization'] = `Bearer ${token}`
  return fetch(path, { ...opts, headers, credentials: 'same-origin' })
}

async function readResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let message = res.statusText
    let code: string | undefined
    try {
      const body = await res.json()
      message = body.message || body.error || message
      if (typeof body.error === 'string') code = body.error
    } catch {
      // keep statusText
    }
    throw new APIError(res.status, message, code)
  }
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

export async function api<T>(path: string, opts: RequestInit = {}): Promise<T> {
  const sent = getToken()
  const res = await fetchWithAuth(path, opts, sent)
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    // Access token expired (or absent but the cookie may still be alive):
    // refresh once via the cookie-only door, then retry the original
    // request once (#128). Auth-door calls never refresh (no loop).
    const r = await refreshOnce(sent)
    if (r === 'ok') {
      return readResponse<T>(await fetchWithAuth(path, opts, getToken()))
    }
    if (r === 'transient' && getToken() !== sent) {
      // W8: the lock grant and the BroadcastChannel message are separate
      // channels — another tab's token may have landed while this refresh
      // was in flight. Retry once with the stored token instead of
      // surfacing the 401.
      return readResponse<T>(await fetchWithAuth(path, opts, getToken()))
    }
    if (r === 'dead' || r === 'mismatch') {
      // W7a: 'dead' clears every tab (the cookie is gone for all of them);
      // 'mismatch' clears this tab only — the shared cookie names another
      // account that another tab may legitimately hold.
      clearSession()
      notifyAuthChange()
      if (r === 'dead') broadcast({ type: 'clear' })
    }
    // 'transient' (token unchanged): keep the session, surface this call's
    // 401; the next call will try to refresh again.
  }
  return readResponse<T>(res)
}

// logout revokes the session server-side (POST /api/auth/logout kills the
// refresh cookie and the PDS session; #120) and clears the local state.
// Local state clears FIRST (#128, review W4): a reload while the POST is
// pending must not log the user back in, and a re-login must not be wiped
// by the late clear/broadcast. The door authenticates by cookie, so
// clearing first loses nothing.
export async function logout(): Promise<void> {
  // W10: capture the bearer before clearing — the door can also revoke by
  // the bearer's sid, which covers sessions without a vibe_refresh cookie
  // (pre-#120 login, expired cookie).
  const token = getToken()
  // W11: the clear broadcast carries this account's DID so tabs holding a
  // different account ignore it (the shared origin cookie may name the
  // other account — see the PDS follow-up on revoking the right session).
  const did = currentDID()
  clearSession()
  broadcast({ type: 'clear', did })
  notifyAuthChange()
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers['Authorization'] = `Bearer ${token}`
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers,
      body: '{}',
      credentials: 'same-origin',
    })
  } catch {
    // best effort
  }
}

// deleteMessage deletes a post (vibe-topics #91): DELETE /api/v1/messages
// with the post uri in the body, as for unsubscribe.
export function deleteMessage(uri: string): Promise<unknown> {
  return api('/api/v1/messages', { method: 'DELETE', body: JSON.stringify({ uri }) })
}
