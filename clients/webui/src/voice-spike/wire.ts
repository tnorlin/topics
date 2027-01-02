export const VOICE_PROTOCOL = 'topics-voice.opus48k.stereo.v1'
export const HEADER_SIZE = 6
export const SAMPLE_RATE = 48000
export const CHANNELS = 2
export const FRAME_SAMPLES = 960
export const TIMESTAMP_STEP = 960
export const MAX_PAYLOAD_SIZE = 64 * 1024
export const MAX_MESSAGE_SIZE = HEADER_SIZE + MAX_PAYLOAD_SIZE

export interface ListenerFrame {
  sequence: number
  timestamp: number
  payload: Uint8Array
}

export interface FrameContinuity {
  sequenceDelta: number
  timestampDelta: number
  extendedTimestamp: number
  gap: boolean
}

export function parseListenerFrame(message: ArrayBuffer): ListenerFrame {
  if (message.byteLength <= HEADER_SIZE || message.byteLength > MAX_MESSAGE_SIZE) {
    throw new Error(`malformed listener frame length ${message.byteLength}`)
  }
  const view = new DataView(message)
  return {
    sequence: view.getUint16(0, false),
    timestamp: view.getUint32(2, false),
    payload: new Uint8Array(message, HEADER_SIZE),
  }
}

export function signedSerialDelta(current: number, previous: number, bits: 16 | 32): number {
  const modulus = 2 ** bits
  const half = modulus / 2
  return ((current - previous + half) % modulus + modulus) % modulus - half
}

export class FrameContinuityTracker {
  private previousSequence: number | undefined
  private previousTimestamp: number | undefined
  private extendedTimestamp = 0

  push(frame: ListenerFrame): FrameContinuity {
    if (this.previousSequence === undefined || this.previousTimestamp === undefined) {
      this.previousSequence = frame.sequence
      this.previousTimestamp = frame.timestamp
      this.extendedTimestamp = frame.timestamp
      return {
        sequenceDelta: 0,
        timestampDelta: 0,
        extendedTimestamp: this.extendedTimestamp,
        gap: false,
      }
    }
    const sequenceDelta = signedSerialDelta(frame.sequence, this.previousSequence, 16)
    const timestampDelta = signedSerialDelta(frame.timestamp, this.previousTimestamp, 32)
    this.extendedTimestamp += timestampDelta
    this.previousSequence = frame.sequence
    this.previousTimestamp = frame.timestamp
    return {
      sequenceDelta,
      timestampDelta,
      extendedTimestamp: this.extendedTimestamp,
      gap: sequenceDelta !== 1 || timestampDelta !== TIMESTAMP_STEP,
    }
  }
}

export function timestampMicroseconds(extendedTimestamp: number): number {
  return Math.round(extendedTimestamp * 1_000_000 / SAMPLE_RATE)
}
