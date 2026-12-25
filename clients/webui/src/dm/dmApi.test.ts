import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BACKUP_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  DM_XRPC_PREFIX,
  LONG_POLL_TIMEOUT_MS,
  setSession,
  timeoutFor,
} from '../api'
import { dmApi } from './dmApi'

// webui#119 R1 mi1: the DM door prefix is the one runtime string the #135
// rename changed, and the existing tests mock the whole dmApi module, so
// nothing would catch a wrong prefix — every DM call would 404 at the
// cutover with CI green. Pin what call() actually requests, and that the
// long-poll/backup budgets really apply to the paths it builds.

beforeEach(() => {
  sessionStorage.clear()
  setSession({ did: 'did:plc:me', handle: 'me.topics.test', token: 'tok-1' })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('dmApi door prefix (webui#119 R1 mi1)', () => {
  it('call() requests the eu.topicsapp.dm.* door', async () => {
    const seen: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        seen.push(String(input))
        return new Response(
          JSON.stringify({ envelopes: [], cursor: 0, dropped: 0, deviceListVersion: 1 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    await dmApi.listInbox({ deviceId: 1, deviceSecret: 'secret' }, 0, 50, 20)

    expect(seen).toEqual(['/xrpc/eu.topicsapp.dm.listInbox'])
    expect(seen[0]).toBe(DM_XRPC_PREFIX + 'listInbox')
  })

  it('the long-poll and backup budgets apply to the doors call() builds', () => {
    expect(timeoutFor(DM_XRPC_PREFIX + 'listInbox')).toBe(LONG_POLL_TIMEOUT_MS)
    expect(timeoutFor(DM_XRPC_PREFIX + 'putBackup')).toBe(BACKUP_TIMEOUT_MS)
    expect(timeoutFor(DM_XRPC_PREFIX + 'putBackupDelta')).toBe(BACKUP_TIMEOUT_MS)
    expect(timeoutFor(DM_XRPC_PREFIX + 'getBackup')).toBe(BACKUP_TIMEOUT_MS)
    expect(timeoutFor(DM_XRPC_PREFIX + 'deleteBackup')).toBe(BACKUP_TIMEOUT_MS)
    // A DM door without a longer budget keeps the default.
    expect(timeoutFor(DM_XRPC_PREFIX + 'putDevice')).toBe(DEFAULT_TIMEOUT_MS)
  })
})
