import { APIError, api } from '../api'

// Connections (vibe-topics #154; topics-api docs/api.md "Connections and
// contacts"). The UI words map to the contract: a *request* is one
// declaration (a connection), *connected* is a contact (both declared
// with a role in common), *ignore* is a decline. Every role is its own
// circle of trust; the v1 UI only uses the user circle, so it always
// sends ROLE_USER and reads the other circles only to keep them intact.

export const USER_ROLE = 'ROLE_USER'

// CONNECTIONS_CHANGED is the window event fired after any connection
// write, so the sidebar and badge re-read without waiting for a poll.
export const CONNECTIONS_CHANGED = 'vibe-connections-changed'

export function announceConnectionsChanged(): void {
  window.dispatchEvent(new Event(CONNECTIONS_CHANGED))
}

// GET /api/v1/connections/state: the pair state per role. Roles are wire
// enum names (ROLE_USER, …); absent lists come back empty.
export interface ConnectionState {
  did: string
  outgoingRoles: string[]
  incomingRoles: string[]
  connectedRoles: string[]
  declinedRoles: string[]
}

// The profile button's state in the user circle, in priority order:
// connected beats a pending request either way.
export type ButtonState = 'connect' | 'requested' | 'incoming' | 'connected'

export function buttonState(st: ConnectionState): ButtonState {
  if (st.connectedRoles.includes(USER_ROLE)) return 'connected'
  if (st.incomingRoles.includes(USER_ROLE)) return 'incoming'
  if (st.outgoingRoles.includes(USER_ROLE)) return 'requested'
  return 'connect'
}

function stateFromWire(did: string, w: Partial<ConnectionState>): ConnectionState {
  return {
    did,
    outgoingRoles: w.outgoingRoles ?? [],
    incomingRoles: w.incomingRoles ?? [],
    connectedRoles: w.connectedRoles ?? [],
    declinedRoles: w.declinedRoles ?? [],
  }
}

export async function getConnectionState(did: string): Promise<ConnectionState> {
  const w = await api<Partial<ConnectionState>>(`/api/v1/connections/state?did=${encodeURIComponent(did)}`)
  return stateFromWire(did, w)
}

// connect sends a request, or accepts one: both are the caller declaring
// the user circle. A declaration replaces the previous one, so the
// caller's other circles are sent along unchanged.
export async function connect(st: ConnectionState): Promise<void> {
  const roles = Array.from(new Set([...st.outgoingRoles, USER_ROLE]))
  await api('/api/v1/connections', {
    method: 'POST',
    body: JSON.stringify({ subjectDid: st.did, roles }),
  })
  announceConnectionsChanged()
}

// disconnect cancels a request or removes a connection in the user
// circle. Other circles stay: with any left the declaration is re-scoped,
// otherwise it is deleted. The other side's own request stays pending
// (owner decision K31 b).
export async function disconnect(st: ConnectionState): Promise<void> {
  const rest = st.outgoingRoles.filter((r) => r !== USER_ROLE)
  if (rest.length > 0) {
    await api('/api/v1/connections', {
      method: 'POST',
      body: JSON.stringify({ subjectDid: st.did, roles: rest }),
    })
  } else {
    await api('/api/v1/connections', {
      method: 'DELETE',
      body: JSON.stringify({ subjectDid: st.did }),
    })
  }
  announceConnectionsChanged()
}

// ignore declines the request in the user circle; the requester isn't
// told and their request stays as it was.
export async function ignore(requesterDid: string): Promise<void> {
  await api('/api/v1/connections/decline', {
    method: 'POST',
    body: JSON.stringify({ requesterDid, roles: [USER_ROLE] }),
  })
  announceConnectionsChanged()
}

// A person in a listing: the connections sidebar, the requests list and
// the mutual connections row.
export interface Person {
  did: string
  name: string
  avatar?: string
}

export interface PersonPage {
  people: Person[]
  cursor: string
}

function withAvatars(rows: { did: string; name?: string }[] | undefined, avatars: Record<string, string> | undefined): Person[] {
  return (rows ?? []).map((r) => ({ did: r.did, name: r.name ?? '', avatar: avatars?.[r.did] }))
}

function pageQuery(limit: number, cursor?: string): string {
  const q = new URLSearchParams({ limit: String(limit) })
  if (cursor) q.set('cursor', cursor)
  return q.toString()
}

// MAX_FILL_PAGES bounds how many server pages one listing call reads
// while its user-circle filter leaves the page empty (#60 R1 W19).
export const MAX_FILL_PAGES = 4

// fill reads server pages until one has a user-circle row, the listing
// ends, or MAX_FILL_PAGES were read. The server pages over every circle
// and v1 shows only the user circle, so a page can filter to nothing
// while later pages still hold rows; returning it as is would read as
// "none" next to a "show more".
async function fill(fetchPage: (cursor?: string) => Promise<PersonPage>, cursor?: string): Promise<PersonPage> {
  let page = await fetchPage(cursor)
  for (let n = 1; page.people.length === 0 && page.cursor && n < MAX_FILL_PAGES; n++) {
    page = await fetchPage(page.cursor)
  }
  return page
}

// listConnected pages the caller's connections (contacts), newest first.
// Only the user circle is shown in v1, so contacts in other circles only
// are left out.
export function listConnected(limit: number, cursor?: string): Promise<PersonPage> {
  return fill((c) => connectedPage(limit, c), cursor)
}

// listContacts pages every contact, in any circle: the DM rule (topics-api
// e2ee-dm-design §4) is a contact with any shared role, so a sealed
// sender can be any of them (#78 R1 U3).
export async function listContacts(limit: number, cursor?: string): Promise<PersonPage> {
  const res = await api<{
    contacts?: { did: string; name?: string }[]
    cursor?: string
    avatars?: Record<string, string>
  }>(`/api/v1/contacts?${pageQuery(limit, cursor)}`)
  return { people: withAvatars(res.contacts, res.avatars), cursor: res.cursor ?? '' }
}

async function connectedPage(limit: number, cursor?: string): Promise<PersonPage> {
  const res = await api<{
    contacts?: { did: string; name?: string; roles?: string[] }[]
    cursor?: string
    avatars?: Record<string, string>
  }>(`/api/v1/contacts?${pageQuery(limit, cursor)}`)
  const rows = (res.contacts ?? []).filter((c) => (c.roles ?? []).includes(USER_ROLE))
  return { people: withAvatars(rows, res.avatars), cursor: res.cursor ?? '' }
}

// listRequests pages the requests waiting for the caller in the user
// circle, newest first.
export function listRequests(limit: number, cursor?: string): Promise<PersonPage> {
  return fill((c) => requestsPage(limit, c), cursor)
}

async function requestsPage(limit: number, cursor?: string): Promise<PersonPage> {
  const res = await api<{
    requests?: { did: string; name?: string; roles?: string[] }[]
    cursor?: string
    avatars?: Record<string, string>
  }>(`/api/v1/connections/incoming?${pageQuery(limit, cursor)}`)
  const rows = (res.requests ?? []).filter((r) => (r.roles ?? []).includes(USER_ROLE))
  return { people: withAvatars(rows, res.avatars), cursor: res.cursor ?? '' }
}

export interface Mutual {
  count: number
  people: Person[]
}

// listMutual returns the connections the caller shares with did: the
// total and the first few.
export async function listMutual(did: string, limit: number): Promise<Mutual> {
  const res = await api<{
    count?: number | string
    connections?: { did: string; name?: string }[]
    avatars?: Record<string, string>
  }>(`/api/v1/connections/mutual?did=${encodeURIComponent(did)}&limit=${limit}`)
  return { count: Number(res.count ?? 0), people: withAvatars(res.connections, res.avatars) }
}

// findUserByHandle resolves a handle to a person for the sidebar's
// find-a-user box (vibe-topics #213) — the only way to reach a user you
// don't already know, since connecting (and then DMs) starts from a
// profile. The handle endpoint answers 404 for unknown, deleted and
// blocked handles alike (#161), so null covers every "can't show this
// user" case and the box never learns which it was — but any other
// error (expired session, 5xx, network) is rethrown, never read as
// "no user" (webui#95 R1 m1).
//
// A dot-less input (@alice) is the way people are named in posts, not a
// full handle: qualify it first through the server's own handle-preview
// rule (the PDS's name rule + HANDLE_DOMAIN, #59 — the same endpoint
// registration uses), then still try the raw input, so a dotted
// handle from anywhere keeps working (webui#95 R1 M1).
export async function findUserByHandle(input: string): Promise<Person | null> {
  const tries: string[] = []
  if (!input.includes('.')) {
    try {
      const res = await api<{ handle?: string }>(`/api/auth/handle-preview?name=${encodeURIComponent(input)}`)
      if (res.handle) tries.push(res.handle)
    } catch {
      // No preview endpoint or it failed: fall through to the raw input.
    }
  }
  tries.push(input)
  for (const handle of tries) {
    const person = await lookupByHandle(handle)
    if (person) return person
  }
  return null
}

async function lookupByHandle(handle: string): Promise<Person | null> {
  try {
    const res = await api<{ profile?: { did: string; handle?: string; displayName?: string; avatar?: string } }>(
      `/api/v1/profiles/handle/${encodeURIComponent(handle)}`,
    )
    const p = res.profile
    if (!p?.did) return null
    return { did: p.did, name: p.displayName || p.handle || '', avatar: p.avatar }
  } catch (e) {
    if (e instanceof APIError && e.status === 404) return null
    throw e
  }
}
