import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

// #42 slice 4 (api#165, service#149): the moderation_notice row — a
// report-driven moderation action (ResolveReport's WARN/DELETE_POST/
// RESTRICT/BLOCK) against the recipient, delivered late by the service
// and category-only: reason carries the report category, never the
// reporter's identity or note. The row links to the topic stream like
// the handover rows. The API is mocked per path; the component runs as is.

type Call = { path: string; method: string; body?: unknown }
const calls: Call[] = []
let answers: Record<string, unknown>

vi.mock('./api', async (orig) => {
  const real = await orig<typeof import('./api')>()
  const mocked = vi.fn(async (path: string, opts: RequestInit = {}) => {
    const method = opts.method ?? 'GET'
    calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
    for (const [prefix, answer] of Object.entries(answers).sort((x, y) => y[0].length - x[0].length)) {
      if (path.startsWith(prefix)) {
        if (answer instanceof Error) throw answer
        return answer
      }
    }
    return {}
  })
  return { ...real, api: mocked, getToken: () => 'tok' }
})

const { NotificationsMenu } = await import('./components/NotificationsMenu')

const TOPIC = 'at://did:plc:owner/eu.topicsapp.topic/t1'
const NOTICE = {
  uri: 'n1',
  kind: 'moderation_notice',
  actorDid: 'did:plc:mod',
  actorName: 'mod.test',
  subjectUri: TOPIC,
  eventUri: 'at://did:plc:owner/eu.topicsapp.moderation/modact-warn-1',
  createdAt: '1798741321810973',
  seen: false,
  reason: 'harassment',
}

beforeEach(() => {
  calls.length = 0
  answers = {}
  sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('moderation_notice rows (#42 slice 4)', () => {
  it('renders category-only text and links to the topic stream', async () => {
    answers['/api/v1/notifications?'] = { notifications: [NOTICE], unreadCount: '1' }
    answers['/api/v1/topics/item?'] = { topic: { name: 'Test Topic' } }
    const onOpenTopic = vi.fn()
    render(
      <NotificationsMenu
        onOpenProfile={() => {}}
        onOpenProfilePage={() => {}}
        onOpenPost={() => {}}
        onOpenTopic={onOpenTopic}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))
    const link = await screen.findByRole('button', { name: /took a moderation action in Test Topic — category: harassment/ })
    fireEvent.click(link)
    expect(onOpenTopic).toHaveBeenCalledWith(TOPIC, 'Test Topic')
    // The resolver is shown (public through the action itself); the
    // reporter is never named anywhere in the row.
    expect(screen.getByRole('button', { name: 'mod.test' })).toBeTruthy()
    expect(screen.queryByText(/reporter/i)).toBeNull()
  })

  it('renders plain text without onOpenTopic, and falls back when the category is absent', async () => {
    answers['/api/v1/notifications?'] = {
      notifications: [{ ...NOTICE, reason: undefined }],
      unreadCount: '1',
    }
    answers['/api/v1/topics/item?'] = { topic: { name: 'Test Topic' } }
    render(
      <NotificationsMenu onOpenProfile={() => {}} onOpenProfilePage={() => {}} onOpenPost={() => {}} />,
    )
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))
    // No onOpenTopic: a plain span, not a link button.
    await screen.findByText(/took a moderation action in Test Topic — category: unknown/)
    expect(screen.queryByRole('button', { name: /took a moderation action/ })).toBeNull()
  })
})
