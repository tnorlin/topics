import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { APIError, currentDID } from '../api'
import { Link } from '../lib/router'
import { AuthorAvatar } from './common'
import {
  CONNECTIONS_CHANGED,
  buttonState,
  connect,
  disconnect,
  findUserByHandle,
  getConnectionState,
  ignore,
  listConnected,
  listMutual,
  listRequests,
  type ConnectionState,
  type Mutual,
  type Person,
} from '../lib/connections'
import { blockUser, confirmBlock } from '../lib/blocks'

// The connection UI (vibe-topics #154): the profile page's connect
// button and mutual connections, and the sidebar's connections list with
// the requests badge.

// errorText turns a failed call into the line shown to the user.
function errorText(err: unknown): string {
  return err instanceof APIError ? err.message : 'something went wrong; try again'
}

// personName is what a row shows: the display name, or the DID for an
// account the index doesn't know yet ([deleted] stays as is).
function personName(p: Person): string {
  return p.name || p.did
}

export function profilePath(did: string): string {
  return `/u/${encodeURIComponent(did)}`
}

// ConnectButton shows and changes the viewer's state with one user in the
// user circle: Connect, Requested (cancel), Accept / Ignore, Connected
// (remove).
export function ConnectButton({ did, name, onError }: {
  did: string
  name: string
  onError: (msg: string) => void
}) {
  const [st, setSt] = useState<ConnectionState | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const load = useCallback(async () => {
    try {
      setSt(await getConnectionState(did))
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [did])

  useEffect(() => {
    setSt(null)
    void load()
  }, [load])

  async function run(action: (st: ConnectionState) => Promise<void>) {
    if (!st) return
    setBusy(true)
    try {
      await action(st)
    } catch (err) {
      onError(errorText(err))
    }
    // Re-read either way: the server is the state's source, and a failed
    // call may still have landed.
    await load()
    setBusy(false)
  }

  if (failed) return <p className="hint">connection status unavailable</p>
  if (!st) return <p className="hint">loading…</p>
  const state = buttonState(st)
  return (
    <div className="connect-row" aria-busy={busy}>
      {state === 'connect' && (
        <button type="button" disabled={busy} onClick={() => run(connect)}>
          connect
        </button>
      )}
      {state === 'requested' && (
        <>
          <span className="connect-status">requested</span>
          <button type="button" className="secondary" disabled={busy} aria-label={`cancel your request to ${name}`} onClick={() => run(disconnect)}>
            cancel
          </button>
        </>
      )}
      {state === 'incoming' && (
        <>
          <span className="connect-status">wants to connect</span>
          <button type="button" disabled={busy} onClick={() => run(connect)}>
            accept
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => run((s) => ignore(s.did))}>
            ignore
          </button>
        </>
      )}
      {state === 'connected' && (
        <>
          <span className="connect-status">connected</span>
          <button type="button" className="secondary" disabled={busy} aria-label={`remove ${name} from your connections`} onClick={() => run(disconnect)}>
            remove
          </button>
        </>
      )}
    </div>
  )
}

const MUTUAL_SHOWN = 3

// MutualConnections shows "N mutual connections" with the first few
// avatars, on another user's profile. Nothing renders for none.
export function MutualConnections({ did }: { did: string }) {
  const [mutual, setMutual] = useState<Mutual | null>(null)
  useEffect(() => {
    let cancelled = false
    setMutual(null)
    listMutual(did, MUTUAL_SHOWN)
      .then((m) => { if (!cancelled) setMutual(m) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [did])
  if (!mutual || mutual.count === 0) return null
  return (
    <div className="mutual-row">
      <span className="mutual-avatars">
        {mutual.people.map((p) => (
          <Link key={p.did} to={profilePath(p.did)} title={personName(p)}>
            <AuthorAvatar name={personName(p)} avatar={p.avatar} />
          </Link>
        ))}
      </span>
      <span className="hint">
        {mutual.count} mutual connection{mutual.count === 1 ? '' : 's'}
      </span>
    </div>
  )
}

const SIDEBAR_PAGE = 25
const REQUESTS_POLL_MS = 60_000

// PersonRow is one linked person: avatar and name to their profile.
export function PersonRow({ person }: { person: Person }) {
  return (
    <Link to={profilePath(person.did)} className="person-link">
      <AuthorAvatar name={personName(person)} avatar={person.avatar} />
      <span className="person-name">{personName(person)}</span>
    </Link>
  )
}

// UserSearch is the sidebar's find-a-user box (vibe-topics #213): with no
// user search anywhere, a handle you only know by name was unreachable —
// and connecting (then DMs) starts from a profile. A found user shows
// with the usual ConnectButton; an unknown handle reads "no user", the
// same answer the profiles endpoint gives for blocked or deleted ones.
export function UserSearch() {
  const [handle, setHandle] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ person: Person | null; searched: string } | null>(null)
  const [note, setNote] = useState('')

  async function search(ev: FormEvent) {
    ev.preventDefault()
    const h = handle.trim().replace(/^@+/, '')
    if (!h || busy) return
    setBusy(true)
    setNote('')
    try {
      const person = await findUserByHandle(h)
      if (person && person.did === currentDID()) {
        setResult(null)
        setNote('that is your own handle')
      } else {
        setResult({ person, searched: h })
      }
    } catch (e) {
      // Only a 404 becomes "no user" inside findUserByHandle; anything
      // else (expired session, 5xx, network) must surface, not read as
      // "no user" (webui#95 R1 m1).
      setResult(null)
      setNote(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="user-search">
      <form onSubmit={(ev) => void search(ev)}>
        <input
          type="text"
          value={handle}
          onChange={(e) => {
            setHandle(e.target.value)
            // A found row must not outlive the input (webui#95 R1 n1).
            setResult(null)
          }}
          placeholder="find by @handle"
          aria-label="find a user by handle"
          autoComplete="off"
          spellCheck={false}
        />
        <button type="submit" disabled={busy || !handle.trim()}>
          find
        </button>
      </form>
      {result?.person && (
        <div className="search-result">
          <PersonRow person={result.person} />
          <ConnectButton did={result.person.did} name={personName(result.person)} onError={setNote} />
        </div>
      )}
      {result && !result.person && <p className="hint">no user @{result.searched}</p>}
      {note && (
        <p className="hint" role="alert">
          {note}
        </p>
      )}
    </div>
  )
}

// ConnectionsSidebar is the left pane's find-a-user box (#213) and
// connections list, with a badge for requests waiting for the viewer that
// opens the requests page. It re-reads after any connection change in
// this tab, and the badge polls.
export function ConnectionsSidebar() {
  const [people, setPeople] = useState<Person[]>([])
  const [cursor, setCursor] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [requests, setRequests] = useState({ count: 0, more: false })
  // seq: only the newest first-page load applies, so a slow response
  // can't overwrite a newer list.
  const seq = useRef(0)

  const loadFirst = useCallback(async () => {
    const mine = ++seq.current
    try {
      const page = await listConnected(SIDEBAR_PAGE)
      if (seq.current !== mine) return
      setPeople(page.people)
      setCursor(page.cursor)
    } catch {
      // keep the previous list
    }
    if (seq.current === mine) setLoaded(true)
  }, [])

  const loadRequests = useCallback(async () => {
    try {
      const page = await listRequests(SIDEBAR_PAGE)
      setRequests({ count: page.people.length, more: page.cursor !== '' })
    } catch {
      // keep the previous count
    }
  }, [])

  useEffect(() => {
    void loadFirst()
    void loadRequests()
    const onChange = () => {
      void loadFirst()
      void loadRequests()
    }
    window.addEventListener(CONNECTIONS_CHANGED, onChange)
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadRequests()
    }, REQUESTS_POLL_MS)
    return () => {
      window.removeEventListener(CONNECTIONS_CHANGED, onChange)
      window.clearInterval(timer)
    }
  }, [loadFirst, loadRequests])

  async function showMore() {
    const mine = seq.current
    try {
      const page = await listConnected(SIDEBAR_PAGE, cursor)
      if (seq.current !== mine) return
      setPeople((prev) => [...prev, ...page.people.filter((p) => !prev.some((q) => q.did === p.did))])
      setCursor(page.cursor)
    } catch {
      // the button stays for a retry
    }
  }

  const requestLabel = `${requests.count > 0 ? requests.count : ''}${requests.more ? '+' : ''}`
  return (
    <section className="sidebar-connections" aria-label="connections">
      <div className="sidebar-connections-head">
        <h3>connections</h3>
        {/* "N+" when the listing goes on: a filtered-out page can't hide
            requests further on (#60 R1 W19). */}
        {(requests.count > 0 || requests.more) && (
          <Link
            to="/connections/requests"
            className="requests-badge"
            title="connection requests"
            aria-label={requests.count > 0
              ? `${requestLabel} connection request${requests.count === 1 && !requests.more ? '' : 's'}`
              : 'connection requests'}
          >
            {requestLabel}
          </Link>
        )}
      </div>
      <UserSearch />
      <ul className="sidebar-people">
        {people.map((p) => (
          <li key={p.did}>
            <PersonRow person={p} />
          </li>
        ))}
        {loaded && people.length === 0 && !cursor && <li className="empty">no connections yet</li>}
      </ul>
      {cursor && (
        <button type="button" className="secondary show-more-people" onClick={() => void showMore()}>
          show more
        </button>
      )}
    </section>
  )
}

// BlockButton blocks the user from their profile (vibe-topics #161), after
// a confirm. onBlocked runs once the block holds: the profile reads as
// unknown from then on, so the page leaves it.
export function BlockButton({ did, name, onBlocked, onError }: {
  did: string
  name: string
  onBlocked: () => void
  onError: (msg: string) => void
}) {
  const [busy, setBusy] = useState(false)
  async function run() {
    if (!confirmBlock(name)) return
    setBusy(true)
    try {
      await blockUser(did)
      onBlocked()
    } catch (err) {
      onError(errorText(err))
      setBusy(false)
    }
  }
  return (
    <button type="button" className="secondary block-button" disabled={busy} aria-label={`block ${name}`} onClick={() => void run()}>
      block
    </button>
  )
}
