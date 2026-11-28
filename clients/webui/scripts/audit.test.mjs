import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALLOWLIST, evaluate, ghsaId, partition } from './audit.mjs'

const advisory = (id) => ({ url: `https://github.com/advisories/${id}`, title: id })

const metadata = (v) => ({ vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, ...v } })

// The real 2026-11-17 shape after the eslint 10.15.0 / typescript-eslint
// 8.73.0 bump: picomatch is the allowlisted leaf; fdir/tinyglobby/vite/vitest
// reach it through string refs (indirect via). minimatch is gone (fixed in
// 11.0.1, W49) and must NOT be allowlisted.
const picomatchTree = {
  picomatch: { severity: 'high', via: [advisory('GHSA-fc5q-39xc-vjpf')] },
  fdir: { severity: 'high', via: ['picomatch'] },
  tinyglobby: { severity: 'high', via: ['fdir', 'picomatch'] },
  vitest: { severity: 'high', via: ['tinyglobby', 'picomatch'] },
}
const report = (vulns, meta) => ({ audit: 'report', vulnerabilities: vulns, metadata: meta || metadata({ high: Object.keys(vulns).length }) })

describe('scripts/audit.mjs partition (vibe-topics #190)', () => {
  it('allowlists a fully-covered subtree, indirect via included', () => {
    const { allowlisted, remaining } = partition(picomatchTree)
    expect([...allowlisted].sort()).toEqual(['fdir', 'picomatch', 'tinyglobby', 'vitest'])
    expect(remaining).toEqual([])
  })

  it('keeps entries reachable from a non-allowlisted advisory', () => {
    const vulns = {
      ...picomatchTree,
      'new-dep': { severity: 'critical', via: [advisory('GHSA-aaaa-bbbb-cccc')] },
      'new-dep-child': { severity: 'critical', via: ['new-dep'] },
    }
    const { allowlisted, remaining } = partition(vulns)
    expect(allowlisted.has('picomatch')).toBe(true)
    expect(allowlisted.has('new-dep')).toBe(false)
    expect(allowlisted.has('new-dep-child')).toBe(false)
    expect(remaining.map(([n]) => n).sort()).toEqual(['new-dep', 'new-dep-child'])
  })

  it('does not allowlist a subtree that mixes allowlisted and new advisories', () => {
    const vulns = { mixed: { severity: 'high', via: [advisory('GHSA-fc5q-39xc-vjpf'), advisory('GHSA-zzzz-yyyy-xxxx')] } }
    const { allowlisted, remaining } = partition(vulns)
    expect(allowlisted.size).toBe(0)
    expect(remaining.map(([n]) => n)).toEqual(['mixed'])
  })

  it('does not allowlist minimatch (fixed in 11.0.1 via the dep bump, W49)', () => {
    const vulns = { minimatch: { severity: 'moderate', via: [advisory('GHSA-g3hv-75wg-m249')] } }
    const { allowlisted } = partition(vulns)
    expect(allowlisted.size).toBe(0)
  })

  it('extracts the GHSA id from an advisory url', () => {
    expect(ghsaId('https://github.com/advisories/GHSA-fc5q-39xc-vjpf')).toBe('GHSA-fc5q-39xc-vjpf')
  })

  it('every allowlist entry names the tracking issue and a re-check date (W51)', () => {
    for (const [id, e] of Object.entries(ALLOWLIST)) {
      expect(e.reason).toContain('#190')
      expect(e.until).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(id).toMatch(/^GHSA-/)
    }
    // only picomatch is allowlisted after the W49 upgrade
    expect(Object.keys(ALLOWLIST)).toEqual(['GHSA-fc5q-39xc-vjpf'])
  })
})

describe('scripts/audit.mjs evaluate — fail closed (webui#70 R3 W48)', () => {
  const good = report(picomatchTree)

  it('accepts a real report whose only high/critical tree is allowlisted', () => {
    expect(evaluate(good, new Date('2026-11-17T12:00:00Z')).code).toBe(0)
  })

  it('fails closed on an npm error document (registry unreachable)', () => {
    const doc = { message: 'request to http://127.0.0.1:9/-/npm/v1/security/advisories/bulk failed, reason: connect ECONNREFUSED', error: { summary: '', detail: '' } }
    const res = evaluate(doc)
    expect(res.code).toBe(2)
    expect(res.message).toContain('failing closed')
  })

  it('fails closed on {} and on a report without metadata', () => {
    expect(evaluate({}).code).toBe(2)
    expect(evaluate({ vulnerabilities: {} }).code).toBe(2)
    expect(evaluate('nope').code).toBe(2)
    expect(evaluate(null).code).toBe(2)
  })

  it('fails with code 1 when a new high/critical advisory appears', () => {
    const doc = report({ ...picomatchTree, 'evil-dep': { severity: 'critical', via: [advisory('GHSA-n3w0-0000-0000')] } })
    const res = evaluate(doc)
    expect(res.code).toBe(1)
    expect(res.failing.map(([n]) => n)).toEqual(['evil-dep'])
  })

  it('fails once an allowlist re-check date has passed (W51)', () => {
    expect(evaluate(good, new Date('2026-12-17T23:00:00Z')).code).toBe(0) // until end of `until` day
    const res = evaluate(good, new Date('2026-12-18T00:00:00Z'))
    expect(res.code).toBe(2)
    expect(res.message).toContain('GHSA-fc5q-39xc-vjpf')
    expect(res.message).toContain('re-check')
  })
})

describe('scripts/audit.mjs main (end-to-end via node, W48)', () => {
  const run = (file) => spawnSync(process.execPath, ['scripts/audit.mjs', file], { encoding: 'utf8' })
  let dir
  it('exits 0 on a saved good report, 2 on an error document, 2 on garbage', () => {
    dir = mkdtempSync(join(tmpdir(), 'audit-gate-'))
    const goodFile = join(dir, 'good.json')
    const errFile = join(dir, 'err.json')
    const garbageFile = join(dir, 'garbage.json')
    writeFileSync(goodFile, JSON.stringify(report(picomatchTree)))
    writeFileSync(errFile, JSON.stringify({ message: 'ECONNREFUSED', error: {} }))
    writeFileSync(garbageFile, 'not json at all')
    expect(run(goodFile).status).toBe(0)
    expect(run(errFile).status).toBe(2)
    expect(run(garbageFile).status).toBe(2)
    expect(run(join(dir, 'missing.json')).status).toBe(2)
  })
})
