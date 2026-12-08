import type { TopicMessage } from '../types'

// Vote-toggle reconciliation (vibe-topics #168, mirrors #177 for
// reactions): PUT /api/v1/votes returns when the PDS commits the record,
// but the vote reaches the index one firehose hop later. A single
// re-fetch can show the stale state, so poll until it settles.

// voteSettled reports whether the server-side view already reflects the
// caller's toggle.
export function voteSettled(m: TopicMessage | undefined, voted: boolean): boolean {
  return !!m && !!m.myVote === voted
}

export const VOTE_POLL_ATTEMPTS = 8
export const VOTE_POLL_DELAY_MS = 250

// pollVote fetches via fetchPage until the post's vote state settles on
// voted, or attempts run out, and returns the LAST page.
export async function pollVote<P extends { messages?: TopicMessage[] }>(
  fetchPage: () => Promise<P>,
  uri: string,
  voted: boolean,
  opts?: { attempts?: number; delayMs?: number; firstPage?: P },
): Promise<P> {
  let page = opts?.firstPage ?? (await fetchPage())
  const attempts = opts?.attempts ?? VOTE_POLL_ATTEMPTS
  const delayMs = opts?.delayMs ?? VOTE_POLL_DELAY_MS
  for (let i = 1; i < attempts; i++) {
    if (voteSettled((page.messages || []).find((m) => m.uri === uri), voted)) break
    await new Promise((r) => setTimeout(r, delayMs))
    page = await fetchPage()
  }
  return page
}
