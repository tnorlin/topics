import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MediaAttachment } from './MediaAttachment'
import type { MediaRef } from '../types'

// vibe-topics #228: post media is hosted on the author's own host and loaded
// directly by the browser. Rendering must default to click-to-load (tracking:
// reader IP/timing otherwise visible to the media host), harden the embeds
// (https only, lazy, no-referrer, video preload=none), and honor the viewer
// auto-load setting.

afterEach(cleanup)
beforeEach(() => {
  localStorage.clear()
})

const img: MediaRef = {
  uri: 'https://myzone.b-cdn.net/pic.jpg',
  mimeType: 'image/jpeg',
  alt: 'a cat',
  width: 1920,
  height: 1080,
}

describe('MediaAttachment', () => {
  it('renders nothing without media', () => {
    const { container } = render(<MediaAttachment media={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it('click-to-load by default: no img until the button is clicked', () => {
    render(<MediaAttachment media={[img]} />)
    expect(document.querySelector('img')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /load image from myzone\.b-cdn\.net/ }))
    const el = document.querySelector('img') as HTMLImageElement
    expect(el.src).toBe(img.uri)
    expect(el.getAttribute('loading')).toBe('lazy')
    expect(el.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(el.alt).toBe('a cat')
    // jsdom 29 serializes a bare-number aspect-ratio as the CSS <ratio>
    // form "N / 1" on read-back (jsdom 26 kept the bare string); compare
    // the numeric value so the assertion holds on both.
    expect(parseFloat(el.style.aspectRatio)).toBe(1920 / 1080)
  })

  it('reserves the aspect-ratio box on the click-to-load placeholder', () => {
    render(<MediaAttachment media={[img]} />)
    const wrap = document.querySelector('.media-load-wrap') as HTMLElement
    // Same jsdom 29 "N / 1" normalization as above — compare numerically.
    expect(parseFloat(wrap.style.aspectRatio)).toBe(1920 / 1080)
    const btn = screen.getByRole('button')
    expect(btn.getAttribute('aria-label')).toContain('a cat')
  })

  it('drops internal/LAN hosts client-side too (defense in depth)', () => {
    // Private literals are built from parts (export-source scanner, webui#103 R2 G2).
    const ip = (...parts: string[]) => parts.join('.')
    for (const uri of ['https://' + ip('127', '0', '0', '1') + '/x.png', 'https://' + ip('192', '168', '1', '1') + './x.png', 'https://nas.local/x.png', 'https://pds/x.png', 'https://[64:ff9b::a00:1]/x.png']) {
      cleanup()
      render(<MediaAttachment media={[{ uri, mimeType: 'image/png' }]} />)
      expect(document.querySelector('img')).toBeNull()
      expect(document.querySelector('button')).toBeNull()
    }
  })

  it('auto-loads images from trusted hosts when the setting is trusted', () => {
    localStorage.setItem('topics.mediaAutoload', 'trusted')
    localStorage.setItem('topics.mediaTrustedHosts', JSON.stringify(['myzone.b-cdn.net']))
    render(<MediaAttachment media={[img]} />)
    expect(document.querySelector('img')).not.toBeNull()
  })

  it('never auto-loads video, even for trusted hosts; always does', () => {
    const vid: MediaRef = { uri: 'https://myzone.b-cdn.net/clip.mp4', mimeType: 'video/mp4' }
    localStorage.setItem('topics.mediaAutoload', 'trusted')
    localStorage.setItem('topics.mediaTrustedHosts', JSON.stringify(['myzone.b-cdn.net']))
    render(<MediaAttachment media={[vid]} />)
    expect(document.querySelector('video')).toBeNull()
    localStorage.setItem('topics.mediaAutoload', 'always')
    cleanup()
    render(<MediaAttachment media={[vid]} />)
    const v = document.querySelector('video') as HTMLVideoElement
    expect(v.getAttribute('preload')).toBe('none')
  })

  it('drops non-https URIs entirely', () => {
    render(<MediaAttachment media={[{ uri: 'javascript:alert(1)', mimeType: 'image/jpeg' }]} />)
    expect(document.querySelector('img')).toBeNull()
    expect(document.querySelector('button')).toBeNull()
  })

  it('tolerates a missing mimeType (no throw during render)', () => {
    render(<MediaAttachment media={[{ uri: 'https://myzone.b-cdn.net/x', mimeType: '' }]} />)
    expect(screen.getByRole('button', { name: /load media from myzone\.b-cdn\.net/ })).toBeTruthy()
  })
})
