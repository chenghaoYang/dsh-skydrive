/** Short, in-memory speech segments for DSH's configured speechToText provider. */
const RATE = 16000
const FRAME = 512

export function encodeSpeech(frames: Float32Array[]): ArrayBuffer {
  const bytes = 2 * frames.reduce((n, f) => n + f.length, 0)
  const wav = new ArrayBuffer(44 + bytes)
  const view = new DataView(wav)
  const ascii = (offset: number, text: string) => new Uint8Array(wav, offset, text.length).set(new TextEncoder().encode(text))
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + bytes, true)
  ascii(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, RATE, true)
  view.setUint32(28, RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, bytes, true)
  let offset = 44
  for (const frame of frames) {
    for (const sample of frame) {
      view.setInt16(offset, Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), true)
      offset += 2
    }
  }
  return wav
}

/** 32 ms frames, 256 ms lead-in, four voiced frames, 640 ms trailing silence. */
export function segmentSpeech(onSpeech: (wav: ArrayBuffer) => void, onLimit: () => void) {
  let frames: Float32Array[] = []
  let voiced = 0
  let quiet = 0
  let floor = 0.002
  return (frame: Float32Array) => {
    let power = 0
    for (const sample of frame) power += sample * sample
    const rms = Math.sqrt(power / frame.length)
    frames.push(frame)
    if (rms >= Math.max(0.008, floor * 3)) {
      voiced++
      quiet = 0
    } else {
      if (!voiced) {
        floor = floor * 0.94 + rms * 0.06
        if (frames.length > 8) frames.shift()
        return
      }
      quiet++
    }
    if (frames.length * FRAME >= RATE * 30) {
      // Never split a still-spoken request into two separately actionable tasks.
      onLimit()
    } else if (quiet >= 20) {
      if (voiced >= 4) onSpeech(encodeSpeech(frames))
      frames = []
      voiced = quiet = 0
    }
  }
}

const WORKLET = `
class SpeechFrames extends AudioWorkletProcessor {
  buffer = new Float32Array(${FRAME})
  used = 0
  process(inputs) {
    const channel = inputs[0]?.[0]
    if (!channel) return true
    for (const sample of channel) {
      this.buffer[this.used++] = sample
      if (this.used === this.buffer.length) {
        this.port.postMessage(this.buffer, [this.buffer.buffer])
        this.buffer = new Float32Array(${FRAME})
        this.used = 0
      }
    }
    return true
  }
}
registerProcessor('skydrive-speech', SpeechFrames)
`

export function canRecordSpeech(): boolean {
  return typeof AudioContext !== 'undefined' && typeof AudioWorkletNode !== 'undefined' &&
    typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function'
}

/** Only called from the user's mic click. The worklet produces no speaker output. */
export async function recordSpeech(
  signal: AbortSignal,
  onSpeech: (wav: ArrayBuffer) => void,
  onError: (code: string) => void,
): Promise<void> {
  const context = new AudioContext({ sampleRate: RATE })
  let stream: MediaStream | undefined
  let worklet: AudioWorkletNode | undefined
  const stop = () => {
    if (worklet) {
      worklet.port.close()
      worklet.disconnect()
    }
    stream?.getTracks().forEach((track) => track.stop())
    void context.close()
  }
  signal.addEventListener('abort', stop, { once: true })
  const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }))
  try {
    await Promise.all([context.resume(), context.audioWorklet.addModule(url)])
    if (signal.aborted) return
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    })
    if (signal.aborted) {
      stream.getTracks().forEach((track) => track.stop())
      return
    }
    for (const track of stream.getTracks()) track.onended = () => onError('audio-capture')
    const receive = segmentSpeech(onSpeech, () => onError('too-long'))
    worklet = new AudioWorkletNode(context, 'skydrive-speech')
    worklet.port.onmessage = (event) => { if (!signal.aborted) receive(event.data) }
    worklet.onprocessorerror = () => onError('audio-capture')
    context.createMediaStreamSource(stream).connect(worklet)
    worklet.connect(context.destination)
  } catch (error) {
    if (!signal.aborted) onError(error instanceof DOMException && error.name === 'NotAllowedError' ? 'not-allowed' : 'audio-capture')
  } finally {
    URL.revokeObjectURL(url)
  }
}
