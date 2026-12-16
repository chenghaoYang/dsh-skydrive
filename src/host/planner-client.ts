/** DSH model service, Chat Completions and Anthropic Messages streaming. */
import {
  describeDshModel,
  isDshRouteRegistered,
  streamViaDshLlm,
  type DshLlmRoute,
  type DshImageRef,
  type DshModelProfile,
  type PlannerEffortTier,
  type PlannerTransport,
} from './dsh-llm-transport.js'
import http from 'node:http'
import https from 'node:https'
import { randomUUID } from 'node:crypto'
import { modelEndpoint, modelKey, modelName } from './model-endpoint.js'
import { redactSecrets } from './redact.js'
import { SseJsonDecoder } from './sse.js'
import type { PlannerHealthStatus } from './types.js'

export const ANTHROPIC_API_VERSION = '2023-06-01'
export const MIN_PLANNER_MAX_TOKENS = 2048
export const DEFAULT_MAX_RETRIES = 2
export const DEFAULT_RETRY_BASE_DELAY_MS = 400
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
export interface PlannerMessage {
  role: 'user' | 'assistant'
  content: string | Array<Record<string, unknown>>
}

export interface PlannerStreamOptions {
  /** Only the next call to the approved DSH route may consume this reference. */
  windowImage?: { provider: string; model: string; attachment: DshImageRef }
  system?: string
  maxTokens?: number
  model?: string
  signal?: AbortSignal
  timeoutMs?: number
  /** How hard to think on this call (DSH model service only; see PlannerEffortTier). */
  effortTier?: PlannerEffortTier
}

export interface PlannerCompletionResult {
  text: string
  model: string
  stopReason: string | null
  inputTokens: number
  outputTokens: number
  latencyMs: number
}

export interface PlannerClientOptions {
  url?: string
  model?: string
  apiKey?: string
  apiKeyEnv?: string
  maxTokens?: number
  maxRetries?: number
  retryBaseDelayMs?: number
  requestTimeoutMs?: number
  env?: NodeJS.ProcessEnv
  transport?: PlannerTransport
  /** Lazily resolves the DSH model-service route (null when unavailable). */
  dshRoute?: () => DshLlmRoute | null
}

export type EffectiveTransport =
  | { kind: 'openai' | 'anthropic' }
  | { kind: 'dsh'; route: DshLlmRoute }
  | { kind: 'none'; reason: string }

export class PlannerError extends Error {
  readonly status?: number
  readonly retryable: boolean

  constructor(
    message: string,
    opts?: { status?: number; retryable?: boolean; cause?: unknown },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined)
    this.name = 'PlannerError'
    this.status = opts?.status
    this.retryable = opts?.retryable ?? false
  }
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError') return true
  return false
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const err = new Error('Operation aborted')
  err.name = 'AbortError'
  return err
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(createAbortError(signal))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortError(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

interface OpenedHttpStream {
  status: number
  headers: http.IncomingHttpHeaders
  response: http.IncomingMessage
  abortCleanup: () => void
  destroy: () => void
}

function openRawHttpRequest(
  targetUrl: string,
  opts: {
    method: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: string
    timeoutMs: number
    signal?: AbortSignal
  },
): Promise<OpenedHttpStream> {
  const parsed = new URL(targetUrl)
  const transport = parsed.protocol === 'https:' ? https : http

  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(createAbortError(opts.signal))
      return
    }

    let settled = false
    let req: http.ClientRequest | undefined

    const finishReject = (err: Error) => {
      if (settled) return
      settled = true
      cleanupAbort()
      reject(err)
    }

    const onAbort = () => {
      req?.destroy(createAbortError(opts.signal))
      finishReject(createAbortError(opts.signal))
    }

    const cleanupAbort = () => {
      opts.signal?.removeEventListener('abort', onAbort)
    }

    opts.signal?.addEventListener('abort', onAbort, { once: true })

    req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: opts.method,
        headers: opts.headers,
        // Explicitly disable proxy agents — connect directly to target host.
        agent: false,
      },
      (res) => {
        if (settled) {
          res.resume()
          return
        }
        settled = true
        const status = res.statusCode ?? 0
        const onAbortRes = () => {
          res.destroy(createAbortError(opts.signal))
        }
        opts.signal?.addEventListener('abort', onAbortRes, { once: true })
        const fullCleanup = () => {
          cleanupAbort()
          opts.signal?.removeEventListener('abort', onAbortRes)
        }
        resolve({
          status,
          headers: res.headers,
          response: res,
          abortCleanup: fullCleanup,
          destroy: () => {
            fullCleanup()
            req?.destroy()
            res.destroy()
          },
        })
      },
    )

    req.setTimeout(opts.timeoutMs, () => {
      const err = new PlannerError(`planner HTTP request timed out after ${opts.timeoutMs}ms`, {
        retryable: true,
      })
      req?.destroy(err)
      finishReject(err)
    })

    req.on('error', (err) => {
      if (isAbortError(err, opts.signal)) {
        finishReject(createAbortError(opts.signal))
        return
      }
      if (err instanceof PlannerError) {
        finishReject(err)
        return
      }
      finishReject(
        new PlannerError(`planner network error: ${err.message}`, {
          retryable: true,
          cause: err,
        }),
      )
    })

    if (opts.body !== undefined) {
      req.write(opts.body)
    }
    req.end()
  })
}

export class PlannerClient {
  private readonly optionsSource: () => PlannerClientOptions
  private staticOptions: PlannerClientOptions

  lastModel: string | null = null
  lastStopReason: string | null = null
  lastInputTokens = 0
  lastOutputTokens = 0

  constructor(options: PlannerClientOptions | (() => PlannerClientOptions) = {}) {
    if (typeof options === 'function') {
      this.optionsSource = options
      this.staticOptions = {}
    } else {
      this.staticOptions = { ...options }
      this.optionsSource = () => this.staticOptions
    }
  }

  updateOptions(patch: Partial<PlannerClientOptions>): void {
    this.staticOptions = { ...this.staticOptions, ...patch }
  }

  private currentOptions(): PlannerClientOptions {
    return this.optionsSource()
  }

  getModel(): string {
    const t = this.resolveTransport()
    if (t.kind === 'dsh') return t.route.model
    return t.kind === 'none' ? '' : this.currentOptions().model?.trim() || ''
  }

  resolveTransport(): EffectiveTransport {
    const opts = this.currentOptions()
    if (opts.transport === 'openai' || opts.transport === 'anthropic') return { kind: opts.transport }
    const route = opts.dshRoute?.()
    return route ? { kind: 'dsh', route } : { kind: 'none', reason: 'DSH model service or selected model unavailable' }
  }

  /** Inspect settings only. No model requests on startup or when opening the pill. */
  async checkHealth(_signal?: AbortSignal): Promise<PlannerHealthStatus> {
    const transport = this.resolveTransport()
    if (transport.kind === 'none') return { reachable: false, detail: transport.reason }
    if (transport.kind === 'dsh') {
      const registered = isDshRouteRegistered(transport.route)
      return {
        reachable: registered,
        detail: registered
          ? 'DSH model service: ' + transport.route.provider + '/' + transport.route.model
          : 'DSH provider is not registered',
      }
    }
    try {
      const cfg = this.currentOptions()
      modelEndpoint(cfg.url, transport.kind === 'openai' ? 'chat/completions' : 'messages')
      modelName(cfg.model)
      try {
        modelKey(cfg)
      } catch (error) {
        return { reachable: false, missingKey: true, detail: (error as Error).message }
      }
      return { reachable: true, detail: 'Configured (not probed)' }
    } catch (err) {
      return { reachable: false, detail: (err as Error).message }
    }
  }

  async *stream(
    messages: PlannerMessage[],
    opts: PlannerStreamOptions = {},
  ): AsyncGenerator<string> {
    const transport = this.resolveTransport()
    if (opts.windowImage && (transport.kind !== 'dsh' ||
      transport.route.provider !== opts.windowImage.provider || transport.route.model !== opts.windowImage.model)) {
      throw new PlannerError('The selected model changed. Window image withheld.', { retryable: false })
    }
    if (transport.kind === 'none') {
      throw new PlannerError(transport.reason, { retryable: false })
    }
    if (transport.kind === 'dsh') {
      yield* this.streamDsh(transport.route, messages, opts)
      return
    }
    const cfg = this.currentOptions()
    const key = modelKey(cfg)
    const chat = transport.kind === 'openai'
    const messagesUrl = modelEndpoint(cfg.url, chat ? 'chat/completions' : 'messages')
    const model = modelName(opts.model ?? cfg.model)
    const maxTokens = Math.max(
      Math.floor(opts.maxTokens ?? cfg.maxTokens ?? MIN_PLANNER_MAX_TOKENS),
      MIN_PLANNER_MAX_TOKENS,
    )
    const maxRetries = Math.max(0, Math.floor(cfg.maxRetries ?? DEFAULT_MAX_RETRIES))
    const retryBaseDelayMs = Math.max(0, cfg.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS)
    const timeoutMs = opts.timeoutMs ?? cfg.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

    const payload: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      stream: true,
      messages,
    }
    if (opts.system && opts.system.trim()) {
      if (chat) payload.messages = [{ role: 'system', content: opts.system }, ...messages]
      else payload.system = opts.system
    }
    const bodyText = JSON.stringify(payload)

    let yieldedText = false

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (opts.signal?.aborted) {
        throw createAbortError(opts.signal)
      }

      this.lastModel = null
      this.lastStopReason = null
      this.lastInputTokens = 0
      this.lastOutputTokens = 0

      let opened: OpenedHttpStream | undefined
      try {
        opened = await openRawHttpRequest(messagesUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(chat ? {} : { 'anthropic-version': ANTHROPIC_API_VERSION, 'x-litellm-session-id': randomUUID() }),
            ...(key ? (chat ? { authorization: 'Bearer ' + key } : { 'x-api-key': key }) : {}),
            accept: 'text/event-stream',
          },
          body: bodyText,
          timeoutMs,
          signal: opts.signal,
        })

        if (opened.status < 200 || opened.status >= 300) {
          opened.response.resume()
          const retryable = isRetryableStatus(opened.status)
          throw new PlannerError(
            'HTTP ' + opened.status + ' from planner',
            { status: opened.status, retryable },
          )
        }

        // Ported from upstream PR #32: JSON may span several `data:` lines, and
        // UTF-8 is decoded across chunk boundaries (see ./sse.ts).
        const decoder = new SseJsonDecoder()
        let sawErrorEvent: string | null = null
        // Ported from upstream PR #7: a stream that stops before message_stop /
        // stop_reason / [DONE] was cut off mid-answer; its text is not a full plan.
        let terminated = false

        const processEvent = (raw: unknown): string | null => {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
          const ev = raw as Record<string, unknown>
          if (chat) {
            if (ev.error) throw new PlannerError('Chat completion stream returned an error')
            const usage = ev.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined
            if (typeof usage?.prompt_tokens === 'number') this.lastInputTokens = usage.prompt_tokens
            if (typeof usage?.completion_tokens === 'number') this.lastOutputTokens = usage.completion_tokens
            if (typeof ev.model === 'string') this.lastModel = ev.model
            const choice = Array.isArray(ev.choices) ? ev.choices[0] : undefined
            if (choice?.finish_reason) {
              this.lastStopReason = choice.finish_reason
              if (choice.finish_reason !== 'stop') throw new PlannerError('Chat completion interrupted: ' + choice.finish_reason)
              terminated = true
            }
            return typeof choice?.delta?.content === 'string' && choice.delta.content ? choice.delta.content : null
          }
          const evType = ev.type
          if (evType === 'message_start') {
            const msg = ev.message as Record<string, unknown> | undefined
            if (msg && typeof msg.model === 'string') {
              this.lastModel = msg.model
            }
            const usage = msg?.usage as Record<string, unknown> | undefined
            if (usage && typeof usage.input_tokens === 'number') {
              this.lastInputTokens = usage.input_tokens
            }
            return null
          }

          if (evType === 'content_block_delta') {
            const delta = ev.delta as Record<string, unknown> | undefined
            if (!delta) return null
            if (delta.type === 'thinking_delta' || delta.type === 'signature_delta') {
              return null
            }
            if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
              return delta.text
            }
            return null
          }

          if (evType === 'message_delta') {
            const delta = ev.delta as Record<string, unknown> | undefined
            if (delta && typeof delta.stop_reason === 'string') {
              this.lastStopReason = delta.stop_reason
              terminated = true
            }
            const usage = ev.usage as Record<string, unknown> | undefined
            if (usage && typeof usage.output_tokens === 'number') {
              this.lastOutputTokens = usage.output_tokens
            }
            return null
          }

          if (evType === 'message_stop') {
            terminated = true
            return null
          }

          if (evType === 'error') {
            const errObj = ev.error as Record<string, unknown> | undefined
            const msg =
              (typeof errObj?.message === 'string' && errObj.message) ||
              (typeof ev.message === 'string' && ev.message) ||
              JSON.stringify(ev)
            sawErrorEvent = redactSecrets(msg, [key])
          }
          return null
        }

        for await (const rawChunk of opened.response) {
          if (opts.signal?.aborted) {
            throw createAbortError(opts.signal)
          }
          const bytes = typeof rawChunk === 'string' ? rawChunk : (rawChunk as Uint8Array)
          for (const ev of decoder.push(bytes)) {
            const deltaText = processEvent(ev)
            if (sawErrorEvent !== null) {
              throw new PlannerError(`planner SSE error: ${sawErrorEvent}`, { retryable: false })
            }
            if (deltaText !== null) {
              yieldedText = true
              yield deltaText
            }
          }
        }

        for (const ev of decoder.end()) {
          const deltaText = processEvent(ev)
          if (sawErrorEvent !== null) {
            throw new PlannerError(`planner SSE error: ${sawErrorEvent}`, { retryable: false })
          }
          if (deltaText !== null) {
            yieldedText = true
            yield deltaText
          }
        }

        if (yieldedText && this.lastStopReason === 'max_tokens') {
          throw new PlannerError('planner reply interrupted: max_tokens', { retryable: false })
        }
        if (yieldedText && !terminated && (chat || !decoder.done)) {
          // Text already reached the caller, so this must not be retried silently.
          throw new PlannerError(
            chat ? 'Chat stream ended before finish_reason' : 'Messages stream ended before message_stop (connection dropped mid-answer)',
            { retryable: false },
          )
        }

        if (!yieldedText) {
          if (this.lastStopReason === 'max_tokens') {
            throw new PlannerError(
              'planner returned empty text with stop_reason="max_tokens" (thinking tokens exhausted budget; increase maxTokens)',
              { retryable: false },
            )
          }
          throw new PlannerError('planner SSE stream completed without emitting any text_delta', {
            retryable: true,
          })
        }

        return
      } catch (err) {
        opened?.destroy()
        if (isAbortError(err, opts.signal)) {
          throw createAbortError(opts.signal)
        }
        const retryable =
          !yieldedText &&
          attempt < maxRetries &&
          (err instanceof PlannerError ? err.retryable : true)
        if (!retryable) {
          throw err instanceof Error ? err : new PlannerError(redactSecrets(String(err), [key]), { retryable: false })
        }
        const delayMs = retryBaseDelayMs * 2 ** attempt
        await sleepAbortable(delayMs, opts.signal)
      } finally {
        opened?.abortCleanup()
      }
    }
  }

  private async *streamDsh(
    route: DshLlmRoute,
    messages: PlannerMessage[],
    opts: PlannerStreamOptions,
  ): AsyncGenerator<string> {
    const cfg = this.currentOptions()
    this.lastModel = route.model
    this.lastStopReason = null
    this.lastInputTokens = 0
    this.lastOutputTokens = 0
    const maxTokens = Math.max(
      Math.floor(opts.maxTokens ?? cfg.maxTokens ?? MIN_PLANNER_MAX_TOKENS),
      MIN_PLANNER_MAX_TOKENS,
    )
    try {
      yield* streamViaDshLlm(route, messages, {
        image: opts.windowImage?.attachment,
        system: opts.system,
        maxTokens,
        signal: opts.signal,
        ...(opts.effortTier ? { effortTier: opts.effortTier } : {}),
        onUsage: (u) => {
          this.lastInputTokens = u.inputTokens
          this.lastOutputTokens = u.outputTokens
        },
      })
      this.lastStopReason = 'end_turn'
    } catch (err) {
      if (opts.signal?.aborted) throw createAbortError(opts.signal)
      throw new PlannerError(redactSecrets(err instanceof Error ? err.message : String(err)), {
        retryable: false,
        cause: err,
      })
    }
  }

  /**
   * What the planner's model can do (reasoning levels, image input) when the
   * planner runs on the DSH model service; `null` on the direct planner transport,
   * where neither is discoverable.
   */
  async plannerProfile(signal?: AbortSignal): Promise<DshModelProfile | null> {
    const transport = this.resolveTransport()
    if (transport.kind !== 'dsh') return null
    return describeDshModel(transport.route, signal)
  }

  async imageRoute(signal: AbortSignal): Promise<{ provider: string; model: string } | undefined> {
    const target = this.resolveTransport()
    if (target.kind !== 'dsh') return
    if (!(await describeDshModel(target.route, signal)).acceptsImages) return
    return { provider: target.route.provider, model: target.route.model }
  }

  async complete(
    messages: PlannerMessage[],
    opts: PlannerStreamOptions = {},
  ): Promise<PlannerCompletionResult> {
    const start = Date.now()
    const parts: string[] = []
    for await (const chunk of this.stream(messages, opts)) {
      parts.push(chunk)
    }
    return {
      text: parts.join(''),
      model: this.lastModel ?? opts.model ?? this.getModel(),
      stopReason: this.lastStopReason,
      inputTokens: this.lastInputTokens,
      outputTokens: this.lastOutputTokens,
      latencyMs: Date.now() - start,
    }
  }
}
