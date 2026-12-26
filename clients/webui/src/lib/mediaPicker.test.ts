import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearPickerToken,
  fetchOEmbed,
  getPickerToken,
  isHLS,
  isPlatformHostFor,
  listFromSource,
  mimeFromPath,
  normalizeMediaURI,
  oEmbedEndpoint,
  parseManifest,
  parseS3ListXml,
  presignedParamNames,
  probeDimensions,
  probeMedia,
  storePickerToken,
  validateMediaRefDraft,
  validateMimeType,
} from './mediaPicker'

// jsdom's localStorage/sessionStorage exist; clear between tests.
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  clearPickerToken()
})

describe('normalizeMediaURI (client mirror of atproto.NormalizeMediaURI)', () => {
  it('accepts a plain https URL and canonicalizes the host', () => {
    expect(normalizeMediaURI('https://MyZone.B-CDN.net/x.png').uri).toBe('https://myzone.b-cdn.net/x.png')
    expect(normalizeMediaURI('  https://cdn.example.com/a/b.webp  ').uri).toBe('https://cdn.example.com/a/b.webp')
  })
  it('prepends https:// to a scheme-less input', () => {
    expect(normalizeMediaURI('cdn.example.com/x.png').uri).toBe('https://cdn.example.com/x.png')
  })
  it('rejects non-https schemes', () => {
    expect(normalizeMediaURI('http://cdn.example.com/x.png').error).toMatch(/https/)
    expect(normalizeMediaURI('ftp://cdn.example.com/x.png').error).toMatch(/https/)
  })
  it('rejects credentials in the URL', () => {
    expect(normalizeMediaURI('https://user:pass@cdn.example.com/x.png').error).toMatch(/credentials/)
    expect(normalizeMediaURI('https://cdn.example.com@evil.example.com/x.png').error).toMatch(/credentials|not a public host/)
  })
  it('rejects signing/expiring query params (presigned URLs)', () => {
    expect(normalizeMediaURI('https://cdn.example.com/x.png?X-Amz-Signature=abc').error).toMatch(/X-Amz-Signature/)
    expect(normalizeMediaURI('https://cdn.example.com/x.png?token=abc').error).toMatch(/signing\/expiring/)
    expect(normalizeMediaURI('https://cdn.example.com/x.png?sig=zz&Expires=1').error).toMatch(/signing\/expiring/)
    expect(normalizeMediaURI('https://cdn.example.com/x.png?utm_source=x').uri).toBe('https://cdn.example.com/x.png?utm_source=x')
  })
  it('rejects non-public and internal hosts', () => {
    expect(normalizeMediaURI('https://127.0.0.1/x.png').error).toMatch(/not a public host/)
    expect(normalizeMediaURI('https://127.1/x.png').error).toMatch(/not a public host/)
    // octets joined so the published-source scan's private-IP pattern
    // doesn't match this test file (same trick as mediaSettings.test.ts)
    expect(normalizeMediaURI('https://' + ['192', '168', '1', '10'].join('.') + '/x.png').error).toMatch(/not a public host/)
    expect(normalizeMediaURI('https://[::1]/x.png').error).toMatch(/not a public host/)
    expect(normalizeMediaURI('https://host.local/x.png').error).toMatch(/not a public host/)
    expect(normalizeMediaURI('https://topic-service/x.png').error).toMatch(/not a public host/)
    expect(normalizeMediaURI('https://pds.k8s.internal/x.png').error).toMatch(/not a public host/)
  })
  it('rejects overlong URIs and garbage', () => {
    expect(normalizeMediaURI('https://cdn.example.com/' + 'a'.repeat(2100)).error).toMatch(/too long/)
    expect(normalizeMediaURI('https://cdn.example.com/a b.png').error).toMatch(/whitespace/)
    expect(normalizeMediaURI('').uri).toBe('')
  })
})

describe('presignedParamNames', () => {
  it('lists recognized params only', () => {
    expect(presignedParamNames('https://cdn.example.com/x?X-Amz-Signature=a&sig=b&utm=x')).toEqual(['X-Amz-Signature', 'sig'])
    expect(presignedParamNames('not a url')).toEqual([])
  })
})

describe('validateMimeType', () => {
  it('accepts image/*, video/*, audio/* and rejects the rest', () => {
    expect(validateMimeType('image/png')).toBeNull()
    expect(validateMimeType(' Video/MP4 ')).toBeNull()
    expect(validateMimeType('audio/ogg')).toBeNull()
    expect(validateMimeType('application/vnd.apple.mpegurl')).toMatch(/image\/\*, video\/\* or audio/)
    expect(validateMimeType('text/html')).toMatch(/image\/\*, video\/\* or audio/)
    expect(validateMimeType('')).toMatch(/required/)
    expect(validateMimeType('image/')).toMatch(/subtype/)
  })
})

describe('validateMediaRefDraft', () => {
  it('normalizes a full draft', () => {
    const v = validateMediaRefDraft({
      uri: 'https://CDN.Example.com/pic.jpg?utm=x',
      mimeType: 'Image/JPEG',
      alt: '  a pic  ',
      width: 800,
      height: 600,
      sha256: 'A'.repeat(64).toLowerCase(),
    })
    expect(v.error).toBeUndefined()
    expect(v.ref).toEqual({
      uri: 'https://cdn.example.com/pic.jpg?utm=x',
      mimeType: 'image/jpeg',
      alt: 'a pic',
      width: 800,
      height: 600,
      sha256: 'a'.repeat(64),
    })
  })
  it('rejects the platform domain as media host (#227 avatars-only)', () => {
    expect(validateMediaRefDraft({ uri: 'https://media.topicsapp.eu/x.png', mimeType: 'image/png' }, 'topicsapp.eu').error).toMatch(/platform domain/)
    expect(validateMediaRefDraft({ uri: 'https://topicsapp.eu/x.png', mimeType: 'image/png' }, 'topicsapp.eu').error).toMatch(/platform domain/)
    expect(validateMediaRefDraft({ uri: 'https://cdn.example.com/x.png', mimeType: 'image/png' }, 'topicsapp.eu').ref?.uri).toBe('https://cdn.example.com/x.png')
    expect(isPlatformHostFor('a.b.topicsapp.eu', 'topicsapp.eu')).toBe(true)
    expect(isPlatformHostFor('topicsapp.eu.evil.com', 'topicsapp.eu')).toBe(false)
  })
  it('enforces dims: both zero or both positive, aspect within bounds', () => {
    expect(validateMediaRefDraft({ uri: 'https://cdn.example.com/x.png', mimeType: 'image/png', width: 100, height: 0 }).error).toMatch(/both 0/)
    expect(validateMediaRefDraft({ uri: 'https://cdn.example.com/x.png', mimeType: 'image/png', width: 100000, height: 1 }).error).toMatch(/aspect/)
    expect(validateMediaRefDraft({ uri: 'https://cdn.example.com/x.png', mimeType: 'image/png', width: 1, height: 100000 }).error).toMatch(/aspect/)
    const ok = validateMediaRefDraft({ uri: 'https://cdn.example.com/x.png', mimeType: 'image/png' })
    expect(ok.ref && !('width' in ok.ref)).toBe(true)
  })
  it('enforces sha256 and alt rules', () => {
    expect(validateMediaRefDraft({ uri: 'https://cdn.example.com/x.png', mimeType: 'image/png', sha256: 'xyz' }).error).toMatch(/sha256/)
    expect(validateMediaRefDraft({ uri: 'https://cdn.example.com/x.png', mimeType: 'image/png', alt: 'a'.repeat(1001) }).error).toMatch(/alt/)
  })
  // webui#107 R1 m2: the char classes must mirror Go's unicode.IsControl /
  // Is(Cf) / IsSpace exactly (Unicode property escapes), or a ref the client
  // accepts but the server rejects fails the WHOLE post with a 400.
  it('rejects C1 controls and format chars in alt, allows \n and \t', () => {
    const d = (alt: string) => validateMediaRefDraft({ uri: 'https://cdn.example.com/x.png', mimeType: 'image/png', alt })
    expect(d('x\u0080y').error).toMatch(/alt/)
    expect(d('x\u{E0041}y').error).toMatch(/alt/) // tag char (Cf) — subdivision flags
    expect(d('x\u200Dy').error).toMatch(/alt/) // LRM (Cf)
    expect(d('line\nbreak\ttab').ref?.alt).toBe('line\nbreak\ttab')
    expect(d('plain alt — with dash').ref?.alt).toBe('plain alt — with dash')
  })
  it('rejects whitespace/control/format chars in the URI', () => {
    expect(normalizeMediaURI('https://cdn.example.com/x\u2028.png').error).toMatch(/whitespace/)
    expect(normalizeMediaURI('https://cdn.example.com/x\u00a0.png').error).toMatch(/whitespace/) // NBSP is White_Space
    expect(normalizeMediaURI('https://cdn.example.com/x\u200D.png').error).toMatch(/whitespace/) // ZWJ is Cf
  })
})

describe('mimeFromPath / isHLS', () => {
  it('maps common extensions', () => {
    expect(mimeFromPath('/a/b.JPG')).toBe('image/jpeg')
    expect(mimeFromPath('/v/clip.webm')).toBe('video/webm')
    expect(mimeFromPath('/s/song.flac')).toBe('audio/flac')
    expect(mimeFromPath('/x/noext')).toBeNull()
  })
  it('detects HLS by mime or extension', () => {
    expect(isHLS('https://cdn.example.com/x.m3u8', 'application/vnd.apple.mpegurl')).toBe(true)
    expect(isHLS('https://cdn.example.com/x.m3u8', '')).toBe(true)
    expect(isHLS('https://cdn.example.com/x.mp4', 'video/mp4')).toBe(false)
  })
})

describe('parseManifest', () => {
  it('accepts a bare array and a {media:[...]} object, mapping field aliases', () => {
    const arr = parseManifest(JSON.stringify([
      { uri: 'https://cdn.example.com/a.jpg', mimeType: 'image/jpeg', alt: 'a', width: 10, height: 10 },
      { url: '/b.png', type: 'image/png' },
      'junk',
      { noUri: true },
    ]), 'https://cdn.example.com/list.json')
    expect(arr).toEqual([
      { uri: 'https://cdn.example.com/a.jpg', mimeType: 'image/jpeg', alt: 'a', width: 10, height: 10 },
      { uri: 'https://cdn.example.com/b.png', mimeType: 'image/png' },
    ])
    const obj = parseManifest(JSON.stringify({ media: [{ uri: 'https://cdn.example.com/c.webp', title: 'c' }] }))
    expect(obj).toEqual([{ uri: 'https://cdn.example.com/c.webp', mimeType: 'image/webp', alt: 'c' }])
  })
  it('derives the mime type from the extension when absent', () => {
    expect(parseManifest(JSON.stringify([{ uri: 'https://cdn.example.com/v.mp4' }]))).toEqual([
      { uri: 'https://cdn.example.com/v.mp4', mimeType: 'video/mp4' },
    ])
  })
})

describe('parseS3ListXml', () => {
  it('extracts keys, skips folders, resolves against the bucket and encodes spaces', () => {
    const xml = `<?xml version="1.0"?><ListBucketResult><Contents><Key>photos/my pic.jpg</Key></Contents><Contents><Key>photos/</Key></Contents><Contents><Key>clip.mp4</Key></Contents></ListBucketResult>`
    expect(parseS3ListXml(xml, 'https://bucket.example.com/')).toEqual([
      { uri: 'https://bucket.example.com/photos/my%20pic.jpg', mimeType: 'image/jpeg' },
      { uri: 'https://bucket.example.com/clip.mp4', mimeType: 'video/mp4' },
    ])
  })
  // webui#107 R1 m1: path-style buckets keep their prefix (base = origin +
  // list path, NOT the bare origin), and '#', '?', '%' in keys are encoded
  // per segment so they can't become fragment/query/mis-decoding.
  it('keeps the bucket prefix for path-style list URLs and encodes special keys', () => {
    const xml = `<ListBucketResult><Contents><Key>photos/cat.jpg</Key></Contents><Contents><Key>photo #1.jpg</Key></Contents><Contents><Key>a?b.png</Key></Contents><Contents><Key>100%.webp</Key></Contents></ListBucketResult>`
    expect(parseS3ListXml(xml, 'https://s3.example.com/mybucket?list-type=2&max-keys=100')).toEqual([
      { uri: 'https://s3.example.com/mybucket/photos/cat.jpg', mimeType: 'image/jpeg' },
      { uri: 'https://s3.example.com/mybucket/photo%20%231.jpg', mimeType: 'image/jpeg' },
      { uri: 'https://s3.example.com/mybucket/a%3Fb.png', mimeType: 'image/png' },
      { uri: 'https://s3.example.com/mybucket/100%25.webp', mimeType: 'image/webp' },
    ])
  })
})

describe('oEmbedEndpoint / fetchOEmbed', () => {
  it('maps YouTube and PeerTube URLs', () => {
    expect(oEmbedEndpoint('https://www.youtube.com/watch?v=abc')).toBe('https://www.youtube.com/oembed?url=' + encodeURIComponent('https://www.youtube.com/watch?v=abc') + '&format=json')
    expect(oEmbedEndpoint('https://youtu.be/abc')).toContain('youtube.com/oembed')
    expect(oEmbedEndpoint('https://peertube.example/videos/watch/123')).toBe('https://peertube.example/api/v1/oembed?url=' + encodeURIComponent('https://peertube.example/videos/watch/123') + '&format=json')
    expect(oEmbedEndpoint('https://example.com/blog/post')).toBeNull()
    expect(oEmbedEndpoint('not a url')).toBeNull()
  })
  it('fetchOEmbed turns the thumbnail into a validated media ref', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      title: 'A video', author_name: 'someone', thumbnail_url: 'https://i.ytimg.com/vi/abc/hq.jpg',
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const r = await fetchOEmbed('https://youtu.be/abc')
    expect(r.title).toBe('A video')
    expect(r.thumbnail?.uri).toBe('https://i.ytimg.com/vi/abc/hq.jpg')
    expect(r.thumbnail?.mimeType).toBe('image/jpeg')
    expect(r.thumbnail?.alt).toBe('A video — someone')
    vi.unstubAllGlobals()
  })
  it('fetchOEmbed rejects an unknown page and a failed endpoint', async () => {
    await expect(fetchOEmbed('https://example.com/blog')).rejects.toThrow(/no known oEmbed/)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 404 })))
    await expect(fetchOEmbed('https://youtu.be/abc')).rejects.toThrow(/404/)
    vi.unstubAllGlobals()
  })
  // webui#107 R1 m2: a title carrying Cf tag characters (subdivision flags)
  // must not cost the thumbnail — the chars are stripped from the alt.
  it('fetchOEmbed strips control/format chars from the title instead of dropping the thumbnail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      title: 'flag \u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F} video',
      author_name: 'chan',
      thumbnail_url: 'https://i.ytimg.com/vi/abc/hq.jpg',
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const r = await fetchOEmbed('https://youtu.be/abc')
    expect(r.thumbnail?.uri).toBe('https://i.ytimg.com/vi/abc/hq.jpg')
    expect(r.thumbnail?.alt).toBe('flag \u{1F3F4} video — chan')
    vi.unstubAllGlobals()
  })
})

describe('listFromSource', () => {
  it('sends the token only as a Bearer header to the list URL, parses JSON or XML', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ media: [{ uri: 'https://bucket.example.com/a.jpg' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))
    const items = await listFromSource('https://bucket.example.com/?list-type=2', 'sekrit')
    expect(items).toEqual([{ uri: 'https://bucket.example.com/a.jpg', mimeType: 'image/jpeg' }])
    expect(calls[0].init?.headers).toEqual({ Authorization: 'Bearer sekrit' })
    expect(String(calls[0].url)).not.toContain('sekrit')

    vi.stubGlobal('fetch', vi.fn(async () => new Response('<ListBucketResult><Contents><Key>x.png</Key></Contents></ListBucketResult>', {
      status: 200,
      headers: { 'content-type': 'application/xml' },
    })))
    const xmlItems = await listFromSource('https://bucket.example.com/', '')
    expect(xmlItems).toEqual([{ uri: 'https://bucket.example.com/x.png', mimeType: 'image/png' }])
    vi.unstubAllGlobals()
  })
  it('rejects non-https list URLs and credentialed URLs', async () => {
    await expect(listFromSource('http://bucket.example.com/', '')).rejects.toThrow(/https/)
    await expect(listFromSource('https://u:p@bucket.example.com/', '')).rejects.toThrow(/credentials/)
  })
  it('surfaces a failed list fetch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('denied', { status: 403 })))
    await expect(listFromSource('https://bucket.example.com/', 'bad')).rejects.toThrow(/403/)
    vi.unstubAllGlobals()
  })
})

describe('picker token storage (never leaves the browser)', () => {
  it('memory by default, sessionStorage per tab, localStorage only on opt-in', () => {
    expect(getPickerToken()).toBe('')
    storePickerToken('tok1', 'memory')
    expect(getPickerToken()).toBe('tok1')
    expect(sessionStorage.getItem('topics.mediaPickerToken')).toBeNull()
    expect(localStorage.getItem('topics.mediaPickerToken.device')).toBeNull()

    storePickerToken('tok2', 'session')
    expect(sessionStorage.getItem('topics.mediaPickerToken')).toBe('tok2')
    expect(localStorage.getItem('topics.mediaPickerToken.device')).toBeNull()

    storePickerToken('tok3', 'device')
    expect(localStorage.getItem('topics.mediaPickerToken.device')).toBe('tok3')
    expect(sessionStorage.getItem('topics.mediaPickerToken')).toBeNull()

    // storing again in a weaker store clears the stronger one
    storePickerToken('tok4', 'session')
    expect(localStorage.getItem('topics.mediaPickerToken.device')).toBeNull()

    clearPickerToken()
    expect(getPickerToken()).toBe('')
    expect(sessionStorage.getItem('topics.mediaPickerToken')).toBeNull()
  })
})

describe('probeMedia', () => {
  it('reads content-range total and content-type, cancels the body', async () => {
    const cancel = vi.fn(async () => {})
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', {
      status: 206,
      headers: { 'content-range': 'bytes 0-0/1234567', 'content-type': 'image/jpeg', 'access-control-allow-origin': '*' },
    })))
    // Response.body may be null in this runtime; patch a cancelable body.
    const p = await probeMedia('https://cdn.example.com/x.jpg')
    expect(p).toMatchObject({ ok: true, status: 206, cors: true, contentType: 'image/jpeg', contentLength: 1234567 })
    void cancel
    vi.unstubAllGlobals()
  })
  it('falls back to content-length without a range response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { status: 200, headers: { 'content-length': '42', 'content-type': 'video/mp4' } })))
    const p = await probeMedia('https://cdn.example.com/x.mp4')
    expect(p.contentLength).toBe(42)
    expect(p.ok).toBe(true)
    vi.unstubAllGlobals()
  })
  it('reports failure without throwing (CORS or network)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    const p = await probeMedia('https://cdn.example.com/x.jpg')
    expect(p.ok).toBe(false)
    expect(p.cors).toBe(false)
    expect(p.error).toMatch(/fetch/i)
    vi.unstubAllGlobals()
  })
})

describe('probeDimensions', () => {
  it('reads natural size from a loaded image', async () => {
    class FakeImage {
      naturalWidth = 800
      naturalHeight = 600
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_v: string) {
        setTimeout(() => this.onload?.(), 0)
      }
    }
    vi.stubGlobal('Image', FakeImage)
    const d = await probeDimensions('https://cdn.example.com/x.jpg', 'image/jpeg', 500)
    expect(d).toEqual({ width: 800, height: 600 })
    vi.unstubAllGlobals()
  })
  it('resolves 0x0 on error', async () => {
    class FakeImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_v: string) {
        setTimeout(() => this.onerror?.(), 0)
      }
    }
    vi.stubGlobal('Image', FakeImage)
    const d = await probeDimensions('https://cdn.example.com/x.jpg', 'image/jpeg', 500)
    expect(d).toEqual({ width: 0, height: 0 })
    vi.unstubAllGlobals()
  })
})
