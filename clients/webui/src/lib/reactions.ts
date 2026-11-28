import type { TopicMessage } from '../types'

// Reaction-toggle reconciliation (vibe-topics #177): the PUT
// /api/v1/reactions returns when the PDS commits the record, but the
// reaction only reaches the index one firehose hop later (relay → Kafka →
// consumer). A single re-fetch right after the toggle can therefore race
// the index and show the stale chip until a full reload — the stream poll
// only counts new posts and never re-reads reactions.

// reactionSettled reports whether the server-side view of a post already
// reflects the caller's toggle: myReaction === emoji ('' = removed).
export function reactionSettled(m: TopicMessage | undefined, emoji: string): boolean {
  return !!m && (m.myReaction || '') === emoji
}

export const REACTION_POLL_ATTEMPTS = 8
export const REACTION_POLL_DELAY_MS = 250

// pollReaction fetches via fetchPage until the post's reaction state
// settles on emoji, or the attempts run out, and returns the LAST page so
// the caller can commit it either way. firstPage skips the initial fetch
// when the caller already has one. Bounded, so a stuck index degrades to
// "next full refresh" instead of hanging the handler.
export async function pollReaction<P extends { messages?: TopicMessage[] }>(
  fetchPage: () => Promise<P>,
  uri: string,
  emoji: string,
  opts?: { attempts?: number; delayMs?: number; firstPage?: P },
): Promise<P> {
  let page = opts?.firstPage ?? (await fetchPage())
  const attempts = opts?.attempts ?? REACTION_POLL_ATTEMPTS
  const delayMs = opts?.delayMs ?? REACTION_POLL_DELAY_MS
  for (let i = 1; i < attempts; i++) {
    if (reactionSettled((page.messages || []).find((m) => m.uri === uri), emoji)) break
    await new Promise((r) => setTimeout(r, delayMs))
    page = await fetchPage()
  }
  return page
}
