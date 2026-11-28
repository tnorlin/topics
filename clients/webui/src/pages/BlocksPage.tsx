import { useCallback, useEffect, useState } from 'react'
import { APIError } from '../api'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../lib/router'
import { AuthorAvatar } from '../components/common'
import { listBlocks, unblockUser, type BlockedPerson } from '../lib/blocks'

const PAGE = 25

// BlocksPage is the blocklist (/blocks, vibe-topics #161): the people the
// viewer blocked, newest first, each with Unblock. It's the one place the
// viewer still sees them; their profiles read as unknown while blocked,
// so rows aren't links.
export function BlocksPage() {
  const { setMessage } = useAuth()
  const navigate = useNavigate()
  const [people, setPeople] = useState<BlockedPerson[]>([])
  const [cursor, setCursor] = useState('')
  const [loaded, setLoaded] = useState(false)
  // failed: the first page didn't load, so the page must not claim the
  // blocklist is empty (#61 R1 W24).
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async (after?: string) => {
    try {
      const page = await listBlocks(PAGE, after)
      setPeople((prev) => (after ? [...prev, ...page.people.filter((p) => !prev.some((q) => q.did === p.did))] : page.people))
      setCursor(page.cursor)
      setFailed(false)
    } catch {
      setMessage('could not load blocked users')
      if (!after) setFailed(true)
    }
    setLoaded(true)
  }, [setMessage])

  useEffect(() => { void load() }, [load])

  async function unblock(p: BlockedPerson) {
    setBusy(p.did)
    try {
      await unblockUser(p.did)
      setPeople((prev) => prev.filter((q) => q.did !== p.did))
      setMessage(`unblocked ${p.name || p.did}`)
    } catch (err) {
      setMessage(err instanceof APIError ? err.message : 'something went wrong; try again')
    }
    setBusy(null)
  }

  return (
    <div className="blocks-page panel">
      <div className="panel-header">
        <h2>blocked users</h2>
        <button className="secondary" onClick={() => navigate('/')}>back</button>
      </div>
      <p className="hint">
        You and the people you block don't see each other's profiles, posts or requests. They aren't told.
        Unblocking shows everything again, but doesn't restore a connection.
      </p>
      {!loaded && <p className="hint">loading…</p>}
      {loaded && failed && (
        <p className="hint">
          could not load blocked users{' '}
          <button type="button" className="link-button" onClick={() => void load()}>
            retry
          </button>
        </p>
      )}
      {loaded && !failed && people.length === 0 && <p className="hint">you haven't blocked anyone</p>}
      <ul className="request-list">
        {people.map((p) => (
          <li key={p.did} className="request-row">
            <span className="person-link">
              <AuthorAvatar name={p.name || p.did} avatar={p.avatar} />
              <span className="person-name">{p.name || p.did}</span>
            </span>
            <span className="request-actions">
              <button
                type="button"
                className="secondary"
                disabled={busy === p.did}
                aria-label={`unblock ${p.name || p.did}`}
                onClick={() => void unblock(p)}
              >
                unblock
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
