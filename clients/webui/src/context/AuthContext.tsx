import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  APIError,
  api,
  currentDID,
  currentHandle,
  getToken,
  logout,
  onAuthChange,
  setSession,
} from '../api'
import type { Profile } from '../types'
import { CaptchaError, captchaProof, proofRefused, workerSolver } from '../lib/captcha'
import { rolesFromWire } from '../lib/topics'

// AuthProvider/useAuth (vibe-topics #152): the auth state, session refresh
// and logout live here instead of being props passed down from App. Pages
// read them with useAuth().

export interface AuthState {
  handle: string
  did: string
}

interface AuthCtx {
  auth: AuthState | null
  profile: Profile | null
  profileLoaded: boolean
  setProfile: (p: Profile | null) => void
  message: string | null
  setMessage: (m: string | null) => void
  login: (handle: string, password: string) => Promise<void>
  register: (handle: string, password: string, email: string) => Promise<boolean>
  cancelRegister: () => void
  logout: () => void
}

const Ctx = createContext<AuthCtx | null>(null)

export function useAuth(): AuthCtx {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}

function sessionFromStorage(): AuthState | null {
  const handle = currentHandle()
  const did = currentDID()
  const token = getToken()
  return handle && did && token ? { handle, did } : null
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<AuthState | null>(sessionFromStorage)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [profileLoaded, setProfileLoaded] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  // Cancels a registration's proof of work when the user leaves the
  // register view, so the worker stops burning CPU.
  const registerAbort = useRef<AbortController | null>(null)

  const loadProfile = useCallback(async () => {
    const did = currentDID()
    if (!did) return
    try {
      const res = await api<{ profile: Profile }>(`/api/v1/profiles/${encodeURIComponent(did)}`)
      // The service returns a synthetic DID-only profile when no record
      // exists (so unknown authors still render). displayName is required
      // at profile save, so an empty one means setup was never completed
      // and the user must be taken through it. The heuristic is safe: a
      // transient GET failure lands in the catch below, and a re-save is
      // an idempotent upsert of the same profile.
      if (!res.profile?.displayName) {
        setProfile(null)
      } else {
        setProfile({ ...res.profile, roles: rolesFromWire(res.profile.roles) })
      }
    } catch {
      setProfile(null)
    } finally {
      setProfileLoaded(true)
    }
  }, [])

  useEffect(() => {
    if (auth) void loadProfile()
    else setProfileLoaded(false)
  }, [auth, loadProfile])

  // Cross-tab auth changes (another tab refreshed or logged out, #128):
  // re-read the session so this tab's UI never renders as logged in with
  // no token (review W6).
  useEffect(
    () =>
      onAuthChange(() => {
        setAuth(sessionFromStorage())
      }),
    [],
  )

  const login = useCallback(async (handle: string, password: string) => {
    try {
      const res = await api<{ did: string; handle: string; accessJwt: string; access_token?: string }>(
        '/api/auth/login',
        { method: 'POST', body: JSON.stringify({ handle, password }) },
      )
      const token = res.accessJwt || res.access_token || ''
      setSession({ did: res.did, handle: res.handle, token })
      setAuth({ handle: res.handle, did: res.did })
      setProfileLoaded(false)
      setMessage(null)
    } catch (e) {
      setMessage(e instanceof APIError ? e.message : 'login failed')
    }
  }, [])

  const register = useCallback(async (handle: string, password: string, email: string): Promise<boolean> => {
    registerAbort.current?.abort()
    const ctl = new AbortController()
    registerAbort.current = ctl
    let proof: string | null = null
    try {
      // Proof of work first (vibe-topics #72); null when the BFF has it off.
      proof = await captchaProof(handle, workerSolver, ctl.signal)
      const res = await api<{ did: string; handle: string; accessJwt: string; access_token?: string }>(
        '/api/auth/register',
        {
          method: 'POST',
          body: JSON.stringify({ handle, password, email }),
          headers: proof ? { 'X-Captcha': proof } : undefined,
        },
      )
      const token = res.accessJwt || res.access_token || ''
      setSession({ did: res.did, handle: res.handle, token })
      setAuth({ handle: res.handle, did: res.did })
      setProfileLoaded(false)
      setMessage(null)
      return true
    } catch (e) {
      if (ctl.signal.aborted) return false
      if (proofRefused(e, proof)) setMessage("couldn't load the verification step, please reload the page")
      else setMessage(e instanceof APIError || e instanceof CaptchaError ? e.message : 'register failed')
      return false
    }
  }, [])

  const cancelRegister = useCallback(() => {
    registerAbort.current?.abort()
  }, [])

  const handleLogout = useCallback(() => {
    // Revoke server-side too (kills the refresh cookie + PDS session,
    // #120/#128); logout() clears the local state immediately, then fires
    // the POST (review W4).
    void logout()
    setAuth(null)
    setProfile(null)
    setProfileLoaded(false)
  }, [])

  const value: AuthCtx = {
    auth,
    profile,
    profileLoaded,
    setProfile,
    message,
    setMessage,
    login,
    register,
    cancelRegister,
    logout: handleLogout,
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
