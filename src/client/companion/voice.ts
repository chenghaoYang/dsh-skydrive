/** DSH native recognition and browser speech share one command and cancellation path. */
import { transcribeVoice } from '../api'
import { recordSpeech } from './recording'
import { clearsMarks, instantTarget } from '../../instant-target'
import type { UiSnapshot } from '../../host/types'
import type { SkyDriveClientActions, TranslateFn } from '../shared/state'

export interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((ev: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null
  onerror: ((ev: { error?: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort?: () => void
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike

export function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as Record<string, unknown>
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition
  return typeof ctor === 'function' ? (ctor as SpeechRecognitionCtor) : null
}

export interface VoiceDeps {
  actions: Pick<SkyDriveClientActions, 'setVoiceState' | 'judgeVoice' | 'startTask' | 'stopActiveRun' | 'captureDrivePage'>
  t: TranslateFn
  sessionId?: string
  provider?: string
  continuous?: boolean
  running?: boolean
  pointFor?: (text: string) => string | null | undefined
  clearGuidance?: () => void
  /** Mirror the live transcript into the pill's field. */
  onDraft: (text: string) => void
  /** Called right before a voice transcript starts a run. */
  onSubmit?: (text: string) => void
  /** Override for tests. */
  ctor?: SpeechRecognitionCtor | null
}

export interface VoiceController {
  start(): void
  stop(): void
  isActive(): boolean
  dispose(): void
}

export const EARLY_ACT_DEBOUNCE_MS = 700
const MIN_EARLY_ACT_CHARS = 4
// A partial can sound complete before the speaker adds "don't send it".
// Wait for the final transcript when the request names a consequential action.
const WAIT_FOR_FINAL = /发送|提交|确认|删除|清空|安装|启用|禁用|支付|授权|定时|新建|创建|保存|\b(send|submit|confirm|delete|remove|install|enable|disable|pay|approve|schedule|create|save)\b/i
const STOP = /(?:^(?:stop|never mind|停(?:止|下)?|取消操作)|先别点(?:击)?|先停一下|算了)[。.!！]?$/i

export interface VoiceUtterance {
  utteranceId: string
  seq: number
  final: boolean
}

export function newUtteranceId(): string {
  try {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
    if (c && typeof c.randomUUID === 'function') return `utt-${c.randomUUID()}`
  } catch {
    // Fall through.
  }
  return `utt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

const ADDRESS = /^(?:hey\s+)?sky\s*drive(?:[，,：:\s]+|(?=[\u4e00-\u9fff]))/i

export function createVoiceController(getDeps: () => VoiceDeps): VoiceController {
  let lifetime: AbortController | undefined
  let closePartial: (() => void) | undefined

  const halt = () => {
    lifetime?.abort()
    lifetime = undefined
    closePartial?.()
    closePartial = undefined
  }

  const stop = (notice: string | null = null) => {
    halt()
    const deps = getDeps()
    deps.actions.setVoiceState({ voiceListening: false, voiceNotice: notice })
  }

  function start() {
    halt()
    const deps = getDeps()
    const { provider, continuous } = deps
    const Ctor = deps.ctor === undefined ? getSpeechRecognitionCtor() : deps.ctor
    if (!provider && !Ctor) {
      stop(deps.t('companion.voice.unsupported'))
      return
    }

    lifetime = new AbortController()
    const { signal } = lifetime
    const utteranceId = newUtteranceId()
    let seq = 0
    let revision = 0
    let lastText = ''
    let lastJudged = ''
    let timer: ReturnType<typeof setTimeout> | undefined

    const judge = async (text: string, final: boolean) => {
      const d = getDeps()
      try {
        return await d.actions.judgeVoice(text, d.sessionId, {
          utteranceId: continuous ? newUtteranceId() : utteranceId, seq: ++seq, final,
        })
      } catch {
        return null
      }
    }
    closePartial = () => {
      clearTimeout(timer)
      if (!continuous && !provider && lastText) void judge(lastText, true)
    }
    const error = (code: string) => {
      if (signal.aborted) return
      const { t } = getDeps()
      if (code === 'aborted') stop()
      else if (code === 'no-speech') stop(t('companion.voice.noSpeech'))
      else if (code === 'not-allowed' || code === 'service-not-allowed') stop(t('companion.voice.denied'))
      else if (code === 'transcription') stop(t('companion.voice.transcription'))
      else if (code === 'too-long') stop(t('companion.voice.tooLong'))
      else stop(t('companion.voice.error', { code }))
    }
    const commit = (text: string, early = false, uiSnapshot?: UiSnapshot) => {
      if (signal.aborted) return
      const d = getDeps()
      const pointedId = d.pointFor?.(text)
      if (pointedId === null) {
        const voiceNotice = d.t('companion.missingMark')
        d.onDraft('')
        if (!continuous) stop(voiceNotice)
        else d.actions.setVoiceState({ voiceNotice })
        return
      }
      if (!continuous) stop(early ? d.t('companion.voice.earlyAct') : null)
      d.onSubmit?.(text)
      void d.actions.startTask(text, { voice: continuous ? 'continuous' : 'single', uiSnapshot,
        ...(pointedId ? { pointedId } : {}) })
    }
    const onTranscript = (text: string, final: boolean) => {
      if (signal.aborted) return
      if (!final && text === lastText) return
      const current = ++revision
      clearTimeout(timer)
      lastText = text
      const d = getDeps()
      d.onDraft(text)
      d.actions.setVoiceState({ voiceTranscript: text, voiceNotice: null })
      const instruction = text.replace(ADDRESS, '').trim()
      if (clearsMarks(instruction)) {
        if (final) {
          lastText = ''
          if (!continuous) stop()
          d.onDraft('')
          d.clearGuidance?.()
        }
        return
      }
      if (STOP.test(instruction) || /^(?:停止聆听|关闭麦克风|stop listening)[。.!！]?$/i.test(instruction)) {
        if (final) {
          lastText = ''
          stop()
          d.onDraft('')
          void d.actions.stopActiveRun()
        }
        return
      }
      if (!instruction) return
      if (continuous) {
        // Always wait for a complete phrase in open-mic mode. A new phrase
        // supersedes a pending decision. Never run a local chatter heuristic.
        if (!final) return
        lastText = ''
        d.onDraft('')
        if (ADDRESS.test(text)) return commit(instruction)
        if (d.running && /^(?:暂停|暂停一下|先等等|继续|继续执行|pause|resume|continue)[。.!！]?$/i.test(text)) return commit(text)
        // "This switch" is ambiguous to a transcript-only classifier. Submit
        // the very same observation that resolved the reference, even if
        // stopping a previous task delays POST /run. Click risk is still gated.
        const snapshot = d.actions.captureDrivePage()
        const pointedId = d.pointFor?.(text)
        if (pointedId === null) return commit(text)
        if (snapshot && instantTarget(text, snapshot, pointedId)) return commit(text, false, snapshot)
        void judge(text, true).then((answer) => {
          if (signal.aborted || current !== revision || answer?.stale) return
          if (answer && /^(?:systemone|openai):/.test(answer.backend) && answer.shouldStart) commit(text)
          else getDeps().actions.setVoiceState({ voiceNotice: d.t('companion.voice.address') })
        })
        return
      }
      if (final) return commit(instruction)
      if (text.length < MIN_EARLY_ACT_CHARS || text === lastJudged || WAIT_FOR_FINAL.test(text)) return
      timer = setTimeout(async () => {
        lastJudged = text
        const answer = await judge(text, false)
        if (!signal.aborted && current === revision && answer?.shouldStart && !answer.stale) commit(instruction, true)
      }, EARLY_ACT_DEBOUNCE_MS)
    }

    deps.actions.setVoiceState({ voiceListening: true, voiceTranscript: '', voiceNotice: null })
    if (provider) {
      let transcription: AbortController | undefined
      signal.addEventListener('abort', () => transcription?.abort(), { once: true })
      const submitSegment = async (wav: ArrayBuffer) => {
        if (signal.aborted || (!continuous && transcription)) return
        transcription?.abort()
        revision++
        const request = (transcription = new AbortController())
        getDeps().actions.setVoiceState({ voiceNotice: deps.t('companion.voice.transcribing') })
        try {
          const text = (await transcribeVoice(provider, wav, request.signal)).trim()
          if (request.signal.aborted) return
          if (text) onTranscript(text, true)
          else if (!continuous) error('no-speech')
          else getDeps().actions.setVoiceState({ voiceNotice: null })
        } catch {
          if (!request.signal.aborted) error('transcription')
        }
      }
      void recordSpeech(signal, submitSegment, error).catch(() => error('audio-capture'))
      return
    }

    try {
      if (!Ctor) return
      const r = new Ctor()
      r.continuous = !!continuous
      r.interimResults = true
      r.lang = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US'
      let consumed = 0
      r.onresult = ({ results }) => {
        // Web Speech repeats all previous final results on every callback.
        if (results.length <= consumed) return
        let text = ''
        let final = true
        for (let i = consumed; i < results.length; i++) {
          text += results[i]?.[0]?.transcript ?? ''
          if (!results[i]?.isFinal) final = false
        }
        if (final) consumed = results.length
        onTranscript(text.trim(), final)
      }
      r.onerror = (event) => error(event.error || 'unknown')
      r.onend = () => { if (!signal.aborted) stop() }
      signal.addEventListener('abort', () => {
        r.onresult = null
        r.onerror = null
        r.onend = null
        try { r.stop() } catch { /* already ended */ }
      }, { once: true })
      r.start()
    } catch {
      stop(deps.t('companion.voice.unsupported'))
    }
  }

  return { start, stop, isActive: () => !!lifetime, dispose: halt }
}
