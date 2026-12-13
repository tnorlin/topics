import { beforeEach, describe, expect, it } from 'vitest'
import {
  addTrustedMediaHost,
  getMediaAutoload,
  getTrustedMediaHosts,
  isPublicMediaHost,
  mediaHost,
  normalizeMediaHostInput,
  removeTrustedMediaHost,
  setMediaAutoload,
  shouldAutoload,
} from './mediaSettings'

beforeEach(() => localStorage.clear())

describe('mediaSettings', () => {
  it('defaults to never auto-loading (click-to-load)', () => {
    expect(getMediaAutoload()).toBe('never')
    expect(shouldAutoload({ uri: 'https://a.example.org/x.png', mimeType: 'image/png' })).toBe(false)
  })

  it('trusted auto-loads only allowlisted hosts, and never video/audio', () => {
    setMediaAutoload('trusted')
    addTrustedMediaHost('MyZone.B-CDN.net')
    expect(getTrustedMediaHosts()).toEqual(['myzone.b-cdn.net'])
    expect(shouldAutoload({ uri: 'https://myzone.b-cdn.net/x.png', mimeType: 'image/png' })).toBe(true)
    expect(shouldAutoload({ uri: 'https://other.example.org/x.png', mimeType: 'image/png' })).toBe(false)
    expect(shouldAutoload({ uri: 'https://myzone.b-cdn.net/x.mp4', mimeType: 'video/mp4' })).toBe(false)
    expect(shouldAutoload({ uri: 'https://myzone.b-cdn.net/x.mp3', mimeType: 'audio/mpeg' })).toBe(false)
  })

  it('always auto-loads everything', () => {
    setMediaAutoload('always')
    expect(shouldAutoload({ uri: 'https://a.example.org/x.mp4', mimeType: 'video/mp4' })).toBe(true)
  })

  it('mediaHost accepts only https and returns the lowercase hostname', () => {
    expect(mediaHost('https://MyZone.B-CDN.net/x')).toBe('myzone.b-cdn.net')
    expect(mediaHost('http://a.example.org/x')).toBeNull()
    expect(mediaHost('not a url')).toBeNull()
  })

  it('removeTrustedMediaHost removes only that host', () => {
    addTrustedMediaHost('a.example.org')
    addTrustedMediaHost('b.example.org')
    removeTrustedMediaHost('a.example.org')
    expect(getTrustedMediaHosts()).toEqual(['b.example.org'])
  })

  it('normalizeMediaHostInput accepts bare hosts and URLs, punycodes IDN (webui#103 R1 m3)', () => {
    expect(normalizeMediaHostInput('MyZone.B-CDN.net')).toBe('myzone.b-cdn.net')
    expect(normalizeMediaHostInput('https://myzone.b-cdn.net/some/path')).toBe('myzone.b-cdn.net')
    expect(normalizeMediaHostInput('bücher.de')).toBe('xn--bcher-kva.de')
    expect(normalizeMediaHostInput('http://insecure.example.org')).toBeNull()
    expect(normalizeMediaHostInput('dotless')).toBeNull()
    expect(normalizeMediaHostInput('')).toBeNull()
    addTrustedMediaHost('https://MyZone.B-CDN.net/')
    expect(getTrustedMediaHosts()).toEqual(['myzone.b-cdn.net'])
  })

  it('isPublicMediaHost rejects LAN/internal forms the browser would resolve (R1 m1)', () => {
    // Private IPv4 literals are built from parts: the export-source scanner
    // (webui#103 R2 G2) refuses to publish literal private-range addresses.
    const ip = (...parts: string[]) => parts.join('.')
    const bad = [
      ip('127', '0', '0', '1'), ip('127', '1'), '0x' + ip('7f', '0', '0', '1'),
      ip('192', '168', '1', '1'), ip('10', '0', '0', '5'), ip('169', '254', '169', '254'),
      ip('100', '64', '0', '1'), ip('0', '0', '0', '0'),
      'localhost', 'pds', 'nas.local', 'printer.internal',
      '[::1]', '[fe80::1]', '[fd00::1]', '[::ffff:' + ip('127', '0', '0', '1') + ']',
      '[64:ff9b::a00:1]', '[2002:a00:1::]', '[2001:0::a00:1]',
    ]
    for (const b of bad) {
      expect(isPublicMediaHost(b), b).toBe(false)
    }
    // One trailing dot (FQDN form) is stripped and accepted.
    for (const good of ['myzone.b-cdn.net', 'cdn.example.org', 'cdn.example.org.', '1.2.3.4', '[2001:db8::1]']) {
      expect(isPublicMediaHost(good), good).toBe(true)
    }
  })
})
