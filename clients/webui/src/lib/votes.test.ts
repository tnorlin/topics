import { describe, expect, it } from 'vitest'
import { pollVote, voteSettled } from './votes'
import type { TopicMessage } from '../types'

function msg(uri: string, myVote?: boolean): TopicMessage {
  return { uri, myVote } as TopicMessage
}

describe('voteSettled', () => {
  it('is settled when myVote matches', () => {
    expect(voteSettled(msg('u', true), true)).toBe(true)
    expect(voteSettled(msg('u', false), false)).toBe(true)
  })
  it('is not settled when myVote differs', () => {
    expect(voteSettled(msg('u', false), true)).toBe(false)
    expect(voteSettled(msg('u', true), false)).toBe(false)
  })
  it('is not settled for a missing message', () => {
    expect(voteSettled(undefined, true)).toBe(false)
  })
})

describe('pollVote', () => {
  it('returns the first page when already settled', async () => {
    const page = { messages: [msg('a', true)] }
    const out = await pollVote(async () => page, 'a', true)
    expect(out.messages?.[0].myVote).toBe(true)
  })

  it('polls until the vote settles', async () => {
    let calls = 0
    const pages = [
      { messages: [msg('a', false)] },
      { messages: [msg('a', false)] },
      { messages: [msg('a', true)] },
    ]
    const out = await pollVote(async () => pages[Math.min(calls++, pages.length - 1)], 'a', true, { delayMs: 1 })
    expect(out.messages?.[0].myVote).toBe(true)
  })

  it('returns the last page when attempts run out', async () => {
    const page = { messages: [msg('a', false)] }
    const out = await pollVote(async () => page, 'a', true, { attempts: 3, delayMs: 1 })
    expect(out.messages?.[0].myVote).toBe(false)
  })
})
