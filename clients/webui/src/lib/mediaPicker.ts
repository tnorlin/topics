// Compose-side media picker logic (vibe-topics #224/#228). A post references
// media hosted on the AUTHOR's own host; the platform never fetches, proxies
// or caches those bytes — viewers' browsers load them directly. This module
// mirrors the server's string-only validation (topics-api
// atproto.NormalizeMediaRef / NormalizeMediaURI) client-side so the picker
// rejects what PostToTopic would reject, and adds the client-side probes the
// converged design asks for: fetchability + content-length (range GET), HLS,
// and presigned/expiring URLs. A read-only storage token never leaves the
// browser: memory by default, sessionStorage per tab, localStorage only on
// explicit opt-in.
import type { MediaRef } from '../types'
import { isPublicMediaHost } from './mediaSettings'

// Limits mirrored from topics-api pkg/atproto/media.go — keep in sync.
export const MAX_MEDIA_REFS = 4
export const MAX_MEDIA_URI_LEN = 2048
export const MAX_MEDIA_ALT_LEN = 1000
export const MAX_MEDIA_TYPE_LEN = 100
export const MAX_MEDIA_DIM = 100000
export const MIN_MEDIA_ASPECT = 0.05
export const MAX_MEDIA_ASPECT = 20

// Well-known signing/expiring query params the server rejects outright
// (atproto.NormalizeMediaURI) — a presigned URL embeds credentials and breaks
// when it expires.
const PRESIGNED_PARAMS = new Set([
  'x-amz-signature', 'x-amz-credential', 'x-amz-security-token',
  'x-goog-signature', 'x-goog-credential',
  'se', 'sp', 'sv', 'skoid', // Azure SAS
  'key-pair-id', 'policy', // CloudFront
  'sig', 'signature', 'token', 'access_token', 'expires', 'ttl',
])

// Characters the server rejects in URIs (any control, format or whitespace
// char) and in alt text (control except \n/\t, plus format chars) — Unicode
// property escapes mirror Go's unicode.IsControl / Is(Cf) / IsSpace exactly
// (webui#107 R1 m2; White_Space covers U+0085/U+00A0 that Go adds).
const URI_BAD_CHARS = /[\p{Cc}\p{Cf}\p{White_Space}]/u
const ALT_BAD_CHARS = /[\p{Cf}]|(?![\n\t])\p{Cc}/u

function byteLen(s: string): number {
  return new TextEncoder().encode(s).length
}

export interface URIResult {
  uri: string
  error?: string
}

// normalizeMediaURI is the client mirror of atproto.NormalizeMediaURI:
// absolute https, within MAX_MEDIA_URI_LEN bytes, no whitespace/control/
// format chars, no credentials, valid port, a public dotted host (no IP
// literals, loopback/private ranges, internal suffixes — via
// isPublicMediaHost), and no signing/expiring query params. Returns the
// canonical URI (the WHATWG URL parser already lowercases the host and
// punycodes IDN). A scheme-less input is treated as https://<input>.
export function normalizeMediaURI(raw: string): URIResult {
  let u = raw.trim()
  if (u === '') return { uri: '' }
  if (!u.includes('://')) u = 'https://' + u
  if (byteLen(u) > MAX_MEDIA_URI_LEN) return { uri: '', error: `media uri too long (max ${MAX_MEDIA_URI_LEN} bytes)` }
  if (URI_BAD_CHARS.test(u)) return { uri: '', error: 'media uri contains whitespace, control or format characters' }
  let p: URL
  try {
    p = new URL(u)
  } catch {
    return { uri: '', error: 'invalid media uri (expected https://…)' }
  }
  if (p.protocol !== 'https:') return { uri: '', error: 'media uri scheme must be https' }
  if (!p.hostname) return { uri: '', error: 'media uri has no host' }
  if (p.username || p.password) return { uri: '', error: 'media uri must not contain credentials' }
  if (p.port && Number(p.port) > 65535) return { uri: '', error: 'media uri port out of range' }
  const host = p.hostname.toLowerCase().replace(/\.$/, '')
  if (!isPublicMediaHost(host)) return { uri: '', error: `media uri host "${host}" is not a public host (IP literals, internal names and private ranges are not allowed — viewers' browsers fetch this)` }
  for (const k of p.searchParams.keys()) {
    if (PRESIGNED_PARAMS.has(k.toLowerCase())) {
      return { uri: '', error: `media uri must not carry signing/expiring query parameters (found "${k}")` }
    }
  }
  return { uri: p.toString() }
}

// presignedParamNames lists the recognized signing/expiring params in a
// URI, for warning text (normalizeMediaURI rejects them outright).
export function presignedParamNames(uri: string): string[] {
  try {
    const out: string[] = []
    for (const k of new URL(uri).searchParams.keys()) {
      if (PRESIGNED_PARAMS.has(k.toLowerCase())) out.push(k)
    }
    return out
  } catch {
    return []
  }
}

// validateMimeType mirrors the server's image/*, video/*, audio/* rule.
export function validateMimeType(mime: string): string | null {
  const m = mime.trim().toLowerCase()
  if (!m) return 'mimeType required'
  if (m.length > MAX_MEDIA_TYPE_LEN) return `media mimeType too long (max ${MAX_MEDIA_TYPE_LEN} chars)`
  const i = m.indexOf('/')
  if (i <= 0) return 'media mimeType must be image/*, video/* or audio/*'
  const kind = m.slice(0, i)
  const sub = m.slice(i + 1)
  if (kind !== 'image' && kind !== 'video' && kind !== 'audio') return 'media mimeType must be image/*, video/* or audio/*'
  if (!sub || /[ \t;/]/.test(sub)) return 'media mimeType has an invalid subtype'
  return null
}

export function validateAlt(alt: string): string | null {
  const a = alt.trim()
  if (byteLen(a) > MAX_MEDIA_ALT_LEN) return `alt text too long (max ${MAX_MEDIA_ALT_LEN} bytes)`
  if (ALT_BAD_CHARS.test(a)) return 'alt text contains control or format characters'
  return null
}

export function validateSha256(sha: string): string | null {
  const s = sha.trim().toLowerCase()
  if (!s) return null
  if (!/^[0-9a-f]{64}$/.test(s)) return 'sha256 must be 64 lowercase hex chars'
  return null
}

export function validateDims(width: number, height: number): string | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0 || width > MAX_MEDIA_DIM || height > MAX_MEDIA_DIM) {
    return `media width/height out of range [0, ${MAX_MEDIA_DIM}]`
  }
  if ((width === 0) !== (height === 0)) return 'media width and height must be both 0 (unknown) or both positive'
  if (width > 0) {
    const ratio = width / height
    if (ratio < MIN_MEDIA_ASPECT || ratio > MAX_MEDIA_ASPECT) return `media aspect ratio out of range [${MIN_MEDIA_ASPECT}, ${MAX_MEDIA_ASPECT}]`
  }
  return null
}

// isPlatformHostFor: the platform PDS is avatars-only (vibe-topics #227), so
// post media must not point at the deployment's own domain — the app host IS
// the HANDLE_DOMAIN in every current deployment. appHost is injectable for
// tests.
export function isPlatformHostFor(host: string, appHost?: string): boolean {
  const app = (appHost ?? (typeof window !== 'undefined' ? window.location.hostname : '')).toLowerCase().replace(/\.$/, '')
  if (!app) return false
  const h = host.toLowerCase().replace(/\.$/, '')
  return h === app || h.endsWith('.' + app)
}

export interface MediaRefDraft {
  uri: string
  mimeType?: string
  alt?: string
  width?: number
  height?: number
  sha256?: string
}

export interface RefResult {
  ref?: MediaRef
  error?: string
}

// validateMediaRefDraft runs the full client-side validation and returns the
// normalized MediaRef that would be sent in PostToTopicRequest.media.
export function validateMediaRefDraft(d: MediaRefDraft, appHost?: string): RefResult {
  const uri = normalizeMediaURI(d.uri)
  if (!uri.uri) return { error: d.uri.trim() ? uri.error : 'media uri required' }
  const host = new URL(uri.uri).hostname.toLowerCase().replace(/\.$/, '')
  if (isPlatformHostFor(host, appHost)) {
    return { error: 'media must be hosted on your own host, not the platform domain — the platform never serves post media' }
  }
  const mimeErr = validateMimeType(d.mimeType ?? '')
  if (mimeErr) return { error: mimeErr }
  const altErr = validateAlt(d.alt ?? '')
  if (altErr) return { error: altErr }
  const shaErr = validateSha256(d.sha256 ?? '')
  if (shaErr) return { error: shaErr }
  const w = d.width ?? 0
  const h = d.height ?? 0
  const dimErr = validateDims(w, h)
  if (dimErr) return { error: dimErr }
  const ref: MediaRef = {
    uri: uri.uri,
    mimeType: (d.mimeType ?? '').trim().toLowerCase(),
    ...(d.alt?.trim() ? { alt: d.alt.trim() } : {}),
    ...(w > 0 ? { width: w, height: h } : {}),
    ...(d.sha256?.trim() ? { sha256: d.sha256.trim().toLowerCase() } : {}),
  }
  return { ref }
}

const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav',
  m4a: 'audio/mp4', flac: 'audio/flac', opus: 'audio/opus',
  m3u8: 'application/vnd.apple.mpegurl',
}

export function mimeFromPath(path: string): string | null {
  const m = /\.([a-z0-9]+)$/i.exec(path)
  if (!m) return null
  return EXT_MIME[m[1].toLowerCase()] ?? null
}

// isHLS: playlist refs can't be attached — the server whitelist is
// image/video/audio only and most browsers can't play HLS natively — so the
// picker warns and steers to the file or the page link instead.
export function isHLS(uri: string, mimeType: string): boolean {
  if (/mpegurl|m3u8/i.test(mimeType)) return true
  try {
    return /\.m3u8($|\?)/i.test(new URL(uri).pathname)
  } catch {
    return /\.m3u8($|\?)/i.test(uri)
  }
}

export interface MediaProbe {
  ok: boolean
  status: number
  cors: boolean
  contentType: string | null
  contentLength: number | null
  error?: string
}

// probeMedia does a range GET (bytes=0-0) with CORS so the picker can report
// fetchability, the real content-type and the total content-length. With
// mode:'cors' a successful response proves the host sends CORS headers; a
// rejection means either no CORS (img/video tags can still load it) or the
// URL is not fetchable at all. Never throws.
export async function probeMedia(uri: string, timeoutMs = 10000): Promise<MediaProbe> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
  const t = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null
  try {
    const res = await fetch(uri, {
      method: 'GET',
      headers: { Range: 'bytes=0-0' },
      mode: 'cors',
      credentials: 'omit',
      redirect: 'follow',
      ...(ctrl ? { signal: ctrl.signal } : {}),
    })
    // Do not download the body (a server ignoring Range would send it all).
    void res.body?.cancel().catch(() => {})
    let contentLength: number | null = null
    const cr = res.headers.get('content-range') // bytes 0-0/12345
    const cm = cr ? /\/(\d+)\s*$/.exec(cr) : null
    if (cm) contentLength = Number(cm[1])
    else {
      const cl = res.headers.get('content-length')
      if (cl && !res.headers.get('content-range')) contentLength = Number(cl)
    }
    return {
      ok: res.ok || res.status === 206,
      status: res.status,
      cors: true,
      contentType: res.headers.get('content-type'),
      contentLength,
    }
  } catch (e) {
    return { ok: false, status: 0, cors: false, contentType: null, contentLength: null, error: e instanceof Error ? e.message : String(e) }
  } finally {
    if (t) clearTimeout(t)
  }
}

// probeDimensions loads the media into an img/video element (which, unlike
// fetch, is not CORS-restricted) to read intrinsic dimensions for the
// aspect-ratio box. Resolves {0,0} on any failure or timeout.
export function probeDimensions(uri: string, mimeType: string, timeoutMs = 8000): Promise<{ width: number; height: number }> {
  if (typeof document === 'undefined') return Promise.resolve({ width: 0, height: 0 })
  const kind = mimeType.split('/')[0]
  return new Promise((resolve) => {
    let done = false
    let el: HTMLVideoElement | HTMLImageElement | null = null
    const t = setTimeout(() => finish(0, 0), timeoutMs)
    const finish = (w: number, h: number) => {
      if (done) return
      done = true
      clearTimeout(t)
      // stop the element loading (webui#107 R1 n4): a video with preload=
      // metadata keeps fetching segments after we have the dimensions
      if (el instanceof HTMLVideoElement) {
        el.removeAttribute('src')
        el.load()
      }
      resolve({ width: w, height: h })
    }
    try {
      if (kind === 'video' || kind === 'audio') {
        const v = document.createElement('video')
        el = v
        v.preload = 'metadata'
        v.muted = true
        v.onloadedmetadata = () => finish(v.videoWidth || 0, v.videoHeight || 0)
        v.onerror = () => finish(0, 0)
        v.src = uri
      } else {
        const img = new Image()
        el = img
        img.onload = () => finish(img.naturalWidth || 0, img.naturalHeight || 0)
        img.onerror = () => finish(0, 0)
        img.src = uri
      }
    } catch {
      finish(0, 0)
    }
  })
}

// parseManifest reads a media manifest: either a bare array or an object with
// a media/items/videos array. Entries accept uri|url, mimeType|type|
// contentType, alt (or title), width, height, sha256. Relative URIs resolve
// against baseUrl. Unparseable entries are skipped, not fatal.
export function parseManifest(text: string, baseUrl?: string): MediaRefDraft[] {
  const j = JSON.parse(text)
  const arr: unknown[] = Array.isArray(j)
    ? j
    : Array.isArray((j as Record<string, unknown>)?.media)
      ? (j as { media: unknown[] }).media
      : Array.isArray((j as Record<string, unknown>)?.items)
        ? (j as { items: unknown[] }).items
        : Array.isArray((j as Record<string, unknown>)?.videos)
          ? (j as { videos: unknown[] }).videos
          : []
  const out: MediaRefDraft[] = []
  for (const e of arr.slice(0, 200)) {
    if (!e || typeof e !== 'object') continue
    const r = e as Record<string, unknown>
    const uriRaw = typeof r.uri === 'string' ? r.uri : typeof r.url === 'string' ? r.url : ''
    if (!uriRaw) continue
    let uri = uriRaw
    if (!/^https:\/\//i.test(uri)) {
      if (!baseUrl) continue
      try {
        uri = new URL(uriRaw, baseUrl).toString()
      } catch {
        continue
      }
    }
    const mime =
      (typeof r.mimeType === 'string' && r.mimeType) ||
      (typeof r.type === 'string' && r.type) ||
      (typeof r.contentType === 'string' && r.contentType) ||
      (() => {
        try {
          return mimeFromPath(new URL(uri).pathname) ?? ''
        } catch {
          return ''
        }
      })()
    const d: MediaRefDraft = { uri, mimeType: mime }
    if (typeof r.alt === 'string' && r.alt) d.alt = r.alt
    else if (typeof r.title === 'string' && r.title) d.alt = r.title
    if (typeof r.width === 'number') d.width = r.width
    if (typeof r.height === 'number') d.height = r.height
    if (typeof r.sha256 === 'string' && r.sha256) d.sha256 = r.sha256
    out.push(d)
  }
  return out
}

// parseS3ListXml reads an S3 ListObjectsV2 XML listing into drafts. Object
// keys resolve against the bucket root derived from the LIST url (origin +
// path with a trailing slash), so path-style buckets keep their prefix
// (webui#107 R1 m1); each key segment is percent-encoded so '#', '?' and
// '%' in keys can't become a fragment/query/mis-decoding.
export function parseS3ListXml(text: string, listUrl: string): MediaRefDraft[] {
  let base: URL
  try {
    base = new URL(listUrl)
  } catch {
    return []
  }
  const root = base.origin + (base.pathname.endsWith('/') ? base.pathname : base.pathname + '/')
  const out: MediaRefDraft[] = []
  const re = /<Key>([^<]+)<\/Key>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const key = m[1]
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    if (!key || key.endsWith('/')) continue
    const encoded = key.split('/').map(encodeURIComponent).join('/')
    let uri: string
    try {
      uri = new URL(root + encoded).toString()
    } catch {
      continue
    }
    let path = key
    try {
      path = new URL(uri).pathname
    } catch {
      // keep the raw key for mime detection
    }
    out.push({ uri, mimeType: mimeFromPath(path) ?? '' })
    if (out.length >= 200) break
  }
  return out
}

// listFromSource fetches a storage listing from the browser ONLY: a JSON
// manifest, or an S3 ListObjectsV2 XML listing (detected by content-type or a
// leading '<'). The read-only token, when set, goes solely in the
// Authorization header of this one request — never to the platform.
export async function listFromSource(listUrl: string, token: string): Promise<MediaRefDraft[]> {
  let u: URL
  try {
    u = new URL(listUrl)
  } catch {
    throw new Error('list URL must be absolute (https://…)')
  }
  if (u.protocol !== 'https:') throw new Error('list URL must be https')
  if (u.username || u.password) throw new Error('list URL must not contain credentials — pass the token separately')
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = `Bearer ${token}`
  // n1/n7 (webui#107 R1/R2): never follow a redirect with the Authorization
  // header attached, even on browsers that would forward it; without a token
  // (manifest tab) redirects are harmless CDN/raw-host hops, so follow them.
  const res = await fetch(u.toString(), {
    headers,
    credentials: 'omit',
    mode: 'cors',
    redirect: token ? 'error' : 'follow',
  })
  if (!res.ok) throw new Error(`list fetch failed (HTTP ${res.status}) — check the URL and that the token allows listing`)
  const ct = res.headers.get('content-type') ?? ''
  const text = await res.text()
  if (ct.includes('xml') || text.trimStart().startsWith('<')) return parseS3ListXml(text, u.toString())
  return parseManifest(text, u.toString())
}

// oEmbedEndpoint maps a watch/share page URL to its oEmbed endpoint: YouTube
// (incl. youtu.be / music.youtube.com) and PeerTube-style instances (watch
// paths /videos/… or /w/… expose <origin>/api/v1/oembed). Returns null
// when nothing is known for the URL.
export function oEmbedEndpoint(pageUrl: string): string | null {
  let u: URL
  try {
    u = new URL(pageUrl.trim())
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  const host = u.hostname.toLowerCase()
  const enc = encodeURIComponent(u.toString())
  if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtu.be' || host === 'www.youtu.be') {
    return `https://www.youtube.com/oembed?url=${enc}&format=json`
  }
  if (/\/(videos|w)\//.test(u.pathname)) return `${u.origin}/api/v1/oembed?url=${enc}&format=json`
  return null
}

export interface OEmbedResult {
  pageUrl: string
  title?: string
  author?: string
  // The thumbnail as a validated media ref (the page URL itself goes into
  // the post's link field — a watch page is not a playable media file).
  thumbnail?: MediaRef
}

export async function fetchOEmbed(pageUrl: string): Promise<OEmbedResult> {
  const ep = oEmbedEndpoint(pageUrl)
  if (!ep) throw new Error('no known oEmbed endpoint for that URL (supported: YouTube, PeerTube instances)')
  const res = await fetch(ep, { credentials: 'omit', mode: 'cors' })
  if (!res.ok) throw new Error(`oEmbed fetch failed (HTTP ${res.status})`)
  const j = (await res.json()) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
  const out: OEmbedResult = { pageUrl: pageUrl.trim(), title: str(j.title), author: str(j.author_name) }
  const thumb = str(j.thumbnail_url)
  if (thumb) {
    let mime = 'image/jpeg'
    try {
      mime = mimeFromPath(new URL(thumb).pathname) ?? 'image/jpeg'
    } catch {
      // unparseable thumbnail URL — keep the jpeg default
    }
    // Strip control/format chars the server would reject in alt (webui#107
    // R1 m2) — a title with e.g. a subdivision-flag tag sequence must not
    // cost the thumbnail. \n and \t stay: the server allows them in alt.
    const clean = (s: string) => s.replace(/[\p{Cf}\p{Cc}]/gu, (c) => (c === '\n' || c === '\t' ? c : '')).trim()
    const alt = [clean(str(j.title) ?? ''), clean(str(j.author_name) ?? '')].filter(Boolean).join(' — ')
    const v = validateMediaRefDraft({ uri: thumb, mimeType: mime, ...(alt ? { alt } : {}) })
    if (v.ref) out.thumbnail = v.ref
  }
  return out
}

// Read-only token storage. Default is memory (lost on reload); sessionStorage
// keeps it for the tab; localStorage ("remember on this device") is only
// written on explicit opt-in and is the user's own at-rest risk.
const TOKEN_SESSION_KEY = 'topics.mediaPickerToken'
const TOKEN_DEVICE_KEY = 'topics.mediaPickerToken.device'
let memoryToken = ''

function safeGet(store: Storage | undefined, key: string): string {
  try {
    return store?.getItem(key) ?? ''
  } catch {
    return ''
  }
}

function safeSet(store: Storage | undefined, key: string, value: string): void {
  try {
    if (value) store?.setItem(key, value)
    else store?.removeItem(key)
  } catch {
    // storage unavailable (private mode) — memory token still works
  }
}

export type TokenStore = 'memory' | 'session' | 'device'

export function getPickerToken(): string {
  return memoryToken || safeGet(typeof sessionStorage !== 'undefined' ? sessionStorage : undefined, TOKEN_SESSION_KEY) || safeGet(typeof localStorage !== 'undefined' ? localStorage : undefined, TOKEN_DEVICE_KEY)
}

export function storePickerToken(token: string, where: TokenStore): void {
  memoryToken = token
  safeSet(typeof sessionStorage !== 'undefined' ? sessionStorage : undefined, TOKEN_SESSION_KEY, '')
  safeSet(typeof localStorage !== 'undefined' ? localStorage : undefined, TOKEN_DEVICE_KEY, '')
  if (!token) return
  if (where === 'session') safeSet(typeof sessionStorage !== 'undefined' ? sessionStorage : undefined, TOKEN_SESSION_KEY, token)
  else if (where === 'device') safeSet(typeof localStorage !== 'undefined' ? localStorage : undefined, TOKEN_DEVICE_KEY, token)
}

export function clearPickerToken(): void {
  storePickerToken('', 'memory')
}
