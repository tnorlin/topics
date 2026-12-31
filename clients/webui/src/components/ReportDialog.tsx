import { useEffect, useState } from 'react'
import { APIError } from '../api'
import { REPORT_CATEGORIES, fileReport, type ReportCategory } from '../lib/reports'

// ReportDialog files a report against a post or a person in a topic's
// context (vibe-topics #42, slice 3). Opened from a post's action row:
// when both a post and its author are in reach the dialog lets the
// reporter choose which one they mean — the contract takes exactly one
// target. The reporter's identity is recorded server-side and never
// shown to the reported person; the note goes to the queue viewers only.
//
// Submit carries the service#147 R3 n2 rules (debounced, one retry on
// 429) in fileReport; the button also disables while busy so a double
// click cannot file twice.
export function ReportDialog({
  topicUri,
  topicName,
  postUri,
  authorDid,
  authorName,
  onClose,
}: {
  topicUri: string
  topicName?: string
  // When set, the dialog offers "this post" vs "the author".
  postUri?: string
  authorDid?: string
  authorName?: string
  onClose: () => void
}) {
  const [target, setTarget] = useState<'post' | 'person'>(postUri ? 'post' : 'person')
  const [category, setCategory] = useState<ReportCategory | ''>('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [filedId, setFiledId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // webui#122 R1 F6: Escape closes (like ProfileCardOverlay), but never
  // while busy — the report is being filed and the reporter must see the
  // outcome. Same guard on the backdrop click below.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const canPickPost = !!postUri
  const canPickPerson = !!authorDid

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (busy || !category) return
    setBusy(true)
    setError(null)
    try {
      const res = await fileReport({
        topicUri,
        category,
        note: note.trim() || undefined,
        ...(target === 'post' && postUri ? { targetUri: postUri } : { targetDid: authorDid }),
      })
      setFiledId(res.id)
    } catch (err) {
      setError(err instanceof APIError ? err.message : 'could not send the report; try again')
    }
    setBusy(false)
  }

  return (
    <div
      className="profile-card-overlay"
      onClick={() => {
        if (!busy) onClose()
      }}
    >
      <div
        className="profile-card"
        role="dialog"
        aria-modal="true"
        aria-label="report"
        onClick={(e) => e.stopPropagation()}
      >
        {filedId ? (
          <>
            <h3>report sent</h3>
            <p className="hint">
              thank you — it will be reviewed. the reported person is not told who reported them.
            </p>
            <button type="button" className="secondary" onClick={onClose}>
              close
            </button>
          </>
        ) : (
          <form onSubmit={(e) => void submit(e)}>
            <h3>report{topicName ? ` — ${topicName}` : ''}</h3>
            {canPickPost && canPickPerson && (
              <div className="visibility">
                <label>
                  <input
                    type="radio"
                    name="report-target"
                    checked={target === 'post'}
                    onChange={() => setTarget('post')}
                  />
                  this post
                </label>
                <label>
                  <input
                    type="radio"
                    name="report-target"
                    checked={target === 'person'}
                    onChange={() => setTarget('person')}
                  />
                  the author{authorName ? ` (${authorName})` : ''}
                </label>
              </div>
            )}
            <label>
              reason
              <select
                value={category}
                autoFocus
                onChange={(e) => setCategory(e.target.value as ReportCategory | '')}
                required
              >
                <option value="" disabled>
                  choose a reason…
                </option>
                {REPORT_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              note for the moderators (optional, never shown to the reported person)
              <textarea
                value={note}
                maxLength={500}
                rows={3}
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
            {error && <div className="message">{error}</div>}
            <div>
              <button type="submit" disabled={busy || !category}>
                {busy ? 'sending…' : 'send report'}
              </button>{' '}
              <button type="button" className="secondary" onClick={onClose} disabled={busy}>
                cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}
