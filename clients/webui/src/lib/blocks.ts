import { api } from '../api'
import { announceConnectionsChanged, type Person } from './connections'

// Blocks (vibe-topics #161; topics-api docs/api.md "Blocks"). A block
// makes two users invisible to each other while signed in: profiles,
// posts, requests and notifications. The blocked user isn't told. The
// blocker keeps a blocklist and unblocks from it. Blocking also ends the
// blocker's own connection request or connection.

// BLOCKS_CHANGED is the window event fired after a block or unblock, so
// open lists re-read; connection lists hear CONNECTIONS_CHANGED too.
export const BLOCKS_CHANGED = 'topics-blocks-changed'

function announceBlocksChanged(): void {
  window.dispatchEvent(new Event(BLOCKS_CHANGED))
  announceConnectionsChanged()
}

// confirmBlock asks before blocking: the block hides both users from
// each other at once, so a misclick shouldn't do it silently.
export function confirmBlock(name: string): boolean {
  return window.confirm(
    `Block ${name || 'this user'}? You won't see each other's profiles, posts or requests, and they aren't told. You can unblock from "blocked users" in settings.`,
  )
}

export async function blockUser(did: string): Promise<void> {
  await api('/api/v1/blocks', { method: 'POST', body: JSON.stringify({ did }) })
  announceBlocksChanged()
}

export async function unblockUser(did: string): Promise<void> {
  await api('/api/v1/blocks', { method: 'DELETE', body: JSON.stringify({ did }) })
  announceBlocksChanged()
}

export interface BlockedPerson extends Person {
  blockedAt: string
}

export interface BlockPage {
  people: BlockedPerson[]
  cursor: string
}

// listBlocks pages the caller's blocklist, newest first.
export async function listBlocks(limit: number, cursor?: string): Promise<BlockPage> {
  const q = new URLSearchParams({ limit: String(limit) })
  if (cursor) q.set('cursor', cursor)
  const res = await api<{
    blocks?: { did: string; name?: string; blockedAt?: string }[]
    cursor?: string
    avatars?: Record<string, string>
  }>(`/api/v1/blocks?${q.toString()}`)
  return {
    people: (res.blocks ?? []).map((b) => ({
      did: b.did,
      name: b.name ?? '',
      avatar: res.avatars?.[b.did],
      blockedAt: b.blockedAt ?? '',
    })),
    cursor: res.cursor ?? '',
  }
}
