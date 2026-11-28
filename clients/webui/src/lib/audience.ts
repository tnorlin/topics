import type { Visibility } from '../types'
import { ROLES, visibilityToWire } from './topics'

// Role audiences (vibe-topics #67). The server decides what a caller may
// see; these helpers only keep the create form honest about it. A
// subtopic inherits its system parent's audience, so a role the parent
// shuts out can never see the subtopic, whatever the subtopic's own rule.

export type AudienceMode = '' | 'include' | 'exclude'

// admittedRoles: the roles a parent audience lets through, in ROLES order.
// No parent rule admits every role.
export function admittedRoles(parent: Visibility | undefined): string[] {
  if (!parent) return [...ROLES]
  return ROLES.filter((r) =>
    parent.mode === 'include' ? parent.roles.includes(r) : !parent.roles.includes(r),
  )
}

// describeAudience: the one-line label shown next to a topic.
export function describeAudience(v: Visibility | undefined): string | null {
  if (!v || v.roles.length === 0) return null
  return v.mode === 'include' ? `only for: ${v.roles.join(', ')}` : `hidden from: ${v.roles.join(', ')}`
}

// audienceError: why the picked rule can't be submitted, or null. A mode
// with no roles would otherwise be dropped and quietly create a topic open
// to everyone. It judges the roles that would be sent, which are also
// the ones the picker shows: a role picked under an earlier parent that
// this parent shuts out is neither shown nor sent (#48 review R1 F3).
export function audienceError(mode: AudienceMode, roles: string[], parent: Visibility | undefined): string | null {
  if (!mode) return null
  const admitted = admittedRoles(parent)
  const kept = roles.filter((r) => admitted.includes(r))
  if (roles.length === 0 || (mode === 'include' && kept.length === 0)) {
    return 'select at least one role, or choose "everyone"'
  }
  if (mode === 'exclude' && admitted.every((r) => kept.includes(r))) {
    return 'this would hide the topic from every role that can see the parent'
  }
  return null
}

// createTopicAudience: the create form's visibility field, or why the
// picked rule can't be sent. One function, so the "silently open to
// everyone" fix is tested here rather than in the page (#48 review R1 F2).
export function createTopicAudience(
  mode: AudienceMode,
  roles: string[],
  parent: Visibility | undefined,
): { error: string } | { visibility: ReturnType<typeof visibilityToWire> } {
  const error = audienceError(mode, roles, parent)
  return error ? { error } : { visibility: visibilityToWire(toAudience(mode, roles, parent)) }
}

// toAudience: the rule to send, or undefined for "everyone". Roles the
// parent already shuts out are dropped: they change nothing. An exclude
// left with no roles is sent as "same as parent", and that is intended
// (owner, #48 R1): under recruiting, "hidden from: user" already holds,
// because recruiting itself hides the topic from user.
export function toAudience(mode: AudienceMode, roles: string[], parent: Visibility | undefined): Visibility | undefined {
  if (!mode) return undefined
  const admitted = admittedRoles(parent)
  const kept = roles.filter((r) => admitted.includes(r))
  if (kept.length === 0) return undefined
  return { mode, roles: kept }
}
