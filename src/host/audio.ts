import { randomUUID } from 'node:crypto'
import { modelEndpoint, modelKey, modelName } from './model-endpoint.js'
import type { SkyDriveSettingsSnapshot as Settings, PluginStatus } from './types.js'
import type { DshInternalBridge } from './dsh-bridge.js'

/** Keep the recorder bound to the model shown when capture started. URLs and
 * credentials stay in the Host. Browser recognition is an explicit opt-in. */
export class SpeechInput {
  private lastSelection?: Settings
  private recordingRoute = ''
  private readonly bridge: DshInternalBridge
  private readonly settings: () => Settings

  constructor(bridge: DshInternalBridge, settings: () => Settings) {
    this.bridge = bridge
    this.settings = settings
  }

  provider(): PluginStatus['speech'] {
    const cfg = this.settings()
    if (!cfg.voiceInput || cfg.audioTransport === 'browser') return
    if (cfg.audioTransport === 'dsh') {
      return this.bridge.speechProvider() ?? { id: '', name: 'DSH', ready: false, cloud: false }
    }
    const last = this.lastSelection
    if (!last || cfg.audioUrl !== last.audioUrl || cfg.audioModel !== last.audioModel ||
      cfg.audioApiKeyEnv !== last.audioApiKeyEnv) {
      this.lastSelection = cfg
      this.recordingRoute = 'skydrive-audio-' + randomUUID()
    }
    const id = this.recordingRoute
    try {
      const name = modelName(cfg.audioModel)
      const url = new URL(modelEndpoint(cfg.audioUrl, 'audio/transcriptions'))
      modelKey({ apiKeyEnv: cfg.audioApiKeyEnv })
      const cloud = !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      return { id, name, cloud, ready: true }
    } catch {
      return { id, name: cfg.audioModel || 'Audio', cloud: false, ready: false }
    }
  }

  async transcribe(provider: string, audio: Uint8Array, signal: AbortSignal): Promise<string> {
    const current = this.provider()
    if (!current?.ready || current.id !== provider) throw new Error('Speech provider changed or unavailable')
    const cfg = this.settings()
    if (cfg.audioTransport === 'dsh') return this.bridge.transcribe(provider, audio, signal)
    const key = modelKey({ apiKeyEnv: cfg.audioApiKeyEnv })
    const form = new FormData()
    form.set('model', modelName(cfg.audioModel))
    form.set('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'speech.wav')
    const response = await fetch(modelEndpoint(cfg.audioUrl, 'audio/transcriptions'), {
      method: 'POST', body: form, redirect: 'error',
      headers: key ? { authorization: 'Bearer ' + key } : {},
      signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
    })
    if (!response.ok) throw new Error('Transcription failed (HTTP ' + response.status + ')')
    const data = await response.json() as { text?: unknown }
    if (typeof data.text !== 'string' || this.provider()?.id !== provider) throw new Error('Invalid or stale transcript')
    return data.text.trim()
  }
}
