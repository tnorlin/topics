import { useCallback, useEffect, useState } from 'react'
import { APIError, listRegistrations, reviewRegistration } from '../api'
import { useAuth } from '../context/AuthContext'
import { useNavigate } from '../lib/router'
import { PostTime } from '../components/common'
import type { RegistrationInfo } from '../types'

// RegistrationsPage is the approver's backlog (/admin/registrations,
// vibe-topics #145): pending registrations with what the user entered at
// signup (handle, email, optional message, time), each with Accept and
// Reject; recently reviewed ones show greyed below. A non-approver gets
// 403 from the door and sees an access note instead of the list.
export function RegistrationsPage() {
  const { setMessage } = useAuth()
  const navigate = useNavigate()
  const [regs, setRegs] = useState<RegistrationInfo[]>([])
  const [loaded, setLoaded] = useState(false)
  const [forbidden, setForbidden] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await listRegistrations()
      setRegs(res.registrations ?? [])
      setForbidden(false)
    } catch (err) {
      if (err instanceof APIError && err.status === 403) setForbidden(true)
      else setMessage(err instanceof APIError ? err.message : 'could not load registrations')
    }
    setLoaded(true)
  }, [setMessage])

  useEffect(() => { void load() }, [load])

  // Same rules as the notification row (webui#92 R3): reject needs a
  // confirmation — a second review is 409, so it can't be undone — and a
  // 409/404 (another approver decided first, or the registration
  // expired) is not an error: the list is reloaded from the server and
  // the row lands wherever it now belongs.
  async function decide(r: RegistrationInfo, decision: 'approve' | 'reject') {
    if (decision === 'reject' && !window.confirm(`reject @${r.handle}? the handle stays blocked until it expires`)) return
    setBusy(r.did)
    try {
      const res = await reviewRegistration(r.did, decision)
      setRegs((prev) => prev.map((x) => (x.did === r.did ? res.registration : x)))
    } catch (err) {
      if (err instanceof APIError && (err.status === 409 || err.status === 404)) {
        setMessage('that registration was already handled')
        await load()
      } else {
        setMessage(err instanceof APIError ? err.message : 'something went wrong; try again')
      }
    }
    setBusy(null)
  }

  const pending = regs.filter((r) => r.status === 'pending')
  const reviewed = regs.filter((r) => r.status !== 'pending')

  return (
    <div className="registrations-page panel">
      <div className="panel-header">
        <h2>pending registrations</h2>
        <button className="secondary" onClick={() => navigate('/')}>back</button>
      </div>
      {!loaded && <p className="hint">loading…</p>}
      {loaded && forbidden && <p className="hint">you are not an approver on this instance</p>}
      {loaded && !forbidden && pending.length === 0 && reviewed.length === 0 && (
        <p className="hint">no registrations waiting</p>
      )}
      {pending.map((r) => (
        <div key={r.did} className="notif-row registration-row">
          <div>
            <strong>@{r.handle}</strong>
            {r.email && <span className="hint"> · {r.email}</span>}
            <PostTime createdAt={r.createdAt} />
            {r.message && <p className="registration-message">{r.message}</p>}
          </div>
          <span className="notif-actions">
            <button
              type="button"
              disabled={busy === r.did}
              aria-label={`approve the registration of ${r.handle}`}
              onClick={() => void decide(r, 'approve')}
            >
              accept
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy === r.did}
              aria-label={`reject the registration of ${r.handle}`}
              onClick={() => void decide(r, 'reject')}
            >
              reject
            </button>
          </span>
        </div>
      ))}
      {reviewed.map((r) => (
        <div key={r.did} className="notif-row registration-row registration-reviewed">
          <div>
            <strong>@{r.handle}</strong>
            <span className="hint"> · {r.status}{r.reviewedBy ? ` by ${r.reviewedBy}` : ''}</span>
          </div>
        </div>
      ))}
    </div>
  )
}
