#!/usr/bin/env node
// Dependency vulnerability audit gate (vibe-topics #131, #190; webui#70 R3
// W48/W49/W51).
//
// Runs `npm audit --audit-level=high --json` and exits 1 on any remaining
// high/critical finding, except advisories in ALLOWLIST below. ALLOWLIST is
// for advisories with NO patched release that only reach dev tooling, never
// runtime code — npm's audit data has no patched-version field, and an upper
// bound like `<7.1.0` in vulnerable_versions already means a fix exists, so
// confirm at https://github.com/advisories/<GHSA> before adding an entry
// (webui#85 R1 A1 / R2 A3). The previous entry, picomatch
// GHSA-fc5q-39xc-vjpf (#190), was removed when the advisory was withdrawn on
// 2026-11-18 (R1 A2). minimatch GHSA-g3hv-75wg-m249 is deliberately NOT
// allowlisted: it is fixed in minimatch 11.0.1, reached via eslint 10.15.0 +
// typescript-eslint 8.73.0 (W49). Remove an entry when a patched release exists.
//
// Each allowlist entry carries `until`, a re-check date; the gate fails once
// it has passed (W51). The gate fails closed (exit 2) on any npm error,
// spawn failure, unparseable output, or a document that is not a real audit
// report (W48).
//
// Usage: node scripts/audit.mjs [audit.json]
// The optional argument reads a saved `npm audit --json` document instead of
// running npm (used by tests and local debugging).
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// GHSA id -> { reason, until }. `until` is the re-check date: the gate fails
// from the day after it (vibe-topics #190). Currently empty — see the header:
// every previous entry was either fixed by a bump or withdrawn.
export const ALLOWLIST = {}

const SEV = { critical: 3, high: 2, moderate: 1, low: 0, info: 0 }

export function ghsaId(url) {
  return String(url).split('/').pop()
}

// partition(vulns, allowlist): an entry is allowlisted when its whole subtree
// is — every direct advisory (via objects) is in the allowlist and every
// indirect via (a string naming another vulnerable package) resolves to an
// allowlisted entry. Computed as a fixpoint over the name graph, so cycles
// fail closed (they never satisfy the condition).
// Returns { allowlisted: Set<string>, remaining: [name, entry][] }.
export function partition(vulns, allowlist = ALLOWLIST) {
  const entries = new Map(Object.entries(vulns || {}))
  const allow = Object.keys(allowlist)
  const direct = (e) => e.via.filter((v) => typeof v === 'object').map((a) => ghsaId(a.url))
  const allowlisted = new Set()
  let changed = true
  while (changed) {
    changed = false
    for (const [name, e] of entries) {
      if (allowlisted.has(name)) continue
      const ads = direct(e)
      const indirect = e.via.filter((v) => typeof v === 'string')
      if (e.via.length > 0 && ads.every((a) => allow.includes(a)) && indirect.every((n) => allowlisted.has(n))) {
        allowlisted.add(name)
        changed = true
      }
    }
  }
  const remaining = [...entries.entries()].filter(([name]) => !allowlisted.has(name))
  return { allowlisted, remaining }
}

// evaluate(doc, now): validate the report shape (fail closed), expire
// allowlist entries past their `until` date, then partition. Returns
// { code: 0|1|2, message, failing?, allowlisted? } — 0 pass, 1 high/critical
// findings remain, 2 the gate could not evaluate (fail closed).
export function evaluate(doc, now = new Date(), allowlist = ALLOWLIST) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { code: 2, message: 'audit gate: not an audit report (not an object) — failing closed' }
  }
  if (doc.error) {
    const detail = doc.message || JSON.stringify(doc.error).slice(0, 200)
    return { code: 2, message: `audit gate: npm audit error: ${detail} — failing closed` }
  }
  if (!doc.vulnerabilities || typeof doc.vulnerabilities !== 'object' || Array.isArray(doc.vulnerabilities)) {
    return { code: 2, message: 'audit gate: report has no vulnerabilities object — failing closed' }
  }
  if (!doc.metadata || typeof doc.metadata.vulnerabilities !== 'object' || Array.isArray(doc.metadata.vulnerabilities)) {
    return { code: 2, message: 'audit gate: report has no metadata.vulnerabilities — failing closed' }
  }
  const today = now.toISOString().slice(0, 10)
  const expired = Object.entries(allowlist)
    .filter(([, e]) => e.until && today > e.until)
    .map(([id]) => id)
  if (expired.length > 0) {
    return {
      code: 2,
      message: `audit gate: allowlist re-check date passed for ${expired.join(', ')} (vibe-topics #190) — re-evaluate the advisory before allowlisting again`,
    }
  }
  const { allowlisted, remaining } = partition(doc.vulnerabilities, allowlist)
  const failing = remaining.filter(([, e]) => (SEV[e.severity] || 0) >= SEV.high)
  if (failing.length > 0) {
    const lines = failing.map(([name, e]) => {
      const via = e.via.map((v) => (typeof v === 'string' ? v : ghsaId(v.url))).join(', ')
      return `  ${name} (${e.severity}) via ${via}`
    })
    return {
      code: 1,
      message: `npm audit: ${failing.length} high/critical finding(s) NOT allowlisted:\n${lines.join('\n')}`,
      failing,
    }
  }
  const skipped = [...allowlisted].join(', ') || 'none'
  return { code: 0, message: `npm audit: 0 high/critical remaining (allowlisted: ${skipped})`, allowlisted }
}

export function main(argv, now = new Date()) {
  const file = argv[0]
  let stdout
  let stderr = ''
  if (file) {
    try {
      stdout = readFileSync(file, 'utf8')
    } catch (e) {
      console.error(`audit gate: cannot read ${file}: ${e.message} — failing closed`)
      process.exit(2)
    }
  } else {
    const proc = spawnSync('npm', ['audit', '--audit-level=high', '--json'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    if (proc.error) {
      console.error(`audit gate: failed to run npm audit: ${proc.error.message} — failing closed`)
      process.exit(2)
    }
    stdout = proc.stdout
    stderr = proc.stderr
  }
  let doc
  try {
    doc = JSON.parse(stdout)
  } catch {
    console.error('audit gate: unparseable npm audit output — failing closed')
    if (stderr) console.error(stderr)
    process.exit(2)
  }
  const res = evaluate(doc, now)
  if (res.code === 0) {
    console.log(res.message)
    return
  }
  console.error(res.message)
  process.exit(res.code)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
