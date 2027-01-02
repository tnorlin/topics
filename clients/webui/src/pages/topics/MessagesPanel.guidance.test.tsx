import { cleanup, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Topic, TopicMessage } from '../../types'

// vibe-topics #242 slice 3: the messages panel top-bar guidance heading.
// When any of onTopic/offTopic/rules is set on the open topic, the panel
// shows a one-two line heading plus an expandable rules affordance above
// the composer. When all are empty, nothing is rendered.

vi.mock('../../api', async (orig) => {
  const real = await orig<typeof import('../../api')>()
  return { ...real, currentDID: () => 'did:plc:me' }
})

const { MessagesPanel } = await import('./MessagesPanel')

const baseTopic = {
  uri: 'at://did:plc:me/eu.topicsapp.topic/t',
  name: 'club',
  creator: 'did:plc:me',
} as unknown as Topic

const post = {
  uri: 'at://did:plc:x/eu.topicsapp.post/1',
  cid: 'c',
  topicUri: baseTopic.uri,
  topicName: 'club',
  authorDid: 'did:plc:x',
  authorName: 'Xena',
  subject: '',
  content: 'a post',
  hashtags: [],
  createdAt: '1',
} as unknown as TopicMessage

function panel(topic: Topic) {
  render(
    <MessagesPanel
      openTopic={topic}
      onClose={() => {}}
      messagesHeading={{ current: null }}
      postSubject=""
      setPostSubject={() => {}}
      postUrl=""
      setPostUrl={() => {}}
      postContent=""
      setPostContent={() => {}}
      postMedia={[]}
      setPostMedia={() => {}}
      hashtags={[]}
      onPost={() => {}}
      messages={[post]}
      setMessages={() => {}}
      authorAvatars={{}}
      onOpenProfile={() => {}}
      deleteBusy={false}
      moderators={[]}
      onDeleteMessage={() => {}}
      onReload={() => {}}
      nextCursor={null}
      moreBusy={false}
      onShowMore={() => {}}
      setMessage={() => {}}
    />,
  )
}

beforeEach(() => cleanup())

describe('MessagesPanel guidance heading (#242)', () => {
  it('renders nothing when all guidance fields are empty', () => {
    panel({ ...baseTopic, onTopic: '', offTopic: '', rules: '' })
    expect(document.querySelector('.topic-guidance')).toBeNull()
  })

  it('renders nothing when guidance fields are absent (older server)', () => {
    panel(baseTopic)
    expect(document.querySelector('.topic-guidance')).toBeNull()
  })

  it('shows the on-topic line when only onTopic is set', () => {
    panel({ ...baseTopic, onTopic: 'golang and postgres' })
    expect(document.querySelector('.topic-guidance')).toBeTruthy()
    expect(screen.getByText('golang and postgres')).toBeTruthy()
    expect(screen.getByText('on-topic:')).toBeTruthy()
    expect(screen.queryByText('off-topic:')).toBeNull()
  })

  it('shows both on-topic and off-topic lines', () => {
    panel({ ...baseTopic, onTopic: 'golang', offTopic: 'memes' })
    expect(screen.getByText('golang')).toBeTruthy()
    expect(screen.getByText('memes')).toBeTruthy()
    expect(screen.getByText('on-topic:')).toBeTruthy()
    expect(screen.getByText('off-topic:')).toBeTruthy()
  })

  it('shows the rules in an expandable details element', () => {
    panel({ ...baseTopic, rules: 'be kind\nno spam' })
    const details = document.querySelector('details.guidance-rules')
    expect(details).toBeTruthy()
    expect(screen.getByText('rules')).toBeTruthy()
    expect(screen.getByText(/be kind/)).toBeTruthy()
  })

  it('shows all three fields together', () => {
    panel({ ...baseTopic, onTopic: 'golang', offTopic: 'memes', rules: 'be kind' })
    expect(screen.getByText('golang')).toBeTruthy()
    expect(screen.getByText('memes')).toBeTruthy()
    expect(document.querySelector('details.guidance-rules')).toBeTruthy()
  })
})
