import { afterEach, describe, expect, it } from 'vitest'
import { NativeListenerDecoder, createListenerDecoder } from './decoders'
import type { ListenerFrame } from './wire'

const scope = globalThis as unknown as Record<string, unknown>
const originalDecoder = scope.AudioDecoder
const originalChunk = scope.EncodedAudioChunk

class OldStyleDecoder {
  constructor(output: unknown, error?: unknown) {
    if (typeof output !== 'function' || typeof error !== 'function') {
      throw new Error('old constructor required')
    }
  }

  static async isConfigSupported() {
    return { supported: true }
  }

  configure() {}
  decode() {}
  reset() {}
  close() {}
}

class ThrowingChunk {
  constructor() {
    throw new Error('chunk construction failed')
  }
}

class UnsupportedNativeDecoder {
  constructor() {
    throw new Error('native construction failed')
  }

  static async isConfigSupported() {
    return { supported: true }
  }
}

afterEach(() => {
  if (originalDecoder === undefined) {
    delete scope.AudioDecoder
  } else {
    scope.AudioDecoder = originalDecoder
  }
  if (originalChunk === undefined) {
    delete scope.EncodedAudioChunk
  } else {
    scope.EncodedAudioChunk = originalChunk
  }
})

describe('native decoder edge paths', () => {
  it('rejects chunk construction errors and closes idempotently with an old-style constructor', async () => {
    scope.AudioDecoder = OldStyleDecoder
    scope.EncodedAudioChunk = ThrowingChunk
    const decoder = await NativeListenerDecoder.create()
    const frame: ListenerFrame = { sequence: 0, timestamp: 0, payload: new Uint8Array([0xff]) }
    await expect(decoder.decode(frame, 0)).rejects.toThrow('chunk construction failed')
    decoder.close()
    decoder.close()
  })

  it('falls back to WASM when native creation fails after support probing', async () => {
    scope.AudioDecoder = UnsupportedNativeDecoder
    scope.EncodedAudioChunk = class {}
    const { decoder, nativeSupported } = await createListenerDecoder('auto')
    try {
      expect(nativeSupported).toBe(true)
      expect(decoder.kind).toBe('wasm')
    } finally {
      decoder.close()
    }
  })
})
