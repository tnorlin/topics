import { useState } from 'react'
import { APIError } from '../api'
import { PostTime } from './common'
import {
  authorDidFromUri,
  reportCategoryLabel,
  resolveReport,
  shortTarget,
  type ReportEntry,
  type ReportResolution,
} from '../lib/reports'

// ReportQueue renders moderation-queue rows with the resolve controls
// (vibe-topics #42, slice 3). Shared by the topic moderator inbox
// (ReportsSection in the topic settings) and the platform-admin inbox
// (AdminReportsPage): the parent owns loading, paging and the status
// filter; this owns the per-row actions and the shared reason/expiry
// inputs, mirroring ModerationSection's single-form pattern.
//
// Action semantics (contract api#162): dismiss closes only the addressed
// report; every acting resolution also closes the other OPEN reports on
// the same target in the topic (the response's resolvedCount says how
// many). warn/restrict/block apply to the reported person — for a post
// report, the post's author. delete post is post targets only. escalate
// is platform admins only and requires the private note.

const RESOLUTION_LABEL: Record<ReportResolution, string> = {
  REPORT_RESOLUTION_DISMISS: 'dismissed',
  REPORT_RESOLUTION_DELETE_POST: 'post deleted',
  REPORT_RESOLUTION_WARN: 'warned',
  REPORT_RESOLUTION_RESTRICT: 'restricted',
  REPORT_RESOLUTION_BLOCK: 'blocked',
  REPORT_RESOLUTION_ESCALATE: 'escalated',
}

export function ReportQueue({
  reports,
  names,
  showTopic = false,
  allowEscalate = false,
  onResolved,
  onError,
}: {
  reports: ReportEntry[]
  // DID → display name, resolved by the parent (namesOf).
  names: Map<string, string>
  showTopic?: boolean
  allowEscalate?: boolean
  // onResolved tells the parent to reload the list (a resolve changes
  // membership) and carries the status line to show.
  onResolved: (msg: string) => void
  onError: (m: string) => void
}) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [expires, setExpires] = useState('')
  const [escalateNote, setEscalateNote] = useState('')

  const name = (did: string) => names.get(did) || did

  async function resolve(r: ReportEntry, resolution: ReportResolution) {
    if (busyId) return
    const targetName = r.targetDid ? name(r.targetDid) : name(authorDidFromUri(r.targetUri))
    // webui#122 R2 K3 + R1 F5: validate the expiry client-side before
    // anything else — "abc" used to send "NaN", "-5" a past time, and
    // fractional seconds a non-integer µs string that protojson int64
    // rejects with a 400. Only restrict/block honour expiry; other
    // actions ignore the field.
    let expiresAt: string | undefined
    if (resolution === 'REPORT_RESOLUTION_RESTRICT' || resolution === 'REPORT_RESOLUTION_BLOCK') {
      if (expires.trim()) {
        const secs = Number(expires)
        if (!Number.isInteger(secs) || secs < 1) {
          onError('expiry must be a whole number of seconds (1 or more)')
          return
        }
        expiresAt = String((Date.now() + secs * 1000) * 1000)
      }
    }
    // webui#122 R1 F8: on the admin page rows span topics, so the
    // confirm must name the topic.
    const where = showTopic ? ` in ${r.topicName || 'a deleted topic'}` : ' in this topic'
    if (resolution === 'REPORT_RESOLUTION_DELETE_POST') {
      if (!window.confirm(`delete the reported post by ${targetName}${where}? it is removed from the author's repo and leaves a tombstone`)) return
    } else if (resolution === 'REPORT_RESOLUTION_RESTRICT' || resolution === 'REPORT_RESOLUTION_BLOCK') {
      const verb = resolution === 'REPORT_RESOLUTION_RESTRICT' ? 'restrict' : 'block'
      if (!window.confirm(`${verb} ${targetName}${where}?`)) return
    } else if (resolution === 'REPORT_RESOLUTION_ESCALATE') {
      if (!escalateNote.trim()) {
        onError('escalate needs a private note (the admin trail’s "why" — never shown to the reported person)')
        return
      }
      if (!window.confirm('mark this report escalated? it closes as actioned with no topic-machinery side effect')) return
    }
    setBusyId(r.id)
    try {
      const res = await resolveReport(r.id, resolution, {
        reason: reason.trim() || undefined,
        expiresAt,
        resolutionNote:
          resolution === 'REPORT_RESOLUTION_ESCALATE' ? escalateNote.trim() : undefined,
      })
      setReason('')
      setExpires('')
      setEscalateNote('')
      onResolved(
        `resolved ${res.resolvedCount} report${res.resolvedCount === 1 ? '' : 's'} (${RESOLUTION_LABEL[resolution]})`,
      )
    } catch (e) {
      // 409/404: another moderator decided first, or the report left the
      // queue — not an error, just reload (webui#92 R3 pattern).
      if (e instanceof APIError && (e.status === 409 || e.status === 404)) {
        onResolved('that report was already handled')
      } else {
        onError(e instanceof APIError ? e.message : 'could not resolve the report; try again')
      }
    }
    setBusyId(null)
  }

  return (
    <div className="report-queue">
      <div className="report-queue-form">
        <input
          type="text"
          value={reason}
          placeholder="reason (public and neutral — shown to the member on warn)"
          aria-label="moderation reason"
          onChange={(e) => setReason(e.target.value)}
        />
        <input
          type="number"
          min="1"
          step="1"
          value={expires}
          placeholder="expires in seconds (restrict/block; empty = permanent)"
          aria-label="expiry in seconds"
          onChange={(e) => setExpires(e.target.value)}
        />
        {allowEscalate && (
          <input
            type="text"
            value={escalateNote}
            placeholder="private escalation note (required for escalate)"
            aria-label="private escalation note"
            onChange={(e) => setEscalateNote(e.target.value)}
          />
        )}
      </div>
      {reports.length === 0 && <p className="hint">no reports here</p>}
      <ul className="messages">
        {reports.map((r) => {
          const authorDid = r.targetUri ? authorDidFromUri(r.targetUri) : ''
          const targetName = r.targetDid ? name(r.targetDid) : authorDid ? name(authorDid) : shortTarget(r)
          const open = r.status === 'REPORT_STATUS_OPEN'
          return (
            <li key={r.id} className="msg report-row">
              <div>
                <strong>{reportCategoryLabel(r.category)}</strong>
                {' · '}
                {r.targetUri ? 'post' : 'person'}: {targetName}
                {r.targetUri && <span className="hint"> ({shortTarget(r)})</span>}
                {showTopic && (
                  <span className="hint"> · {r.topicName || 'topic deleted'}</span>
                )}
                <PostTime createdAt={r.createdAt} />
                <div className="hint">
                  reported by {name(r.reporterDid)}
                </div>
                {r.note && <p className="report-note">{r.note}</p>}
                {!open && (
                  <div className="hint">
                    {r.resolution && r.resolution !== 'REPORT_RESOLUTION_UNSPECIFIED'
                      ? RESOLUTION_LABEL[r.resolution as ReportResolution]
                      : r.status === 'REPORT_STATUS_DISMISSED'
                        ? 'dismissed'
                        : 'actioned'}
                    {r.resolvedByDid ? ` by ${name(r.resolvedByDid)}` : ''}
                    {r.resolutionNote ? ` — note: ${r.resolutionNote}` : ''}
                  </div>
                )}
              </div>
              {open && (
                <span className="notif-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={!!busyId}
                    onClick={() => void resolve(r, 'REPORT_RESOLUTION_DISMISS')}
                  >
                    dismiss
                  </button>{' '}
                  {r.targetUri && (
                    <>
                      <button
                        type="button"
                        className="secondary"
                        disabled={!!busyId}
                        onClick={() => void resolve(r, 'REPORT_RESOLUTION_DELETE_POST')}
                      >
                        delete post
                      </button>{' '}
                    </>
                  )}
                  <button
                    type="button"
                    className="secondary"
                    disabled={!!busyId}
                    onClick={() => void resolve(r, 'REPORT_RESOLUTION_WARN')}
                  >
                    warn
                  </button>{' '}
                  <button
                    type="button"
                    className="secondary"
                    disabled={!!busyId}
                    onClick={() => void resolve(r, 'REPORT_RESOLUTION_RESTRICT')}
                  >
                    restrict
                  </button>{' '}
                  <button
                    type="button"
                    className="secondary"
                    disabled={!!busyId}
                    onClick={() => void resolve(r, 'REPORT_RESOLUTION_BLOCK')}
                  >
                    block
                  </button>{' '}
                  {allowEscalate && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={!!busyId}
                      onClick={() => void resolve(r, 'REPORT_RESOLUTION_ESCALATE')}
                    >
                      escalate
                    </button>
                  )}
                  {busyId === r.id && <span className="hint"> working…</span>}
                </span>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
