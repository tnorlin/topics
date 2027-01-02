import { createListenerDecoder } from './decoders'
import { renderOffline, renderRealtime, type RealtimeRenderResult, type RenderResult, type TimedAudio } from './playback'
import { CHANNELS, FrameContinuityTracker, MAX_MESSAGE_SIZE, SAMPLE_RATE, VOICE_PROTOCOL, parseListenerFrame } from './wire'

export interface ListenerSpikeOptions {
  url: string
  credential: string
  decoder: 'auto' | 'native' | 'wasm'
  expectedFrames: number
  realtime: boolean
}

export interface ListenerSpikeResult {
  decoder: 'native' | 'wasm'
  nativeSupported: boolean
  selectedProtocol: string
  framesReceived: number
  framesDecoded: number
  gaps: number
  resets: number
  decodeErrors: number
  decodeErrorMessages: string[]
  nonzeroSamples: number
  closeCode: number
  offline: RenderResult
  realtime?: RealtimeRenderResult
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function validateAudio(audio: TimedAudio): number {
  if (audio.sampleRate !== SAMPLE_RATE || audio.channelData.length !== CHANNELS || audio.samplesDecoded <= 0) {
    throw new Error('unexpected decoded audio format')
  }
  let nonzeroSamples = 0
  for (const channel of audio.channelData) {
    if (channel.length < audio.samplesDecoded) {
      throw new Error('decoded channel is too short')
    }
    for (let index = 0; index < audio.samplesDecoded; index++) {
      if (channel[index] !== 0) {
        nonzeroSamples++
      }
    }
  }
  return nonzeroSamples
}

export async function runListenerSpike(options: ListenerSpikeOptions): Promise<ListenerSpikeResult> {
  if (!Number.isInteger(options.expectedFrames) || options.expectedFrames < 1 || options.expectedFrames > 10000) {
    throw new Error('invalid expected frame count')
  }
  const { decoder, nativeSupported } = await createListenerDecoder(options.decoder)
  return new Promise<ListenerSpikeResult>((resolve, reject) => {
    const tracker = new FrameContinuityTracker()
    const decoded: TimedAudio[] = []
    let socket: WebSocket
    let settled = false
    let expectedReached = false
    let selectedProtocol = ''
    let framesReceived = 0
    let gaps = 0
    let resets = 0
    let decodeErrors = 0
    const decodeErrorMessages: string[] = []
    let nonzeroSamples = 0
    let chain = Promise.resolve()

    const cleanup = () => {
      clearTimeout(timeout)
      decoder.close()
    }
    const fail = (error: unknown) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      if (socket && socket.readyState !== WebSocket.CLOSED) {
        socket.close()
      }
      reject(asError(error))
    }
    const timeout = setTimeout(() => fail(new Error('listener spike timed out')), 20000)

    try {
      socket = new WebSocket(options.url, [VOICE_PROTOCOL, options.credential])
    } catch (error) {
      fail(error)
      return
    }
    socket.binaryType = 'arraybuffer'

    const finish = async (closeCode: number) => {
      if (settled) {
        return
      }
      if (!expectedReached || framesReceived !== options.expectedFrames || closeCode !== 1000) {
        fail(new Error(`listener closed unexpectedly with status ${closeCode} after ${framesReceived} frames`))
        return
      }
      if (decoded.length === 0) {
        fail(new Error(`no frames decoded: ${decodeErrorMessages.join('; ')}`))
        return
      }
      try {
        const offline = await renderOffline(decoded)
        const realtime = options.realtime ? await renderRealtime(decoded) : undefined
        if (settled) {
          return
        }
        settled = true
        cleanup()
        resolve({
          decoder: decoder.kind,
          nativeSupported,
          selectedProtocol,
          framesReceived,
          framesDecoded: decoded.length,
          gaps,
          resets,
          decodeErrors,
          decodeErrorMessages,
          nonzeroSamples,
          closeCode,
          offline,
          realtime,
        })
      } catch (error) {
        fail(error)
      }
    }

    socket.onopen = () => {
      selectedProtocol = socket.protocol
      if (selectedProtocol !== VOICE_PROTOCOL) {
        fail(new Error('base subprotocol was not selected'))
      }
    }
    socket.onmessage = (event) => {
      chain = chain.then(async () => {
        if (settled || expectedReached) {
          return
        }
        if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > MAX_MESSAGE_SIZE) {
          throw new Error('invalid binary WebSocket message')
        }
        const frame = parseListenerFrame(event.data)
        framesReceived++
        const continuity = tracker.push(frame)
        if (continuity.gap) {
          gaps++
          await decoder.reset()
          resets++
        }
        try {
          const audio = await decoder.decode(frame, continuity.extendedTimestamp)
          const timed = { ...audio, extendedTimestamp: continuity.extendedTimestamp }
          nonzeroSamples += validateAudio(timed)
          decoded.push(timed)
        } catch (error) {
          decodeErrors++
          if (decodeErrorMessages.length < 3) {
            decodeErrorMessages.push(asError(error).message)
          }
          await decoder.reset()
          resets++
        }
        if (framesReceived === options.expectedFrames) {
          expectedReached = true
          socket.close(1000, 'spike complete')
        }
      }).catch(fail)
    }
    socket.onerror = () => fail(new Error('WebSocket transport failed'))
    socket.onclose = (event) => {
      void chain.then(() => finish(event.code)).catch(fail)
    }
  })
}
