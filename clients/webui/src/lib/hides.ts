import { api } from '../api'

// Hides (vibe-topics #171; topics-api docs/api.md "Hides"). A hide is
// personal: the post disappears from the hider's stream, topic lists,
// threads, search and notifications; nobody else's view changes and the
// author isn't told. Undo is right after hiding (the HIDE_ANNOUNCE toast)
// and in settings → "hidden posts".

// HIDES_CHANGED is the window event fired after any hide change, with
// detail { uri, hidden } — hidden=true after a hide, false after an
// unhide. Hides are dropped locally by the hiding component (onHidden);
// only an UNHIDE needs the open lists to re-read (refetching on a hide
// would reset the stream to page 1, webui#111 R2 m2).
export const HIDES_CHANGED = 'topics-hides-changed'

export interface HidesChangedDetail {
  uri: string
  hidden: boolean
}

// HIDE_ANNOUNCE fires right after a successful hide, with the hidden
// post's URI as detail — the undo toast listens for it.
export const HIDE_ANNOUNCE = 'topics-post-hidden'

function announceHidesChanged(uri: string, hidden: boolean): void {
  window.dispatchEvent(new CustomEvent<HidesChangedDetail>(HIDES_CHANGED, { detail: { uri, hidden } }))
}

// hideMessage hides a post for the caller. Hiding a top-level post hides
// its thread with it; hiding a reply hides only that reply.
export async function hideMessage(uri: string): Promise<void> {
  await api('/api/v1/hides', { method: 'PUT', body: JSON.stringify({ uri }) })
  window.dispatchEvent(new CustomEvent(HIDE_ANNOUNCE, { detail: { uri } }))
  announceHidesChanged(uri, true)
}

// unhideMessage lifts the caller's hide of a post; idempotent.
export async function unhideMessage(uri: string): Promise<void> {
  await api('/api/v1/hides', { method: 'DELETE', body: JSON.stringify({ uri }) })
  announceHidesChanged(uri, false)
}

export interface HiddenPost {
  uri: string
  // When the hide was made, unix microseconds as a string (protojson
  // sends int64 as a string).
  hiddenAt: string
  // What was hidden (empty when the post is no longer indexed, and
  // blanked when the post is no longer visible to the hider).
  subject: string
  // First 140 runes of the content — replies have no subject.
  contentExcerpt: string
  topicUri: string
  topicName: string
  authorDid: string
  authorName: string
}

export interface HiddenPage {
  posts: HiddenPost[]
  cursor: string
}

// listHiddenMessages pages the caller's hidden posts, newest first.
export async function listHiddenMessages(limit: number, cursor?: string): Promise<HiddenPage> {
  const q = new URLSearchParams({ limit: String(limit) })
  if (cursor) q.set('cursor', cursor)
  const res = await api<{
    hides?: {
      uri?: string
      hiddenAt?: string | number
      subject?: string
      contentExcerpt?: string
      topicUri?: string
      topicName?: string
      authorDid?: string
      authorName?: string
    }[]
    cursor?: string
  }>(`/api/v1/hides?${q.toString()}`)
  return {
    posts: (res.hides ?? []).map((h) => ({
      uri: h.uri ?? '',
      hiddenAt: String(h.hiddenAt ?? '0'),
      subject: h.subject ?? '',
      contentExcerpt: h.contentExcerpt ?? '',
      topicUri: h.topicUri ?? '',
      topicName: h.topicName ?? '',
      authorDid: h.authorDid ?? '',
      authorName: h.authorName ?? '',
    })),
    cursor: res.cursor ?? '',
  }
}
