import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import pkgRaw from '../../package.json?raw'
import licenseRaw from '../../LICENSE?raw'
import { SOURCE_URL, WEBUI_VERSION } from './source'
import { SourceLink } from '../components/common'

afterEach(cleanup)

// vibe-topics #200: the link names the published source of exactly the
// running release: package.json's version, which a release tag must equal.
describe('source link', () => {
  const pkg = JSON.parse(pkgRaw) as { version: string; license: string }

  it('is the version from package.json, under its webui tag', () => {
    expect(WEBUI_VERSION).toBe(pkg.version)
    expect(SOURCE_URL).toBe(`https://github.com/tnorlin/topics/tree/webui-v${pkg.version}/clients/webui`)
  })

  it('declares the license the published source carries', () => {
    expect(pkg.license).toBe('AGPL-3.0-or-later')
    expect(licenseRaw).toContain('GNU AFFERO GENERAL PUBLIC LICENSE')
  })

  it('opens the source in a new tab, without an opener', () => {
    const { getByRole } = render(<SourceLink />)
    const a = getByRole('link')
    expect(a.getAttribute('href')).toBe(SOURCE_URL)
    expect(a.getAttribute('target')).toBe('_blank')
    expect(a.getAttribute('rel')).toBe('noopener noreferrer')
    expect(a.textContent).toContain(`v${pkg.version}`)
    expect(a.textContent).toContain('AGPL-3.0')
  })
})
