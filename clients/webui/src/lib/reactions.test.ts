import { describe, expect, it, vi } from 'vitest'
import { pollReaction, reactionSettled } from './reactions'
import type { TopicMessage } from '../types'

function msg(uri: string, myReaction?: string): TopicMessage {
  return { uri, myReaction } as TopicMessage
}

describe('reactionSettled', () => {
  it('matches on the toggled emoji, including removal (empty)', () => {
    expect(reactionSettled(msg('u', '😀'), '😀')).toBe(true)
    expect(reactionSettled(msg('u', ''), '')).toBe(true)
    expect(reactionSettled(msg('u'), '')).toBe(true)
    expect(reactionSettled(msg('u', '😀'), '😂')).toBe(false)
    expect(reactionSettled(msg('u', '😂'), '')).toBe(false)
    expect(reactionSettled(undefined, '😀')).toBe(false)
  })
})

describe('pollReaction', () => {
  it('returns the first page immediately when the reaction already settled', async () => {
    const fetchPage = vi.fn().mockResolvedValue({ messages: [msg('u', '😀')] })
    const page = await pollReaction(fetchPage, 'u', '😀', { attempts: 8, delayMs: 1 })
    expect(fetchPage).toHaveBeenCalledTimes(1)
    expect(page.messages?.[0].myReaction).toBe('😀')
  })

  it('reuses firstPage without refetching when already settled', async () => {
    const fetchPage = vi.fn()
    const page = await pollReaction(fetchPage, 'u', '😂', {
      attempts: 8,
      delayMs: 1,
      firstPage: { messages: [msg('u', '😂')] },
    })
    expect(fetchPage).not.toHaveBeenCalled()
    expect(page.messages?.[0].myReaction).toBe('😂')
  })

  it('polls until the index reflects the toggle, then returns the fresh page', async () => {
    const pages = [
      { messages: [msg('u', undefined)] }, // stale: not indexed yet
      { messages: [msg('u', undefined)] }, // still stale
      { messages: [msg('u', '😂')] }, // settled
    ]
    const fetchPage = vi
      .fn()
      .mockImplementation(() => Promise.resolve(pages.shift() ?? pages[pages.length - 1]))
    const page = await pollReaction(fetchPage, 'u', '😂', { attempts: 8, delayMs: 1 })
    expect(fetchPage).toHaveBeenCalledTimes(3)
    expect(page.messages?.[0].myReaction).toBe('😂')
  })

  it('is bounded: returns the last page when the index never catches up', async () => {
    const fetchPage = vi.fn().mockResolvedValue({ messages: [msg('u', undefined)] })
    const page = await pollReaction(fetchPage, 'u', '😂', { attempts: 4, delayMs: 1 })
    expect(fetchPage).toHaveBeenCalledTimes(4)
    expect(page.messages?.[0].myReaction).toBeUndefined()
  })

  it('treats a removed reaction as settled only once myReaction is empty', async () => {
    const pages = [{ messages: [msg('u', '😀')] }, { messages: [msg('u', '')] }]
    const fetchPage = vi.fn().mockImplementation(() => Promise.resolve(pages.shift() ?? { messages: [] }))
    const page = await pollReaction(fetchPage, 'u', '', { attempts: 8, delayMs: 1 })
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(page.messages?.[0].myReaction).toBe('')
  })
})
