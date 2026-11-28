import { useCallback, useEffect, useState } from 'react'
import { APIError } from '../api'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../lib/router'
import { PersonRow } from '../components/Connections'
import { connect, getConnectionState, ignore, listRequests, type Person } from '../lib/connections'
import { blockUser, confirmBlock } from '../lib/blocks'

const PAGE = 25

// RequestsPage lists the connection requests waiting for the viewer
// (/connections/requests, vibe-topics #154), each with Accept, Ignore and
// Block. Ignoring declines in the user circle; blocking (#161) hides both
// users from each other. The requester isn't told either way.
export function RequestsPage() {
  const { setMessage } = useAuth()
  const navigate = useNavigate()
  const [people, setPeople] = useState<Person[]>([])
  const [cursor, setCursor] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async (after?: string) => {
    try {
      const page = await listRequests(PAGE, after)
      setPeople((prev) => (after ? [...prev, ...page.people.filter((p) => !prev.some((q) => q.did === p.did))] : page.people))
      setCursor(page.cursor)
    } catch {
      setMessage('could not load connection requests')
    }
    setLoaded(true)
  }, [setMessage])

  useEffect(() => { void load() }, [load])

  async function answer(p: Person, how: 'accept' | 'ignore' | 'block') {
    const did = p.did
    if (how === 'block' && !confirmBlock(p.name || did)) return
    setBusy(did)
    try {
      if (how === 'accept') {
        // Accepting keeps the viewer's other circles toward this user.
        await connect(await getConnectionState(did))
      } else if (how === 'ignore') {
        await ignore(did)
      } else {
        await blockUser(did)
      }
      setPeople((prev) => prev.filter((p) => p.did !== did))
    } catch (err) {
      setMessage(err instanceof APIError ? err.message : 'something went wrong; try again')
    }
    setBusy(null)
  }

  return (
    <div className="requests-page panel">
      <div className="panel-header">
        <h2>connection requests</h2>
        <button className="secondary" onClick={() => navigate('/')}>back</button>
      </div>
      {!loaded && <p className="hint">loading…</p>}
      {loaded && people.length === 0 && <p className="hint">no requests waiting</p>}
      <ul className="request-list">
        {people.map((p) => (
          <li key={p.did} className="request-row">
            <PersonRow person={p} />
            <span className="request-actions">
              <button type="button" disabled={busy === p.did} aria-label={`accept ${p.name || p.did}`} onClick={() => void answer(p, 'accept')}>
                accept
              </button>
              <button type="button" className="secondary" disabled={busy === p.did} aria-label={`ignore ${p.name || p.did}`} onClick={() => void answer(p, 'ignore')}>
                ignore
              </button>
              <button type="button" className="secondary" disabled={busy === p.did} aria-label={`block ${p.name || p.did}`} onClick={() => void answer(p, 'block')}>
                block
              </button>
            </span>
          </li>
        ))}
      </ul>
      {cursor && (
        <button type="button" className="secondary" onClick={() => void load(cursor)}>
          show more
        </button>
      )}
    </div>
  )
}
