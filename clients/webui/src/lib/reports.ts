import { APIError, api } from '../api'

// Reports (vibe-topics #42, slice 3 UI; contract: topics-api #161/#162,
// docs/api.md "Reports"). A report flags a post or a person IN A TOPIC's
// context — the same person may be fine elsewhere — and lands in the
// topic's moderation queue (creator + moderators) or, when the target is
// the creator/moderator, the platform-admin inbox. Reports are
// service-owned rows, never repo records (#41 retaliation oracle): the
// reporter's identity and note are visible to queue viewers only.

export type ReportCategory =
  | 'REPORT_CATEGORY_RACISM'
  | 'REPORT_CATEGORY_ILLEGAL_CONTENT'
  | 'REPORT_CATEGORY_THREATS'
  | 'REPORT_CATEGORY_HARASSMENT'
  | 'REPORT_CATEGORY_INCITEMENT_VIOLENCE'
  | 'REPORT_CATEGORY_INCITEMENT_DRUGS'
  | 'REPORT_CATEGORY_SPAM'
  | 'REPORT_CATEGORY_TERMS_VIOLATION'

// REPORT_CATEGORIES is the dialog's picker, in the contract's enum order.
export const REPORT_CATEGORIES: { value: ReportCategory; label: string }[] = [
  { value: 'REPORT_CATEGORY_RACISM', label: 'racism' },
  { value: 'REPORT_CATEGORY_ILLEGAL_CONTENT', label: 'illegal content' },
  { value: 'REPORT_CATEGORY_THREATS', label: 'threats' },
  { value: 'REPORT_CATEGORY_HARASSMENT', label: 'harassment' },
  { value: 'REPORT_CATEGORY_INCITEMENT_VIOLENCE', label: 'incitement to violence' },
  { value: 'REPORT_CATEGORY_INCITEMENT_DRUGS', label: 'incitement to drugs' },
  { value: 'REPORT_CATEGORY_SPAM', label: 'spam' },
  { value: 'REPORT_CATEGORY_TERMS_VIOLATION', label: 'terms violation' },
]

export function reportCategoryLabel(category: string): string {
  return REPORT_CATEGORIES.find((c) => c.value === category)?.label ?? category
}

export type ReportStatus = 'REPORT_STATUS_OPEN' | 'REPORT_STATUS_DISMISSED' | 'REPORT_STATUS_ACTIONED'

export const REPORT_STATUS_FILTERS: { value: ReportStatus; label: string }[] = [
  { value: 'REPORT_STATUS_OPEN', label: 'open' },
  { value: 'REPORT_STATUS_DISMISSED', label: 'dismissed' },
  { value: 'REPORT_STATUS_ACTIONED', label: 'actioned' },
]

export type ReportResolution =
  | 'REPORT_RESOLUTION_DISMISS'
  | 'REPORT_RESOLUTION_DELETE_POST'
  | 'REPORT_RESOLUTION_WARN'
  | 'REPORT_RESOLUTION_RESTRICT'
  | 'REPORT_RESOLUTION_BLOCK'
  | 'REPORT_RESOLUTION_ESCALATE'

export interface ReportEntry {
  id: string
  topicUri: string
  // Empty when the topic no longer exists — render "topic deleted".
  topicName: string
  // Exactly one of targetUri (a post) or targetDid (a person) is set.
  targetUri: string
  targetDid: string
  category: ReportCategory
  note: string
  status: ReportStatus
  reporterDid: string
  // Unix microseconds as a string (protojson int64).
  createdAt: string
  resolution?: ReportResolution | 'REPORT_RESOLUTION_UNSPECIFIED'
  resolvedByDid?: string
  resolvedAt?: string
  resolutionNote?: string
}

export interface ReportPage {
  reports: ReportEntry[]
  cursor: string
}

export interface CreateReportResponse {
  id: string
  status: ReportStatus
  createdAt: string
}

export interface FileReportRequest {
  topicUri: string
  targetUri?: string
  targetDid?: string
  category: ReportCategory
  note?: string
}

// authorDidFromUri extracts the repo owner from an at:// URI — the author
// a post report's warn/restrict/block/delete actions apply to (the
// ReportEntry carries the post URI, not the author).
export function authorDidFromUri(uri: string): string {
  const m = /^at:\/\/([^/]+)\//.exec(uri)
  return m ? m[1] : ''
}

// shortTarget renders a report target for the queue rows: a post as its
// rkey, a person as their DID.
export function shortTarget(r: ReportEntry): string {
  if (r.targetUri) {
    const parts = r.targetUri.split('/')
    return `post ${parts[parts.length - 1]}`
  }
  return r.targetDid
}

// canReport gates the report button at every call site (MessagesPanel,
// ThreadBlock, StreamPage, PostPage): signed in, not the caller's own
// post, not a tombstone — the same gates as the personal hide. Exported
// so the gates are pinned by unit tests instead of living inline at four
// call sites (webui#122 R1 F3).
export function canReport(msg: { authorDid: string; deleted?: boolean }, me: string | null): boolean {
  return !!me && me !== msg.authorDid && !msg.deleted
}

// REPORT_RETRY_DELAY_MS is the wait before the single 429 retry
// (service#147 R3 n2): long enough for an in-flight sibling request from
// the same account to finish, short enough to feel instant.
export const REPORT_RETRY_DELAY_MS = 1500

export interface FileReportOptions {
  // Injectable for tests; defaults to the real POST door.
  post?: (body: Record<string, unknown>) => Promise<CreateReportResponse>
  sleep?: (ms: number) => Promise<void>
  delayMs?: number
}

// inflight dedupes concurrent identical submits client-side (double
// click, double tap): the same promise is handed to both callers. The
// key mirrors the server's open-report dedup (reporter is implicit — this
// tab's session), so a replay can never double-file or double-spend
// quota even without this map.
const inflight = new Map<string, Promise<CreateReportResponse>>()

// fileReport files a report, with the service#147 R3 n2 client rules:
// concurrent identical submits share one request (debounce), and a 429
// is retried ONCE after a short delay — the retry replays against the
// server's open-report dedup, returns the existing id and spends no
// quota, so a reporter whose sibling request is still in flight never
// sees a false "rate limited". A second 429 is real and surfaces.
export function fileReport(req: FileReportRequest, opts?: FileReportOptions): Promise<CreateReportResponse> {
  const key = [req.topicUri, req.targetUri ?? '', req.targetDid ?? '', req.category].join('\u0000')
  const cur = inflight.get(key)
  if (cur) return cur
  const p = fileReportOnce(req, opts).finally(() => {
    inflight.delete(key)
  })
  inflight.set(key, p)
  return p
}

async function fileReportOnce(req: FileReportRequest, opts?: FileReportOptions): Promise<CreateReportResponse> {
  const post =
    opts?.post ??
    ((body: Record<string, unknown>) =>
      api<CreateReportResponse>('/api/v1/reports', { method: 'POST', body: JSON.stringify(body) }))
  const sleep = opts?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const body: Record<string, unknown> = { topicUri: req.topicUri, category: req.category }
  if (req.targetUri) body.targetUri = req.targetUri
  else body.targetDid = req.targetDid
  if (req.note) body.note = req.note
  try {
    return await post(body)
  } catch (e) {
    if (e instanceof APIError && e.status === 429) {
      await sleep(opts?.delayMs ?? REPORT_RETRY_DELAY_MS)
      return await post(body)
    }
    throw e
  }
}

// listTopicReports pages one topic's moderation queue, oldest first.
// 403 for anyone but the topic's creator/moderators — callers treat that
// as "the queue is not for you" and hide the UI.
export async function listTopicReports(
  topicUri: string,
  status: ReportStatus = 'REPORT_STATUS_OPEN',
  limit = 50,
  cursor = '',
): Promise<ReportPage> {
  const q = new URLSearchParams({ topicUri, status, limit: String(limit) })
  if (cursor) q.set('cursor', cursor)
  const res = await api<{ reports?: ReportEntry[]; cursor?: string }>(`/api/v1/reports?${q.toString()}`)
  return { reports: res.reports ?? [], cursor: res.cursor ?? '' }
}

// listAdminReports pages the platform-admin inbox across ALL topics.
// 403 for non-admins. Every call and every 403 denial is audited
// server-side (api#162 R1 F6), so clients must NOT probe this door
// silently (no "am I an admin?" call on sign-in) — the UI shows the
// entry and lets the page answer.
export async function listAdminReports(
  status: ReportStatus = 'REPORT_STATUS_OPEN',
  limit = 50,
  cursor = '',
): Promise<ReportPage> {
  const q = new URLSearchParams({ status, limit: String(limit) })
  if (cursor) q.set('cursor', cursor)
  const res = await api<{ reports?: ReportEntry[]; cursor?: string }>(`/api/v1/admin/reports?${q.toString()}`)
  return { reports: res.reports ?? [], cursor: res.cursor ?? '' }
}

export interface ResolveReportOptions {
  // Public, neutral reason for warn/restrict/block (stored on the public
  // moderation record). Ignored for dismiss/delete/escalate.
  reason?: string
  // Unix microseconds as a string; honoured for restrict/block only.
  expiresAt?: string
  // Private note, stored on the report row only. Required for escalate.
  resolutionNote?: string
}

export interface ResolveReportResponse {
  status: ReportStatus
  resolvedCount: number
}

// resolveReport transitions one report. An acting resolution (anything
// but dismiss) also closes every other OPEN report on the same target in
// the same topic; the response's resolvedCount says how many.
export async function resolveReport(
  id: string,
  resolution: ReportResolution,
  opts: ResolveReportOptions = {},
): Promise<ResolveReportResponse> {
  const body: Record<string, unknown> = { resolution }
  if (opts.reason) body.reason = opts.reason
  if (opts.expiresAt) body.expiresAt = opts.expiresAt
  if (opts.resolutionNote) body.resolutionNote = opts.resolutionNote
  return await api<ResolveReportResponse>(`/api/v1/reports/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}
