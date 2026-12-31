import { useCallback, useEffect, useRef, useState } from 'react'
import { APIError } from '../api'
import { useNavigate } from '../lib/router'
import { ReportQueue } from '../components/ReportQueue'
import {
  authorDidFromUri,
  listAdminReports,
  REPORT_STATUS_FILTERS,
  type ReportEntry,
  type ReportStatus,
} from '../lib/reports'
import { namesOf } from './topics/ModerationSection'

// AdminReportsPage is the platform-admin inbox (/admin/reports, vibe-topics
// #42 slice 3): reports across ALL topics, including the ones that route
// here because their target is a topic's creator or moderator, and reports
// whose topic was deleted (rendered "topic deleted"). Admins resolve with
// creator authority and can ESCALATE (private note required).
//
// Unlike the registrations approver probe, this door is NOT probed on
// sign-in to hide the menu entry: every call and every 403 denial is
// audited server-side (api#162 R1 F6), so a silent probe would write a
// denial row for every sign-in of every non-admin. The menu entry stays
// visible and the page answers 403 with an access note instead.
export function AdminReportsPage() {
  const navigate = useNavigate()
  const [reports, setReports] = useState<ReportEntry[]>([])
  const [names, setNames] = useState<Map<string, string>>(new Map())
  const [cursor, setCursor] = useState('')
  const [status, setStatus] = useState<ReportStatus>('REPORT_STATUS_OPEN')
  const [loaded, setLoaded] = useState(false)
  const [forbidden, setForbidden] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const seq = useRef(0)
  // namesRef merges every page's DID→name resolutions instead of
  // replacing them (webui#122 R1 F1): earlier rows keep their names
  // after "more", and only unknown DIDs are fetched.
  const namesRef = useRef<Map<string, string>>(new Map())

  const load = useCallback(async (cur: number, statusFilter: ReportStatus, cursorArg: string, append: boolean) => {
    try {
      const page = await listAdminReports(statusFilter, 50, cursorArg)
      if (cur !== seq.current) return
      setForbidden(false)
      const dids = page.reports.flatMap((r) => [
        r.reporterDid,
        r.targetDid,
        r.targetUri ? authorDidFromUri(r.targetUri) : '',
        r.resolvedByDid ?? '',
      ])
      const unknown = [...new Set(dids.filter(Boolean))].filter((d) => !namesRef.current.has(d))
      if (unknown.length > 0) {
        const resolved = await namesOf(unknown)
        if (cur !== seq.current) return
        // webui#122 R2 K2: cache only real names (a failed lookup maps to
        // the raw DID) so a transient profile error heals on the next load.
        const fresh = new Map([...resolved].filter(([did, name]) => name !== did))
        namesRef.current = new Map([...namesRef.current, ...fresh])
        setNames(namesRef.current)
      }
      setCursor(page.cursor)
      setReports((prev) => (append ? [...prev, ...page.reports] : page.reports))
      // No setMessage(null) here: a resolve's confirmation line is set by
      // onResolved right before this reload and must survive it; the
      // status-filter effect clears the message on a fresh load.
    } catch (e) {
      if (cur !== seq.current) return
      if (e instanceof APIError && e.status === 403) {
        setForbidden(true)
      } else {
        setMessage(e instanceof APIError ? e.message : 'could not load the admin inbox')
      }
    }
    if (cur === seq.current) setLoaded(true)
  }, [])

  useEffect(() => {
    const cur = ++seq.current
    setReports([])
    setCursor('')
    setLoaded(false)
    setForbidden(false)
    setMessage(null)
    void load(cur, status, '', false)
  }, [status, load])

  return (
    <div className="registrations-page panel">
      <div className="panel-header">
        <h2>report inbox</h2>
        <button className="secondary" onClick={() => navigate('/')}>
          back
        </button>
      </div>
      <p className="hint">
        platform-admin inbox: reports from every topic, including reports against topic creators and moderators.
      </p>
      <div className="report-status-filter">
        {REPORT_STATUS_FILTERS.map((f) => (
          <button
            key={f.value}
            type="button"
            className={status === f.value ? 'secondary active' : 'secondary'}
            aria-pressed={status === f.value}
            onClick={() => setStatus(f.value)}
          >
            {f.label}
          </button>
        ))}
      </div>
      {!loaded && <p className="hint">loading…</p>}
      {loaded && forbidden && <p className="hint">you are not a platform admin on this instance</p>}
      {message && <div className="message">{message}</div>}
      {loaded && !forbidden && (
        <>
          <ReportQueue
            reports={reports}
            names={names}
            showTopic
            allowEscalate
            onResolved={(m) => {
              setMessage(m)
              const cur = ++seq.current
              void load(cur, status, '', false)
            }}
            onError={setMessage}
          />
          {cursor && (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                const cur = ++seq.current
                void load(cur, status, cursor, true)
              }}
            >
              more
            </button>
          )}
        </>
      )}
    </div>
  )
}
