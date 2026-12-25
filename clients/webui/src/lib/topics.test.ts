import { describe, expect, it } from 'vitest'
import {
  levelFromWire,
  memberVisibilityFromWire,
  memberVisibilityToWire,
  rolesFromWire,
  rolesToWire,
  topicFromWire,
  visibilityFromWire,
  visibilityToWire,
} from './topics'
import type { Topic } from '../types'

describe('role wire mapping', () => {
  it('round-trips the profile roles', () => {
    const roles = ['user', 'professional', 'recruiter']
    expect(rolesToWire(roles)).toEqual(['ROLE_USER', 'ROLE_PROFESSIONAL', 'ROLE_RECRUITER'])
    expect(rolesFromWire(rolesToWire(roles))).toEqual(roles)
    expect(rolesFromWire(undefined)).toEqual([])
  })
})

describe('topic audience wire mapping', () => {
  it('reads the server enum form', () => {
    expect(visibilityFromWire({ mode: 'INCLUDE', roles: ['ROLE_PROFESSIONAL', 'ROLE_RECRUITER'] })).toEqual({
      mode: 'include',
      roles: ['professional', 'recruiter'],
    })
    expect(visibilityFromWire({ mode: 'EXCLUDE', roles: ['ROLE_USER'] })).toEqual({ mode: 'exclude', roles: ['user'] })
  })
  it('treats a missing mode as no rule', () => {
    expect(visibilityFromWire(undefined)).toBeUndefined()
    expect(visibilityFromWire({ roles: ['ROLE_USER'] })).toBeUndefined()
    // R1 F6: what the server's encoder actually emits for a rule without
    // a mode; it used to read as "hidden from: user".
    expect(visibilityFromWire({ mode: 'MODE_UNSPECIFIED', roles: ['ROLE_USER'] })).toBeUndefined()
  })
  it('drops roles it does not know', () => {
    expect(visibilityFromWire({ mode: 'INCLUDE', roles: ['ROLE_RECRUITER', 'ROLE_UNSPECIFIED', 'ROLE_ADMIN'] })).toEqual({
      mode: 'include',
      roles: ['recruiter'],
    })
  })
  it('round-trips through the request form', () => {
    const v = { mode: 'include' as const, roles: ['recruiter'] }
    expect(visibilityFromWire(visibilityToWire(v))).toEqual(v)
    expect(visibilityToWire(undefined)).toBeUndefined()
  })
})

describe('member visibility wire mapping', () => {
  it('defaults to everyone and drops unspecified roles', () => {
    expect(memberVisibilityFromWire(undefined)).toEqual({ mode: 'everyone', roles: [] })
    expect(memberVisibilityFromWire({ mode: 'INCLUDE', roles: ['ROLE_USER', 'ROLE_UNSPECIFIED'] })).toEqual({
      mode: 'include',
      roles: ['user'],
    })
  })
  it('sends nothing for everyone', () => {
    expect(memberVisibilityToWire({ mode: 'everyone', roles: [] })).toBeUndefined()
  })
})

describe('topicFromWire', () => {
  // The exact JSON topics-service emits (protojson enum names).
  const wire = {
    uri: 'at://x/eu.topicsapp.topic/t',
    name: 't',
    level: 'LEVEL_HIDDEN',
    visibility: { mode: 'INCLUDE', roles: ['ROLE_RECRUITER'] },
    inviteSettings: { rights: 'INVITE_RIGHTS_SELECTED', selectedDids: ['did:plc:a'] },
  } as unknown as Topic

  it('reads the enum-named level', () => {
    expect(topicFromWire(wire).level).toBe('hidden')
    expect(levelFromWire('LEVEL_MEMBERS')).toBe('members')
    expect(levelFromWire('invited')).toBe('invited')
    expect(levelFromWire('LEVEL_BOGUS')).toBe('public')
    expect(levelFromWire(undefined)).toBe('public')
  })
  it('reads the enum-named invite rights', () => {
    expect(topicFromWire(wire).inviteSettings).toEqual({ rights: 'SELECTED', selectedDids: ['did:plc:a'] })
    const none = { ...wire, inviteSettings: { rights: 'INVITE_RIGHTS_NONE' } } as unknown as Topic
    expect(topicFromWire(none).inviteSettings).toEqual({ rights: 'NONE', selectedDids: [] })
  })
  it('maps the audience and ignores invite settings on open levels', () => {
    expect(topicFromWire(wire).visibility).toEqual({ mode: 'include', roles: ['recruiter'] })
    const open = { ...wire, level: 'LEVEL_PUBLIC' } as unknown as Topic
    expect(topicFromWire(open).inviteSettings).toBeUndefined()
  })
  it('normalizes the archive fields (#91 step 4: protojson int64 is a string)', () => {
    // EmitUnpopulated emits archived:false / archivedAt:"0" for live topics.
    const live = topicFromWire({ ...wire, archived: false, archivedAt: '0' } as unknown as Topic)
    expect(live.archived).toBe(false)
    expect(live.archivedAt).toBe('0')
    const archived = topicFromWire({ ...wire, archived: true, archivedAt: '1766430000000000' } as unknown as Topic)
    expect(archived.archived).toBe(true)
    expect(archived.archivedAt).toBe('1766430000000000')
    // Missing keys (older servers) read as live.
    const missing = topicFromWire(wire)
    expect(missing.archived).toBe(false)
    expect(missing.archivedAt).toBe('0')
  })
})
