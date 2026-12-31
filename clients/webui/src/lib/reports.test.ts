import { describe, expect, it } from 'vitest'
import { APIError } from '../api'
import {
  REPORT_RETRY_DELAY_MS,
  authorDidFromUri,
  canReport,
  fileReport,
  reportCategoryLabel,
  shortTarget,
  type CreateReportResponse,
  type FileReportRequest,
  type ReportEntry,
} from './reports'

const req: FileReportRequest = {
  topicUri: 'at://did:plc:creator/eu.topicsapp.topic/abc',
  targetUri: 'at://did:plc:author/eu.topicsapp.post/xyz',
  category: 'REPORT_CATEGORY_SPAM',
  note: 'please look',
}

const ok: CreateReportResponse = { id: 'r1', status: 'REPORT_STATUS_OPEN', createdAt: '1' }

function poster(seq: (CreateReportResponse | Promise<CreateReportResponse> | Error)[]) {
  const calls: Record<string, unknown>[] = []
  const post = (body: Record<string, unknown>) => {
    calls.push(body)
    const next = seq.shift()
    if (next instanceof Error) return Promise.reject(next)
    return Promise.resolve(next ?? ok)
  }
  return { post, calls }
}

const noSleep = () => Promise.resolve()

describe('fileReport', () => {
  it('posts the request with exactly one target', async () => {
    const { post, calls } = poster([ok])
    const res = await fileReport(req, { post, sleep: noSleep })
    expect(res.id).toBe('r1')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      topicUri: req.topicUri,
      targetUri: req.targetUri,
      category: 'REPORT_CATEGORY_SPAM',
      note: 'please look',
    })
  })

  it('sends targetDid when no targetUri is set', async () => {
    const { post, calls } = poster([ok])
    await fileReport({ ...req, targetUri: undefined, targetDid: 'did:plc:someone' }, { post, sleep: noSleep })
    expect(calls[0].targetDid).toBe('did:plc:someone')
    expect(calls[0].targetUri).toBeUndefined()
  })

  it('retries once after a 429 and returns the replay', async () => {
    const { post, calls } = poster([new APIError(429, 'slow down'), ok])
    const slept: number[] = []
    const res = await fileReport(req, { post, sleep: (ms) => { slept.push(ms); return Promise.resolve() } })
    expect(res.id).toBe('r1')
    expect(calls).toHaveLength(2)
    expect(slept).toEqual([REPORT_RETRY_DELAY_MS])
  })

  it('surfaces a second 429 without a third attempt', async () => {
    const { post, calls } = poster([new APIError(429, 'slow down'), new APIError(429, 'still slow')])
    await expect(fileReport(req, { post, sleep: noSleep })).rejects.toMatchObject({ status: 429 })
    expect(calls).toHaveLength(2)
  })

  it('does not retry non-429 errors', async () => {
    const { post, calls } = poster([new APIError(400, 'bad category')])
    await expect(fileReport(req, { post, sleep: noSleep })).rejects.toMatchObject({ status: 400 })
    expect(calls).toHaveLength(1)
  })

  it('shares one request between concurrent identical submits', async () => {
    let release: (r: CreateReportResponse) => void = () => {}
    const gate = new Promise<CreateReportResponse>((r) => { release = r })
    const { post, calls } = poster([gate])
    const a = fileReport(req, { post, sleep: noSleep })
    const b = fileReport(req, { post, sleep: noSleep })
    expect(calls).toHaveLength(1)
    release(ok)
    expect((await a).id).toBe('r1')
    expect((await b).id).toBe('r1')
  })

  it('files again after the first submit settles (server dedups the replay)', async () => {
    const { post, calls } = poster([ok, ok])
    await fileReport(req, { post, sleep: noSleep })
    await fileReport(req, { post, sleep: noSleep })
    expect(calls).toHaveLength(2)
  })

  it('does not dedupe different targets or categories', async () => {
    const { post, calls } = poster([ok, ok])
    await Promise.all([
      fileReport(req, { post, sleep: noSleep }),
      fileReport({ ...req, category: 'REPORT_CATEGORY_THREATS' }, { post, sleep: noSleep }),
    ])
    expect(calls).toHaveLength(2)
  })
})

describe('helpers', () => {
  it('authorDidFromUri extracts the repo owner', () => {
    expect(authorDidFromUri('at://did:plc:author/eu.topicsapp.post/xyz')).toBe('did:plc:author')
    expect(authorDidFromUri('not-a-uri')).toBe('')
  })

  it('shortTarget renders a post rkey or the person DID', () => {
    const base = { targetDid: '', topicUri: '', topicName: '' } as ReportEntry
    expect(shortTarget({ ...base, targetUri: 'at://did:plc:a/eu.topicsapp.post/xyz' })).toBe('post xyz')
    expect(shortTarget({ ...base, targetDid: 'did:plc:someone' })).toBe('did:plc:someone')
  })

  it('reportCategoryLabel falls back to the raw value', () => {
    expect(reportCategoryLabel('REPORT_CATEGORY_SPAM')).toBe('spam')
    expect(reportCategoryLabel('WHATEVER')).toBe('WHATEVER')
  })
})

describe('canReport (webui#122 R1 F3: the call-site gates, pinned in one place)', () => {
  const post = { authorDid: 'did:plc:author', deleted: false }
  it('allows reporting someone else\'s live post when signed in', () => {
    expect(canReport(post, 'did:plc:me')).toBe(true)
  })
  it('refuses the caller\'s own post', () => {
    expect(canReport(post, 'did:plc:author')).toBe(false)
  })
  it('refuses a tombstone', () => {
    expect(canReport({ ...post, deleted: true }, 'did:plc:me')).toBe(false)
  })
  it('refuses when signed out', () => {
    expect(canReport(post, null)).toBe(false)
  })
})
