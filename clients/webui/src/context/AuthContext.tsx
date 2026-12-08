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
import { passkeyLogin } from '../lib/passkey'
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
  // Passkey login (vibe-topics #147): discoverable credentials, no username.
  // Same session as password login; the refresh token is in the BFF cookie.
  loginWithPasskey: () => Promise<void>
  // noticeAcknowledgedAt (vibe-topics #148): set when the user ticked the
  // instance-notice checkbox; the PDS stores its own receive time (#145).
  // message (vibe-topics #145) is the optional note to the instance owner.
  // Returns 'ok' when a session was created, 'pending' when the instance
  // requires owner approval (no session then), 'error' otherwise.
  register: (
    handle: string,
    password: string,
    email: string,
    noticeAcknowledgedAt?: string,
    message?: string,
  ) => Promise<'ok' | 'pending' | 'error'>
  cancelRegister: () => void
  logout: () => void
}

// accountStatusMessage maps the PDS's account-status error kinds
// (vibe-topics #145) to the line the login pages show. Without this the
// raw "account is not active" would reach the user.
function accountStatusMessage(code: string | undefined): string | null {
  if (code === 'AccountPending') return 'this account is waiting for the instance owner’s approval'
  if (code === 'AccountRejected') return 'this account was rejected by the instance owner'
  return null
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
      const statusMsg = e instanceof APIError ? accountStatusMessage(e.code) : null
      setMessage(statusMsg ?? (e instanceof APIError ? e.message : 'login failed'))
    }
  }, [])

  const loginWithPasskey = useCallback(async () => {
    try {
      const res = await passkeyLogin()
      setSession({ did: res.did, handle: res.handle, token: res.accessJwt })
      setAuth({ handle: res.handle, did: res.did })
      setProfileLoaded(false)
      setMessage(null)
    } catch (e) {
      if (e instanceof DOMException && e.name === 'NotAllowedError') {
        // The user cancelled the browser prompt (or activation lapsed):
        // a quiet cancel, not a failure (#91 R1 n3).
        setMessage(null)
      } else if (e instanceof APIError && e.status === 404) {
        setMessage('passkeys are off on this instance')
      } else {
        const statusMsg = e instanceof APIError ? accountStatusMessage(e.code) : null
        setMessage(statusMsg ?? (e instanceof APIError ? e.message : 'passkey login failed'))
      }
    }
  }, [])

  const register = useCallback(
    async (
      handle: string,
      password: string,
      email: string,
      noticeAcknowledgedAt?: string,
      message?: string,
    ): Promise<'ok' | 'pending' | 'error'> => {
      registerAbort.current?.abort()
      const ctl = new AbortController()
      registerAbort.current = ctl
      let proof: string | null = null
      try {
        // Proof of work first (vibe-topics #72); null when the BFF has it off.
        proof = await captchaProof(handle, workerSolver, ctl.signal)
        const res = await api<{ did: string; handle: string; status?: string; accessJwt?: string; access_token?: string }>(
          '/api/auth/register',
          {
            // noticeAcknowledgedAt is client-clock proof of acknowledgement
            // only; the PDS stores its own receive time, not this
            // client-supplied timestamp (#90 review R1 m2). message is the
            // optional plain-text note to the owner (#145, max 500 chars,
            // enforced server-side too).
            method: 'POST',
            body: JSON.stringify({ handle, password, email, noticeAcknowledgedAt, message }),
            headers: proof ? { 'X-Captcha': proof } : undefined,
          },
        )
        // Approval mode (vibe-topics #145): a pending registration returns
        // NO token — the account can't be used until an approver accepts.
        if (res.status === 'pending' || (!res.accessJwt && !res.access_token)) {
          setMessage('account created — it can log in once the instance owner approves it')
          return 'pending'
        }
        const token = res.accessJwt || res.access_token || ''
        setSession({ did: res.did, handle: res.handle, token })
        setAuth({ handle: res.handle, did: res.did })
        setProfileLoaded(false)
        setMessage(null)
        return 'ok'
      } catch (e) {
        if (ctl.signal.aborted) return 'error'
        if (proofRefused(e, proof)) setMessage("couldn't load the verification step, please reload the page")
        else setMessage(e instanceof APIError || e instanceof CaptchaError ? e.message : 'register failed')
        return 'error'
      }
    },
    [],
  )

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
    loginWithPasskey,
    register,
    cancelRegister,
    logout: handleLogout,
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
