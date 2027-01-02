import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test, type Page } from '@playwright/test'
import type { ListenerSpikeResult } from '../../src/voice-spike/harness'
import { VOICE_PROTOCOL } from '../../src/voice-spike/wire'

const execFileAsync = promisify(execFile)
const voiceRepository = process.env.TOPICS_VOICE_REPO
const backends = ['coder', 'gorilla'] as const
const candidates = ['pion', 'darui'] as const
const decoders = ['native', 'wasm'] as const
let binaryDirectory: string
let binaryPath: string
const spikeResults: Record<string, unknown>[] = []

test.beforeAll(async () => {
  if (!voiceRepository) {
    throw new Error('TOPICS_VOICE_REPO must point to the topics-voice checkout')
  }
  binaryDirectory = await mkdtemp(join(tmpdir(), 'topics-listener-spike-'))
  binaryPath = join(binaryDirectory, 'listener-spike')
  await execFileAsync('go', ['build', '-mod=vendor', '-o', binaryPath, './cmd/listener-spike'], {
    cwd: voiceRepository,
    maxBuffer: 4 * 1024 * 1024,
  })
})

test.afterAll(async () => {
  if (binaryDirectory) {
    await rm(binaryDirectory, { recursive: true, force: true })
  }
  if (process.env.VOICE_SPIKE_RESULTS) {
    const path = process.env.VOICE_SPIKE_RESULTS
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${JSON.stringify(spikeResults, null, 2)}\n`)
  }
})

function redact(value: string, credential: string): string {
  return value.split(credential).join('[redacted]')
}

async function browserCredential(page: Page): Promise<string> {
  return page.evaluate(() => {
    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    const credential = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
    const scope = window as unknown as { __voiceSpikeCredential?: string }
    scope.__voiceSpikeCredential = credential
    return credential
  })
}

async function startServer(backend: string, candidate: string, credential: string): Promise<{ child: ChildProcess; url: string; stop: () => Promise<void> }> {
  const child = spawn(binaryPath, [
    '-backend', backend,
    '-candidate', candidate,
    '-listen', '127.0.0.1:0',
    '-origin', 'http://127.0.0.1:5173',
    '-frames', '25',
    '-gap-after', '10',
    '-interval', '20ms',
  ], {
    env: { ...process.env, VOICE_LISTENER_SPIKE_TOKEN: credential },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8192)
  })
  const url = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('loopback server startup timed out')), 10000)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(-8192)
      const match = stdout.match(/url=(ws:\/\/[^\s]+)/)
      if (match) {
        clearTimeout(timeout)
        resolve(match[1])
      }
    })
    child.once('error', () => {
      clearTimeout(timeout)
      reject(new Error('failed to start loopback server'))
    })
    child.once('exit', (code) => {
      clearTimeout(timeout)
      reject(new Error(`loopback server exited with ${code}: ${redact(stderr, credential)}`))
    })
  }).catch((error: unknown) => {
    child.kill('SIGTERM')
    throw error
  })
  return {
    child,
    url,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill('SIGTERM')
        await exited
      }
    },
  }
}

for (const backend of backends) {
  for (const candidate of candidates) {
    for (const decoder of decoders) {
      test(`${backend} server / ${candidate} payload / ${decoder} decoder`, async ({ page }) => {
        await page.goto('http://127.0.0.1:5173/voice-spike.html')
        const credential = await browserCredential(page)
        const server = await startServer(backend, candidate, credential)
        try {
          await page.locator('#url').fill(server.url)
          await page.evaluate(() => {
            const scope = window as unknown as { __voiceSpikeCredential?: string }
            const input = document.querySelector<HTMLInputElement>('#credential')!
            input.value = scope.__voiceSpikeCredential ?? ''
            delete scope.__voiceSpikeCredential
          })
          await page.locator('select[name="decoder"]').selectOption(decoder)
          await page.locator('#start').click()
          await page.waitForFunction(() => ['completed', 'completed with decode errors', 'failed'].includes(document.querySelector('#status')?.textContent ?? ''), null, { timeout: 25000 })
          const status = await page.locator('#status').textContent()
          const output = await page.locator('#result').textContent() ?? ''
          if (status === 'failed') {
            throw new Error(`browser spike failed: ${redact(output, credential)}`)
          }
          const result = JSON.parse(output) as ListenerSpikeResult
          expect(result.decoder).toBe(decoder)
          expect(result.selectedProtocol).toBe(VOICE_PROTOCOL)
          expect(result.framesReceived).toBe(24)
          expect(result.framesDecoded).toBe(24)
          expect(result.gaps).toBe(1)
          expect(result.resets).toBe(1)
          expect(result.decodeErrors).toBe(0)
          expect(result.nonzeroSamples).toBeGreaterThan(0)
          expect(result.closeCode).toBe(1000)
          expect(result.offline.energy).toBeGreaterThan(0)
          expect(result.offline.frames).toBe(25 * 960)
          expect(result.realtime?.state).toBe('running')
          expect(result.realtime?.energy).toBeGreaterThan(0)
          if (decoder === 'native') {
            expect(result.nativeSupported).toBe(true)
          }
          spikeResults.push({
            backend,
            candidate,
            requestedDecoder: decoder,
            browserVersion: page.context().browser()?.version() ?? '',
            ...result,
          })
        } finally {
          await server.stop()
        }
      })
    }
  }
}
