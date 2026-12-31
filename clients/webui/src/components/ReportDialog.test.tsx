import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// ReportDialog (vibe-topics #42 slice 3): target choice (post vs author),
// required category, optional note, busy-disabled submit, success and
// error states. The 429 retry and debounce live in lib/reports and are
// tested there; here the api mock answers directly.
const calls: { path: string; method: string; body?: Record<string, unknown> }[] = []
let postError: (() => never) | null = null
let hangNextPost = false
let postResolver: ((v: unknown) => void) | null = null

vi.mock('../api', async (orig) => {
  const real = await orig<typeof import('../api')>()
  return {
    ...real,
    api: vi.fn(async (path: string, opts: RequestInit = {}) => {
      const method = opts.method ?? 'GET'
      calls.push({ path, method, body: opts.body ? JSON.parse(String(opts.body)) : undefined })
      if (path === '/api/v1/reports' && method === 'POST') {
        if (postError) postError()
        if (hangNextPost) {
          hangNextPost = false
          return new Promise((res) => {
            postResolver = res
          })
        }
        return { id: 'r1', status: 'REPORT_STATUS_OPEN', createdAt: '1' }
      }
      return {}
    }),
  }
})

const { APIError } = await import('../api')
const { ReportDialog } = await import('./ReportDialog')

const TOPIC = 'at://did:plc:creator/eu.topicsapp.topic/t1'
const POST = 'at://did:plc:author/eu.topicsapp.post/p1'

function renderDialog(extra?: Partial<Parameters<typeof ReportDialog>[0]>, onClose: () => void = () => {}) {
  return render(
    <ReportDialog
      topicUri={TOPIC}
      topicName="club"
      postUri={POST}
      authorDid="did:plc:author"
      authorName="Alice"
      onClose={onClose}
      {...extra}
    />,
  )
}

beforeEach(() => {
  cleanup()
  calls.length = 0
  postError = null
  hangNextPost = false
  postResolver = null
})

describe('ReportDialog', () => {
  it('offers the post vs the author when both are in reach', () => {
    renderDialog()
    expect(screen.getByLabelText('this post')).toBeTruthy()
    expect(screen.getByLabelText(/the author/)).toBeTruthy()
  })

  it('does not offer the target choice for a person-only report', () => {
    renderDialog({ postUri: undefined })
    expect(screen.queryByLabelText('this post')).toBeNull()
  })

  it('keeps submit disabled until a category is chosen', () => {
    renderDialog()
    const submit = screen.getByRole('button', { name: 'send report' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'REPORT_CATEGORY_SPAM' } })
    expect(submit.disabled).toBe(false)
  })

  it('files a post report with the chosen category and note', async () => {
    renderDialog()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'REPORT_CATEGORY_SPAM' } })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'please look' } })
    fireEvent.click(screen.getByRole('button', { name: 'send report' }))
    await waitFor(() => expect(screen.getByText('report sent')).toBeTruthy())
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({
      topicUri: TOPIC,
      targetUri: POST,
      category: 'REPORT_CATEGORY_SPAM',
      note: 'please look',
    })
  })

  it('files a person report when the author is chosen', async () => {
    renderDialog()
    fireEvent.click(screen.getByLabelText(/the author/))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'REPORT_CATEGORY_HARASSMENT' } })
    fireEvent.click(screen.getByRole('button', { name: 'send report' }))
    await waitFor(() => expect(screen.getByText('report sent')).toBeTruthy())
    expect(calls[0].body).toEqual({
      topicUri: TOPIC,
      targetDid: 'did:plc:author',
      category: 'REPORT_CATEGORY_HARASSMENT',
    })
  })

  it('shows the error and stays open when filing fails', async () => {
    postError = () => {
      throw new APIError(400, 'unknown category')
    }
    renderDialog()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'REPORT_CATEGORY_SPAM' } })
    fireEvent.click(screen.getByRole('button', { name: 'send report' }))
    await waitFor(() => expect(screen.getByText('unknown category')).toBeTruthy())
    expect(screen.queryByText('report sent')).toBeNull()
  })

  it('focuses the category select on open (R2 K1c)', () => {
    renderDialog()
    expect(document.activeElement).toBe(screen.getByRole('combobox'))
  })

  it('closes on Escape and on backdrop click when not busy (R2 K1c)', () => {
    const onClose = vi.fn()
    renderDialog({}, onClose)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.click(document.querySelector('.profile-card-overlay')!)
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('never closes on Escape or backdrop click while busy (R1 F6, R2 K1c)', async () => {
    hangNextPost = true
    const onClose = vi.fn()
    renderDialog({}, onClose)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'REPORT_CATEGORY_SPAM' } })
    fireEvent.click(screen.getByRole('button', { name: 'send report' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'sending…' })).toBeTruthy())
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.click(document.querySelector('.profile-card-overlay')!)
    expect(onClose).not.toHaveBeenCalled()
    // Let the post finish so the reporter sees the outcome and the test cleans up.
    postResolver?.({ id: 'r1', status: 'REPORT_STATUS_OPEN', createdAt: '1' })
    await waitFor(() => expect(screen.getByText('report sent')).toBeTruthy())
  })
})
