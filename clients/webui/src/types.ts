export interface Visibility {
  mode: 'include' | 'exclude'
  roles: string[]
}

export interface TopicRank {
  topicUri: string
  rank: number
}

export type TopicLevel = 'public' | 'members' | 'invited' | 'hidden'

export interface TopicInviteSettings {
  rights: 'ALL' | 'NONE' | 'SELECTED'
  selectedDids: string[]
}

export interface Topic {
  uri: string
  cid: string
  name: string
  description: string
  creator: string
  createdAt: string
  subscriberCount: number
  visibility?: Visibility
  isSystem?: boolean
  uuid?: string
  level?: TopicLevel
  inviteSettings?: TopicInviteSettings
  parentUri?: string
}

export interface MemberVisibility {
  mode: 'everyone' | 'include' | 'exclude'
  roles: string[]
}

export interface TopicInviteInfo {
  canGenerate: boolean
  settings?: TopicInviteSettings
  code: string
  codeExpiresAt: string
  // Client-side only: the request for it is in flight.
  loading?: boolean
}

export interface Subscription {
  uri: string
  topicUri: string
  topicName: string
  subscriber: string
  createdAt: string
}

export interface Profile {
  did: string
  handle: string
  displayName: string
  city?: string
  country?: string
  avatar?: string
  // Free-text bio (vibe-topics #43), plain text, max 500 chars; absent when empty.
  bio?: string
  roles: string[]
  updatedAt?: string
  // News reputation (vibe-topics #168): one point per upvote received on
  // news posts/comments. Display only, separate from base reputation.
  newsReputation?: number
}

// List responses carry author avatars once per distinct author, keyed by DID.
export interface AuthorAvatars {
  messages: TopicMessage[]
  authorAvatars?: Record<string, string>
  cursor?: string
}

export interface TopicMessage {
  uri: string
  cid: string
  topicUri: string
  topicName: string
  authorDid: string
  authorName: string
  replyTo?: string
  replyCount?: number
  subject: string
  content: string
  hashtags: string[]
  mentions?: string[]
  reactions?: Record<string, number>
  myReaction?: string
  createdAt: string
  // True for a tombstoned post (vibe-topics #91): subject/content are
  // stripped server-side; render a "[deleted]" placeholder.
  deleted?: boolean
  // True when the viewer blocked the author (vibe-topics #161). Only ever
  // set in a topic the viewer moderates, where such posts are listed so
  // the block doesn't stop moderation; render them collapsed.
  authorBlocked?: boolean
  // True in the landing stream for a recent post by someone the viewer
  // sent a connection request to or is connected with (vibe-topics #162);
  // such posts come first within their topic rank.
  boosted?: boolean
  // Upvote count (vibe-topics #168); 0 outside news.
  points?: number
  // True when the viewer has upvoted this post (vibe-topics #168).
  myVote?: boolean
  // True when the post is in the `news` system topic or a subtopic
  // (vibe-topics #168): server-computed, the only source clients should
  // use for the vote/reaction switch.
  inNews?: boolean
  // Optional link the post points at (vibe-topics #216): absolute
  // http(s) URL, server-validated. When set, the subject renders as a
  // link to it and the URL shows as a subheader. Stripped on tombstones.
  url?: string
}

// Notifications (GET /api/v1/notifications): derived per-user events.
// createdAt is a protojson int64 string of unix microseconds — parse
// with parseAPITime, never new Date().
export interface NotificationEvent {
  uri: string
  kind: 'reply' | 'reaction' | 'mention' | 'contact' | 'connection_request' | string
  actorDid: string
  actorName: string
  subjectUri: string
  eventUri: string
  createdAt: string
  seen: boolean
  // Where the notification links (vibe-topics #58): the post to open,
  // its topic, and its parent when it's a reply. Empty or absent when
  // the post is gone (or for contact events); then there is no link.
  postUri?: string
  topicUri?: string
  parentUri?: string
}

// PostLink addresses one post for the post page: the post itself, and
// its parent when it's a reply (the page then opens the parent's thread
// with the reply highlighted).
export interface PostLink {
  postUri: string
  parentUri?: string
}

// GET /api/v1/messages/item (topics-api v0.8.0): one post plus its
// author's avatar.
export interface MessageItemResponse {
  message: TopicMessage
  authorAvatars?: Record<string, string>
}

export interface NotificationListResponse {
  notifications: NotificationEvent[]
  cursor: string
  // Clamped at 100 server-side; the blue-dot signal. protojson renders
  // int64 as a JSON *string* — coerce with Number() at the boundary.
  unreadCount: number | string
}

// Registration approval (vibe-topics #145): GET /api/admin/registrations
// returns the review backlog for approvers; POST
// /api/admin/review-registration decides one.
export interface RegistrationInfo {
  did: string
  handle: string
  email?: string
  message?: string
  status: string // pending | active | rejected
  createdAt: string
  reviewedBy?: string
  reviewedAt?: string
  noticeAcknowledgedAt?: string
}

export interface ListRegistrationsResponse {
  registrations: RegistrationInfo[]
}

export interface ReviewRegistrationResponse {
  registration: RegistrationInfo
}
