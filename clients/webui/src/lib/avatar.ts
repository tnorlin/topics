// Avatar image downscaling helpers, shared by the profile setup and
// profile pages (vibe-topics #152: moved out of App.tsx).

export const MAX_AVATAR_DIM = 400
export const MAX_AVATAR_BYTES = 60 * 1024
export const MAX_AVATAR_INPUT_BYTES = 20 * 1024 * 1024

export function canvasToDataURL(canvas: HTMLCanvasElement, quality: number): Promise<string> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('could not encode image'))
          return
        }
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error('could not encode image'))
        reader.readAsDataURL(blob)
      },
      'image/jpeg',
      quality,
    )
  })
}

// fileToAvatarDataURL downscales the image to fit MAX_AVATAR_DIM and
// re-encodes as JPEG, stepping quality down until it fits MAX_AVATAR_BYTES,
// so uploads stay well inside the server's 60kB data-URL budget.
export function fileToAvatarDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_AVATAR_INPUT_BYTES) {
      reject(new Error(`image must be at most 20MB (got ${Math.round(file.size / (1024 * 1024))}MB)`))
      return
    }
    const objectUrl = URL.createObjectURL(file)
    const img = new Image()
    const cleanup = () => URL.revokeObjectURL(objectUrl)
    img.onload = async () => {
      cleanup()
      const scale = Math.min(1, MAX_AVATAR_DIM / Math.max(img.width, img.height))
      const w = Math.max(1, Math.round(img.width * scale))
      const h = Math.max(1, Math.round(img.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        reject(new Error('could not process image'))
        return
      }
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, w, h)
      ctx.drawImage(img, 0, 0, w, h)
      let quality = 0.85
      let url = await canvasToDataURL(canvas, quality)
      while (url.length > (MAX_AVATAR_BYTES * 4) / 3 && quality > 0.3) {
        quality -= 0.15
        url = await canvasToDataURL(canvas, quality)
      }
      if (url.length > (MAX_AVATAR_BYTES * 4) / 3) {
        reject(new Error('image too large after compression; use a simpler image'))
        return
      }
      resolve(url)
    }
    img.onerror = () => {
      cleanup()
      reject(new Error('could not decode image'))
    }
    img.src = objectUrl
  })
}
