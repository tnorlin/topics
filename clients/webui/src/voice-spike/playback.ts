import type { DecodedAudio } from './decoders'
import { CHANNELS, SAMPLE_RATE } from './wire'

export interface TimedAudio extends DecodedAudio {
  extendedTimestamp: number
}

export interface RenderResult {
  frames: number
  energy: number
  durationSeconds: number
}

export interface RealtimeRenderResult extends RenderResult {
  state: string
}

export function pcmEnergy(samples: Float32Array): number {
  let energy = 0
  for (const sample of samples) {
    energy += sample * sample
  }
  return energy
}

function validateFrames(frames: TimedAudio[]): { firstTimestamp: number; endTimestamp: number } {
  if (frames.length === 0) {
    throw new Error('no decoded audio to render')
  }
  const firstTimestamp = frames[0].extendedTimestamp
  let endTimestamp = firstTimestamp
  for (const frame of frames) {
    if (frame.sampleRate !== SAMPLE_RATE || frame.channelData.length !== CHANNELS || frame.samplesDecoded <= 0 || frame.extendedTimestamp < firstTimestamp) {
      throw new Error('unsupported decoded audio format or timeline')
    }
    for (const channel of frame.channelData) {
      if (channel.length < frame.samplesDecoded) {
        throw new Error('decoded channel is shorter than its frame')
      }
    }
    endTimestamp = Math.max(endTimestamp, frame.extendedTimestamp + frame.samplesDecoded)
  }
  if (endTimestamp - firstTimestamp > SAMPLE_RATE * 120) {
    throw new Error('spike render exceeds two minutes')
  }
  return { firstTimestamp, endTimestamp }
}

function scheduleFrames(context: BaseAudioContext, destination: AudioNode, frames: TimedAudio[], firstTimestamp: number, startTime: number): number {
  let lastStart = startTime
  for (const frame of frames) {
    const buffer = context.createBuffer(CHANNELS, frame.samplesDecoded, SAMPLE_RATE)
    for (let channel = 0; channel < CHANNELS; channel++) {
      const samples = new Float32Array(frame.samplesDecoded)
      samples.set(frame.channelData[channel].subarray(0, frame.samplesDecoded))
      buffer.copyToChannel(samples, channel)
    }
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(destination)
    const offset = (frame.extendedTimestamp - firstTimestamp) / SAMPLE_RATE
    lastStart = startTime + offset
    source.start(lastStart)
  }
  return lastStart
}

export async function renderOffline(frames: TimedAudio[]): Promise<RenderResult> {
  const { firstTimestamp, endTimestamp } = validateFrames(frames)
  const length = Math.ceil(endTimestamp - firstTimestamp)
  const context = new OfflineAudioContext(CHANNELS, length, SAMPLE_RATE)
  scheduleFrames(context, context.destination, frames, firstTimestamp, 0)
  const rendered = await context.startRendering()
  let energy = 0
  for (let channel = 0; channel < rendered.numberOfChannels; channel++) {
    energy += pcmEnergy(rendered.getChannelData(channel))
  }
  return { frames: rendered.length, energy, durationSeconds: rendered.duration }
}

export async function renderRealtime(frames: TimedAudio[]): Promise<RealtimeRenderResult> {
  const { firstTimestamp, endTimestamp } = validateFrames(frames)
  const context = new AudioContext({ sampleRate: SAMPLE_RATE })
  try {
    const analyser = context.createAnalyser()
    analyser.fftSize = 2048
    analyser.connect(context.destination)
    await context.resume()
    const startTime = context.currentTime + 0.1
    const lastStart = scheduleFrames(context, analyser, frames, firstTimestamp, startTime)
    const sampleDelay = Math.max(0, (lastStart + 0.01 - context.currentTime) * 1000)
    await new Promise((resolve) => setTimeout(resolve, sampleDelay))
    const samples = new Float32Array(analyser.fftSize)
    analyser.getFloatTimeDomainData(samples)
    return {
      frames: Math.ceil(endTimestamp - firstTimestamp),
      energy: pcmEnergy(samples),
      durationSeconds: (endTimestamp - firstTimestamp) / SAMPLE_RATE,
      state: context.state,
    }
  } finally {
    await context.close()
  }
}
