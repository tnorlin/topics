// MediaAttachment renders a post's media references (vibe-topics #224/#228).
// Media lives on the AUTHOR's host and is loaded directly by the browser —
// the platform never proxies it — so every embed here is hardened against
// tracking and probing: click-to-load by default (viewer setting), img
// loading=lazy referrerpolicy=no-referrer, video preload=none, and only
// https URIs (the server validates too, but the optimistic post uses raw
// input, and React does not block javascript: srcs).
import { useState } from 'react'
import type { MediaRef } from '../types'
import { isPublicMediaHost, mediaHost, shouldAutoload } from '../lib/mediaSettings'

// safeURI: https only, and the host must be public (defense in depth —
// firehose records from other PDSes may not have passed the server check;
// the browser's URL parser normalizes 127.1 / 192.168.1.1. to addresses).
function safeURI(uri: string): string | undefined {
  try {
    const u = new URL(uri)
    if (u.protocol !== 'https:' || !isPublicMediaHost(u.hostname)) return undefined
    return u.toString()
  } catch {
    return undefined
  }
}

function MediaItem({ item: ref }: { item: MediaRef }) {
  const [loaded, setLoaded] = useState(() => shouldAutoload(ref))
  const uri = safeURI(ref.uri)
  if (!uri) return null
  const host = mediaHost(ref.uri) ?? ref.uri
  const kind = (ref.mimeType || '').split('/')[0]
  const ratio = ref.width && ref.height ? ref.width / ref.height : 0
  const style = ratio > 0 ? ({ aspectRatio: String(ratio) } as React.CSSProperties) : undefined
  if (!loaded) {
    // The placeholder reserves the aspect-ratio box so the layout does not
    // jump on load, and carries the alt text for screen readers.
    return (
      <div className="media-load-wrap" style={style}>
        <button
          type="button"
          className="media-load"
          onClick={() => setLoaded(true)}
          aria-label={ref.alt ? `load ${kind || 'media'} from ${host}: ${ref.alt}` : `load ${kind || 'media'} from ${host}`}
        >
          load {kind || 'media'} from {host}
        </button>
      </div>
    )
  }
  // No referrerPolicy attribute on video/audio (not in the React types and
  // not universally supported); the Referrer-Policy: no-referrer response
  // header set by frontend-engine covers those fetches.
  if (kind === 'video') {
    return (
      <video className="media-embed" controls preload="none" style={style}>
        <source src={uri} type={ref.mimeType} />
      </video>
    )
  }
  if (kind === 'audio') {
    return (
      <audio className="media-embed" controls preload="none">
        <source src={uri} type={ref.mimeType} />
      </audio>
    )
  }
  // image/* and anything else renders as an image; unknown types still get
  // click-to-load + no-referrer, so a hostile host can't probe silently.
  return (
    <img
      className="media-embed"
      src={uri}
      alt={ref.alt ?? ''}
      loading="lazy"
      referrerPolicy="no-referrer"
      style={style}
    />
  )
}

export function MediaAttachment({ media }: { media?: MediaRef[] }) {
  if (!media || media.length === 0) return null
  return (
    <div className="media-attachment">
      {media.map((ref, i) => (
        <MediaItem key={`${ref.uri}#${i}`} item={ref} />
      ))}
    </div>
  )
}
