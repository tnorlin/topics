import { useRef, useState } from 'react'
import type { MediaRef } from '../types'
import { mediaHost } from '../lib/mediaSettings'
import {
  MAX_MEDIA_REFS,
  clearPickerToken,
  fetchOEmbed,
  getPickerToken,
  isHLS,
  listFromSource,
  mimeFromPath,
  probeDimensions,
  probeMedia,
  storePickerToken,
  validateMediaRefDraft,
  type MediaRefDraft,
  type OEmbedResult,
  type TokenStore,
} from '../lib/mediaPicker'

// MediaPicker is the compose-side attachment picker (vibe-topics #228). All
// picker sources resolve to plain MediaRef references on the author's own
// host; the platform never sees media bytes. Sources: a pasted URL (probed
// for fetchability/content-length and measured for dimensions), a manifest
// URL (the CORS-friendly listing fallback), a storage listing fetched from
// the browser with a read-only token that NEVER leaves the browser, and an
// oEmbed page (YouTube / PeerTube) whose thumbnail becomes the image ref
// and whose page URL can fill the post's link field.
//
// Every button here is type="button": this component renders INSIDE the
// composer's <form>, and a submit-typed button would post the form
// (webui#105 R1 regression).
type Tab = 'url' | 'manifest' | 'token' | 'oembed'

const TABS: { id: Tab; label: string }[] = [
  { id: 'url', label: 'paste url' },
  { id: 'manifest', label: 'manifest' },
  { id: 'token', label: 'storage token' },
  { id: 'oembed', label: 'oembed' },
]

export function MediaPicker({
  media,
  onChange,
  onLinkUrl,
}: {
  media: MediaRef[]
  onChange: (next: MediaRef[]) => void
  onLinkUrl?: (url: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<Tab>('url')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notes, setNotes] = useState<string[]>([])
  // m5 (webui#107 R2): async handlers must read the LATEST media list, not
  // the prop captured by the render that created them — a ref updated on
  // every render.
  const mediaRef = useRef(media)
  mediaRef.current = media

  // paste-url tab
  const [urlInput, setUrlInput] = useState('')
  const [mimeInput, setMimeInput] = useState('')
  const [altInput, setAltInput] = useState('')
  // manifest tab
  const [manifestUrl, setManifestUrl] = useState('')
  const [manifestItems, setManifestItems] = useState<MediaRefDraft[] | null>(null)
  // storage-token tab — default store is memory (least at-rest exposure,
  // webui#107 R1 m4); sessionStorage/localStorage only on explicit choice
  const [listUrl, setListUrl] = useState('')
  const [tokenInput, setTokenInput] = useState(() => getPickerToken())
  const [tokenStore, setTokenStore] = useState<TokenStore>('memory')
  const [listItems, setListItems] = useState<MediaRefDraft[] | null>(null)
  // oembed tab
  const [oembedInput, setOembedInput] = useState('')
  const [oembed, setOembed] = useState<OEmbedResult | null>(null)

  function addRef(ref: MediaRef): boolean {
    if (mediaRef.current.length >= MAX_MEDIA_REFS) {
      setError(`at most ${MAX_MEDIA_REFS} media per post`)
      return false
    }
    setError(null)
    onChange([...mediaRef.current, ref])
    return true
  }

  function addDraft(d: MediaRefDraft): void {
    const v = validateMediaRefDraft(d)
    if (v.error) {
      setError(`${d.uri}: ${v.error}`)
      return
    }
    if (v.ref) addRef(v.ref)
  }

  // Paste-url: validate client-side (same rules the server enforces), then
  // probe fetchability/content-length and measure dimensions. HLS playlists
  // are rejected with a pointer to the file or the page link instead.
  async function addPasted(): Promise<void> {
    setBusy(true)
    setError(null)
    setNotes([])
    // n3/m5 (webui#107 R1/R2): the probe + dimension round-trip can take
    // seconds; if the attachment list changed meanwhile (chip removed, post
    // sent and the composer cleared), drop this result instead of
    // resurrecting it. Compare through mediaRef — the render-closure `media`
    // would always equal the snapshot.
    const snapshot = mediaRef.current
    try {
      let mime = mimeInput.trim()
      if (!mime) {
        try {
          mime = mimeFromPath(new URL(urlInput.trim().includes('://') ? urlInput.trim() : 'https://' + urlInput.trim()).pathname) ?? ''
        } catch {
          mime = ''
        }
      }
      if (isHLS(urlInput, mime)) {
        setError('HLS playlists (.m3u8) can\'t be attached directly — only image/video/audio files are allowed and most browsers can\'t play HLS natively. Attach the video file, or use the page as the link URL (oembed tab).')
        return
      }
      const v = validateMediaRefDraft({ uri: urlInput, mimeType: mime, alt: altInput })
      if (v.error || !v.ref) {
        setError(v.error ?? 'invalid media reference')
        return
      }
      const ref = { ...v.ref }
      const probe = await probeMedia(ref.uri)
      const dims = await probeDimensions(ref.uri, ref.mimeType)
      if (dims.width > 0 && dims.height > 0) {
        ref.width = dims.width
        ref.height = dims.height
      }
      const nextNotes: string[] = []
      if (!probe.ok) {
        // n2: if the media actually loaded (real dimensions), viewers can
        // load it too — only the CORS-dependent checks (content-type probe,
        // sha256 "verified" marker) are unavailable.
        nextNotes.push(
          dims.width > 0
            ? 'your host does not send CORS headers — viewers can still load it (img/video tags are not CORS-restricted), but the content-type probe and the optional sha256 "verified" marker won\'t work'
            : 'could not fetch it from this browser (CORS or network) — make sure it is publicly fetchable, or viewers will see a broken embed',
        )
      } else {
        if (probe.contentType) {
          const probedKind = probe.contentType.split('/')[0].split(';')[0].trim()
          const refKind = ref.mimeType.split('/')[0]
          if (probedKind !== refKind && probedKind !== 'application' /* octet-stream etc. */) {
            nextNotes.push(`the host reports content-type "${probe.contentType}" but the ref says ${ref.mimeType} — viewers' players key off the ref`)
          }
        }
        if (probe.contentLength && ref.mimeType.startsWith('video/') && probe.contentLength > 50 * 1024 * 1024) {
          nextNotes.push(`large video (~${Math.round(probe.contentLength / 1024 / 1024)} MB) — viewers load it from your host on click`)
        }
      }
      if (mediaRef.current !== snapshot) {
        setNotes(['attachments changed while this was being checked — not added'])
        return
      }
      setNotes(nextNotes)
      if (addRef(ref)) {
        setUrlInput('')
        setMimeInput('')
        setAltInput('')
      }
    } finally {
      setBusy(false)
    }
  }

  async function loadManifest(): Promise<void> {
    setBusy(true)
    setError(null)
    setManifestItems(null)
    try {
      setManifestItems(await listFromSource(manifestUrl, ''))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'manifest fetch failed')
    } finally {
      setBusy(false)
    }
  }

  // Storage-token: the token goes only to the list URL entered here, from
  // this browser — never to the platform. Persisted per the chosen store
  // (memory / this tab / explicit remember-on-device opt-in).
  async function loadList(): Promise<void> {
    setBusy(true)
    setError(null)
    setListItems(null)
    try {
      storePickerToken(tokenInput, tokenStore)
      setListItems(await listFromSource(listUrl, tokenInput.trim()))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'list fetch failed')
    } finally {
      setBusy(false)
    }
  }

  async function loadOEmbed(): Promise<void> {
    setBusy(true)
    setError(null)
    setOembed(null)
    try {
      setOembed(await fetchOEmbed(oembedInput))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'oEmbed fetch failed')
    } finally {
      setBusy(false)
    }
  }

  const atCap = media.length >= MAX_MEDIA_REFS

  return (
    <div className="media-picker">
      <button
        type="button"
        className="secondary media-picker-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {media.length > 0 ? `media (${media.length}/${MAX_MEDIA_REFS}) ▾` : 'attach media ▾'}
      </button>
      {open && (
        <div
          className="media-picker-panel"
          onKeyDown={(e) => {
            // M1 (webui#107 R1): the picker renders inside the composer
            // <form>, whose submit button makes Enter in ANY input an
            // implicit form submission — the post would go out without the
            // attachment being added (the #105 bug class, but publishing).
            // Swallow Enter in picker inputs instead (IME-safe).
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.target instanceof HTMLInputElement) {
              e.preventDefault()
            }
          }}
        >
          <div className="media-picker-tabs" role="tablist">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={tab === t.id ? 'active' : ''}
                onClick={() => {
                  setTab(t.id)
                  setError(null)
                }}
              >
                {t.label}
              </button>
            ))}
          </div>

          {tab === 'url' && (
            <div className="media-picker-tab">
              <input
                placeholder="media url — https://your-host/…"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                inputMode="url"
              />
              <input
                placeholder="mime type (auto-detected from the extension)"
                value={mimeInput}
                onChange={(e) => setMimeInput(e.target.value)}
              />
              <input
                placeholder="alt text (optional)"
                value={altInput}
                onChange={(e) => setAltInput(e.target.value)}
              />
              <button type="button" disabled={busy || !urlInput.trim()} onClick={() => void addPasted()}>
                {busy ? 'checking…' : 'check & add'}
              </button>
            </div>
          )}

          {tab === 'manifest' && (
            <div className="media-picker-tab">
              <input
                placeholder="manifest url — https://your-host/media.json"
                value={manifestUrl}
                onChange={(e) => setManifestUrl(e.target.value)}
                inputMode="url"
              />
              <button type="button" disabled={busy || !manifestUrl.trim()} onClick={() => void loadManifest()}>
                {busy ? 'loading…' : 'load manifest'}
              </button>
              {manifestItems && (
                <ul className="media-picker-items">
                  {manifestItems.map((d, i) => (
                    <li key={d.uri + '#' + i}>
                      <span className="media-item-uri">{d.uri}</span>
                      <button type="button" disabled={atCap} onClick={() => addDraft(d)}>
                        add
                      </button>
                    </li>
                  ))}
                  {manifestItems.length === 0 && <li className="empty">no media entries in the manifest</li>}
                </ul>
              )}
            </div>
          )}

          {tab === 'token' && (
            <div className="media-picker-tab">
              <input
                placeholder="list url — https://bucket.your-host/?list-type=2… or a manifest"
                value={listUrl}
                onChange={(e) => setListUrl(e.target.value)}
                inputMode="url"
              />
              <input
                type="password"
                placeholder="read-only token (stays in your browser)"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                autoComplete="off"
              />
              <label className="media-token-store">
                keep token:{' '}
                <select value={tokenStore} onChange={(e) => setTokenStore(e.target.value as TokenStore)}>
                  <option value="memory">this page only</option>
                  <option value="session">this tab</option>
                  <option value="device">remember on this device (opt-in)</option>
                </select>
              </label>
              <div className="media-picker-row">
                <button type="button" disabled={busy || !listUrl.trim()} onClick={() => void loadList()}>
                  {busy ? 'listing…' : 'list media'}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={!tokenInput}
                  onClick={() => {
                    clearPickerToken()
                    setTokenInput('')
                  }}
                >
                  forget token
                </button>
              </div>
              <p className="hint">
                the token is sent only to the list URL above, from your browser — never to the platform.
                revoke it at your storage provider any time; a revoked token simply stops listing.
                note: plain S3/R2/GCS listings authenticate with SigV4, not a Bearer header — this works
                for publicly listable buckets or a gateway that accepts Bearer; otherwise use the
                manifest tab.
              </p>
              {listItems && (
                <ul className="media-picker-items">
                  {listItems.map((d, i) => (
                    <li key={d.uri + '#' + i}>
                      <span className="media-item-uri">{d.uri}</span>
                      <button type="button" disabled={atCap} onClick={() => addDraft(d)}>
                        add
                      </button>
                    </li>
                  ))}
                  {listItems.length === 0 && <li className="empty">no objects listed</li>}
                </ul>
              )}
            </div>
          )}

          {tab === 'oembed' && (
            <div className="media-picker-tab">
              <input
                placeholder="video page url — youtube.com/watch?v=… or a PeerTube /videos/… link"
                value={oembedInput}
                onChange={(e) => setOembedInput(e.target.value)}
                inputMode="url"
              />
              <button type="button" disabled={busy || !oembedInput.trim()} onClick={() => void loadOEmbed()}>
                {busy ? 'fetching…' : 'fetch oembed'}
              </button>
              {oembed && (
                <div className="media-oembed-result">
                  {oembed.thumbnail && (
                    <img className="media-oembed-thumb" src={oembed.thumbnail.uri} alt={oembed.thumbnail.alt ?? ''} referrerPolicy="no-referrer" />
                  )}
                  <p className="hint">
                    {[oembed.title, oembed.author].filter(Boolean).join(' — ') || oembed.pageUrl}
                  </p>
                  <div className="media-picker-row">
                    {oembed.thumbnail && (
                      <button type="button" disabled={atCap} onClick={() => addRef(oembed.thumbnail!)}>
                        attach thumbnail
                      </button>
                    )}
                    {onLinkUrl && (
                      <button type="button" onClick={() => onLinkUrl(oembed.pageUrl)}>
                        use page as link
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          <p className="hint">
            media is served directly from your host to every viewer — the platform never proxies it, and viewers'
            browsers contact your host. it must stay publicly fetchable: making it private later breaks the post.
            manifest/token entries are attached as listed, without a probe or measured dimensions (no aspect box).
          </p>
        </div>
      )}
      {media.length > 0 && (
        <ul className="media-chips">
          {media.map((m, i) => (
            <li key={`${m.uri}#${i}`} className="media-chip">
              <span className="media-chip-label">
                {mediaHost(m.uri) ?? m.uri} · {m.mimeType}
                {m.width && m.height ? ` · ${m.width}×${m.height}` : ''}
              </span>
              <button type="button" onClick={() => onChange(media.filter((_, j) => j !== i))}>
                remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="hint-error">{error}</p>}
      {notes.length > 0 && (
        <ul className="media-notes">
          {notes.map((n, i) => (
            <li key={i} className="hint">
              {n}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
