import { describe, expect, it } from 'vitest'
import { admittedRoles, audienceError, createTopicAudience, describeAudience, toAudience } from './audience'
import type { Visibility } from '../types'

// recruiting's fixed audience on the server (vibe-topics #67)
const recruiting: Visibility = { mode: 'include', roles: ['professional', 'recruiter'] }

describe('admittedRoles', () => {
  it('admits every role without a parent rule', () => {
    expect(admittedRoles(undefined)).toEqual(['user', 'professional', 'recruiter'])
  })
  it('follows an include rule', () => {
    expect(admittedRoles(recruiting)).toEqual(['professional', 'recruiter'])
  })
  it('follows an exclude rule', () => {
    expect(admittedRoles({ mode: 'exclude', roles: ['recruiter'] })).toEqual(['user', 'professional'])
  })
})

describe('describeAudience', () => {
  it('labels both modes and skips empty rules', () => {
    expect(describeAudience(recruiting)).toBe('only for: professional, recruiter')
    expect(describeAudience({ mode: 'exclude', roles: ['user'] })).toBe('hidden from: user')
    expect(describeAudience({ mode: 'include', roles: [] })).toBeNull()
    expect(describeAudience(undefined)).toBeNull()
  })
})

describe('audienceError', () => {
  it('accepts everyone', () => {
    expect(audienceError('', [], recruiting)).toBeNull()
  })
  it('rejects a mode without roles instead of silently opening the topic', () => {
    expect(audienceError('include', [], undefined)).toMatch(/select at least one role/)
    expect(audienceError('exclude', [], undefined)).toMatch(/select at least one role/)
  })
  it('rejects an include the parent makes empty, naming what the form shows', () => {
    // R1 F3: 'user' was picked under another parent; recruiting hides it,
    // so the picker shows nothing checked, and the message says so.
    expect(audienceError('include', ['user'], recruiting)).toMatch(/select at least one role/)
    expect(audienceError('include', ['user', 'recruiter'], recruiting)).toBeNull()
  })
  it('judges an exclude by the roles that would be sent', () => {
    expect(audienceError('exclude', ['user', 'professional', 'recruiter'], recruiting)).toMatch(/every role/)
    expect(audienceError('exclude', ['user', 'recruiter'], recruiting)).toBeNull()
  })
  it('rejects an exclude that hides the topic from every admitted role', () => {
    expect(audienceError('exclude', ['professional', 'recruiter'], recruiting)).toMatch(/every role/)
    expect(audienceError('exclude', ['recruiter'], recruiting)).toBeNull()
  })
})

describe('toAudience', () => {
  it('sends nothing for everyone', () => {
    expect(toAudience('', ['user'], undefined)).toBeUndefined()
  })
  it('drops roles the parent already shuts out', () => {
    expect(toAudience('include', ['user', 'recruiter'], recruiting)).toEqual({ mode: 'include', roles: ['recruiter'] })
  })
  it('sends an exclude of only shut-out roles as same as parent, without refusing it', () => {
    // Owner decision (#48 R1): recruiting already hides the topic from user.
    expect(toAudience('exclude', ['user'], recruiting)).toBeUndefined()
    expect(createTopicAudience('exclude', ['user'], recruiting)).toEqual({ visibility: undefined })
  })
})

// R1 F2: what handleCreateTopic sends; the old form dropped a mode with
// no roles and created a topic open to everyone.
describe('createTopicAudience', () => {
  it('refuses a mode without roles instead of sending no rule', () => {
    expect(createTopicAudience('include', [], undefined)).toEqual({ error: expect.stringMatching(/select at least one role/) })
  })
  it('sends the kept roles as proto enum names', () => {
    expect(createTopicAudience('include', ['user', 'recruiter'], recruiting)).toEqual({
      visibility: { mode: 'INCLUDE', roles: ['ROLE_RECRUITER'] },
    })
  })
  it('sends no rule for everyone', () => {
    expect(createTopicAudience('', ['user'], recruiting)).toEqual({ visibility: undefined })
  })
})
