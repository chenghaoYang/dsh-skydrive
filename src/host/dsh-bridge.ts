/**
 * Native DSH Host Internal Controller Bridge.
 *
 * Lazily resolves DSH Host services via `ctx.get(...)` and normalizes API
 * differences between DSH 0.2.2-rc.3..5 (Cordis 4.1) and DSH 0.3.0-rc.1+ (Cordis 4.2):
 *  - Model catalog: `modelController.catalog()` (0.3.0) -> `sessionController.modelCatalog()` (0.2.2) -> `llm` fallback
 *  - Workspace files: `workspaceFiles.scopeOf()` (0.3.0) -> `{ sessionId, workspaceRoot }` with strict path confinement
 *  - Terminal screen reads: `{ offset, count, maxBytes }` matching real `pageLines()` signature
 *  - Terminal writes: supports `AgentTerminalHandle.write`, `BrowserTerminal.agentWrite`, and `BrowserTerminal.handle.write`
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { executeSchedule, type ScheduleService } from './schedule.js'
import { executePlugin, type PluginManager } from './plugins.js'
import type {
  ActionExecutionResult,
  ActiveSessionSnapshot,
  ApprovalHubLike,
  ApprovalPolicy,
  DshAction,
  DshCapabilities,
  DshContextLike,
  DshSnapshot,
  ModelCatalogSummary,
  ModelProviderSummary,
  PendingApproval,
  PluginStatus,
  SessionSummaryItem,
  TerminalSummary,
  WorkspaceSummary,
} from './types.js'

export interface DshBridgeDependencies {
  approvalHub?: ApprovalHubLike
}

interface SpeechToText {
  snapshot(): {
    selection: { providerId?: string }
    providers: { id: string; name: string; location: string; preparation: { phase: string } }[]
  }
  resolve(request: { providerId: string; audio: Uint8Array }): unknown
  transcribe(spec: unknown, signal: AbortSignal): Promise<{ text: string }>
}

export interface WorkspaceFileScope {
  readonly sessionId: string
  readonly workspaceRoot: string
}

interface SessionControllerLike {
  list?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
  create?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>
  rename?: (req: { sessionId: string; title: string }) => Promise<Record<string, unknown>>
  fork?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>
  modelCatalog?: () => Promise<Record<string, unknown>>
  selectModel?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>
  prompt?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
  state?: (req: { sessionId: string }, signal: AbortSignal) => Promise<Record<string, unknown>>
  events?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
  wait?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
  cancel?: (req: { sessionId: string }) => Promise<unknown> | unknown
  resolveAgent?: (sessionId: string) => Promise<unknown>
}

interface ModelControllerLike {
  catalog?: () => Promise<Record<string, unknown>>
}

interface SkillSummary {
  name: string
  source: string
  provider: string
  description: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
}

interface PresetsService {
  acquireScope(id?: string): Promise<{ key: object } & AsyncDisposable>
}

interface SkillsService {
  snapshot(opts: { cwd?: string; scope?: object; signal: AbortSignal }): Promise<{ skills: SkillSummary[]; complete: boolean }>
  get(name: string, opts: { cwd?: string; scope?: object; signal: AbortSignal }): Promise<(SkillSummary & { content: string }) | undefined>
}

interface LlmServiceLike {
  listProviders?: () => Array<{ id: string; name?: string }>
  listModels?: (providerId: string) => Promise<Array<{ id: string; name?: string; description?: string }>>
}

interface AgentDefaultModelLike {
  currentSelection?: () => { provider: string; model: string; reasoningEffort?: string } | undefined
}

interface WorkspaceEntityLike {
  id: string
  title?: string
  name?: string
  path: string
  sessionIds?: readonly string[]
  createdAt?: number
  updatedAt?: number
}

interface WorkspaceRegistryLike {
  list?: () => WorkspaceEntityLike[]
  get?: (id: string) => WorkspaceEntityLike | undefined
}

interface WorkspaceControllerLike {
  list?: () => Promise<unknown> | unknown
  feed?: { baseline?: () => { workspaces?: WorkspaceEntityLike[] } }
}

interface WorkspaceFilesLike {
  scopeOf?: (sessionId: string, signal?: AbortSignal) => Promise<WorkspaceFileScope | undefined>
  list?: (scope: WorkspaceFileScope, path: string, signal: AbortSignal) => Promise<Record<string, unknown>>
  read?: (
    scope: WorkspaceFileScope,
    path: string,
    range: { offset?: number; limit?: number },
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>>
  search?: (
    scope: WorkspaceFileScope,
    request: {
      query: string
      excludedPaths: readonly string[]
      includeHidden: boolean
      respectGitignore: boolean
    },
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>>
  stat?: (scope: WorkspaceFileScope, path: string, signal: AbortSignal) => Promise<Record<string, unknown>>
}

interface TerminalInstanceLike {
  info?: Record<string, unknown>
  write?: (data: string) => Promise<void> | void
  agentWrite?: (data: string) => Promise<void> | void
  handle?: {
    write?: (data: string) => Promise<void> | void
  }
}

interface TerminalControllerLike {
  list?: (sessionId: string) => Array<Record<string, unknown>>
  create?: (
    agent: unknown,
    request: { id: string; cols: number; rows: number; shellPath?: string },
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>>
  readScreen?: (
    agent: unknown,
    id: string,
    request: { offset: number; count: number; maxBytes: number },
  ) => Promise<Record<string, unknown>>
  inspectActivity?: (agent: unknown, id: string) => Promise<unknown>
  terminal?: (agent: unknown, id: string) => TerminalInstanceLike
  close?: (agent: unknown, id: string) => Promise<void>
}

interface ApprovalServiceLike {
  setPolicy?: (agent: unknown, policy: ApprovalPolicy) => void
  effectivePolicy?: (session: unknown) => ApprovalPolicy
}

const CAPABILITY_SERVICES = [
  'sessionController',
  'schedule',
  'pluginManager',
  'skills',
  'workspaceRegistry',
  'workspaceController',
  'workspaceFiles',
  'terminalController',
  'modelController',
  'llm',
  'approval',
  'tools',
  'commands',
  'connection',
] as const

function ensureSignal(signal?: AbortSignal): AbortSignal {
  return signal ?? new AbortController().signal
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(num)))
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.trim()) parts.push(part.trim())
      continue
    }
    if (!part || typeof part !== 'object') continue
    const block = part as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n').trim()
}

function extractEventPayload(record: unknown): { type?: string; seq?: number; data?: Record<string, unknown> } | null {
  if (!record || typeof record !== 'object') return null
  const r = record as Record<string, unknown>
  const ev = (r.type === 'event' && r.event && typeof r.event === 'object'
    ? r.event
    : r) as Record<string, unknown>
  const type = typeof ev.type === 'string' ? ev.type : undefined
  const seq = typeof ev.seq === 'number' ? ev.seq : undefined
  const data = ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : undefined
  return { type, seq, data }
}

function extractAssistantTextFromEvent(data?: Record<string, unknown>): string {
  if (!data) return ''
  // Real DSH Session V4 shape: event.data.message.content
  const msg = data.message as Record<string, unknown> | undefined
  if (msg && 'content' in msg) {
    const text = extractTextFromContent(msg.content)
    if (text) return text
  }
  // Simplified / mock shape: event.data.content or event.data.text
  if ('content' in data) {
    const text = extractTextFromContent(data.content)
    if (text) return text
  }
  if (typeof data.text === 'string') return data.text.trim()
  return ''
}

function extractUserTextFromEvent(data?: Record<string, unknown>): string {
  if (!data) return ''
  if ('content' in data) {
    const text = extractTextFromContent(data.content)
    if (text) return text
  }
  if (typeof data.text === 'string') return data.text.trim()
  return ''
}

function assertConfinedWorkspacePath(workspaceRoot: string, rawPath: string): string {
  if (rawPath.includes('\0')) {
    throw new Error('Path contains invalid NUL byte')
  }
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === '.') {
    return '.'
  }
  const absRoot = resolve(workspaceRoot)
  const absTarget = isAbsolute(trimmed) ? resolve(trimmed) : resolve(absRoot, trimmed)
  const rel = relative(absRoot, absTarget)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path "${rawPath}" escapes workspace root "${absRoot}"`)
  }
  return rel.length === 0 ? '.' : rel.split(sep).join('/')
}

function normalizeModelCatalog(raw: unknown): ModelCatalogSummary {
  if (!raw || typeof raw !== 'object') {
    return { routableProviders: [], groups: [], failures: [] }
  }
  const obj = raw as Record<string, unknown>
  const rawGroups = Array.isArray(obj.groups) ? obj.groups : []
  const groups: ModelProviderSummary[] = rawGroups
    .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === 'object'))
    .map((g) => {
      const rawModels = Array.isArray(g.models) ? g.models : []
      return {
        id: String(g.id ?? ''),
        name: String(g.name ?? g.id ?? ''),
        models: rawModels
          .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
          .map((m) => {
            const reasoning = m.reasoning as Record<string, unknown> | undefined
            const efforts = Array.isArray(reasoning?.efforts)
              ? reasoning.efforts
                  .map((e) =>
                    e && typeof e === 'object' && typeof (e as Record<string, unknown>).id === 'string'
                      ? String((e as Record<string, unknown>).id)
                      : null,
                  )
                  .filter((e): e is string => e !== null)
              : undefined
            return {
              id: String(m.id ?? ''),
              name: String(m.name ?? m.id ?? ''),
              ...(typeof m.description === 'string' ? { description: m.description } : {}),
              ...(efforts && efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
            }
          }),
      }
    })
    .filter((g) => g.id.length > 0)

  const rawDefault = obj.default as Record<string, unknown> | undefined
  const def =
    rawDefault &&
    typeof rawDefault.provider === 'string' &&
    typeof rawDefault.model === 'string'
      ? {
          provider: rawDefault.provider,
          model: rawDefault.model,
          ...(typeof rawDefault.reasoningEffort === 'string'
            ? { reasoningEffort: rawDefault.reasoningEffort }
            : {}),
        }
      : undefined

  const routableProviders = Array.isArray(obj.routableProviders)
    ? obj.routableProviders.map(String)
    : groups.map((g) => g.id)

  const rawFailures = Array.isArray(obj.failures) ? obj.failures : []
  const failures = rawFailures
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
    .map((f) => ({
      id: String(f.id ?? ''),
      name: String(f.name ?? f.id ?? ''),
      message: String(f.message ?? ''),
    }))

  return {
    ...(def ? { default: def } : {}),
    routableProviders,
    groups,
    failures,
  }
}

// The Agent used for cua_run_code has no conversation to resume. It can
// appear as the most recent session after a Computer Use task.
function isConversation(id: string): boolean {
  return id.length > 0 && !id.startsWith('skydrive-cua-')
}

function normalizeSessionItem(raw: Record<string, unknown>): SessionSummaryItem {
  const projections = raw.projections as Record<string, unknown> | undefined
  const projValues = projections?.values as Record<string, unknown> | undefined
  const titleCandidate =
    nonEmptyString(raw.title) ??
    nonEmptyString(projValues?.title) ??
    nonEmptyString(projValues?.sessionTitle)

  return {
    sessionId: String(raw.sessionId ?? raw.id ?? ''),
    ...(titleCandidate ? { title: titleCandidate } : {}),
    ...(typeof raw.cwd === 'string' ? { cwd: raw.cwd } : {}),
    running: Boolean(raw.running),
    ...(typeof raw.blank === 'boolean' ? { blank: raw.blank } : {}),
    ...(typeof raw.agentAvailable === 'boolean' ? { agentAvailable: raw.agentAvailable } : {}),
    ...(typeof raw.updatedAt === 'number' ? { updatedAt: raw.updatedAt } : {}),
    ...(typeof raw.parentSessionId === 'string' ? { parentSessionId: raw.parentSessionId } : {}),
  }
}

export class DshInternalBridge {
  private readonly ctx: DshContextLike
  private approvalHub?: ApprovalHubLike

  constructor(ctx: DshContextLike, deps: DshBridgeDependencies = {}) {
    this.ctx = ctx
    this.approvalHub = deps.approvalHub
  }

  setApprovalHub(hub: ApprovalHubLike): void {
    this.approvalHub = hub
  }

  private getService<T>(name: string): T | undefined {
    if (typeof this.ctx?.get === 'function') {
      try {
        return this.ctx.get(name) as T | undefined
      } catch {
        return undefined
      }
    }
    try {
      const direct = this.ctx?.[name]
      return direct !== undefined ? (direct as T) : undefined
    } catch {
      return undefined
    }
  }

  getCapabilities(): DshCapabilities {
    const caps: DshCapabilities = {}
    for (const svc of CAPABILITY_SERVICES) {
      caps[svc] = this.getService(svc) !== undefined
    }
    caps.approvalHub = this.approvalHub !== undefined
    return caps
  }

  speechProvider(): PluginStatus['speech'] {
    const catalog = this.getService<SpeechToText>('speechToText')?.snapshot()
    if (!catalog?.selection.providerId) return
    const { providerId } = catalog.selection
    const row = catalog.providers.find((p) => p.id === providerId)
    return {
      id: providerId, name: row?.name || providerId, cloud: row?.location === 'cloud',
      ready: !!row && ['ready', 'standby', 'waking'].includes(row.preparation.phase),
    }
  }

  async transcribe(providerId: string, audio: Uint8Array, signal: AbortSignal): Promise<string> {
    const service = this.getService<SpeechToText>('speechToText')
    const current = this.speechProvider()
    if (!service || !current?.ready || providerId !== current.id) throw new Error('DSH recognizer changed or is unavailable')
    const spec = service.resolve({ providerId, audio })
    const result = await service.transcribe(spec, signal)
    return result.text.trim()
  }

  listWorkspaces(): WorkspaceSummary[] {
    const registry = this.getService<WorkspaceRegistryLike>('workspaceRegistry')
    if (registry && typeof registry.list === 'function') {
      try {
        const entities = registry.list() ?? []
        return entities.map((w) => {
          const title = nonEmptyString(w.title) ?? nonEmptyString(w.name) ?? w.id
          return {
            id: String(w.id),
            name: title,
            title,
            path: String(w.path ?? ''),
            sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds.map(String).filter(isConversation) : [],
            ...(typeof w.createdAt === 'number' ? { createdAt: w.createdAt } : {}),
            ...(typeof w.updatedAt === 'number' ? { updatedAt: w.updatedAt } : {}),
          }
        })
      } catch {
        // Fall through to workspaceController fallback.
      }
    }

    const controller = this.getService<WorkspaceControllerLike>('workspaceController')
    const baseline = controller?.feed?.baseline?.()
    if (baseline && Array.isArray(baseline.workspaces)) {
      return baseline.workspaces.map((w) => {
        const title = nonEmptyString(w.title) ?? nonEmptyString(w.name) ?? w.id
        return {
          id: String(w.id),
          name: title,
          title,
          path: String(w.path ?? ''),
          sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds.map(String).filter(isConversation) : [],
        }
      })
    }

    return []
  }

  async listSessions(signal?: AbortSignal): Promise<SessionSummaryItem[]> {
    const controller = this.getService<SessionControllerLike>('sessionController')
    if (!controller || typeof controller.list !== 'function') {
      return []
    }
    const raw = await controller.list({}, ensureSignal(signal))
    const items = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).items)
        ? ((raw as Record<string, unknown>).items as unknown[])
        : []
    return items
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map(normalizeSessionItem)
      .filter((s) => isConversation(s.sessionId))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }

  async listModels(): Promise<ModelCatalogSummary> {
    // 1. DSH 0.3.0-rc.1+: modelController.catalog()
    const modelController = this.getService<ModelControllerLike>('modelController')
    if (modelController && typeof modelController.catalog === 'function') {
      try {
        return normalizeModelCatalog(await modelController.catalog())
      } catch {
        // Fall through to next available catalog source.
      }
    }

    // 2. DSH 0.2.2-rc.3..5: sessionController.modelCatalog()
    const sessionController = this.getService<SessionControllerLike>('sessionController')
    if (sessionController && typeof sessionController.modelCatalog === 'function') {
      try {
        return normalizeModelCatalog(await sessionController.modelCatalog())
      } catch {
        // Fall through to direct llm registry fallback.
      }
    }

    // 3. Direct llm service fallback (compatible with both 0.2.2 and 0.3.0)
    const llm = this.getService<LlmServiceLike>('llm')
    if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
      const providers = llm.listProviders() ?? []
      const groups: ModelProviderSummary[] = []
      const failures: Array<{ id: string; name: string; message: string }> = []
      await Promise.all(
        providers.map(async (provider) => {
          try {
            const models = (await llm.listModels!(provider.id)) ?? []
            if (models.length > 0) {
              groups.push({
                id: provider.id,
                name: provider.name ?? provider.id,
                models: models.map((m) => ({
                  id: m.id,
                  name: m.name ?? m.id,
                  ...(m.description ? { description: m.description } : {}),
                })),
              })
            }
          } catch (err) {
            failures.push({
              id: provider.id,
              name: provider.name ?? provider.id,
              message: err instanceof Error ? err.message : String(err),
            })
          }
        }),
      )
      const defaultSelection = this.getService<AgentDefaultModelLike>('agentDefaultModel')?.currentSelection?.()
      return {
        ...(defaultSelection ? { default: defaultSelection } : {}),
        routableProviders: groups.map((g) => g.id),
        groups,
        failures,
      }
    }

    return { routableProviders: [], groups: [], failures: [] }
  }

  async resolveAgent(sessionId: string): Promise<unknown> {
    const controller = this.getService<SessionControllerLike>('sessionController')
    if (controller && typeof controller.resolveAgent === 'function') {
      const result = await controller.resolveAgent(sessionId)
      if (result && typeof result === 'object') {
        if ('error' in result && (result as Record<string, unknown>).error) {
          const err = (result as Record<string, unknown>).error
          throw err instanceof Error ? err : new Error(String(err))
        }
        if ('agent' in result && (result as Record<string, unknown>).agent) {
          return (result as Record<string, unknown>).agent
        }
      }
      if (result) return result
    }

    const agents = this.getService<{ get?: (id: string) => unknown }>('agents')
    const live = agents?.get?.(sessionId)
    if (live) return live

    throw new Error(`Unable to resolve live DSH agent for session "${sessionId}"`)
  }

  private async resolveSessionId(
    explicitSessionId: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    const explicit = nonEmptyString(explicitSessionId)
    if (explicit) return explicit
    const sessions = await this.listSessions(signal)
    if (sessions.length > 0) return sessions[0].sessionId
    throw new Error('sessionId is required (no existing DSH session found)')
  }

  async resolveWorkspaceScope(
    opts: { sessionId?: string; workspaceId?: string; cwd?: string },
    signal?: AbortSignal,
  ): Promise<WorkspaceFileScope> {
    const sig = ensureSignal(signal)
    const wf = this.getService<WorkspaceFilesLike>('workspaceFiles')

    if (opts.workspaceId) {
      const ws = this.listWorkspaces().find((w) => w.id === opts.workspaceId)
      if (ws?.path) {
        return { sessionId: opts.sessionId ?? 'skydrive', workspaceRoot: ws.path }
      }
    }

    if (opts.cwd) {
      return { sessionId: opts.sessionId ?? 'skydrive', workspaceRoot: opts.cwd }
    }

    if (opts.sessionId && wf && typeof wf.scopeOf === 'function') {
      try {
        const resolved = await wf.scopeOf(opts.sessionId, sig)
        if (resolved && typeof resolved.workspaceRoot === 'string' && resolved.workspaceRoot.length > 0) {
          return resolved
        }
      } catch {
        // Fall through to manual resolution.
      }
    }

    if (opts.sessionId) {
      const sessionsSvc = this.getService<{ get?: (id: string) => Record<string, unknown> | undefined }>('sessions')
      const liveSession = sessionsSvc?.get?.(opts.sessionId)
      const sandboxPolicy = this.getService<{
        resolve?: (arg: { session: unknown }) => { workspaceRoot?: string }
        workspaceRoot?: string
      }>('sandboxPolicy')
      if (liveSession && sandboxPolicy?.resolve) {
        try {
          const root = sandboxPolicy.resolve({ session: liveSession })?.workspaceRoot
          if (root) return { sessionId: opts.sessionId, workspaceRoot: root }
        } catch {
          // Continue fallback chain.
        }
      }
      const listed = await this.listSessions(sig).catch(() => [] as SessionSummaryItem[])
      const match = listed.find((s) => s.sessionId === opts.sessionId)
      if (match?.cwd) {
        return { sessionId: opts.sessionId, workspaceRoot: match.cwd }
      }
    }

    const workspaces = this.listWorkspaces()
    if (workspaces.length > 0 && workspaces[0].path) {
      return { sessionId: opts.sessionId ?? 'skydrive', workspaceRoot: workspaces[0].path }
    }

    const sandboxPolicy = this.getService<{ workspaceRoot?: string }>('sandboxPolicy')
    if (sandboxPolicy?.workspaceRoot) {
      return { sessionId: opts.sessionId ?? 'skydrive', workspaceRoot: sandboxPolicy.workspaceRoot }
    }

    return { sessionId: opts.sessionId ?? 'skydrive', workspaceRoot: process.cwd() }
  }

  listTerminals(sessionIds: string[]): TerminalSummary[] {
    const tc = this.getService<TerminalControllerLike>('terminalController')
    if (!tc || typeof tc.list !== 'function') return []
    const out: TerminalSummary[] = []
    const seen = new Set<string>()
    for (const sid of sessionIds) {
      if (!sid) continue
      let items: Array<Record<string, unknown>>
      try {
        items = tc.list(sid) ?? []
      } catch {
        continue
      }
      for (const item of items) {
        const id = String(item.id ?? '')
        if (!id) continue
        const key = `${sid}:${id}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({
          id,
          sessionId: sid,
          ...(typeof item.title === 'string' ? { title: item.title } : {}),
          ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
          ...(typeof item.state === 'string' ? { state: item.state } : {}),
          ...(typeof item.origin === 'string' ? { origin: item.origin } : {}),
          ...(typeof item.control === 'string' ? { control: item.control } : {}),
          ...(typeof item.cols === 'number' ? { cols: item.cols } : {}),
          ...(typeof item.rows === 'number' ? { rows: item.rows } : {}),
          ...(item.exitCode === null || typeof item.exitCode === 'number'
            ? { exitCode: item.exitCode as number | null }
            : {}),
        })
      }
    }
    return out
  }

  private async readLatestSessionMessages(
    sessionId: string,
    maxMessages: number,
    signal: AbortSignal,
  ): Promise<{
    latestAssistantText?: string
    latestAssistantSeq?: number
    latestUserText?: string
    cursor?: number
    recordCount: number
  }> {
    const controller = this.getService<SessionControllerLike>('sessionController')
    if (!controller || typeof controller.events !== 'function') {
      return { recordCount: 0 }
    }
    const page = await controller.events(
      {
        address: { kind: 'session', sessionId },
        maxMessages,
      },
      signal,
    )
    const records = Array.isArray(page?.records) ? page.records : []
    const cursor = typeof page?.cursor === 'number' ? page.cursor : undefined
    let latestAssistantText: string | undefined
    let latestAssistantSeq: number | undefined
    let latestUserText: string | undefined

    for (let i = records.length - 1; i >= 0; i--) {
      const ev = extractEventPayload(records[i])
      if (!ev) continue
      if (latestAssistantText === undefined && ev.type === 'assistant/message') {
        const text = extractAssistantTextFromEvent(ev.data)
        if (text) {
          latestAssistantText = text
          latestAssistantSeq = ev.seq
        }
      }
      if (latestUserText === undefined && ev.type === 'user/message') {
        const text = extractUserTextFromEvent(ev.data)
        if (text) {
          latestUserText = text
        }
      }
      if (latestAssistantText !== undefined && latestUserText !== undefined) break
    }

    return {
      latestAssistantText,
      latestAssistantSeq,
      latestUserText,
      cursor,
      recordCount: records.length,
    }
  }

  async snapshot(activeSessionId?: string, signal?: AbortSignal): Promise<DshSnapshot> {
    const sig = ensureSignal(signal)
    const capabilities = this.getCapabilities()
    const workspaces = this.listWorkspaces()
    const pendingApprovals: PendingApproval[] = this.approvalHub?.listPending() ?? []

    const [sessionsRes, modelsRes] = await Promise.allSettled([
      this.listSessions(sig),
      this.listModels(),
    ])

    const allSessions = sessionsRes.status === 'fulfilled' ? sessionsRes.value : []
    const sessions = allSessions.slice(0, 25)
    const models: ModelCatalogSummary =
      modelsRes.status === 'fulfilled'
        ? modelsRes.value
        : { routableProviders: [], groups: [], failures: [] }

    const resolvedActiveId =
      nonEmptyString(activeSessionId) ??
      sessions[0]?.sessionId ??
      workspaces.find((w) => w.sessionIds.length > 0)?.sessionIds[0]

    let activeSession: ActiveSessionSnapshot | undefined
    if (resolvedActiveId) {
      const meta = sessions.find((s) => s.sessionId === resolvedActiveId)
      const controller = this.getService<SessionControllerLike>('sessionController')
      const [stateRes, latestRes] = await Promise.allSettled([
        controller?.state?.({ sessionId: resolvedActiveId }, sig),
        this.readLatestSessionMessages(resolvedActiveId, 20, sig),
      ])

      const rawState =
        stateRes.status === 'fulfilled' && stateRes.value && typeof stateRes.value === 'object'
          ? stateRes.value
          : undefined
      const latest = latestRes.status === 'fulfilled' ? latestRes.value : undefined
      const snippet = latest?.latestAssistantText
        ? latest.latestAssistantText.length > 800
          ? `${latest.latestAssistantText.slice(0, 797)}...`
          : latest.latestAssistantText
        : undefined

      activeSession = {
        sessionId: resolvedActiveId,
        ...(meta?.title ? { title: meta.title } : {}),
        ...(meta?.cwd ? { cwd: meta.cwd } : {}),
        ...(rawState
          ? {
              state: {
                cursor: typeof rawState.cursor === 'number' ? rawState.cursor : -1,
                active: Boolean(rawState.active),
                running: Boolean(rawState.running),
                queueCount: Array.isArray(rawState.queue) ? rawState.queue.length : 0,
                pendingInput: Array.isArray(rawState.pendingInput)
                  ? rawState.pendingInput.map(String)
                  : [],
              },
            }
          : {}),
        ...(snippet ? { latestAssistantText: snippet } : {}),
        ...(latest?.latestAssistantSeq !== undefined
          ? { latestAssistantSeq: latest.latestAssistantSeq }
          : {}),
        ...(latest?.latestUserText
          ? {
              latestUserText:
                latest.latestUserText.length > 300
                  ? `${latest.latestUserText.slice(0, 297)}...`
                  : latest.latestUserText,
            }
          : {}),
      }
    }

    const terminalSessionIds: string[] = []
    if (resolvedActiveId) terminalSessionIds.push(resolvedActiveId)
    for (const s of sessions.slice(0, 8)) {
      if (!terminalSessionIds.includes(s.sessionId)) {
        terminalSessionIds.push(s.sessionId)
      }
    }
    const terminals = this.listTerminals(terminalSessionIds)

    return {
      capturedAt: Date.now(),
      ...(resolvedActiveId ? { activeSessionId: resolvedActiveId } : {}),
      workspaces,
      sessions,
      models,
      ...(activeSession ? { activeSession } : {}),
      terminals,
      pendingApprovals,
      capabilities,
    }
  }

  async execute(action: DshAction, signal?: AbortSignal): Promise<ActionExecutionResult> {
    const start = Date.now()
    const sig = ensureSignal(signal)
    const args = action.args ?? {}

    const ok = (summary: string, data?: unknown): ActionExecutionResult => ({
      ok: true,
      kind: action.kind,
      ...(data !== undefined ? { data } : {}),
      summary,
      durationMs: Date.now() - start,
    })

    const fail = (message: string): ActionExecutionResult => ({
      ok: false,
      kind: action.kind,
      summary: `${action.kind} failed: ${message}`,
      error: message,
      durationMs: Date.now() - start,
    })

    try {
      switch (action.kind) {
        case 'say': {
          const text = nonEmptyString(args.text) ?? nonEmptyString(args.message) ?? ''
          return ok(text || 'say', { text })
        }
        case 'note': {
          const text = nonEmptyString(args.text) ?? nonEmptyString(args.note) ?? ''
          return ok(text || 'note', { text })
        }
        case 'done': {
          const summary = nonEmptyString(args.summary) ?? nonEmptyString(args.text) ?? 'Done'
          return ok(summary, { summary })
        }

        case 'list_workspaces': {
          const workspaces = this.listWorkspaces()
          return ok(`Listed ${workspaces.length} workspace(s)`, { workspaces })
        }

        case 'list_sessions': {
          const sessions = await this.listSessions(sig)
          const limit = clampInt(args.limit, 1, 200, 50)
          const items = sessions.slice(0, limit)
          return ok(`Listed ${items.length} session(s)`, { items, total: sessions.length })
        }

        case 'list_skills':
        case 'get_skill': {
          const skills = this.getService<SkillsService>('skills')
          if (!skills) return fail('DSH skills service is unavailable')
          const workspaceId = nonEmptyString(args.workspaceId)
          const cwd = workspaceId ? this.listWorkspaces().find((ws) => ws.id === workspaceId)?.path : undefined
          if (workspaceId && !cwd) return fail('Choose an existing DSH workspace from list_workspaces')
          // Web and Desktop mount local skill providers in the preset layer.
          // Borrow its scope without creating a conversation or waking an agent.
          const presets = this.getService<PresetsService>('agentPresets')
          const lease = await presets?.acquireScope(nonEmptyString(args.agentPreset))
          try {
            const lookup = { cwd, scope: lease?.key, signal: sig }
            const catalog = await skills.snapshot(lookup)
            const visible = catalog.skills.filter((s) => s.invocation.modelInvocable)
            if (action.kind === 'list_skills') {
              const query = nonEmptyString(args.query)?.toLowerCase()
              const matches = visible.filter((s) => !query || s.name.toLowerCase().includes(query) || s.description.toLowerCase().includes(query))
              const offset = clampInt(args.offset, 0, matches.length, 0)
              const items = matches.slice(offset, offset + 10).map(({ name, description, source, provider }) =>
                ({ name, description: description.slice(0, 160), source, provider }))
              return ok(`Found ${matches.length} model-visible DSH skills${catalog.complete ? '' : ' (partial catalog)'}`,
                { complete: catalog.complete, total: matches.length, offset, items })
            }
            const name = nonEmptyString(args.name)
            if (!name || !visible.some((s) => s.name === name)) return fail('Skill not found or unavailable to models')
            const skill = await skills.get(name, lookup)
            if (!skill?.invocation.modelInvocable) return fail('The selected skill is not available for model invocation')
            const offset = clampInt(args.offset, 0, skill.content.length, 0)
            return ok(`Loaded DSH skill ${name} from ${skill.source}`, {
              name, source: skill.source, provider: skill.provider, offset, length: skill.content.length,
              content: skill.content.slice(offset, offset + 1800),
            })
          } finally {
            await lease?.[Symbol.asyncDispose]()
          }
        }

        case 'list_plugins':
        case 'install_plugin':
        case 'set_plugin_enabled': {
          const manager = this.getService<PluginManager>('pluginManager')
          if (!manager) return fail('DSH plugin manager is unavailable')
          const result = await executePlugin(manager, action.kind, args, sig)
          return { ...result, kind: action.kind, durationMs: Date.now() - start }
        }

        case 'list_schedules':
        case 'get_schedule':
        case 'create_schedule':
        case 'update_schedule':
        case 'delete_schedule': {
          const schedule = this.getService<ScheduleService>('schedule')
          if (!schedule) return fail('DSH schedule service is unavailable')
          const result = await executeSchedule(schedule, action.kind, args, sig)
          return { ...result, kind: action.kind, durationMs: Date.now() - start }
        }

        case 'create_session': {
          const controller = this.getService<SessionControllerLike>('sessionController')
          if (!controller?.create) return fail('sessionController.create is unavailable')

          const workspaceId = nonEmptyString(args.workspaceId)
          const cwd = nonEmptyString(args.cwd)
          const preset = nonEmptyString(args.agentPreset) ?? nonEmptyString(args.preset)
          const title = nonEmptyString(args.title)

          const req: Record<string, unknown> = {}
          if (workspaceId) {
            req.workspaceId = workspaceId
          } else if (cwd) {
            req.cwd = cwd
          } else {
            const defaultWs = this.listWorkspaces()[0]
            if (defaultWs?.id) {
              req.workspaceId = defaultWs.id
            }
          }
          if (preset) req.agentPreset = preset

          const created = await controller.create(req)
          const sessionId = String(created?.sessionId ?? '')
          let renamedTitle: string | undefined
          if (sessionId && title && typeof controller.rename === 'function') {
            try {
              const renamed = await controller.rename({ sessionId, title })
              renamedTitle = nonEmptyString(renamed?.title) ?? title
            } catch {
              // Session creation succeeded; keep going even if rename isn't mounted.
            }
          }
          return ok(
            `Created session ${sessionId}${renamedTitle ? ` ("${renamedTitle}")` : ''}`,
            { ...created, ...(renamedTitle ? { title: renamedTitle } : {}) },
          )
        }

        case 'rename_session': {
          const controller = this.getService<SessionControllerLike>('sessionController')
          if (!controller?.rename) return fail('sessionController.rename is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const title = nonEmptyString(args.title)
          if (!title) return fail('title is required')
          const res = await controller.rename({ sessionId, title })
          return ok(`Renamed session ${sessionId} to "${title}"`, res)
        }

        case 'fork_session': {
          const controller = this.getService<SessionControllerLike>('sessionController')
          if (!controller?.fork) return fail('sessionController.fork is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const req: Record<string, unknown> = { sessionId }
          if (typeof args.atSeq === 'number' && Number.isSafeInteger(args.atSeq)) {
            req.atSeq = args.atSeq
          }
          if (typeof args.allowMigration === 'boolean') {
            req.allowMigration = args.allowMigration
          }
          const res = await controller.fork(req)
          return ok(`Forked session ${sessionId} -> ${String(res?.sessionId ?? '')}`, res)
        }

        case 'list_models': {
          const catalog = await this.listModels()
          const modelCount = catalog.groups.reduce((sum, g) => sum + g.models.length, 0)
          return ok(
            `Found ${modelCount} model(s) across ${catalog.groups.length} provider(s)`,
            catalog,
          )
        }

        case 'select_model': {
          const controller = this.getService<SessionControllerLike>('sessionController')
          if (!controller?.selectModel) return fail('sessionController.selectModel is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const provider = nonEmptyString(args.provider)
          const model = nonEmptyString(args.model)
          if (!provider || !model) return fail('provider and model are required')
          const reasoningEffort = nonEmptyString(args.reasoningEffort)
          const res = await controller.selectModel({
            sessionId,
            provider,
            model,
            ...(reasoningEffort ? { reasoningEffort } : {}),
          })
          return ok(`Selected model ${provider}/${model} on session ${sessionId}`, res)
        }

        case 'send_prompt': {
          const controller = this.getService<SessionControllerLike>('sessionController')
          if (!controller?.prompt) return fail('sessionController.prompt is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const text = nonEmptyString(args.text) ?? nonEmptyString(args.prompt)
          if (!text) return fail('prompt text is required')
          const mode = args.mode === 'steer' ? 'steer' : 'queue'
          const requestId = nonEmptyString(args.requestId) ?? randomUUID()
          const res = await controller.prompt(
            {
              sessionId,
              requestId,
              content: [{ type: 'text', text }],
              mode,
            },
            sig,
          )
          return ok(`Sent prompt (${mode}) to session ${sessionId}`, {
            sessionId,
            requestId,
            mode,
            ...res,
          })
        }

        case 'get_session_state': {
          const controller = this.getService<SessionControllerLike>('sessionController')
          if (!controller?.state) return fail('sessionController.state is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const state = await controller.state({ sessionId }, sig)
          return ok(
            `Session ${sessionId} state: running=${Boolean(state?.running)}, active=${Boolean(state?.active)}`,
            { sessionId, state },
          )
        }

        case 'get_session_events': {
          const controller = this.getService<SessionControllerLike>('sessionController')
          if (!controller?.events) return fail('sessionController.events is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const maxMessages = clampInt(args.maxMessages ?? args.limit, 1, 200, 30)
          const req: Record<string, unknown> = {
            address: { kind: 'session', sessionId },
            maxMessages,
          }
          if (typeof args.beforeSeq === 'number' && Number.isSafeInteger(args.beforeSeq)) {
            req.beforeSeq = args.beforeSeq
          }
          if (typeof args.throughSeq === 'number' && Number.isSafeInteger(args.throughSeq)) {
            req.throughSeq = args.throughSeq
          }
          const page = await controller.events(req, sig)
          const count = Array.isArray(page?.records) ? page.records.length : 0
          return ok(`Fetched ${count} event record(s) from session ${sessionId}`, {
            sessionId,
            ...page,
          })
        }

        case 'get_latest_result': {
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const maxMessages = clampInt(args.maxMessages, 1, 100, 30)
          const latest = await this.readLatestSessionMessages(sessionId, maxMessages, sig)
          const controller = this.getService<SessionControllerLike>('sessionController')
          const state = controller?.state
            ? await controller.state({ sessionId }, sig).catch(() => undefined)
            : undefined
          const preview = latest.latestAssistantText
            ? latest.latestAssistantText.slice(0, 120)
            : '(no assistant message yet)'
          return ok(`Latest result for ${sessionId}: ${preview}`, {
            sessionId,
            ...latest,
            ...(state ? { state } : {}),
          })
        }

        case 'wait_session_idle': {
          const controller = this.getService<SessionControllerLike>('sessionController')
          if (!controller?.wait) return fail('sessionController.wait is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const timeoutMs = clampInt(args.timeoutMs, 100, 120_000, 30_000)
          const req: Record<string, unknown> = { sessionId, timeoutMs }
          if (typeof args.afterSeq === 'number' && Number.isSafeInteger(args.afterSeq)) {
            req.afterSeq = args.afterSeq
          }
          if (typeof args.maxMessages === 'number' && Number.isSafeInteger(args.maxMessages)) {
            req.maxMessages = clampInt(args.maxMessages, 1, 100, 20)
          }
          const waited = await controller.wait(req, sig)
          return ok(
            `Waited on session ${sessionId}: reason=${String(waited?.reason ?? 'unknown')}`,
            { sessionId, ...waited },
          )
        }

        case 'cancel_session': {
          const controller = this.getService<SessionControllerLike>('sessionController')
          if (!controller?.cancel) return fail('sessionController.cancel is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const res = await controller.cancel({ sessionId })
          return ok(`Cancelled session ${sessionId}`, { sessionId, result: res })
        }

        case 'list_files': {
          const wf = this.getService<WorkspaceFilesLike>('workspaceFiles')
          if (!wf?.list) return fail('workspaceFiles.list is unavailable')
          const scope = await this.resolveWorkspaceScope(
            {
              sessionId: nonEmptyString(args.sessionId),
              workspaceId: nonEmptyString(args.workspaceId),
              cwd: nonEmptyString(args.cwd),
            },
            sig,
          )
          const confinedPath = assertConfinedWorkspacePath(
            scope.workspaceRoot,
            typeof args.path === 'string' ? args.path : '.',
          )
          const listing = await wf.list(scope, confinedPath, sig)
          const entries = Array.isArray(listing?.entries) ? listing.entries : []
          return ok(`Listed ${entries.length} entries in "${confinedPath}"`, {
            workspaceRoot: scope.workspaceRoot,
            ...listing,
          })
        }

        case 'read_file': {
          const wf = this.getService<WorkspaceFilesLike>('workspaceFiles')
          if (!wf?.read) return fail('workspaceFiles.read is unavailable')
          const rawPath = nonEmptyString(args.path)
          if (!rawPath) return fail('path is required')
          const scope = await this.resolveWorkspaceScope(
            {
              sessionId: nonEmptyString(args.sessionId),
              workspaceId: nonEmptyString(args.workspaceId),
              cwd: nonEmptyString(args.cwd),
            },
            sig,
          )
          const confinedPath = assertConfinedWorkspacePath(scope.workspaceRoot, rawPath)
          const offset = clampInt(args.offset, 1, 1_000_000, 1)
          const limit = clampInt(args.limit, 1, 2000, 200)
          const file = await wf.read(scope, confinedPath, { offset, limit }, sig)
          return ok(`Read ${String(file?.lines ?? 0)} line(s) from "${confinedPath}"`, {
            workspaceRoot: scope.workspaceRoot,
            path: confinedPath,
            ...file,
          })
        }

        case 'search_files': {
          const wf = this.getService<WorkspaceFilesLike>('workspaceFiles')
          if (!wf?.search) return fail('workspaceFiles.search is unavailable')
          const query = nonEmptyString(args.query)
          if (!query) return fail('query is required')
          const scope = await this.resolveWorkspaceScope(
            {
              sessionId: nonEmptyString(args.sessionId),
              workspaceId: nonEmptyString(args.workspaceId),
              cwd: nonEmptyString(args.cwd),
            },
            sig,
          )
          const excludedPaths = Array.isArray(args.excludedPaths)
            ? args.excludedPaths.map(String)
            : []
          const result = await wf.search(
            scope,
            {
              query,
              excludedPaths,
              includeHidden: args.includeHidden === true,
              respectGitignore: args.respectGitignore !== false,
            },
            sig,
          )
          const matches = Array.isArray(result?.matches) ? result.matches : []
          return ok(`Found ${matches.length} file match(es) for "${query}"`, {
            workspaceRoot: scope.workspaceRoot,
            ...result,
          })
        }

        case 'stat_file': {
          const wf = this.getService<WorkspaceFilesLike>('workspaceFiles')
          if (!wf?.stat) return fail('workspaceFiles.stat is unavailable')
          const rawPath = nonEmptyString(args.path)
          if (!rawPath) return fail('path is required')
          const scope = await this.resolveWorkspaceScope(
            {
              sessionId: nonEmptyString(args.sessionId),
              workspaceId: nonEmptyString(args.workspaceId),
              cwd: nonEmptyString(args.cwd),
            },
            sig,
          )
          const confinedPath = assertConfinedWorkspacePath(scope.workspaceRoot, rawPath)
          const info = await wf.stat(scope, confinedPath, sig)
          return ok(`Statted "${confinedPath}"`, {
            workspaceRoot: scope.workspaceRoot,
            path: confinedPath,
            ...info,
          })
        }

        case 'list_terminals': {
          const tc = this.getService<TerminalControllerLike>('terminalController')
          if (!tc?.list) return fail('terminalController.list is unavailable')
          const explicit = nonEmptyString(args.sessionId)
          const sessionIds = explicit
            ? [explicit]
            : (await this.listSessions(sig)).slice(0, 12).map((s) => s.sessionId)
          const terminals = this.listTerminals(sessionIds)
          return ok(`Listed ${terminals.length} terminal(s)`, { terminals })
        }

        case 'create_terminal': {
          const tc = this.getService<TerminalControllerLike>('terminalController')
          if (!tc?.create) return fail('terminalController.create is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const agent = await this.resolveAgent(sessionId)
          const rawId = nonEmptyString(args.id) ?? `sky-${randomUUID().slice(0, 8)}`
          const id = rawId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || `sky-${Date.now()}`
          const cols = clampInt(args.cols, 2, 400, 120)
          const rows = clampInt(args.rows, 1, 200, 36)
          const shellPath = nonEmptyString(args.shellPath)
          const info = await tc.create(
            agent,
            { id, cols, rows, ...(shellPath ? { shellPath } : {}) },
            sig,
          )
          return ok(`Created terminal "${id}" in session ${sessionId}`, {
            sessionId,
            terminal: info,
          })
        }

        case 'read_terminal': {
          const tc = this.getService<TerminalControllerLike>('terminalController')
          if (!tc?.readScreen) return fail('terminalController.readScreen is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const id = nonEmptyString(args.id) ?? nonEmptyString(args.terminalId)
          if (!id) return fail('terminal id is required')
          const agent = await this.resolveAgent(sessionId)
          const offset = clampInt(args.offset, 0, 100_000, 0)
          const count = clampInt(args.count ?? args.limit, 1, 2000, 200)
          const maxBytes = clampInt(args.maxBytes, 256, 262_144, 32_768)
          const screen = await tc.readScreen(agent, id, { offset, count, maxBytes })
          const activity =
            typeof tc.inspectActivity === 'function'
              ? await tc.inspectActivity(agent, id).catch(() => undefined)
              : undefined
          return ok(`Read screen from terminal "${id}"`, {
            sessionId,
            id,
            screen,
            ...(activity !== undefined ? { activity } : {}),
          })
        }

        case 'write_terminal': {
          const tc = this.getService<TerminalControllerLike>('terminalController')
          if (!tc?.terminal) return fail('terminalController.terminal is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const id = nonEmptyString(args.id) ?? nonEmptyString(args.terminalId)
          if (!id) return fail('terminal id is required')
          let data =
            typeof args.data === 'string'
              ? args.data
              : typeof args.command === 'string'
                ? args.command
                : typeof args.text === 'string'
                  ? args.text
                  : ''
          if (!data) return fail('data/command text is required')
          if (args.appendNewline === true && !data.endsWith('\n') && !data.endsWith('\r')) {
            data += '\n'
          }
          const agent = await this.resolveAgent(sessionId)
          const term = tc.terminal(agent, id)
          if (typeof term?.write === 'function') {
            await term.write(data)
          } else if (term?.info?.control === 'agent' && typeof term?.agentWrite === 'function') {
            await term.agentWrite(data)
          } else if (typeof term?.handle?.write === 'function') {
            await term.handle.write(data)
          } else if (typeof term?.agentWrite === 'function') {
            await term.agentWrite(data)
          } else {
            return fail(`Terminal "${id}" does not expose a writable interface`)
          }
          return ok(`Wrote ${data.length} char(s) to terminal "${id}"`, {
            sessionId,
            id,
            bytes: Buffer.byteLength(data, 'utf8'),
          })
        }

        case 'close_terminal': {
          const tc = this.getService<TerminalControllerLike>('terminalController')
          if (!tc?.close) return fail('terminalController.close is unavailable')
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const id = nonEmptyString(args.id) ?? nonEmptyString(args.terminalId)
          if (!id) return fail('terminal id is required')
          const agent = await this.resolveAgent(sessionId)
          await tc.close(agent, id)
          return ok(`Closed terminal "${id}" in session ${sessionId}`, { sessionId, id })
        }

        case 'list_pending_approvals': {
          const pending = this.approvalHub?.listPending() ?? []
          return ok(`Found ${pending.length} pending approval(s)`, { pending })
        }

        case 'decide_approval': {
          if (!this.approvalHub) return fail('approvalHub is unavailable')
          const id = nonEmptyString(args.id)
          if (!id) return fail('approval id is required')
          const outcome = args.outcome
          if (outcome !== 'allowed-once' && outcome !== 'rejected') {
            return fail('outcome must be "allowed-once" or "rejected"')
          }
          const decided = this.approvalHub.decide(id, outcome)
          if (!decided) return fail(`No pending approval found with id "${id}"`)
          return ok(`Decided approval "${id}" -> ${outcome}`, { id, outcome, decided })
        }

        case 'set_approval_policy': {
          const approval = this.getService<ApprovalServiceLike>('approval')
          if (!approval?.setPolicy) return fail('approval.setPolicy is unavailable')
          const policy = args.policy
          if (policy !== 'ask' && policy !== 'never') {
            return fail('policy must be "ask" or "never"')
          }
          const sessionId = await this.resolveSessionId(args.sessionId, sig)
          const agent = await this.resolveAgent(sessionId)
          approval.setPolicy(agent, policy)
          return ok(`Set approval policy on session ${sessionId} to "${policy}"`, {
            sessionId,
            policy,
          })
        }

        case 'ui_click':
        case 'ui_type':
        case 'ui_select':
        case 'ui_focus':
        case 'ui_open_panel':
        case 'ui_read':
        case 'ui_scroll':
        case 'ui_refresh_dom':
          return fail('UI bridge actions must be dispatched through UiBridge')

        default:
          return fail(`Unsupported action kind "${String(action.kind)}"`)
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  }
}
