import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// #77 (api#166, service#150): the topic_invite row — a member invited
// the recipient to an invited/hidden topic by targeting them directly.
// The invitation is server-side, bound to the invitee's DID; no invite
// code is ever rendered. The row names the topic (resolved from
// subjectUri) and offers a "join" button that calls AcceptTopicInvite.
// The API is mocked per path; the component runs as is.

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
const { APIError } = await import('./api')

const TOPIC = 'at://did:plc:owner/eu.topicsapp.topic/t-invite'
const INVITE = {
  uri: 'topic_invite:invite:at://did:plc:owner/eu.topicsapp.topic/t-invite:did:plc:invitee',
  kind: 'topic_invite',
  actorDid: 'did:plc:inviter',
  actorName: 'inviter.test',
  subjectUri: TOPIC,
  // The event_uri is the server-side invitation record URI — it must
  // never be rendered (it is a capability reference, not display data).
  eventUri: `invite:${TOPIC}:did:plc:invitee`,
  createdAt: '1798741321810973',
  seen: false,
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

function renderMenu(extraProps: Record<string, unknown> = {}) {
  return render(
    <NotificationsMenu
      onOpenProfile={() => {}}
      onOpenProfilePage={() => {}}
      onOpenPost={() => {}}
      {...extraProps}
    />,
  )
}

describe('topic_invite rows (#77)', () => {
  it('renders the inviter, topic name, and a join button — never a code or eventUri', async () => {
    answers['/api/v1/notifications?'] = { notifications: [INVITE], unreadCount: '1' }
    answers['/api/v1/topics/item?'] = { topic: { name: 'Secret Topic' } }
    const onOpenTopic = vi.fn()
    renderMenu({ onOpenTopic })
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))

    // The row names the topic (as a link button, since onOpenTopic is set)
    // and shows the join button.
    await screen.findByRole('button', { name: /invited you to Secret Topic/ })
    expect(screen.getByRole('button', { name: /join Secret Topic/ })).toBeTruthy()
    // The inviter is shown (public per contract: actor = inviter).
    expect(screen.getByRole('button', { name: 'inviter.test' })).toBeTruthy()

    // The central #77 property: no invite code, no eventUri rendered.
    expect(screen.queryByText(/invite:at:/)).toBeNull()
    expect(screen.queryByText(/code/i)).toBeNull()
  })

  it('join success → "joined" + onJoined callback with the accept response', async () => {
    answers['/api/v1/notifications?'] = { notifications: [INVITE], unreadCount: '1' }
    answers['/api/v1/topics/item?'] = { topic: { name: 'Secret Topic' } }
    answers['/api/v1/invites/accept'] = {
      subscriptionUri: 'at://did:plc:invitee/eu.topicsapp.subscription/sub-1',
      subscriptionCid: 'cid-1',
      topic: { uri: TOPIC, name: 'Secret Topic' },
    }
    const onJoined = vi.fn()
    renderMenu({ onJoined })
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))

    const joinBtn = await screen.findByRole('button', { name: /join Secret Topic/ })
    fireEvent.click(joinBtn)

    await waitFor(() => expect(onJoined).toHaveBeenCalledTimes(1))
    expect(onJoined).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionUri: 'at://did:plc:invitee/eu.topicsapp.subscription/sub-1' }),
    )
    // The accept call carried only the topicUri — no code.
    const acceptCall = calls.find((c) => c.path === '/api/v1/invites/accept')
    expect(acceptCall?.method).toBe('POST')
    expect(acceptCall?.body).toEqual({ topicUri: TOPIC })
    // The row now shows "joined".
    await screen.findByText('joined')
  })

  it('shows "joining…" while the accept request is in flight (R1 F4)', async () => {
    answers['/api/v1/notifications?'] = { notifications: [INVITE], unreadCount: '1' }
    answers['/api/v1/topics/item?'] = { topic: { name: 'Secret Topic' } }
    // A never-resolving answer keeps the request in flight.
    let resolveAccept: (v: unknown) => void = () => {}
    answers['/api/v1/invites/accept'] = new Promise((r) => { resolveAccept = r })
    renderMenu()
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))

    const joinBtn = await screen.findByRole('button', { name: /join Secret Topic/ })
    fireEvent.click(joinBtn)

    // While in flight: "joining…", not premature "joined".
    await screen.findByText('joining…')
    expect(screen.queryByText('joined')).toBeNull()
    resolveAccept({ subscriptionUri: 'at://sub/1', subscriptionCid: 'c', topic: {} })
    await screen.findByText('joined')
  })

  it('join 404 → "already handled" (uniform anti-enumeration answer)', async () => {
    answers['/api/v1/notifications?'] = { notifications: [INVITE], unreadCount: '1' }
    answers['/api/v1/topics/item?'] = { topic: { name: 'Secret Topic' } }
    answers['/api/v1/invites/accept'] = new APIError(404, 'no pending invitation for this topic')
    renderMenu()
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))

    const joinBtn = await screen.findByRole('button', { name: /join Secret Topic/ })
    fireEvent.click(joinBtn)
    await screen.findByText('already handled')
  })

  it('join 500 → onError + button restored', async () => {
    answers['/api/v1/notifications?'] = { notifications: [INVITE], unreadCount: '1' }
    answers['/api/v1/topics/item?'] = { topic: { name: 'Secret Topic' } }
    answers['/api/v1/invites/accept'] = new APIError(500, 'internal error')
    const onError = vi.fn()
    renderMenu({ onError })
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))

    const joinBtn = await screen.findByRole('button', { name: /join Secret Topic/ })
    fireEvent.click(joinBtn)

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    // The button comes back so the user can retry.
    await screen.findByRole('button', { name: /join Secret Topic/ })
  })

  it('renders plain text without onOpenTopic (no link button)', async () => {
    answers['/api/v1/notifications?'] = { notifications: [INVITE], unreadCount: '1' }
    answers['/api/v1/topics/item?'] = { topic: { name: 'Secret Topic' } }
    renderMenu()
    fireEvent.click(screen.getByRole('button', { name: /notifications/ }))

    await screen.findByText(/invited you to Secret Topic/)
    // No onOpenTopic → plain span, not a link button. The join button
    // is still offered (joining does not need topic navigation).
    expect(screen.queryByRole('button', { name: /invited you to/ })).toBeNull()
    expect(screen.getByRole('button', { name: /join/ })).toBeTruthy()
  })
})
