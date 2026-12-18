import { useCallback, useEffect, useState } from 'react'
import { APIError } from '../api'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../lib/router'
import { PostTime } from '../components/common'
import { listHiddenMessages, unhideMessage, type HiddenPost } from '../lib/hides'

const PAGE = 25

// HiddenPostsPage is the "hidden posts" settings list (/hidden,
// vibe-topics #171): the posts the viewer hid, newest first, each with
// Unhide. Rows show what was hidden (subject, topic, author) from the
// snapshot taken at list time; a hidden post reads as missing for the
// hider, so the URI itself is not a link.
export function HiddenPostsPage() {
  const { setMessage } = useAuth()
  const navigate = useNavigate()
  const [posts, setPosts] = useState<HiddenPost[]>([])
  const [cursor, setCursor] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async (after?: string) => {
    try {
      const page = await listHiddenMessages(PAGE, after)
      setPosts((prev) => (after ? [...prev, ...page.posts.filter((p) => !prev.some((q) => q.uri === p.uri))] : page.posts))
      setCursor(page.cursor)
      setFailed(false)
    } catch {
      setMessage('could not load hidden posts')
      if (!after) setFailed(true)
    }
    setLoaded(true)
  }, [setMessage])

  useEffect(() => { void load() }, [load])

  async function unhide(p: HiddenPost) {
    setBusy(p.uri)
    try {
      await unhideMessage(p.uri)
      setPosts((prev) => prev.filter((q) => q.uri !== p.uri))
      setMessage('post unhidden')
    } catch (err) {
      setMessage(err instanceof APIError ? err.message : 'something went wrong; try again')
    }
    setBusy(null)
  }

  return (
    <div className="hidden-posts-page panel">
      <div className="panel-header">
        <h2>hidden posts</h2>
        <button className="secondary" onClick={() => navigate('/')}>back</button>
      </div>
      <p className="hint">
        Posts you hid disappear from your stream, topic lists and threads. Nobody else's view changes and the
        author isn't told. Unhiding shows the post again.
      </p>
      {!loaded && <p className="hint">loading…</p>}
      {loaded && failed && (
        <p className="hint">
          could not load hidden posts{' '}
          <button type="button" className="link-button" onClick={() => void load()}>
            retry
          </button>
        </p>
      )}
      {loaded && !failed && posts.length === 0 && <p className="hint">you haven't hidden any posts</p>}
      <ul className="request-list">
        {posts.map((p) => (
          <li key={p.uri} className="request-row">
            <span className="person-link">
              <span className="person-name">
                {p.subject || p.contentExcerpt || p.uri}
                {p.topicName ? ` — #${p.topicName}` : ''}
                {p.authorName ? ` — ${p.authorName}` : ''}
              </span>
              {p.hiddenAt !== '0' && p.hiddenAt !== '' && <PostTime createdAt={p.hiddenAt} />}
            </span>
            <span className="request-actions">
              <button
                type="button"
                className="secondary"
                disabled={busy === p.uri}
                aria-label={`unhide ${p.uri}`}
                onClick={() => void unhide(p)}
              >
                unhide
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
