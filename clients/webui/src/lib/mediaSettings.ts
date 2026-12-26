// Viewer-side media settings (vibe-topics #224/#228). Post media is hosted on
// the author's own host and loaded directly by the browser — never proxied —
// so a media host can see the reader's IP and fetch timing. The default is
// therefore click-to-load; auto-load is an explicit per-viewer opt-in.

const AUTOLOAD_KEY = 'topics.mediaAutoload'
const TRUSTED_KEY = 'topics.mediaTrustedHosts'

export type MediaAutoload = 'never' | 'trusted' | 'always'

export function getMediaAutoload(): MediaAutoload {
  const v = localStorage.getItem(AUTOLOAD_KEY)
  return v === 'always' || v === 'trusted' ? v : 'never'
}

export function setMediaAutoload(v: MediaAutoload): void {
  localStorage.setItem(AUTOLOAD_KEY, v)
}

export function getTrustedMediaHosts(): string[] {
  try {
    const raw = localStorage.getItem(TRUSTED_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length < 300)
  } catch {
    return []
  }
}

// normalizeMediaHostInput parses "myzone.b-cdn.net" or a full URL into the
// bare lowercase punycode hostname that URL.hostname produces, so stored
// entries always match what mediaHost() computes. Returns null on garbage.
export function normalizeMediaHostInput(input: string): string | null {
  const raw = input.trim()
  if (!raw || raw.length > 300) return null
  try {
    const u = new URL(raw.includes('://') ? raw : 'https://' + raw)
    if (u.protocol !== 'https:' || !u.hostname.includes('.')) return null
    return u.hostname.toLowerCase()
  } catch {
    return null
  }
}

export function addTrustedMediaHost(host: string): void {
  const h = normalizeMediaHostInput(host)
  if (!h) return
  const list = getTrustedMediaHosts()
  if (!list.includes(h)) {
    list.push(h)
    localStorage.setItem(TRUSTED_KEY, JSON.stringify(list))
  }
}

export function removeTrustedMediaHost(host: string): void {
  const h = host.trim().toLowerCase()
  localStorage.setItem(TRUSTED_KEY, JSON.stringify(getTrustedMediaHosts().filter((x) => x !== h)))
}

export function mediaHost(uri: string): string | null {
  try {
    const u = new URL(uri)
    if (u.protocol !== 'https:') return null
    return u.hostname.toLowerCase()
  } catch {
    return null
  }
}

// isPublicMediaHost is the client-side defense-in-depth host check (webui#103
// R1 m1): firehose records from other PDSes may not have passed the server
// check, and the browser's URL parser normalizes forms like 127.1 or
// 192.168.1.1. to plain addresses. Rejects loopback/private/link-local/CGNAT/
// reserved IPv4, the same for IPv6 (incl. NAT64/6to4/Teredo embedded IPv4),
// dotless names and internal suffixes. Matters most for viewers on "always".
export function isPublicMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (host.includes(':')) {
    // IPv6 literal (URL.hostname keeps brackets; strip them).
    const ip = host.replace(/^\[|\]$/g, '')
    const low = ip.toLowerCase()
    if (low === '::1' || low === '::') return false
    if (low.startsWith('fe80:') || low.startsWith('fe90:') || low.startsWith('fea0:') || low.startsWith('feb0:')) return false
    if (low.startsWith('fc') || low.startsWith('fd')) return false // ULA fc00::/7
    // Obsolete transition prefixes are rejected outright (6to4/Teredo store
    // the IPv4 at different bit offsets, and 4-in-6 is handled by the
    // caller's URL parser); NAT64 embeds it in the low 32 bits — check those.
    if (low.startsWith('2002:') || low.startsWith('2001:0:') || low.startsWith('::ffff:')) return false
    if (low.startsWith('64:ff9b:')) {
      const tail = low.slice('64:ff9b:'.length).split(':').filter(Boolean)
      const hex = tail.map((x) => x.padStart(4, '0')).join('')
      if (hex.length >= 8) {
        const last8 = hex.slice(-8)
        const bytes = [0, 1, 2, 3].map((i) => parseInt(last8.slice(i * 2, i * 2 + 2), 16))
        return !isBlockedV4(bytes[0], bytes[1], bytes[2])
      }
    }
    return true
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const [a, b, c] = v4.slice(1).map(Number)
    if (v4.slice(1).some((x) => Number(x) > 255)) return false
    return !isBlockedV4(a, b, c)
  }
  // Numeric-final-label shorthand (127.1, 0x7f.0.0.1): browsers parse as IPv4.
  const last = host.slice(host.lastIndexOf('.') + 1)
  if (/^\d+$/.test(last) || /^0x[0-9a-f]+$/i.test(last)) return false
  if (!host.includes('.')) return false // dotless = intranet name
  for (const s of ['.localhost', '.local', '.internal', '.lan', '.home', '.corp', '.home.arpa', '.invalid', '.test', '.example']) {
    if (host.endsWith(s)) return false
  }
  return true
}

function isBlockedV4(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 240) return true // reserved incl. broadcast
  return false
}

// shouldAutoload decides whether a media ref may load without a click.
// video/* never auto-loads unless the viewer chose "always" (large files,
// autoplay tracking); everything else follows the never/trusted/always
// setting, where "trusted" auto-loads only hosts the viewer allowlisted.
export function shouldAutoload(ref: { uri: string; mimeType: string }, autoload: MediaAutoload = getMediaAutoload()): boolean {
  if (autoload === 'always') return true
  const kind = (ref.mimeType || '').split('/')[0]
  if (kind === 'video' || kind === 'audio') return false
  if (autoload === 'never') return false
  const host = mediaHost(ref.uri)
  return host !== null && getTrustedMediaHosts().includes(host)
}
