import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import type { MediaRef } from '../types'
import { MediaPicker } from './MediaPicker'
import { clearPickerToken } from '../lib/mediaPicker'

// jsdom never fires Image load events; stub one that does, so
// probeDimensions resolves with fixed natural sizes.
class FakeImage {
  naturalWidth = 800
  naturalHeight = 600
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  set src(_v: string) {
    setTimeout(() => this.onload?.(), 0)
  }
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => handler(String(url), init)))
}

function probeOk(url: string): Response {
  return new Response('x', {
    status: 206,
    headers: { 'content-range': 'bytes 0-0/1000', 'content-type': url.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg' },
  })
}

function Harness({ onLinkUrl }: { onLinkUrl?: (u: string) => void }) {
  const [media, setMedia] = useState<MediaRef[]>([])
  return (
    <div>
      <MediaPicker media={media} onChange={setMedia} onLinkUrl={onLinkUrl} />
      <output data-testid="media-json">{JSON.stringify(media)}</output>
    </div>
  )
}

async function openPicker() {
  fireEvent.click(screen.getByRole('button', { name: /attach media|media \(/ }))
  await screen.findByRole('tab', { name: 'paste url' })
}

async function addPasted(url: string) {
  fireEvent.change(screen.getByPlaceholderText(/media url/), { target: { value: url } })
  fireEvent.click(screen.getByRole('button', { name: 'check & add' }))
  await waitFor(() => expect(screen.getByTestId('media-json').textContent).toContain('cdn.example.com'))
  // wait for the probe/dimension round-trip to finish before the next add
  await screen.findByRole('button', { name: 'check & add' })
}

beforeEach(() => {
  vi.stubGlobal('Image', FakeImage)
  localStorage.clear()
  sessionStorage.clear()
  clearPickerToken()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('MediaPicker paste-url tab (#228)', () => {
  it('validates, probes and measures a pasted URL, then attaches the ref with dimensions', async () => {
    stubFetch(() => probeOk('https://cdn.example.com/pic.jpg'))
    render(<Harness />)
    await openPicker()
    await addPasted('https://cdn.example.com/pic.jpg')
    const media = JSON.parse(screen.getByTestId('media-json').textContent || '[]') as MediaRef[]
    expect(media).toEqual([
      { uri: 'https://cdn.example.com/pic.jpg', mimeType: 'image/jpeg', width: 800, height: 600 },
    ])
    // the attached chip renders with host + mime + dims
    expect(screen.getByText(/cdn\.example\.com · image\/jpeg · 800×600/)).toBeTruthy()
  })

  it('rejects http, credentials and presigned URLs client-side (server would reject too)', async () => {
    stubFetch(() => probeOk('x'))
    render(<Harness />)
    await openPicker()
    fireEvent.change(screen.getByPlaceholderText(/media url/), { target: { value: 'http://cdn.example.com/x.png' } })
    fireEvent.click(screen.getByRole('button', { name: 'check & add' }))
    await screen.findByText(/scheme must be https/)
    fireEvent.change(screen.getByPlaceholderText(/media url/), { target: { value: 'https://u:p@cdn.example.com/x.png' } })
    fireEvent.click(screen.getByRole('button', { name: 'check & add' }))
    await screen.findByText(/credentials/)
    fireEvent.change(screen.getByPlaceholderText(/media url/), { target: { value: 'https://cdn.example.com/x.png?X-Amz-Signature=abc' } })
    fireEvent.click(screen.getByRole('button', { name: 'check & add' }))
    await screen.findByText(/signing\/expiring/)
    expect(screen.getByTestId('media-json').textContent).toBe('[]')
  })

  it('rejects internal hosts and the platform domain', async () => {
    stubFetch(() => probeOk('x'))
    render(<Harness />)
    await openPicker()
    fireEvent.change(screen.getByPlaceholderText(/media url/), { target: { value: 'https://127.0.0.1/x.png' } })
    fireEvent.click(screen.getByRole('button', { name: 'check & add' }))
    await screen.findByText(/not a public host/)
    fireEvent.change(screen.getByPlaceholderText(/media url/), { target: { value: `https://media.${window.location.hostname}/x.png` } })
    fireEvent.click(screen.getByRole('button', { name: 'check & add' }))
    // localhost is not a public host anyway — either message proves the block
    await waitFor(() => expect(screen.getByText(/not a public host|platform domain/)).toBeTruthy())
  })

  it('blocks HLS playlists with a pointer to the file or page link', async () => {
    stubFetch(() => probeOk('x'))
    render(<Harness />)
    await openPicker()
    fireEvent.change(screen.getByPlaceholderText(/media url/), { target: { value: 'https://cdn.example.com/stream.m3u8' } })
    fireEvent.click(screen.getByRole('button', { name: 'check & add' }))
    await screen.findByText(/HLS playlists/)
    expect(screen.getByTestId('media-json').textContent).toBe('[]')
  })

  it('warns when the probe fails but the media still loads (CORS note, not broken-embed)', async () => {
    // n2 (webui#107 R1): with real dimensions the media provably loads for
    // viewers — the note must say CORS is missing, not that the embed breaks.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    render(<Harness />)
    await openPicker()
    await addPasted('https://cdn.example.com/pic.jpg')
    await screen.findByText(/does not send CORS headers/)
  })

  it('warns about a broken embed when neither probe nor load succeeds', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    class DeadImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_v: string) {
        setTimeout(() => this.onerror?.(), 0)
      }
    }
    vi.stubGlobal('Image', DeadImage)
    render(<Harness />)
    await openPicker()
    await addPasted('https://cdn.example.com/pic.jpg')
    await screen.findByText(/broken embed/)
  })

  // M1 (webui#107 R1): the picker renders inside the composer <form>; Enter
  // in any picker input must NOT implicitly submit it. keyDown returning
  // false proves preventDefault ran.
  it('Enter in any picker input is prevented (no implicit form submit)', async () => {
    stubFetch(() => probeOk('x'))
    render(<Harness />)
    await openPicker()
    const tabs: [string, RegExp][] = [
      ['paste url', /media url|mime type|alt text/],
      ['manifest', /manifest url/],
      ['storage token', /list url|read-only token/],
      ['oembed', /video page url/],
    ]
    for (const [tabName, inputRe] of tabs) {
      fireEvent.click(screen.getByRole('tab', { name: tabName }))
      const inputs = screen.getAllByRole('textbox').filter((el) => inputRe.test((el as HTMLInputElement).placeholder))
      // the password input has no textbox role; grab it separately on the token tab
      if (tabName === 'storage token') inputs.push(screen.getByPlaceholderText(/read-only token/))
      expect(inputs.length).toBeGreaterThan(0)
      for (const input of inputs) {
        expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false)
      }
    }
  })

  it('caps at 4 refs and supports remove', async () => {
    stubFetch(() => probeOk('x'))
    render(<Harness />)
    await openPicker()
    for (let i = 0; i < 4; i++) {
      await addPasted(`https://cdn.example.com/p${i}.jpg`)
    }
    fireEvent.change(screen.getByPlaceholderText(/media url/), { target: { value: 'https://cdn.example.com/p5.jpg' } })
    fireEvent.click(screen.getByRole('button', { name: 'check & add' }))
    await screen.findByText(/at most 4 media/)
    expect(JSON.parse(screen.getByTestId('media-json').textContent || '[]')).toHaveLength(4)
    fireEvent.click(screen.getAllByRole('button', { name: 'remove' })[0])
    expect(JSON.parse(screen.getByTestId('media-json').textContent || '[]')).toHaveLength(3)
  })
})

describe('MediaPicker manifest tab', () => {
  it('loads a JSON manifest and adds an entry', async () => {
    stubFetch((url) => {
      if (url.includes('media.json')) {
        return new Response(JSON.stringify({ media: [{ uri: 'https://cdn.example.com/m1.jpg', mimeType: 'image/jpeg', width: 640, height: 480 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return probeOk(url)
    })
    render(<Harness />)
    await openPicker()
    fireEvent.click(screen.getByRole('tab', { name: 'manifest' }))
    fireEvent.change(screen.getByPlaceholderText(/manifest url/), { target: { value: 'https://cdn.example.com/media.json' } })
    fireEvent.click(screen.getByRole('button', { name: 'load manifest' }))
    await screen.findByText('https://cdn.example.com/m1.jpg')
    fireEvent.click(screen.getByRole('button', { name: 'add' }))
    await waitFor(() => {
      const media = JSON.parse(screen.getByTestId('media-json').textContent || '[]') as MediaRef[]
      expect(media).toEqual([{ uri: 'https://cdn.example.com/m1.jpg', mimeType: 'image/jpeg', width: 640, height: 480 }])
    })
  })
})

describe('MediaPicker storage-token tab', () => {
  it('sends the token only to the list URL and stores it per the chosen store', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    stubFetch((url, init) => {
      calls.push({ url, init })
      return new Response('<ListBucketResult><Contents><Key>clip.mp4</Key></Contents></ListBucketResult>', {
        status: 200,
        headers: { 'content-type': 'application/xml' },
      })
    })
    render(<Harness />)
    await openPicker()
    fireEvent.click(screen.getByRole('tab', { name: 'storage token' }))
    fireEvent.change(screen.getByPlaceholderText(/list url/), { target: { value: 'https://bucket.example.com/?list-type=2' } })
    fireEvent.change(screen.getByPlaceholderText(/read-only token/), { target: { value: 'sekrit' } })
    fireEvent.change(screen.getByDisplayValue('this page only'), { target: { value: 'session' } })
    fireEvent.click(screen.getByRole('button', { name: 'list media' }))
    await screen.findByText('https://bucket.example.com/clip.mp4')
    expect(calls[0].init?.headers).toEqual({ Authorization: 'Bearer sekrit' })
    expect(calls[0].url).not.toContain('sekrit')
    expect(sessionStorage.getItem('topics.mediaPickerToken')).toBe('sekrit')
    fireEvent.click(screen.getByRole('button', { name: 'add' }))
    await waitFor(() => {
      const media = JSON.parse(screen.getByTestId('media-json').textContent || '[]') as MediaRef[]
      expect(media[0]).toMatchObject({ uri: 'https://bucket.example.com/clip.mp4', mimeType: 'video/mp4' })
    })
    // forget token clears every store
    fireEvent.click(screen.getByRole('button', { name: 'forget token' }))
    expect(sessionStorage.getItem('topics.mediaPickerToken')).toBeNull()
    expect(getTokenViaDom()).toBe('')
  })

  it('opt-in remember-on-device writes localStorage', async () => {
    stubFetch(() => new Response('<ListBucketResult/>', { status: 200, headers: { 'content-type': 'application/xml' } }))
    render(<Harness />)
    await openPicker()
    fireEvent.click(screen.getByRole('tab', { name: 'storage token' }))
    fireEvent.change(screen.getByPlaceholderText(/list url/), { target: { value: 'https://bucket.example.com/' } })
    fireEvent.change(screen.getByPlaceholderText(/read-only token/), { target: { value: 'sekrit' } })
    fireEvent.change(screen.getByDisplayValue('this page only'), { target: { value: 'device' } })
    fireEvent.click(screen.getByRole('button', { name: 'list media' }))
    await waitFor(() => expect(localStorage.getItem('topics.mediaPickerToken.device')).toBe('sekrit'))
    expect(sessionStorage.getItem('topics.mediaPickerToken')).toBeNull()
  })
})

function getTokenViaDom(): string {
  // read through the lib to assert the effective token
  return (sessionStorage.getItem('topics.mediaPickerToken') ?? '') + (localStorage.getItem('topics.mediaPickerToken.device') ?? '')
}

describe('MediaPicker oembed tab', () => {
  it('fetches oEmbed, attaches the thumbnail and can set the page as link', async () => {
    const linked: string[] = []
    stubFetch((url) => {
      if (url.includes('youtube.com/oembed')) {
        return new Response(JSON.stringify({ title: 'Vid', author_name: 'chan', thumbnail_url: 'https://i.ytimg.com/vi/abc/hq.jpg' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return probeOk(url)
    })
    render(<Harness onLinkUrl={(u) => linked.push(u)} />)
    await openPicker()
    fireEvent.click(screen.getByRole('tab', { name: 'oembed' }))
    fireEvent.change(screen.getByPlaceholderText(/video page url/), { target: { value: 'https://youtu.be/abc' } })
    fireEvent.click(screen.getByRole('button', { name: 'fetch oembed' }))
    await screen.findByText(/Vid — chan/)
    fireEvent.click(screen.getByRole('button', { name: 'attach thumbnail' }))
    await waitFor(() => {
      const media = JSON.parse(screen.getByTestId('media-json').textContent || '[]') as MediaRef[]
      expect(media[0]).toMatchObject({ uri: 'https://i.ytimg.com/vi/abc/hq.jpg', mimeType: 'image/jpeg', alt: 'Vid — chan' })
    })
    fireEvent.click(screen.getByRole('button', { name: 'use page as link' }))
    expect(linked).toEqual(['https://youtu.be/abc'])
  })
})

// webui#107 R2 m5: the "attachments changed" guard must read the LATEST
// media list (via a ref), not the render-closure prop. Gate the probe fetch
// on a promise, clear the attachment mid-probe, release, and assert the
// late add does NOT land.
describe('MediaPicker stale-add guard (#107 R2 m5)', () => {
  it('drops the late add when the list changed during the probe', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    vi.stubGlobal('fetch', vi.fn(async () => {
      await gate
      return probeOk('https://cdn.example.com/b.jpg')
    }))
    function Controlled() {
      const [media, setMedia] = useState<MediaRef[]>([{ uri: 'https://cdn.example.com/a.jpg', mimeType: 'image/jpeg' }])
      return (
        <div>
          <MediaPicker media={media} onChange={setMedia} />
          <output data-testid="media-json">{JSON.stringify(media)}</output>
        </div>
      )
    }
    render(<Controlled />)
    await openPicker()
    fireEvent.change(screen.getByPlaceholderText(/media url/), { target: { value: 'https://cdn.example.com/b.jpg' } })
    fireEvent.click(screen.getByRole('button', { name: 'check & add' }))
    // mid-probe (fetch still gated): remove the existing chip
    await screen.findByRole('button', { name: 'remove' })
    fireEvent.click(screen.getByRole('button', { name: 'remove' }))
    expect(JSON.parse(screen.getByTestId('media-json').textContent || '[]')).toHaveLength(0)
    release()
    await screen.findByText(/attachments changed while this was being checked/)
    // the late add must NOT resurrect the cleared list
    expect(JSON.parse(screen.getByTestId('media-json').textContent || '[]')).toHaveLength(0)
  })
})
