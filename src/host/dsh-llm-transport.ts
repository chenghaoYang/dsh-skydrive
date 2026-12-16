/**
 * Zero-config planner transport: stream SkyDrive planner calls through
 * DSH's own provider-neutral model service (`ctx.llm`) using the deployment
 * default model (`ctx.agentDefaultModel.currentSelection()`), so SkyDrive works
 * with whatever model the user already configured in DSH — no separate API key.
 *
 * Both services are optional: when either is missing the route resolves to
 * `null` and the user can select another provider.
 */

import type { PlannerMessage } from './planner-client.js'
import { redactSecrets } from './redact.js'

export type { PlannerTransportSetting as PlannerTransport } from './types.js'

/** Subset of `@deepseek-ai/dsh-llm` StreamChunk that the planner consumes. */
export type DshStreamChunkLike =
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'usage'; usage: { inputTokens?: number; outputTokens?: number } }
  | {
      type: 'finish'
      reason: { kind: string; failure?: { message?: string; code?: string } }
    }
  | { type: string; [key: string]: unknown }

/** DSH-owned image reference as returned by inspect(window.getScreenshot()). */
export interface DshImageRef {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
}

type InputBlock = { type: 'text'; text: string } | { type: 'image'; attachment: DshImageRef }
export interface DshLlmLike {
  stream(options: {
    provider: string
    model: string
    reasoningEffort?: string
    messages: Array<{ role: 'user'; content: InputBlock[] }>
    system?: string
    maxTokens?: number
    signal?: AbortSignal
  }): AsyncIterable<DshStreamChunkLike>
  listProviders?: () => unknown
  /** Exact-route metadata (reasoning levels, accepted input kinds). Optional: older DSH lacks it. */
  resolveModelInfo?: (
    provider: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<{
    inputModalities?: readonly string[]
    reasoning?: { efforts?: ReadonlyArray<{ id?: unknown }>; defaultEffort?: unknown }
    context?: { contextWindow?: number }
  }>
}

/**
 * How hard the planner should think on a turn. The route's own effort ids are
 * opaque and differ per provider, so callers name a tier and the transport
 * maps it onto whatever levels the model actually offers.
 *  - `fast`:  routine continuation (the cheapest level)
 *  - `think`: the first turn of a task, or a turn reading a fresh screen
 *  - `deep`:  recovery after a failure, refusal or stale target
 */
export type PlannerEffortTier = 'fast' | 'think' | 'deep'

export interface DshModelProfile {
  /** Reasoning effort ids, least to greatest. Empty when the route exposes none. */
  efforts: string[]
  /** true / false when the route declares it, undefined when unknown. */
  acceptsImages?: boolean
  contextWindow?: number
}

const PROFILE_TTL_MS = 5 * 60_000
const profileCache = new WeakMap<object, Map<string, { at: number; profile: Promise<DshModelProfile> }>>()

/**
 * Read (and cache) what the route's model can do. Never throws: an unknown
 * model simply has no selectable efforts and unknown image support.
 */
export function describeDshModel(route: DshLlmRoute, signal?: AbortSignal): Promise<DshModelProfile> {
  const llm = route.llm
  if (typeof llm.resolveModelInfo !== 'function') return Promise.resolve({ efforts: [] })
  let perLlm = profileCache.get(llm)
  if (!perLlm) {
    perLlm = new Map()
    profileCache.set(llm, perLlm)
  }
  const key = `${route.provider}/${route.model}`
  const hit = perLlm.get(key)
  const now = Date.now()
  if (hit && now - hit.at < PROFILE_TTL_MS) return hit.profile
  const profile = (async (): Promise<DshModelProfile> => {
    try {
      const info = await llm.resolveModelInfo!(route.provider, route.model, signal)
      const efforts = (info?.reasoning?.efforts ?? [])
        .map((e) => (typeof e?.id === 'string' ? e.id : ''))
        .filter((id) => id.length > 0)
      const modalities = info?.inputModalities
      return {
        efforts,
        ...(Array.isArray(modalities) ? { acceptsImages: modalities.includes('image') } : {}),
        ...(typeof info?.context?.contextWindow === 'number' ? { contextWindow: info.context.contextWindow } : {}),
      }
    } catch {
      return { efforts: [] }
    }
  })()
  perLlm.set(key, { at: now, profile })
  // A failed lookup is not worth remembering for five minutes.
  void profile.then((p) => {
    if (p.efforts.length === 0 && p.acceptsImages === undefined) perLlm!.delete(key)
  })
  return profile
}

/**
 * Map a tier onto the model's own effort ladder. With one level there is
 * nothing to choose; with two, anything above `fast` turns thinking on; with
 * more, `think` takes the second rung and `deep` the third.
 */
export function pickEffort(efforts: readonly string[], tier: PlannerEffortTier): string | undefined {
  if (efforts.length === 0) return undefined
  const rung = tier === 'fast' ? 0 : tier === 'think' ? 1 : 2
  return efforts[Math.min(rung, efforts.length - 1)]
}

export interface DshDefaultModelLike {
  currentSelection(): { provider?: string; model?: string; reasoningEffort?: string } | undefined
}

export interface DshLlmRoute {
  llm: DshLlmLike
  provider: string
  model: string
  reasoningEffort?: string
}

export interface DshLlmUsage {
  inputTokens: number
  outputTokens: number
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * Resolve the DSH route. Explicit `provider`/`model` overrides win; otherwise the
 * deployment default model is used. Returns `null` when the model service or a
 * complete provider+model pair is unavailable.
 */
export function resolveDshLlmRoute(
  llm: DshLlmLike | undefined,
  defaults: DshDefaultModelLike | undefined,
  override: { provider?: string; model?: string } = {},
): DshLlmRoute | null {
  if (!llm || typeof llm.stream !== 'function') return null
  let selection: ReturnType<DshDefaultModelLike['currentSelection']>
  try {
    selection = defaults?.currentSelection?.()
  } catch {
    selection = undefined
  }
  const provider = nonEmpty(override.provider) ?? nonEmpty(selection?.provider)
  const model = nonEmpty(override.model) ?? nonEmpty(selection?.model)
  if (!provider || !model) return null
  const reasoningEffort = nonEmpty(override.provider) ? undefined : nonEmpty(selection?.reasoningEffort)
  return { llm, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

/** Whether the route's provider is currently registered with the model service. */
export function isDshRouteRegistered(route: DshLlmRoute): boolean {
  try {
    const list = route.llm.listProviders?.()
    if (!Array.isArray(list)) return true
    return list.some((entry) => {
      if (typeof entry === 'string') return entry === route.provider
      if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>
        return rec.id === route.provider || rec.name === route.provider || rec.provider === route.provider
      }
      return false
    })
  } catch {
    return true
  }
}

function blockToText(block: Record<string, unknown>): string {
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  if (block.type === 'image') return '[image omitted]'
  try {
    return JSON.stringify(block)
  } catch {
    return ''
  }
}

function contentToText(content: PlannerMessage['content']): string {
  if (typeof content === 'string') return content
  return content.map((b) => blockToText(b)).filter(Boolean).join('\n')
}

/**
 * Convert planner messages to request-only user inputs. The planner sends one
 * user message per turn; any assistant history is folded into a labelled user
 * input because request-only inputs must be user-role.
 */
export function toDshRequestMessages(
  messages: PlannerMessage[],
  image?: DshImageRef,
): Array<{ role: 'user'; content: InputBlock[] }> {
  const parts: string[] = []
  for (const msg of messages) {
    const text = contentToText(msg.content)
    if (!text) continue
    parts.push(msg.role === 'assistant' ? `[Your previous reply]\n${text}` : text)
  }
  const content: InputBlock[] = [{ type: 'text', text: parts.join('\n\n') }]
  if (image) content.push({ type: 'image', attachment: image })
  return [{ role: 'user', content }]
}

export class DshLlmStreamError extends Error {
  readonly code?: string
  readonly aborted: boolean

  constructor(message: string, opts: { code?: string; aborted?: boolean } = {}) {
    super(message)
    this.name = 'DshLlmStreamError'
    this.code = opts.code
    this.aborted = opts.aborted ?? false
  }
}

/**
 * Stream text deltas from the DSH model service. Throws on `error`/`aborted`
 * finishes and when the stream ends without any terminal `finish` chunk.
 */
export async function* streamViaDshLlm(
  route: DshLlmRoute,
  messages: PlannerMessage[],
  opts: {
    system?: string
    maxTokens?: number
    signal?: AbortSignal
    onUsage?: (u: DshLlmUsage) => void
    /** Think this hard on this call; overrides the route's own effort when the model offers levels. */
    effortTier?: PlannerEffortTier
    image?: DshImageRef
  } = {},
): AsyncGenerator<string> {
  let reasoningEffort = route.reasoningEffort
  if (opts.effortTier) {
    const profile = await describeDshModel(route, opts.signal)
    reasoningEffort = pickEffort(profile.efforts, opts.effortTier) ?? route.reasoningEffort
  }
  const iterable = route.llm.stream({
    provider: route.provider,
    model: route.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    messages: toDshRequestMessages(messages, opts.image),
    ...(opts.system && opts.system.trim() ? { system: opts.system } : {}),
    ...(typeof opts.maxTokens === 'number' && opts.maxTokens > 0 ? { maxTokens: Math.floor(opts.maxTokens) } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })

  let finished = false
  for await (const chunk of iterable) {
    if (chunk.type === 'text-delta') {
      const text = (chunk as { text?: unknown }).text
      if (typeof text === 'string' && text) yield text
    } else if (chunk.type === 'usage') {
      const usage = (chunk as { usage?: { inputTokens?: number; outputTokens?: number } }).usage
      opts.onUsage?.({
        inputTokens: Number(usage?.inputTokens ?? 0) || 0,
        outputTokens: Number(usage?.outputTokens ?? 0) || 0,
      })
    } else if (chunk.type === 'finish') {
      finished = true
      const reason = (chunk as { reason?: { kind?: string; failure?: { message?: string; code?: string } } }).reason
      const kind = reason?.kind
      if (kind === 'max-tokens') {
        throw new DshLlmStreamError('DSH reply interrupted: max-tokens')
      }
      if (kind === 'error' || kind === 'aborted') {
        throw new DshLlmStreamError(
          `DSH model ${route.provider}/${route.model} ${kind}: ${redactSecrets(reason?.failure?.message ?? 'no detail')}`,
          { code: reason?.failure?.code, aborted: kind === 'aborted' },
        )
      }
    }
  }
  if (!finished) {
    throw new DshLlmStreamError(
      `DSH model ${route.provider}/${route.model} stream ended without a finish chunk`,
    )
  }
}
