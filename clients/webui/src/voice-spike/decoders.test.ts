/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { WasmListenerDecoder, createListenerDecoder } from './decoders'
import { pcmEnergy } from './playback'
import { FrameContinuityTracker, parseListenerFrame } from './wire'

interface FixtureSet {
  fixtures: { candidate: string; version: string; frames: string[] }[]
}

const fixtures = JSON.parse(readFileSync('src/voice-spike/testdata/listener-frames.json', 'utf8')) as FixtureSet

function fixtureFrames(encoded: string[]) {
  return encoded.map((frame) => {
    const bytes = Uint8Array.from(Buffer.from(frame, 'base64'))
    return parseListenerFrame(bytes.buffer)
  })
}

describe('WASM listener decoder', () => {
  it.each(fixtures.fixtures)('decodes deterministic $candidate frames to nonzero stereo PCM', async (fixture) => {
    const decoder = await WasmListenerDecoder.create()
    try {
      const tracker = new FrameContinuityTracker()
      let energy = 0
      for (const frame of fixtureFrames(fixture.frames)) {
        const continuity = tracker.push(frame)
        expect(continuity.gap).toBe(false)
        const decoded = await decoder.decode(frame, continuity.extendedTimestamp)
        expect(decoded.sampleRate).toBe(48000)
        expect(decoded.channelData).toHaveLength(2)
        expect(decoded.samplesDecoded).toBe(960)
        for (const channel of decoded.channelData) {
          energy += pcmEnergy(channel)
        }
      }
      expect(energy).toBeGreaterThan(0)
    } finally {
      decoder.close()
    }
  })

  it.each(fixtures.fixtures)('resets after a $candidate gap and decodes subsequent frames', async (fixture) => {
    const decoder = await WasmListenerDecoder.create()
    try {
      const frames = fixtureFrames(fixture.frames)
      const tracker = new FrameContinuityTracker()
      for (const frame of frames.slice(0, 2)) {
        const continuity = tracker.push(frame)
        await decoder.decode(frame, continuity.extendedTimestamp)
      }
      const afterGap = frames[3]
      const continuity = tracker.push(afterGap)
      expect(continuity.gap).toBe(true)
      await decoder.reset()
      const decoded = await decoder.decode(afterGap, continuity.extendedTimestamp)
      expect(decoded.samplesDecoded).toBe(960)
      for (const frame of frames.slice(4)) {
        const next = tracker.push(frame)
        expect(next.gap).toBe(false)
        await decoder.decode(frame, next.extendedTimestamp)
      }
    } finally {
      decoder.close()
    }
  })

  it('falls back to WASM when WebCodecs is absent', async () => {
    const { decoder, nativeSupported } = await createListenerDecoder('auto')
    try {
      expect(nativeSupported).toBe(false)
      expect(decoder.kind).toBe('wasm')
    } finally {
      decoder.close()
    }
  })
})
