import { OpusDecoder } from 'opus-decoder'
import { CHANNELS, FRAME_SAMPLES, SAMPLE_RATE, type ListenerFrame, timestampMicroseconds } from './wire'

export interface DecodedAudio {
  channelData: Float32Array[]
  samplesDecoded: number
  sampleRate: number
}

export interface ListenerDecoder {
  readonly kind: 'native' | 'wasm'
  decode(frame: ListenerFrame, extendedTimestamp: number): Promise<DecodedAudio>
  reset(): Promise<void>
  close(): Promise<void> | void
}

interface AudioDataCopyOptions {
  planeIndex: number
  format: string
}

interface AudioDataLike {
  format: string
  numberOfFrames: number
  numberOfChannels: number
  sampleRate: number
  allocationSize(options: AudioDataCopyOptions): number
  copyTo(destination: ArrayBuffer, options: AudioDataCopyOptions): Promise<ArrayBuffer | void> | ArrayBuffer | void
  close(): void
}

interface EncodedAudioChunkLike {
  close?: () => void
}

interface EncodedAudioChunkConstructorLike {
  new (init: { type: 'key'; timestamp: number; duration: number; data: Uint8Array }): EncodedAudioChunkLike
}

interface AudioDecoderLike {
  configure(config: { codec: string; sampleRate: number; numberOfChannels: number }): void
  decode(chunk: EncodedAudioChunkLike): void
  reset(): void
  close(): void
}

interface AudioDecoderConstructorLike {
  new (init: { output: (data: AudioDataLike) => void; error: (error: unknown) => void }): AudioDecoderLike
  new (output: (data: AudioDataLike) => void, error: (error: unknown) => void): AudioDecoderLike
  isConfigSupported(config: { codec: string; sampleRate: number; numberOfChannels: number }): Promise<{ supported: boolean }>
}

const decoderConfig = { codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: CHANNELS }

function nativeConstructors(): { Decoder: AudioDecoderConstructorLike; Chunk: EncodedAudioChunkConstructorLike } | undefined {
  const scope = globalThis as unknown as {
    AudioDecoder?: AudioDecoderConstructorLike
    EncodedAudioChunk?: EncodedAudioChunkConstructorLike
  }
  if (!scope.AudioDecoder || !scope.EncodedAudioChunk) {
    return undefined
  }
  return { Decoder: scope.AudioDecoder, Chunk: scope.EncodedAudioChunk }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

export async function supportsNativeDecoder(): Promise<boolean> {
  const constructors = nativeConstructors()
  if (!constructors) {
    return false
  }
  try {
    const support = await constructors.Decoder.isConfigSupported(decoderConfig)
    return support.supported
  } catch {
    return false
  }
}

interface PendingDecode {
  resolve: (audio: DecodedAudio) => void
  reject: (error: Error) => void
}

export class NativeListenerDecoder implements ListenerDecoder {
  readonly kind = 'native' as const
  private pending: PendingDecode[] = []
  private failure: Error | undefined
  private closed = false

  private constructor(
    private decoder: AudioDecoderLike,
    private Chunk: EncodedAudioChunkConstructorLike,
  ) {}

  static async create(): Promise<NativeListenerDecoder> {
    const constructors = nativeConstructors()
    if (!constructors || !await supportsNativeDecoder()) {
      throw new Error('native WebCodecs Opus decoding is unavailable')
    }
    const instanceRef: { current?: NativeListenerDecoder } = {}
    const output = (data: AudioDataLike) => {
      const instance = instanceRef.current
      const next = instance?.pending.shift()
      if (!next || !instance) {
        data.close()
        return
      }
      void instance.convert(data).then(next.resolve, next.reject).finally(() => data.close())
    }
    const error = (reason: unknown) => {
      instanceRef.current?.fail(asError(reason))
    }
    let decoder: AudioDecoderLike
    try {
      decoder = new constructors.Decoder({ output, error })
    } catch {
      decoder = new constructors.Decoder(output, error)
    }
    const instance = new NativeListenerDecoder(decoder, constructors.Chunk)
    instanceRef.current = instance
    decoder.configure(decoderConfig)
    return instance
  }

  async decode(frame: ListenerFrame, extendedTimestamp: number): Promise<DecodedAudio> {
    if (this.failure) {
      throw this.failure
    }
    let pending: PendingDecode
    const result = new Promise<DecodedAudio>((resolve, reject) => {
      pending = { resolve, reject }
    })
    this.pending.push(pending!)
    let chunk: EncodedAudioChunkLike | undefined
    try {
      chunk = new this.Chunk({
        type: 'key',
        timestamp: timestampMicroseconds(extendedTimestamp),
        duration: FRAME_SAMPLES * 1_000_000 / SAMPLE_RATE,
        data: frame.payload,
      })
      this.decoder.decode(chunk)
    } catch (error) {
      this.pending = this.pending.filter((candidate) => candidate !== pending)
      pending!.reject(asError(error))
    } finally {
      chunk?.close?.()
    }
    return result
  }

  async reset(): Promise<void> {
    this.decoder.reset()
    this.failure = undefined
    this.decoder.configure(decoderConfig)
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.fail(new Error('decoder closed'))
    this.decoder.close()
  }

  private fail(error: Error): void {
    this.failure = error
    for (const pending of this.pending.splice(0)) {
      pending.reject(error)
    }
  }

  private async convert(data: AudioDataLike): Promise<DecodedAudio> {
    try {
      const channelData = []
      for (let channel = 0; channel < data.numberOfChannels; channel++) {
        const buffer = await this.copyPlane(data, channel, 'f32-planar')
        const samples = new Float32Array(buffer)
        if (samples.length !== data.numberOfFrames) {
          throw new Error('native PCM frame length mismatch')
        }
        channelData.push(samples)
      }
      return { channelData, samplesDecoded: data.numberOfFrames, sampleRate: data.sampleRate }
    } catch {
      return this.convertNativeFormat(data)
    }
  }

  private async convertNativeFormat(data: AudioDataLike): Promise<DecodedAudio> {
    const planar = data.format.endsWith('-planar')
    const format = data.format.replace(/-planar$/, '')
    const channelData: Float32Array[] = []
    if (planar) {
      for (let channel = 0; channel < data.numberOfChannels; channel++) {
        const buffer = await this.copyPlane(data, channel, data.format)
        channelData.push(this.typedSamples(buffer, format, data.numberOfFrames))
      }
    } else {
      const buffer = await this.copyPlane(data, 0, data.format)
      const interleaved = this.typedSamples(buffer, format, data.numberOfFrames * data.numberOfChannels)
      for (let channel = 0; channel < data.numberOfChannels; channel++) {
        const samples = new Float32Array(data.numberOfFrames)
        for (let frame = 0; frame < data.numberOfFrames; frame++) {
          samples[frame] = interleaved[frame * data.numberOfChannels + channel]
        }
        channelData.push(samples)
      }
    }
    return { channelData, samplesDecoded: data.numberOfFrames, sampleRate: data.sampleRate }
  }

  private async copyPlane(data: AudioDataLike, planeIndex: number, format: string): Promise<ArrayBuffer> {
    const options = { planeIndex, format }
    const destination = new ArrayBuffer(data.allocationSize(options))
    const copied = await data.copyTo(destination, options)
    return copied ?? destination
  }

  private typedSamples(buffer: ArrayBuffer, format: string, expectedLength: number): Float32Array {
    let samples: Float32Array
    if (format === 'f32') {
      samples = new Float32Array(buffer)
    } else if (format === 's16') {
      const input = new Int16Array(buffer)
      samples = new Float32Array(input.length)
      for (let index = 0; index < input.length; index++) {
        samples[index] = input[index] / 32768
      }
    } else if (format === 's32') {
      const input = new Int32Array(buffer)
      samples = new Float32Array(input.length)
      for (let index = 0; index < input.length; index++) {
        samples[index] = input[index] / 2147483648
      }
    } else if (format === 'u8') {
      const input = new Uint8Array(buffer)
      samples = new Float32Array(input.length)
      for (let index = 0; index < input.length; index++) {
        samples[index] = (input[index] - 128) / 128
      }
    } else {
      throw new Error(`unsupported native PCM format ${format}`)
    }
    if (samples.length !== expectedLength) {
      throw new Error('native PCM sample count mismatch')
    }
    return samples
  }
}

export class WasmListenerDecoder implements ListenerDecoder {
  readonly kind = 'wasm' as const

  private constructor(private decoder: OpusDecoder<48000>) {}

  static async create(): Promise<WasmListenerDecoder> {
    const decoder = new OpusDecoder<48000>({ sampleRate: SAMPLE_RATE, channels: CHANNELS })
    await decoder.ready
    return new WasmListenerDecoder(decoder)
  }

  async decode(frame: ListenerFrame, extendedTimestamp: number): Promise<DecodedAudio> {
    void extendedTimestamp
    const decoded = this.decoder.decodeFrame(frame.payload)
    if (decoded.errors.length > 0) {
      throw new Error(`WASM Opus decoder reported ${decoded.errors.length} error(s)`)
    }
    return {
      channelData: decoded.channelData,
      samplesDecoded: decoded.samplesDecoded,
      sampleRate: decoded.sampleRate,
    }
  }

  async reset(): Promise<void> {
    await this.decoder.reset()
  }

  close(): void {
    this.decoder.free()
  }
}

export async function createListenerDecoder(requested: 'auto' | 'native' | 'wasm'): Promise<{ decoder: ListenerDecoder; nativeSupported: boolean }> {
  const nativeSupported = await supportsNativeDecoder()
  if (requested === 'native') {
    return { decoder: await NativeListenerDecoder.create(), nativeSupported }
  }
  if (requested === 'auto' && nativeSupported) {
    try {
      return { decoder: await NativeListenerDecoder.create(), nativeSupported }
    } catch {
      return { decoder: await WasmListenerDecoder.create(), nativeSupported }
    }
  }
  return { decoder: await WasmListenerDecoder.create(), nativeSupported }
}
