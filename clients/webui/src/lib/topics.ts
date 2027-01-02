import { api, currentDID } from '../api'
import type { MemberVisibility, Profile, Topic, TopicLevel, TopicInviteSettings, Visibility } from '../types'

// effectiveRank: user override, else the base rank 100 — every topic,
// system included, starts at 100 (vibe-topics #193 R1 N45: no special
// system defaults under the lower-ranks-first contract).
export function effectiveRank(t: Topic, ranks: Record<string, number>): number {
  return ranks[t.uri] ?? 100
}

// subscribedTopicUri resolves a topic name to the caller's subscribed
// topic's URI, for the stream's server-side topic_uri filter (#193). The
// default page is 50 rows and the system topics are a user's oldest
// subscriptions, so the lookup pages (limit=100, up to 10 pages) instead
// of reading only the first page (webui#72 R1 W53). Names are unique only
// per parent; the ?topic= link carries the URI (uri param) for an exact
// match, this lookup is the fallback for old links.
export async function subscribedTopicUri(name: string): Promise<string | null> {
  const want = name.toLowerCase()
  const did = encodeURIComponent(currentDID() || '')
  let cursor = ''
  for (let page = 0; page < 10; page++) {
    const res = await api<{ subscriptions: { topic?: Topic }[]; cursor?: string }>(
      `/api/v1/subscriptions?did=${did}&includeTopics=true&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    )
    for (const sub of res.subscriptions || []) {
      if (sub.topic?.name?.toLowerCase() === want) return sub.topic.uri
    }
    if (!res.cursor) return null
    cursor = res.cursor
  }
  return null
}

// byRankThenName: sort topics by rank ascending, then name alphabetically
export function byRankThenName(ranks: Record<string, number>) {
  return (a: Topic, b: Topic) => {
    const ra = effectiveRank(a, ranks)
    const rb = effectiveRank(b, ranks)
    if (ra !== rb) return ra - rb
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase())
  }
}

export const ROLES = ['user', 'professional', 'recruiter'] as const

export const ROLE_TO_ENUM: Record<string, string> = {
  user: 'ROLE_USER',
  professional: 'ROLE_PROFESSIONAL',
  recruiter: 'ROLE_RECRUITER',
}
export const ENUM_TO_ROLE: Record<string, string> = Object.fromEntries(
  Object.entries(ROLE_TO_ENUM).map(([k, v]) => [v, k]),
)

export function rolesToWire(roles: string[]): string[] {
  return roles.map((r) => ROLE_TO_ENUM[r] ?? r.toUpperCase())
}

export function rolesFromWire(roles: string[] | undefined): string[] {
  return (roles ?? []).map((r) => ENUM_TO_ROLE[r] ?? r)
}

// MAX_BIO_CHARS mirrors the server-side limit (topics-service maxBioRunes,
// vibe-topics #43): the bio is plain text, at most 500 characters.
export const MAX_BIO_CHARS = 500

// saveProfile PUTs the caller's profile and returns the saved record from
// the response — the derived index only converges via the firehose, so a
// re-fetch right after saving would race and see stale data.
export async function saveProfile(profile: {
  displayName: string
  city: string
  country: string
  avatar: string
  bio?: string
  roles: string[]
}): Promise<Profile> {
  const body: Record<string, unknown> = {
    displayName: profile.displayName.trim(),
    city: profile.city.trim(),
    country: profile.country.trim(),
    avatar: profile.avatar,
    roles: rolesToWire(profile.roles),
  }
  // bio is `optional` in the contract (api#128 R1 K77): send the key only
  // when the caller set it, so a page that doesn't edit the bio (e.g. the
  // setup page) doesn't wipe the stored one (webui#73 R1 W56).
  if (profile.bio !== undefined) body.bio = profile.bio.trim()
  const res = await api<{ profile: Profile }>('/api/v1/profiles/me', {
    method: 'PUT',
    body: JSON.stringify(body),
  })
  return res.profile
}
// deleteMyAccount calls the user's own com.atproto.server.deleteAccount on
// the public edge (vibe-topics #79): the PDS tombstones the account (#89)
// and keeps the repo records, which render as [deleted] via the firehose.
// The caller must sign out afterwards; the session is refused from then on.
export async function deleteMyAccount(): Promise<void> {
  await api<Record<string, never>>('/xrpc/com.atproto.server.deleteAccount', { method: 'DELETE' })
}

// changeMyPassword calls the BFF's change-password door, proxied to the
// PDS's com.atproto.server.changePassword. Both passwords cross the edge,
// so the per-instance notice belongs next to this form (vibe-topics #148).
// The PDS verifies the old password and revokes every OTHER session (#120).
export async function changeMyPassword(oldPassword: string, newPassword: string): Promise<void> {
  await api<Record<string, never>>('/api/auth/change-password', {
    method: 'POST',
    body: JSON.stringify({ oldPassword, newPassword }),
  })
}

export const REACTION_EMOJIS = ['\u{1F600}', '\u{1F602}', '\u{1F615}', '\u{1F62F}', '\u{1F970}']

export function visibilityToWire(v: Visibility | undefined) {
  if (!v) return undefined
  return {
    mode: v.mode === 'include' ? 'INCLUDE' : 'EXCLUDE',
    roles: rolesToWire(v.roles),
  }
}

// The JSON shape of a role rule on the wire: proto enum names, either
// case, and either field possibly missing.
interface WireRoleRule {
  mode?: string
  roles?: string[]
}

// roleRuleFromWire is the one strict reader both mappers share (#48
// review R1 F6): a mode other than include/exclude (MODE_UNSPECIFIED,
// which the server's encoder emits for a rule without a mode) is no
// mode, and roles outside ROLES are dropped rather than shown.
function roleRuleFromWire(v: WireRoleRule | Visibility | undefined) {
  const m = String(v?.mode ?? '').toLowerCase().replace(/^mode_/, '')
  const mode: Visibility['mode'] | null = m === 'include' || m === 'exclude' ? m : null
  const roles = (v?.roles ?? [])
    .map((r) => String(r).toLowerCase().replace(/^role_/, ''))
    .filter((r) => (ROLES as readonly string[]).includes(r))
  return { mode, roles }
}

export function visibilityFromWire(v: WireRoleRule | Visibility | undefined): Visibility | undefined {
  const { mode, roles } = roleRuleFromWire(v)
  return mode ? { mode, roles } : undefined
}

export function memberVisibilityFromWire(v: WireRoleRule | undefined): MemberVisibility {
  const { mode, roles } = roleRuleFromWire(v)
  return mode ? { mode, roles } : { mode: 'everyone', roles: [] }
}

export function memberVisibilityToWire(v: MemberVisibility) {
  if (v.mode === 'everyone') return undefined
  return {
    mode: v.mode === 'include' ? 'INCLUDE' : 'EXCLUDE',
    roles: v.roles.map((r) => (r === 'user' ? 'ROLE_USER' : r === 'professional' ? 'ROLE_PROFESSIONAL' : 'ROLE_RECRUITER')),
  }
}

// levelFromWire accepts the server's proto enum name (LEVEL_HIDDEN, as
// protojson emits it) and the bare name. Unknown values read as public.
export function levelFromWire(v: unknown): TopicLevel {
  const l = String(v || '').toLowerCase().replace(/^level_/, '')
  return l === 'members' || l === 'invited' || l === 'hidden' ? (l as TopicLevel) : 'public'
}

// inviteRightsFromWire accepts INVITE_RIGHTS_SELECTED and the bare name.
function inviteRightsFromWire(v: unknown): TopicInviteSettings['rights'] {
  const r = String(v || '').toUpperCase().replace(/^INVITE_RIGHTS_/, '')
  return r === 'NONE' || r === 'SELECTED' ? r : 'ALL'
}

export function topicFromWire(t: Topic): Topic {
  const out: Topic = {
    ...t,
    visibility: visibilityFromWire(t.visibility),
    level: levelFromWire(t.level),
    // Only meaningful for invited/hidden; ignore anything else the wire
    // carries (#48 review R1 F7).
    inviteSettings: undefined,
    // protojson emits int64 as a string and EmitUnpopulated emits
    // archived:false / archivedAt:"0" for live topics; normalize so
    // callers can rely on a boolean and a numeric string (#91 step 4).
    archived: t.archived === true,
    archivedAt: String(t.archivedAt ?? '0'),
    // Guidance fields (#242): protojson emits camelCase; EmitUnpopulated
    // emits "" / false for unset topics. Normalize so callers can rely on
    // strings and a boolean.
    onTopic: String(t.onTopic ?? ''),
    offTopic: String(t.offTopic ?? ''),
    rules: String(t.rules ?? ''),
    guidanceLocked: t.guidanceLocked === true,
  }
  // The wire's invite rights are proto enum strings, any case.
  const isv = t.inviteSettings as { rights?: string; selectedDids?: string[] } | undefined
  if (isv && (out.level === 'invited' || out.level === 'hidden')) {
    out.inviteSettings = {
      rights: inviteRightsFromWire(isv.rights),
      selectedDids: isv.selectedDids || [],
    }
  }
  return out
}

export const HASHTAG_RE = /(^|[^\p{L}\p{N}_])#([\p{L}\p{N}_]+)/gu
export const MENTION_RE = /(^|[^\p{L}\p{N}_.@])@([\p{L}\p{N}._-]+)/gu
// TOPIC_UUID_RE: a query that looks like a topic UUID (hex with dashes)
// searches by identifier, reaching hidden topics; otherwise a name search.
export const TOPIC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function extractMentions(content: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const m of content.matchAll(MENTION_RE)) {
    const handle = m[2].replace(/\.+$/, '').toLowerCase()
    if (!seen.has(handle)) {
      seen.add(handle)
      out.push(handle)
    }
  }
  return out
}


export function extractHashtags(content: string): string[] {
  const seen = new Set<string>()
  for (const m of content.matchAll(HASHTAG_RE)) {
    seen.add(m[2].toLowerCase())
  }
  return [...seen]
}
