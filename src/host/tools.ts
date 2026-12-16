/**
 * Cold DSH Tools (`deferLoading: true`) and `/skydrive` slash command registration.
 *
 * KV-cache safety (`LEV-6`):
 * - Every tool description and JSON Schema property map is 100% static and
 *   byte-deterministic with sorted keys (zero timestamps, IDs, or live counters).
 * - Every `output.render` callback is pure, performs zero I/O, and never throws
 *   on malformed, null, or obsolete historical replay payloads.
 */
import type { SkyDriveRuntimeServices } from './routes.js'
import type { DshContextLike, RunModeInput } from './types.js'

export interface DshToolDefinitionLike {
  name: string
  description: string
  deferLoading: true
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
  }
  isConcurrencySafe: (args?: unknown) => boolean
  execute: (
    args: Record<string, unknown>,
    exec?: { signal?: AbortSignal; agent?: { session?: { id?: string } } },
  ) => Promise<unknown>
}

export interface ToolsContextLike extends DshContextLike {
  effect: (fn: () => (() => void) | void, label?: string) => () => void
  tools: {
    register: (tool: DshToolDefinitionLike) => () => void
  }
}

export interface CommandInvocationLike {
  commandId?: string
  agent?: {
    id?: string
    session?: {
      id?: string
    }
  }
  rawInput: string
  signal?: AbortSignal
}

export interface CommandsContextLike extends DshContextLike {
  effect: (fn: () => (() => void) | void, label?: string) => () => void
  commands?: {
    register?: (definition: {
      definitionId?: string
      name: string
      description: string
      input?: { hint: string }
      handler: (
        invocation: CommandInvocationLike,
      ) => Promise<{ kind: 'success' | 'error'; text: string }>
    }) => () => void
  }
}

/**
 * Pure, replay-safe JSON renderer for tool outputs. Never throws on circular,
 * undefined, BigInt, or malformed historical replay records.
 */
export function safeRenderToolOutput(
  _args: unknown,
  value: unknown,
): Array<{ type: 'text'; text: string }> {
  if (value === undefined || value === null) {
    return [{ type: 'text', text: '{}' }]
  }
  if (typeof value === 'string') {
    return [{ type: 'text', text: value }]
  }
  try {
    const seen = new WeakSet<object>()
    const text = JSON.stringify(
      value,
      (_key, val) => {
        if (typeof val === 'bigint') return val.toString()
        if (typeof val === 'object' && val !== null) {
          if (seen.has(val)) return '[Circular]'
          seen.add(val)
        }
        return val
      },
      2,
    )
    return [{ type: 'text', text: text ?? '{}' }]
  } catch {
    return [{ type: 'text', text: String(value) }]
  }
}

export function buildSkyDriveToolDefinitions(
  services: SkyDriveRuntimeServices,
): [DshToolDefinitionLike, DshToolDefinitionLike] {
  const snapshotTool: DshToolDefinitionLike = {
    name: 'skydrive_dsh_snapshot',
    description:
      'Inspect a structured snapshot of DeepSeek Harness (DSH) workspaces, sessions, model catalog, active terminals, and pending approval requests.',
    deferLoading: true,
    parameters: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Optional DSH session identifier to inspect in detail.',
        },
      },
    },
    output: {
      schema: {},
      render: safeRenderToolOutput,
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const requestedSessionId =
        typeof args?.sessionId === 'string' && args.sessionId.trim()
          ? args.sessionId.trim()
          : exec?.agent?.session?.id
      const snapshot = await services.dshBridge.snapshot(requestedSessionId, exec?.signal)
      const uiStatus = services.uiBridge.getStatus()
      return {
        capturedAt: snapshot.capturedAt,
        activeSessionId: snapshot.activeSessionId,
        workspaces: snapshot.workspaces,
        sessions: snapshot.sessions,
        models: snapshot.models,
        activeSession: snapshot.activeSession,
        terminals: snapshot.terminals,
        pendingApprovals: snapshot.pendingApprovals,
        capabilities: snapshot.capabilities,
        uiBridgeConnected: uiStatus.connected,
        uiBridgeElements: uiStatus.elementCount,
      }
    },
  }

  const runTool: DshToolDefinitionLike = {
    name: 'skydrive_dsh_run',
    description:
      'Execute a bounded SkyDrive control run. Runs in dry-run simulation by default unless live is set to true.',
    deferLoading: true,
    parameters: {
      type: 'object',
      properties: {
        autoConfirm: {
          type: 'boolean',
          description:
            'Ignored: runs started by an agent never auto-confirm; the user confirms every high-impact step.',
        },
        instruction: {
          type: 'string',
          description: 'Natural-language DSH control task to plan and execute.',
        },
        live: {
          type: 'boolean',
          description:
            'Enable live DSH mutations via Safety Gate (defaults to false for dry-run).',
        },
        maxTurns: {
          type: 'integer',
          description: 'Maximum planner turns for this bounded run (1 to 15, defaults to 4).',
        },
        sessionId: {
          type: 'string',
          description: 'Optional target DSH session identifier.',
        },
      },
      required: ['instruction'],
    },
    output: {
      schema: {},
      render: safeRenderToolOutput,
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const instruction = typeof args?.instruction === 'string' ? args.instruction.trim() : ''
      if (!instruction) {
        return {
          ok: false,
          error: 'Parameter "instruction" must be a non-empty string.',
        }
      }

      const rawMaxTurns =
        typeof args?.maxTurns === 'number' && Number.isFinite(args.maxTurns)
          ? Math.trunc(args.maxTurns)
          : 4
      const maxTurns = Math.min(15, Math.max(1, rawMaxTurns))
      const live = args?.live === true
      const mode: RunModeInput = live ? 'background' : 'dry-run'
      const sessionId =
        typeof args?.sessionId === 'string' && args.sessionId.trim()
          ? args.sessionId.trim()
          : exec?.agent?.session?.id

      // An agent must not grant itself the user's confirmations: `autoConfirm`
      // is ignored and the run is marked as tool-started (it is also kept out of
      // the user's follow-up history).
      const { run, done } = services.runner.startRun({
        text: instruction,
        sessionId,
        mode,
        origin: 'tool',
        autoConfirm: false,
        maxTurns,
      })

      const onAbort = () => services.runner.stopRun(run.id)
      exec?.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const finalRun = await done
        return {
          ok: finalRun.status === 'done' && !finalRun.incomplete && !finalRun.needsReply,
          ...(finalRun.needsReply ? { needsReply: true } : {}),
          ...(finalRun.incomplete ? { incomplete: true, incompleteReason: finalRun.incompleteReason } : {}),
          runId: finalRun.id,
          status: finalRun.status,
          mode: finalRun.mode,
          sessionId: finalRun.sessionId,
          turn: finalRun.turn,
          summary: finalRun.summary,
          error: finalRun.error,
          ...(finalRun.verifiedP !== undefined ? { verifiedP: finalRun.verifiedP } : {}),
          ...(finalRun.verification ? { verification: finalRun.verification } : {}),
          ...(finalRun.verificationNote ? { verificationNote: finalRun.verificationNote } : {}),
          ...(finalRun.deciderBackend ? { deciderBackend: finalRun.deciderBackend } : {}),
          ...(finalRun.deciderMs !== undefined ? { deciderMs: finalRun.deciderMs } : {}),
          stepCount: finalRun.steps.length,
          steps: finalRun.steps.map((s) => ({
            stepId: s.stepId,
            turn: s.turn,
            kind: s.action.kind,
            status: s.status,
            summary: s.result?.summary ?? s.verdict?.reason ?? s.status,
            totalMs: s.timing.totalMs,
            ...(s.verifiedP !== undefined ? { verifiedP: s.verifiedP } : {}),
            ...(s.deciderBackend ? { deciderBackend: s.deciderBackend } : {}),
            ...(s.deciderMs !== undefined ? { deciderMs: s.deciderMs } : {}),
          })),
        }
      } finally {
        exec?.signal?.removeEventListener('abort', onAbort)
      }
    },
  }

  return [snapshotTool, runTool]
}

export function registerSkyDriveTools(
  toolsCtx: ToolsContextLike,
  services: SkyDriveRuntimeServices,
): void {
  if (typeof toolsCtx.tools?.register !== 'function') return
  const [snapshotTool, runTool] = buildSkyDriveToolDefinitions(services)

  toolsCtx.effect(() => toolsCtx.tools.register(snapshotTool), 'skydrive: tool-dsh-snapshot')
  toolsCtx.effect(() => toolsCtx.tools.register(runTool), 'skydrive: tool-dsh-run')
}

function parseCommandFlags(rawInput: string): {
  mode?: RunModeInput
  autoConfirm: boolean
  instruction: string
} {
  let rest = rawInput.trim()
  let mode: RunModeInput | undefined
  let autoConfirm = false

  while (rest.startsWith('--')) {
    const spaceIdx = rest.search(/\s/)
    const flag = spaceIdx < 0 ? rest : rest.slice(0, spaceIdx)
    rest = spaceIdx < 0 ? '' : rest.slice(spaceIdx).trim()

    if (flag === '--dry-run') mode = 'dry-run'
    else if (flag === '--live') mode = 'live'
    else if (flag === '--background') mode = 'background'
    else if (flag === '--drive') mode = 'drive'
    else if (flag === '--auto-confirm' || flag === '--yes') autoConfirm = true
    else {
      rest = `${flag}${rest ? ` ${rest}` : ''}`
      break
    }
  }

  return { mode, autoConfirm, instruction: rest.trim() }
}

export function registerSkyDriveCommands(
  commandsCtx: CommandsContextLike,
  services: SkyDriveRuntimeServices,
): void {
  if (typeof commandsCtx.commands?.register !== 'function') return
  const register = commandsCtx.commands.register.bind(commandsCtx.commands)

  commandsCtx.effect(
    () =>
      register({
        definitionId: 'dsh-skydrive:skydrive',
        name: 'skydrive',
        description: 'Run a SkyDrive copilot instruction or inspect status',
        input: {
          hint: '<instruction | status | stop>',
        },
        async handler(invocation) {
          const raw = (invocation.rawInput ?? '').trim()

          if (!raw || raw === 'status') {
            const settings = services.getSettings()
            const health = await services.plannerClient.checkHealth(invocation.signal)
            const pending = services.approvalHub.listPending().length
            const active = services.runner.activeRunCount()
            const ui = services.uiBridge.getStatus()
            return {
              kind: 'success',
              text: [
                'DSH SkyDrive · ' + settings.plannerTransport + ' / ' + services.plannerClient.getModel(),
                'Planner · ' + health.detail,
                'Decisions · ' + settings.deciderBackend,
                'Speech · ' + (settings.voiceInput ? settings.audioTransport : 'off'),
                `Mode: ${settings.defaultMode} | Approval: ${settings.approvalMode} (${pending} pending)`,
                `Runs: ${active} active / ${services.runner.totalRunCount()} total | UI Bridge: ${ui.connected ? `connected (${ui.elementCount} els)` : 'disconnected'}`,
              ].join('\n'),
            }
          }

          if (raw === 'stop') {
            const runs = services.runner.listRuns()
            let stoppedCount = 0
            for (const r of runs) {
              if (r.status === 'running' || r.status === 'waiting_confirm') {
                if (services.runner.stopRun(r.id).stopped) stoppedCount++
              }
            }
            return {
              kind: 'success',
              text:
                stoppedCount > 0
                  ? `Stopped ${stoppedCount} active SkyDrive run(s).`
                  : 'No active SkyDrive runs to stop.',
            }
          }

          const { mode, autoConfirm, instruction } = parseCommandFlags(raw)
          if (!instruction) {
            return {
              kind: 'error',
              text: 'Usage: /skydrive [--dry-run|--background|--drive|--live] [--auto-confirm] <instruction>',
            }
          }

          const { run, done } = services.runner.startRun({
            text: instruction,
            sessionId: invocation.agent?.session?.id,
            mode,
            origin: 'user',
            autoConfirm,
          })

          const onAbort = () => services.runner.stopRun(run.id)
          invocation.signal?.addEventListener('abort', onAbort, { once: true })
          try {
            const finalRun = await done
            if (finalRun.status === 'error') {
              return {
                kind: 'error',
                text: `SkyDrive run failed: ${finalRun.error ?? 'Unknown error'}`,
              }
            }
            const verifiedSuffix =
              (finalRun.verifiedP !== undefined ? `, p=${finalRun.verifiedP.toFixed(2)}` : '') +
              (finalRun.verification === 'unverified' ? ', unverified' : '')
            return {
              kind: 'success',
              text: [
                `SkyDrive [${finalRun.status}] (${finalRun.steps.length} step(s), mode=${finalRun.requestedMode ?? finalRun.mode}${verifiedSuffix})`,
                finalRun.summary ?? finalRun.sayText ?? 'Completed.',
              ].join('\n'),
            }
          } finally {
            invocation.signal?.removeEventListener('abort', onAbort)
          }
        },
      }),
    'skydrive: command-skydrive',
  )
}
