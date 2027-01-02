import { describe, expect, it } from 'vitest'
import { FrameContinuityTracker, HEADER_SIZE, MAX_MESSAGE_SIZE, TIMESTAMP_STEP, parseListenerFrame, signedSerialDelta, timestampMicroseconds } from './wire'

function message(sequence: number, timestamp: number, payload = [0xff]): ArrayBuffer {
  const buffer = new ArrayBuffer(HEADER_SIZE + payload.length)
  const view = new DataView(buffer)
  view.setUint16(0, sequence, false)
  view.setUint32(2, timestamp, false)
  new Uint8Array(buffer, HEADER_SIZE).set(payload)
  return buffer
}

describe('listener wire format', () => {
  it('parses big-endian sequence and timestamp followed by Opus payload', () => {
    const frame = parseListenerFrame(message(0x1234, 0x56789abc, [0xff, 0x00, 0x42]))
    expect(frame.sequence).toBe(0x1234)
    expect(frame.timestamp).toBe(0x56789abc)
    expect([...frame.payload]).toEqual([0xff, 0x00, 0x42])
  })

  it.each([0, 1, HEADER_SIZE - 1, HEADER_SIZE, MAX_MESSAGE_SIZE + 1])('rejects malformed length %d', (length) => {
    expect(() => parseListenerFrame(new ArrayBuffer(length))).toThrow('malformed listener frame')
  })

  it('uses serial arithmetic at both wrap boundaries', () => {
    expect(signedSerialDelta(0, 65535, 16)).toBe(1)
    expect(signedSerialDelta(0, 0xffffffff - 959, 32)).toBe(960)
    expect(signedSerialDelta(1, 2, 16)).toBe(-1)
    const tracker = new FrameContinuityTracker()
    tracker.push(parseListenerFrame(message(65535, 0xffffffff - 959)))
    const next = tracker.push(parseListenerFrame(message(0, 0)))
    expect(next.gap).toBe(false)
    expect(next.sequenceDelta).toBe(1)
    expect(next.timestampDelta).toBe(TIMESTAMP_STEP)
    expect(next.extendedTimestamp).toBe(2 ** 32)
    expect(timestampMicroseconds(next.extendedTimestamp)).toBe(Math.round(2 ** 32 * 1_000_000 / 48000))
  })

  it('detects intentional drops, duplicates, and reordering', () => {
    const tracker = new FrameContinuityTracker()
    tracker.push(parseListenerFrame(message(1, 960)))
    const dropped = tracker.push(parseListenerFrame(message(3, 2880)))
    expect(dropped).toMatchObject({ sequenceDelta: 2, timestampDelta: 1920, gap: true })
    const duplicate = tracker.push(parseListenerFrame(message(3, 2880)))
    expect(duplicate.gap).toBe(true)
    const reordered = tracker.push(parseListenerFrame(message(2, 1920)))
    expect(reordered).toMatchObject({ sequenceDelta: -1, timestampDelta: -960, gap: true })
  })
})
