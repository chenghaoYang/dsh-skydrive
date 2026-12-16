/** Use a generated waveform, never open a real microphone. Run the bundled worklet's
 * actual processor with Web Audio's 128-sample render quanta. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validateWave } from '@deepseek-ai/dsh-experimental-speech-to-text/wave'
import { createVoiceController } from '../src/client/companion/voice.ts'

test('speech from DSH: voice frames -> WAV -> host -> task; a late transcript after stop has no effect', async () => {
  const original = Object.fromEntries(['AudioContext','AudioWorkletNode','navigator','fetch'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  let Processor, worklet, closed = 0, stopped = 0
  const ready = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const fetchBlob = globalThis.fetch
  class Context {
    constructor(opts) { assert.equal(opts.sampleRate, 16000) }
    audioWorklet = {
      async addModule(url) {
        const source = await (await fetchBlob(url)).text()
        new Function('AudioWorkletProcessor', 'registerProcessor', source)(class {}, (_, Class) => { Processor = Class })
      },
    }
    async resume() {}
    async close() { closed++ }
    createMediaStreamSource() { return { connect() {} } }
  }
  class Worklet {
    port = { close() {} }
    connect() {
      worklet = new Processor()
      worklet.port = { postMessage: data => this.port.onmessage({ data }) }
      ready.resolve()
    }
    disconnect() {}
  }
  const track = { stop() { stopped++ } }
  const mediaDevices = { getUserMedia: async () => ({ getTracks: () => [track] }) }
  const send = (count, amplitude) => {
    const wave = Float32Array.from({ length: 128 }, (_, n) => amplitude * Math.sin(2 * Math.PI * n / 32))
    for (let i = 0; i < count; i++) worklet.process([[wave]])
  }
  const requests = []
  const tasks = []
  const state = []
  const controller = createVoiceController(() => ({
    ctor: null, provider: 'test recognizer', continuous: true,
    actions: {
      startTask(text, opts) { tasks.push([text, opts.voice]) },
      setVoiceState(patch) { state.push(patch) },
      captureDrivePage() { return null },
    },
    t: key => key, onDraft() {},
  }))
  try {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices } })
    globalThis.AudioContext = Context
    globalThis.AudioWorkletNode = Worklet
    globalThis.fetch = async (url, init) => {
      requests.push({ url, ...init })
      if (requests.length > 1) await pending.promise
      return Response.json({ text: 'SkyDrive，查看插件页' })
    }
    controller.start()
    await ready.promise
    for (let i = 0; i < 2; i++) {
      send(40, 0)
      send(36, 0.1)
      send(80, 0)
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(requests.length, 2)
    assert.equal(requests[0].url, 'api/skydrive/voice/transcribe?provider=test%20recognizer')
    assert.equal(requests[0].headers['content-type'], 'audio/wav')
    assert.ok(validateWave(new Uint8Array(requests[0].body), 30) > 1)
    assert.deepEqual(tasks, [['查看插件页', 'continuous']])
    controller.stop()
    assert.ok(requests[1].signal.aborted)
    pending.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(tasks.length, 1)
    assert.equal(stopped, 1)
    assert.equal(closed, 1)
    assert.equal(state.at(-1).voiceListening, false)
  } finally {
    controller.dispose()
    for (const [key, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})
