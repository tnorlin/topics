// Scanning a device-link QR with the camera (vibe-topics #205): getUserMedia
// into a video element, each animation frame drawn to a canvas and decoded
// with jsqr (loaded on first use, so the decoder only costs pages that scan).
// Returns a stop function that ends the track and the loop.

/** Starts scanning QR codes into onCode. Every decoded string is passed on;
 *  the caller decides what's a link code. Returns stop(). */
export async function startQrScan(video: HTMLVideoElement, onCode: (code: string) => void): Promise<() => void> {
  const { default: jsQR } = await import('jsqr')
  // Get the 2d context before getUserMedia: if there is none, we throw
  // without ever starting the camera, so no track is left running.
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('this browser has no 2d canvas')
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
  video.srcObject = stream
  await video.play().catch(() => {})
  let raf = 0
  let stopped = false
  const tick = () => {
    if (stopped) return
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0) {
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const frame = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const found = jsQR(frame.data, frame.width, frame.height)
      if (found && found.data) onCode(found.data)
    }
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)
  return () => {
    stopped = true
    cancelAnimationFrame(raf)
    for (const track of stream.getTracks()) track.stop()
    video.srcObject = null
  }
}
