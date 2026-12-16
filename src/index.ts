/**
 * Cordis v4 Host Plugin entry for `dsh-skydrive`.
 *
 * Non-negotiable Cordis v4 invariants:
 * - Named exports ONLY (never `export default`, which drops `name`, `inject`, `Config`).
 * - 100% synchronous `apply(ctx, config)` (never register listeners/effects after `await`).
 * - Optional services wired through `ctx.inject(['connection' | 'tools' | 'commands'], ...)`.
 * - Single sequenced async cleanup `ctx.effect` guaranteeing zero leaked timers,
 *   promises, listeners, sockets, or routes across consecutive mount/dispose cycles.
 */
import { ApprovalHub } from './host/approval-hub.js'
import { PlannerClient } from './host/planner-client.js'
import {
  Config,
  readConfigSnapshot,
  type SkyDrivePluginConfig,
} from './host/config.js'
import { DshInternalBridge } from './host/dsh-bridge.js'
import {
  registerSkyDriveRoutes,
  type ConnectionContextLike,
  type SkyDriveRuntimeServices,
} from './host/routes.js'
import { SkyDriveRunner } from './host/runner.js'
import { SafetyGate } from './host/safety.js'
import { SystemOneClient } from './host/systemone-client.js'
import { ComputerBridge, type ToolsServiceLike } from './host/computer-bridge.js'
import { CuaOfficialBackend, type CuaHostLike } from './host/cua-official.js'
import {
  registerSkyDriveCommands,
  registerSkyDriveTools,
  type CommandsContextLike,
  type ToolsContextLike,
} from './host/tools.js'
import type { DshContextLike, SkyDriveSettingsSnapshot, ModelSettings } from './host/types.js'
import { UiBridge } from './host/ui-bridge.js'
import {
  resolveDshLlmRoute,
  type DshDefaultModelLike,
  type DshLlmLike,
} from './host/dsh-llm-transport.js'

export const name = 'skydrive'
export const inject: string[] = []
export { Config }

interface HostContextLike extends DshContextLike {
  fiber?: { entry?: { options: { id: string } } }
  effect: (
    fn: () => (() => void | Promise<void>) | void,
    label?: string,
  ) => () => void
  on?: (event: string, listener: (...args: never[]) => unknown, prepend?: boolean) => () => unknown
  inject?: (
    deps: string[],
    callback: (subCtx: DshContextLike) => void,
  ) => unknown
}

/**
 * Capture an optional service from an `inject` sub-context and release it when
 * that sub-context is disposed (service unmounted or plugin unloaded).
 */
function captureService(
  subCtx: DshContextLike,
  name: string,
  set: (svc: unknown) => void,
): void {
  const sub = subCtx as unknown as Record<string, unknown> & {
    effect?: (fn: () => () => void, label?: string) => unknown
  }
  let svc: unknown
  try {
    svc = sub[name]
  } catch {
    svc = undefined
  }
  set(svc)
  if (typeof sub.effect === 'function') {
    sub.effect(() => () => set(undefined), `skydrive: ${name}-capture`)
  }
}

export function apply(ctx: HostContextLike, config?: Partial<SkyDrivePluginConfig>): void {
  let currentSettings: SkyDriveSettingsSnapshot = readConfigSnapshot(config)
  const getSettings = (): SkyDriveSettingsSnapshot => currentSettings

  // Optional DSH model service + deployment default model (zero-config planner).
  let dshLlm: DshLlmLike | undefined
  let dshDefaultModel: DshDefaultModelLike | undefined
  const dshRoute = () => {
    const { dshProvider: provider, dshModel: model } = currentSettings
    if (!!provider !== !!model) return null
    return resolveDshLlmRoute(dshLlm, dshDefaultModel, { provider, model })
  }

  // Computer use outside DSH. DSH Desktop 0.3+: DSH's own Computer Use
  // ("自动电脑操作", dsh-cua) through an Agent SkyDrive owns, created on the
  // first computer action. DSH 0.2.x: a Cua Driver provider's tools, found
  // through the optional tool service.
  let dshTools: ToolsServiceLike | undefined
  const cuaOfficial = new CuaOfficialBackend(ctx as CuaHostLike)
  const computerBridge = new ComputerBridge(
    () => dshTools,
    () => currentSettings.computerUse,
    cuaOfficial,
  )
  // dsh-cua asks for app access through DSH's User Questions: SkyDrive answers
  // its own Agent's questions (through the run's confirmation card), no others.
  ctx.effect(() => {
    const off = cuaOfficial.listen()
    return () => {
      if (typeof off === 'function') off()
    }
  }, 'skydrive: cua-consent')

  const plannerClient = new PlannerClient(() => ({
    transport: currentSettings.plannerTransport,
    dshRoute,
    url: currentSettings.plannerUrl,
    model: currentSettings.plannerModel,
    apiKeyEnv: currentSettings.plannerApiKeyEnv,
    maxTokens: currentSettings.maxTokens,
  }))

  const systemOneClient = new SystemOneClient(() => ({
    backend: currentSettings.deciderBackend,
    url: currentSettings.deciderUrl,
    model: currentSettings.deciderModel,
    apiKeyEnv: currentSettings.deciderApiKeyEnv,
  }))

  const safetyGate = new SafetyGate({
    systemOneClient,
    deciderBackend: currentSettings.deciderBackend,
    riskThreshold: currentSettings.riskThreshold,
  })

  const approvalHub = new ApprovalHub(ctx, getSettings, systemOneClient)
  const uiBridge = new UiBridge()
  const dshBridge = new DshInternalBridge(ctx, { approvalHub })
  const runner = new SkyDriveRunner(
    dshBridge,
    plannerClient,
    safetyGate,
    approvalHub,
    uiBridge,
    getSettings,
    systemOneClient,
    computerBridge,
  )

  // DSH Settings owns persistence and emits loader/volatile-update. Only our
  // own profile entry can be changed, just as for a native settings form.
  const entryId = ctx.fiber?.entry?.options.id
  const services: SkyDriveRuntimeServices = {
    async updateModels(patch) {
      const settings = ctx.get?.('settings') as { update(id: string, patch: Partial<ModelSettings>): Promise<void> } | undefined
      if (!settings || !entryId) throw new Error('DSH settings unavailable')
      await settings.update(entryId, patch)
      currentSettings = readConfigSnapshot(config)
    },
    dshBridge,
    plannerClient,
    systemOneClient,
    approvalHub,
    uiBridge,
    runner,
    computerBridge,
    getSettings,
  }

  // Live volatile config updates without restarting the Cordis fiber
  if (typeof ctx.on === 'function') {
    const onFn = ctx.on
    ctx.effect(
      () => {
        const off = onFn.call(ctx, 'loader/volatile-update', () => {
          currentSettings = readConfigSnapshot(config)
        })
        return () => {
          if (typeof off === 'function') off()
        }
      },
      'skydrive: volatile-config',
    )
  }

  // Optional HTTP IPC/Web routes via connection.fetch.register (Electron + Web safe)
  if (typeof ctx.inject === 'function') {
    ctx.inject(['llm'], (subCtx) => {
      captureService(subCtx, 'llm', (svc) => {
        dshLlm = svc as DshLlmLike | undefined
      })
    })
    ctx.inject(['agentDefaultModel'], (subCtx) => {
      captureService(subCtx, 'agentDefaultModel', (svc) => {
        dshDefaultModel = svc as DshDefaultModelLike | undefined
      })
    })

    ctx.inject(['connection'], (subCtx) => {
      registerSkyDriveRoutes(subCtx as ConnectionContextLike, services)
    })

    // Optional cold tools (`deferLoading: true`)
    ctx.inject(['tools'], (subCtx) => {
      captureService(subCtx, 'tools', (svc) => {
        dshTools = svc as ToolsServiceLike | undefined
      })
      registerSkyDriveTools(subCtx as ToolsContextLike, services)
    })

    // Optional `/skydrive` slash command
    ctx.inject(['commands'], (subCtx) => {
      registerSkyDriveCommands(subCtx as CommandsContextLike, services)
    })
  }

  // Single sequenced async cleanup disposer to guarantee 0 leaks on unload/reload
  ctx.effect(
    () => async () => {
      await runner.dispose()
      // Dispose SkyDrive's computer-use Agent (DSH also drains it with the plugin).
      await computerBridge.dispose().catch(() => undefined)
      approvalHub.dispose()
      uiBridge.dispose()
      systemOneClient.dispose()
    },
    'skydrive: runtime-cleanup',
  )
}
