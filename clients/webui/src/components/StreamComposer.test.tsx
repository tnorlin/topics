import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// The composer's topic field: the preselected topic is selected as a
// whole when the field is clicked, so typing replaces it.

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    currentDID: () => 'did:plc:me',
    currentHandle: () => 'me',
    getToken: () => 'tok',
    api: vi.fn(async (path: string) => {
      if (path.startsWith('/api/v1/topics')) {
        return { topics: [{ uri: 'at://sys/app.vibe.topic/family', name: 'family' }, { uri: 'at://sys/app.vibe.topic/news', name: 'news' }] }
      }
      if (path.startsWith('/api/v1/subscriptions')) return { subscriptions: [{ topicUri: 'at://sys/app.vibe.topic/news' }] }
      if (path.startsWith('/api/v1/ranks/topics')) return { ranks: [{ topicUri: 'at://sys/app.vibe.topic/family', rank: 200 }] }
      return {}
    }),
  }
})

const { StreamComposer } = await import('./StreamComposer')

afterEach(cleanup)

describe('StreamComposer topic field', () => {
  it('selects the whole preselected topic on the focusing click, then lets clicks place the caret', async () => {
    render(<StreamComposer onPosted={async () => {}} setMessage={() => {}} onOptimistic={() => {}} onSettled={() => {}} />)
    const teaser = (await screen.findByPlaceholderText('write a post…')) as HTMLInputElement
    fireEvent.focus(teaser)
    const field = (await screen.findByPlaceholderText('topic (type to search…)')) as HTMLInputElement
    // Subscribed topics come first, so "news" is preselected.
    await waitFor(() => expect(field.value).toBe('news'))

    fireEvent.mouseDown(field)
    field.focus()
    field.setSelectionRange(2, 2) // what the browser's mouseup does
    fireEvent.click(field)
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 'news'.length])

    // A focusing drag over part of the name keeps that selection (W29).
    field.blur()
    fireEvent.mouseDown(field)
    field.focus()
    field.setSelectionRange(0, 2)
    fireEvent.click(field)
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 2])

    // A second click inside the focused field keeps the caret where it lands.
    fireEvent.mouseDown(field)
    field.setSelectionRange(3, 3)
    fireEvent.click(field)
    expect([field.selectionStart, field.selectionEnd]).toEqual([3, 3])
  })
})
