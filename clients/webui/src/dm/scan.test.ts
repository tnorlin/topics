// The camera QR scan (vibe-topics #205): frames from getUserMedia decoded by
// jsqr until stop(). jsdom has no camera, canvas or rAF, so they're stubbed.
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('jsqr', () => ({ default: vi.fn() }))

import jsQR from 'jsqr'
import { startQrScan } from './scan'

afterEach(() => {
  vi.clearAllMocks() // the jsqr module mock's call count is per-file, not per-test
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubBrowser({ code }: { code: string | null }) {
  const rafQueue: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => (rafQueue.push(cb), rafQueue.length))
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const track = { stop: vi.fn() }
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
  })
  const ctx = {
    drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4 * 64 * 64), width: 64, height: 64 })),
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
  ;(jsQR as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => (code ? { data: code } : null))
  const video = document.createElement('video')
  Object.defineProperty(video, 'readyState', { configurable: true, value: HTMLMediaElement.HAVE_ENOUGH_DATA })
  Object.defineProperty(video, 'videoWidth', { configurable: true, value: 64 })
  Object.defineProperty(video, 'videoHeight', { configurable: true, value: 64 })
  video.play = vi.fn(async () => {})
  return { video, track, rafQueue, runFrame: () => rafQueue.shift()?.(0) }
}

describe('startQrScan', () => {
  it('decodes a link code from a camera frame, and stop ends the track and the loop', async () => {
    const { video, track, runFrame } = stubBrowser({ code: 'topics://dm-link/v1/QUJD:REVG' })
    const seen: string[] = []
    const stop = await startQrScan(video, (c) => seen.push(c))
    runFrame()
    expect(seen).toEqual(['topics://dm-link/v1/QUJD:REVG'])
    stop()
    expect(track.stop).toHaveBeenCalled()
    expect(video.srcObject).toBeNull()
    runFrame() // a frame after stop does nothing
    expect(seen).toHaveLength(1)
  })

  it('keeps scanning while frames decode to nothing', async () => {
    const { video, runFrame } = stubBrowser({ code: null })
    const seen: string[] = []
    const stop = await startQrScan(video, (c) => seen.push(c))
    runFrame()
    runFrame()
    expect(seen).toEqual([])
    expect(jsQR).toHaveBeenCalledTimes(2)
    stop()
  })
})
