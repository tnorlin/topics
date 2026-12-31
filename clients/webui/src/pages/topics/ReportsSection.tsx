import { useCallback, useEffect, useRef, useState } from 'react'
import { APIError } from '../../api'
import type { Topic } from '../../types'
import { ReportQueue } from '../../components/ReportQueue'
import {
  authorDidFromUri,
  listTopicReports,
  REPORT_STATUS_FILTERS,
  type ReportEntry,
  type ReportStatus,
} from '../../lib/reports'
import { namesOf } from './ModerationSection'

// ReportsSection is the topic settings' moderator inbox (vibe-topics #42,
// slice 3): the topic's report queue with the resolve controls. Only the
// creator and appointed moderators may list it — the API answers 403 to
// anyone else and the section stays hidden, the same gate pattern as
// ModerationSection. Reports whose target is the creator or a moderator
// never appear here (they route to the platform-admin inbox, which the
// server enforces); the admin inbox lives at /admin/reports.
export function ReportsSection({ topic }: { topic: Topic }) {
  const [allowed, setAllowed] = useState(false)
  const [reports, setReports] = useState<ReportEntry[]>([])
  const [names, setNames] = useState<Map<string, string>>(new Map())
  const [cursor, setCursor] = useState('')
  const [status, setStatus] = useState<ReportStatus>('REPORT_STATUS_OPEN')
  const [loaded, setLoaded] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const seq = useRef(0)
  // namesRef holds every DID→name resolved so far (webui#122 R1 F1): pages
  // MERGE into it instead of replacing it, so rows from earlier pages keep
  // their names after "more", and only unknown DIDs are re-fetched (a load
  // used to re-fetch every profile of every row, ~4 GETs per row).
  const namesRef = useRef<Map<string, string>>(new Map())

  const load = useCallback(
    async (topicUri: string, cur: number, statusFilter: ReportStatus, cursorArg: string, append: boolean) => {
      try {
        const page = await listTopicReports(topicUri, statusFilter, 50, cursorArg)
        if (cur !== seq.current) return
        setAllowed(true)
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
          // webui#122 R2 K2: namesOf maps a failed lookup to the raw DID;
          // cache only real names so a transient profile error heals on
          // the next load instead of sticking for the component's lifetime.
          const fresh = new Map([...resolved].filter(([did, name]) => name !== did))
          namesRef.current = new Map([...namesRef.current, ...fresh])
          setNames(namesRef.current)
        }
        setCursor(page.cursor)
        setReports((prev) => (append ? [...prev, ...page.reports] : page.reports))
        // NOTE: no setMessage(null) here — a resolve's confirmation line
        // is set by onResolved right before this reload and must survive
        // it; fresh loads (topic/status switch) clear the message in the
        // effect's reset instead.
      } catch (e) {
        if (cur !== seq.current) return
        if (e instanceof APIError && e.status === 403) {
          setAllowed(false) // not crew: the section stays hidden
          return
        }
        setAllowed(true)
        setMessage(e instanceof APIError ? e.message : 'could not load the report queue')
      }
      if (cur === seq.current) setLoaded(true)
    },
    [],
  )

  useEffect(() => {
    const cur = ++seq.current
    // Hide until this topic's load proves otherwise, so a switch from a
    // moderated topic to one the user cannot moderate never flashes the
    // section (the ModerationSection / webui#114 R1 n1 pattern). Resets
    // on topic.uri in the effect — NO key={topic.uri} here: a second key
    // would collide with OwnershipSection's and duplicate both components
    // (the SettingsDialog gotcha, webui#114 worklog).
    setAllowed(false)
    setReports([])
    setCursor('')
    setLoaded(false)
    setMessage(null)
    void load(topic.uri, cur, status, '', false)
  }, [topic.uri, status, load])

  if (!allowed) return null

  return (
    <section className="reports-section">
      <h3>reports</h3>
      <p className="hint">
        reports filed in this topic. reports against you or the moderators route to the platform-admin inbox
        instead.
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
      {message && <div className="message">{message}</div>}
      <ReportQueue
        reports={reports}
        names={names}
        onResolved={(m) => {
          setMessage(m)
          const cur = ++seq.current
          void load(topic.uri, cur, status, '', false)
        }}
        onError={setMessage}
      />
      {cursor && (
        <button
          type="button"
          className="secondary"
          onClick={() => {
            const cur = ++seq.current
            void load(topic.uri, cur, status, cursor, true)
          }}
        >
          more
        </button>
      )}
    </section>
  )
}
