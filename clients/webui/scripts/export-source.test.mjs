import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Vitest runs from the repo root; under jsdom import.meta.url isn't a file URL.
const script = join(process.cwd(), 'scripts/export-source.sh')
const run = (...args) => spawnSync('bash', [script, ...args], { encoding: 'utf8' })

// A tree with the files every published release needs.
const tree = (files = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'export-source-'))
  const all = { LICENSE: 'GNU AFFERO GENERAL PUBLIC LICENSE', 'package.json': '{}', 'package-lock.json': '{}', ...files }
  for (const [name, body] of Object.entries(all)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return dir
}

describe('scripts/export-source.sh --scan (vibe-topics #200)', () => {
  it('passes a clean tree, dev proxy on localhost included', () => {
    const r = run('--scan', tree({ 'vite.config.ts': "proxy: { '/api': 'http://localhost:8080' }" }))
    expect(r.status, r.stderr).toBe(0)
  })

  // Things that look close but aren't private addresses, and an empty file
  // (grep lists no lines for it, but it isn't binary).
  it('passes versions, public and non-private addresses, and empty files', () => {
    const r = run('--scan', tree({
      'src/a.ts': '"react": "^18.3.1", "vite": "10.1.2", ip "8.8.8.8", "172.32.0.1", "192.169.1.1", "110.1.2.3", "v2.10.1.2.3"',
      'src/empty.ts': '',
    }))
    expect(r.status, r.stderr).toBe(0)
  })

  // Assembled at run time: this file is published too, and must pass the
  // scan itself.
  it.each([
    ['an internal hostname', 'src/a.ts', `const u = "https://topics.k8s.${'kuber' + 'naut'}.eu"`],
    ['a cluster service address', 'src/a.ts', `fetch("http://pds.topics.${'svc.cluster' + '.local'}:8080")`],
    ['a private key', 'src/k.txt', `-----BEGIN OPENSSH ${'PRIVATE' + ' KEY'}-----`],
    ['a GitHub token', 'src/a.ts', `const t = "ghp_${'a'.repeat(36)}"`],
    ['a fine-grained token', 'src/a.ts', `github_pat_${'A'.repeat(30)}`],
    ['an AWS key id', 'src/a.ts', 'AKIA' + 'ABCDEFGHIJKLMNOP'],
    ['an npm token', 'src/a.ts', `npm_${'b'.repeat(36)}`],
    ['an npm registry auth line', 'src/a.txt', `//registry.npmjs.org/:${'_auth' + 'Token'}=x`],
    ['a 10/8 address', 'src/a.ts', `const db = "${['10', '0', '3', '17'].join('.')}"`],
    ['a 192.168/16 address', 'src/a.ts', `http://${['192', '168', '1', '10'].join('.')}:8080/`],
    ['a 172.16/12 address', 'src/a.ts', `host ${['172', '20', '0', '5'].join('.')}`],
  ])('refuses %s', (_, file, body) => {
    const r = run('--scan', tree({ [file]: body }))
    expect(r.status).toBe(1)
    expect(r.stdout + r.stderr).toContain(file)
  })

  it.each(['.env', '.env.local', '.npmrc', 'certs/server.pem', 'server.key'])('refuses a %s file', (file) => {
    const r = run('--scan', tree({ [file]: 'x' }))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(file)
  })

  // The DM bridge module is allowed by its exact path, and nothing else
  // (vibe-topics #155): it's rebuilt and compared by scripts/build-wasm.sh.
  it('allows the DM bridge module, and only at its path', () => {
    const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const ok = tree()
    mkdirSync(join(ok, 'src/dm/wasm'), { recursive: true })
    writeFileSync(join(ok, 'src/dm/wasm/dm_bridge_bg.wasm'), wasm)
    expect(run('--scan', ok).status, run('--scan', ok).stderr).toBe(0)
    for (const elsewhere of ['dm_bridge_bg.wasm', 'src/dm/wasm/other.wasm', 'x/src/dm/wasm/dm_bridge_bg.wasm']) {
      const dir = tree()
      mkdirSync(join(dir, elsewhere, '..'), { recursive: true })
      writeFileSync(join(dir, elsewhere), wasm)
      const r = run('--scan', dir)
      expect(r.status, elsewhere).toBe(1)
      expect(r.stderr).toContain(elsewhere)
    }
  })

  // The scan can't read into binaries (#74 R1 W3), so it refuses them.
  it('refuses a binary file', () => {
    const dir = tree()
    writeFileSync(join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))
    const r = run('--scan', dir)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('logo.png')
    expect(r.stderr).toContain("can't be scanned")
  })

  it.each(['LICENSE', 'package-lock.json'])('refuses a tree without %s', (file) => {
    const dir = tree()
    spawnSync('rm', [join(dir, file)])
    const r = run('--scan', dir)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`${file} is missing`)
  })
})

// The real export of this checkout: tracked source in, the export-ignore
// paths out, and it passes the scan.
describe('scripts/export-source.sh HEAD', () => {
  it('exports the source without CI, agent notes or the private README', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'export-head-')), 'out')
    const r = run('HEAD', dir)
    expect(r.status, r.stderr).toBe(0)
    for (const f of ['LICENSE', 'package.json', 'package-lock.json', 'src/main.tsx', 'vite.config.ts', 'scripts/export-source.sh']) {
      expect(existsSync(join(dir, f)), f).toBe(true)
    }
    for (const f of ['.github', 'AGENTS.md', 'README.md', '.gitattributes', 'node_modules', 'dist']) {
      expect(existsSync(join(dir, f)), f).toBe(false)
    }
  })

  it('refuses a directory that is not empty', () => {
    const r = run('HEAD', tree())
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('is not empty')
  })
})
