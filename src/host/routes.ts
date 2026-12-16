/**
 * HTTP JSON API routes for `dsh-skydrive`.
 *
 * Uses `subCtx.connection.fetch.register(...)` wrapped in `subCtx.effect(...)`
 * exclusively so every endpoint works identically over Electron Desktop IPC
 * (`file://`) AND Linux online `dsh --profile web`.
 */
import { readConfigSnapshot } from './config.js'
import { modelEndpoint } from './model-endpoint.js'
import { SpeechInput } from './audio.js'
import manifest from '../../package.json' with { type: 'json' }
import type { ApprovalHub } from './approval-hub.js'
import type { PlannerClient } from './planner-client.js'
import type { DshInternalBridge } from './dsh-bridge.js'
import type { SkyDriveRunner } from './runner.js'
import type { SystemOneClient } from './systemone-client.js'
import type { ComputerBridge } from './computer-bridge.js'
import {
  isDshActionKind,
  type DshContextLike,
  type SkyDriveSettingsSnapshot,
  type PluginStatus,
  type ModelSettings,
  MODEL_FIELDS,
  type RunModeInput,
  type UiBridgeCommandResult,
  type UiSnapshot,
} from './types.js'
import type { UiBridge } from './ui-bridge.js'

export const PLUGIN_PACKAGE_NAME = manifest.name
export const PLUGIN_VERSION = manifest.version


export interface ConnectionFetchRoute {
  path: string
  methods: string[]
  requestBody: 'buffered' | 'streaming'
  fetch: (request: Request) => Promise<Response> | Response
}

export interface ConnectionContextLike extends DshContextLike {
  effect: (fn: () => (() => void) | Promise<() => void> | void, label?: string) => () => void
  connection: {
    fetch: {
      register: (route: ConnectionFetchRoute) => () => void
    }
  }
}

export interface SkyDriveRuntimeServices {
  dshBridge: DshInternalBridge
  plannerClient: PlannerClient
  systemOneClient?: SystemOneClient
  approvalHub: ApprovalHub
  uiBridge: UiBridge
  runner: SkyDriveRunner
  computerBridge?: ComputerBridge
  getSettings: () => SkyDriveSettingsSnapshot
  updateModels?: (patch: Partial<ModelSettings>) => Promise<void>
}

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
} as const

function jsonOk(payload: Record<string, unknown>, status = 200): Response {
  return Response.json(
    { ok: true, ...payload },
    {
      status,
      headers: NO_STORE_HEADERS,
    },
  )
}

function jsonError(status: number, code: string, message: string): Response {
  return Response.json(
    {
      ok: false,
      error: { code, message },
    },
    {
      status,
      headers: NO_STORE_HEADERS,
    },
  )
}

function parseUrl(request: Request): URL {
  try {
    return new URL(request.url, 'http://localhost')
  } catch {
    return new URL('http://localhost/')
  }
}

async function readJsonObjectBody(
  request: Request,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const rawCt = request.headers.get('content-type')
  const mime = rawCt?.split(';', 1)[0]?.trim().toLowerCase()
  if (mime !== 'application/json') {
    return {
      ok: false,
      response: jsonError(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        'Expected content-type: application/json',
      ),
    }
  }

  let parsed: unknown
  try {
    parsed = await request.json()
  } catch {
    return {
      ok: false,
      response: jsonError(400, 'INVALID_JSON', 'Invalid JSON request body'),
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonError(400, 'INVALID_BODY', 'Request body must be a JSON object'),
    }
  }

  return { ok: true, body: parsed as Record<string, unknown> }
}

function parseModeInput(value: unknown): RunModeInput | undefined {
  if (value === 'dry-run' || value === 'live' || value === 'background' || value === 'drive') {
    return value
  }
  return undefined
}

function mountRoute(
  subCtx: ConnectionContextLike,
  label: string,
  route: ConnectionFetchRoute,
): void {
  subCtx.effect(() => subCtx.connection.fetch.register(route), `skydrive: ${label}`)
}

export function registerSkyDriveRoutes(
  subCtx: ConnectionContextLike,
  services: SkyDriveRuntimeServices,
): void {
  const { dshBridge, plannerClient, systemOneClient, approvalHub, uiBridge, runner, getSettings } =
    services
  const speech = new SpeechInput(dshBridge, getSettings)

  mountRoute(subCtx, 'route-status', {
    path: '/api/skydrive/status',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const settings = getSettings()
        const health = await plannerClient.checkHealth(request.signal)
        const uiStatus = uiBridge.getStatus()
        const pendingApprovals = approvalHub.listPending()
        const buddy = runner.getBuddySummary()

        const status: PluginStatus = {
          pluginName: PLUGIN_PACKAGE_NAME,
          speech: speech.provider(),
          pluginVersion: PLUGIN_VERSION,
          buddyState: buddy.buddyState,
          activeRunId: buddy.activeRunId,
          sayText: buddy.sayText,
          activeStepSummary: buddy.activeStepSummary,
          confirmRemainingMs: buddy.confirmRemainingMs,
          targetHint: buddy.targetHint,
          planner: {
            ...health,
            transport: plannerClient.resolveTransport().kind,
            model: plannerClient.getModel(),
          },
          decision: settings.deciderBackend === 'local'
            ? { backend: 'local' }
            : { backend: settings.deciderBackend, model: settings.deciderModel, circuit: systemOneClient?.getCircuitStatus() },
          ...(services.computerBridge ? { computer: services.computerBridge.status() } : {}),
          settings: {
            ...settings,
            plannerUrl: '', plannerApiKeyEnv: '',
            deciderUrl: '', deciderApiKeyEnv: '',
            audioUrl: '', audioApiKeyEnv: '',
          },
          capabilities: dshBridge.getCapabilities(),
          counts: {
            activeRuns: runner.activeRunCount(),
            totalRuns: runner.totalRunCount(),
            pendingApprovals: pendingApprovals.length,
            uiBridgeConnected: uiStatus.connected,
            uiBridgeElements: uiStatus.elementCount,
          },
          uiBridge: uiStatus,
        }

        return jsonOk({ status })
      } catch (err) {
        return jsonError(500, 'STATUS_ERROR', err instanceof Error ? err.message : String(err))
      }
    },
  })

  mountRoute(subCtx, 'route-models', {
    path: '/api/skydrive/models',
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const current = getSettings()
      if (request.method === 'GET') {
        const models = Object.fromEntries(MODEL_FIELDS.map(k => {
          let value = current[k]
          // An invalid URL from a manually edited profile might contain a token.
          if (k.endsWith('Url') && typeof value === 'string' && value) {
            try { modelEndpoint(value, 'messages') } catch { value = '' }
          }
          if (k.endsWith('ApiKeyEnv') && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(value))) value = ''
          return [k, value]
        }))
        return jsonOk({ models })
      }
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      if (runner.activeRunCount()) return jsonError(409, 'BUSY', 'Stop the active run before changing providers')
      const fields = Object.keys(parsed.body) as (keyof ModelSettings)[]
      if (fields.some(k => !MODEL_FIELDS.includes(k) || typeof parsed.body[k] !== typeof current[k])) return jsonError(400, 'BAD_FIELD', 'Unknown model setting')
      const values = readConfigSnapshot({ ...current, ...parsed.body })
      const patch: Partial<ModelSettings> = {}
      for (const k of fields) {
        const v = parsed.body[k]
        if ((typeof v === 'string' ? v.trim() : v) !== values[k]) return jsonError(400, 'BAD_FIELD', 'Invalid model setting')
        if (k.endsWith('ApiKeyEnv') && v && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(v))) {
          return jsonError(400, 'BAD_KEY_NAME', 'Use an environment variable name')
        }
        if (k.endsWith('Url') && v) {
          try { modelEndpoint(String(v), 'messages') }
          catch { return jsonError(400, 'BAD_URL', 'Use a model URL without credentials or query parameters') }
        }
        if (values[k] !== current[k]) Object.assign(patch, { [k]: values[k] })
      }
      if (values.plannerTransport === 'dsh' && Boolean(values.dshProvider) !== Boolean(values.dshModel)) {
        return jsonError(400, 'DSH_PAIR', 'Set both DSH IDs or leave both blank')
      }
      if ((values.plannerTransport !== 'dsh' && !(values.plannerModel && values.plannerUrl)) ||
        (values.deciderBackend !== 'local' && !(values.deciderModel && values.deciderUrl)) ||
        (values.voiceInput && values.audioTransport === 'openai' && !(values.audioModel && values.audioUrl))) {
        return jsonError(400, 'MISSING_MODEL', 'Each selected API needs a URL and a model ID')
      }
      try {
        if (!services.updateModels) throw new Error('Settings unavailable')
        if (Object.keys(patch).length) await services.updateModels(patch)
        if (fields.some(k => getSettings()[k] !== values[k])) throw new Error('Not applied')
        return jsonOk({ saved: true })
      } catch {
        return jsonError(503, 'SAVE_FAILED', 'Could not apply model settings in this DSH profile')
      }
    },
  })

  // 2. GET /api/skydrive/snapshot[?sessionId=...]
  mountRoute(subCtx, 'route-snapshot', {
    path: '/api/skydrive/snapshot',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const url = parseUrl(request)
        const sessionId = url.searchParams.get('sessionId')?.trim() || undefined
        const snapshot = await dshBridge.snapshot(sessionId, request.signal)
        return jsonOk({
          snapshot,
          uiSnapshot: uiBridge.getSnapshot(),
          pendingApprovals: approvalHub.listPending(),
          approvalHistory: approvalHub.history(),
        })
      } catch (err) {
        return jsonError(500, 'SNAPSHOT_ERROR', err instanceof Error ? err.message : String(err))
      }
    },
  })

  // 3. GET /api/skydrive/runs[?id=...]
  mountRoute(subCtx, 'route-runs', {
    path: '/api/skydrive/runs',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const url = parseUrl(request)
      const id = url.searchParams.get('id')?.trim()
      if (id) {
        const run = runner.getRun(id)
        if (!run) {
          return jsonError(404, 'RUN_NOT_FOUND', `Run "${id}" not found`)
        }
        return jsonOk({ run })
      }
      return jsonOk({ runs: runner.listRuns() })
    },
  })

  // 4. POST /api/skydrive/run
  mountRoute(subCtx, 'route-run', {
    path: '/api/skydrive/run',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const body = parsed.body

      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (!text) {
        return jsonError(400, 'MISSING_TEXT', 'Field "text" must be a non-empty string')
      }

      if (body.mode !== undefined && parseModeInput(body.mode) === undefined) {
        return jsonError(
          400,
          'INVALID_MODE',
          'Field "mode" must be one of "dry-run", "background", "drive", or "live"',
        )
      }

      try {
        const { run, done } = runner.startRun({
          text,
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          mode: parseModeInput(body.mode),
          // The panel's own request: typed or spoken by the user.
          origin: body.origin === 'voice' ? 'voice' : 'user',
          pointedId: typeof body.pointedId === 'string' ? body.pointedId : undefined,
          actionSpeed: body.actionSpeed === 'balanced' || body.actionSpeed === 'deliberate' ? body.actionSpeed : 'fast',
          autoConfirm: body.autoConfirm === true,
          maxTurns: typeof body.maxTurns === 'number' ? body.maxTurns : undefined,
          uiSnapshot:
            body.uiSnapshot && typeof body.uiSnapshot === 'object'
              ? (body.uiSnapshot as UiSnapshot)
              : undefined,
          confirmTimeoutMs:
            typeof body.confirmTimeoutMs === 'number' ? body.confirmTimeoutMs : undefined,
        })

        if (body.wait === true) {
          const onAbort = () => runner.stopRun(run.id)
          request.signal?.addEventListener('abort', onAbort, { once: true })
          try {
            const finalRun = await done
            return jsonOk({ run: finalRun })
          } finally {
            request.signal?.removeEventListener('abort', onAbort)
          }
        }

        return jsonOk({ run }, 202)
      } catch (err) {
        return jsonError(500, 'RUN_START_ERROR', err instanceof Error ? err.message : String(err))
      }
    },
  })

  mountRoute(subCtx, 'route-runs-pause', {
    path: '/api/skydrive/runs/pause',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const { runId, reason, uiSnapshot } = parsed.body
      if (typeof runId !== 'string' || (reason !== 'pointer' && reason !== 'manual' && reason !== 'resume')) {
        return jsonError(400, 'INVALID_PAUSE', 'Supply runId and manual, pointer or resume')
      }
      const run = runner.pauseRun(runId, reason, uiSnapshot && typeof uiSnapshot === 'object' ? uiSnapshot as UiSnapshot : undefined)
      if (!run) return jsonError(404, 'RUN_NOT_FOUND', 'Run not found')
      return jsonOk({ run })
    },
  })

  // 5. POST /api/skydrive/runs/stop
  mountRoute(subCtx, 'route-runs-stop', {
    path: '/api/skydrive/runs/stop',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const runId = typeof parsed.body.runId === 'string' ? parsed.body.runId.trim() : ''
      if (!runId) {
        return jsonError(400, 'MISSING_RUN_ID', 'Field "runId" must be a non-empty string')
      }
      const res = parsed.body.replacing === true ? await runner.stopForReplacement(runId) : runner.stopRun(runId)
      if (!res.run) {
        return jsonError(404, 'RUN_NOT_FOUND', `Run "${runId}" not found`)
      }
      return jsonOk({ stopped: res.stopped, run: res.run })
    },
  })

  // 6. POST /api/skydrive/action
  mountRoute(subCtx, 'route-action', {
    path: '/api/skydrive/action',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const body = parsed.body

      if (!isDshActionKind(body.kind)) {
        return jsonError(400, 'INVALID_ACTION_KIND', `Unsupported action kind "${String(body.kind)}"`)
      }

      if (
        body.args !== undefined &&
        (typeof body.args !== 'object' || body.args === null || Array.isArray(body.args))
      ) {
        return jsonError(400, 'INVALID_ARGS', 'Field "args" must be a JSON object when provided')
      }

      if (body.mode !== undefined && parseModeInput(body.mode) === undefined) {
        return jsonError(
          400,
          'INVALID_MODE',
          'Field "mode" must be one of "dry-run", "background", "drive", or "live"',
        )
      }

      try {
        const outcome = await runner.executeDirectAction(
          {
            kind: body.kind,
            args: body.args as Record<string, unknown> | undefined,
            mode: parseModeInput(body.mode),
            autoConfirm: body.autoConfirm === true,
          },
          request.signal,
        )
        return jsonOk({
          verdict: outcome.verdict,
          result: outcome.result,
          ...(outcome.needsConfirm ? { needsConfirm: true } : {}),
        })
      } catch (err) {
        return jsonError(500, 'ACTION_ERROR', err instanceof Error ? err.message : String(err))
      }
    },
  })

  // 7. POST /api/skydrive/approvals/decide
  mountRoute(subCtx, 'route-approvals-decide', {
    path: '/api/skydrive/approvals/decide',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const id = typeof parsed.body.id === 'string' ? parsed.body.id.trim() : ''
      const outcome = parsed.body.outcome
      if (!id) {
        return jsonError(400, 'MISSING_ID', 'Field "id" must be a non-empty string')
      }
      if (outcome !== 'allowed-once' && outcome !== 'rejected') {
        return jsonError(
          400,
          'INVALID_OUTCOME',
          'Field "outcome" must be "allowed-once" or "rejected"',
        )
      }

      const res = approvalHub.decideWithRecord(id, outcome)
      if (!res.decided) {
        return jsonError(404, 'APPROVAL_NOT_FOUND', `No pending approval with id "${id}"`)
      }
      return jsonOk({ decided: true, approval: res.approval })
    },
  })

  // 8. POST /api/skydrive/confirm
  mountRoute(subCtx, 'route-confirm', {
    path: '/api/skydrive/confirm',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const runId = typeof parsed.body.runId === 'string' ? parsed.body.runId.trim() : ''
      const stepId = typeof parsed.body.stepId === 'string' ? parsed.body.stepId.trim() : ''
      const approved = parsed.body.approved
      if (!runId || !stepId) {
        return jsonError(400, 'MISSING_FIELDS', 'Fields "runId" and "stepId" are required')
      }
      if (typeof approved !== 'boolean') {
        return jsonError(400, 'INVALID_APPROVED', 'Field "approved" must be a boolean')
      }

      const res = runner.confirmStep(runId, stepId, approved)
      if (!res.confirmed) {
        return jsonError(
          404,
          'CONFIRM_NOT_FOUND',
          `No pending confirmation for run="${runId}" step="${stepId}"`,
        )
      }
      return jsonOk({ confirmed: true, run: res.run })
    },
  })

  // 9. POST /api/skydrive/ui-bridge/snapshot
  mountRoute(subCtx, 'route-ui-bridge-snapshot', {
    path: '/api/skydrive/ui-bridge/snapshot',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const ack = uiBridge.updateSnapshot(parsed.body as unknown as UiSnapshot)
      return jsonOk(ack)
    },
  })

  // 10. GET /api/skydrive/ui-bridge/poll
  mountRoute(subCtx, 'route-ui-bridge-poll', {
    path: '/api/skydrive/ui-bridge/poll',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const commands = parseUrl(request).searchParams.get('wait') === '1'
        ? await uiBridge.waitForCommands(request.signal)
        : uiBridge.pollCommands()
      return jsonOk({
        commands,
        serverTime: Date.now(),
      })
    },
  })

  // 11. POST /api/skydrive/ui-bridge/result
  mountRoute(subCtx, 'route-ui-bridge-result', {
    path: '/api/skydrive/ui-bridge/result',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      const id = typeof parsed.body.id === 'string' ? parsed.body.id.trim() : ''
      if (!id) {
        return jsonError(400, 'MISSING_ID', 'Field "id" must be a non-empty string')
      }
      const resolved = uiBridge.resolveCommand(parsed.body as unknown as UiBridgeCommandResult)
      return jsonOk({ resolved })
    },
  })

  // Transient recording. Bind it to the recognizer shown when the mic opened.
  const speechLifetime = new AbortController()
  subCtx.effect(() => () => speechLifetime.abort(), 'skydrive: stop transcription')
  mountRoute(subCtx, 'route-voice-transcribe', {
    path: '/api/skydrive/voice/transcribe',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (!getSettings().voiceInput) return jsonError(409, 'VOICE_OFF', 'SkyDrive voice input is off')
      const provider = parseUrl(request).searchParams.get('provider') || ''
      if (!provider || request.headers.get('content-type') !== 'audio/wav') {
        return jsonError(400, 'BAD_AUDIO', 'Expected a speech provider and a WAV recording')
      }
      const audio = Buffer.from(await request.arrayBuffer())
      if (audio.length < 46 || audio.length > 44 + 30 * 32000 || audio.toString('ascii', 0, 4) !== 'RIFF' ||
        audio.toString('ascii', 8, 12) !== 'WAVE' || audio.readUInt32LE(24) !== 16000 ||
        audio.readUInt16LE(22) !== 1 || audio.readUInt16LE(34) !== 16 || audio.readUInt32LE(40) !== audio.length - 44) {
        return jsonError(400, 'BAD_AUDIO', 'Expected up to 30 seconds of mono 16 kHz PCM16')
      }
      try {
        const signal = AbortSignal.any([request.signal, speechLifetime.signal])
        return jsonOk({ text: await speech.transcribe(provider, audio, signal) })
      } catch {
        return jsonError(503, 'TRANSCRIPTION_FAILED', 'Check the selected speech provider')
      }
    },
  })

  // POST /api/skydrive/voice/judge (partial speech intent)
  mountRoute(subCtx, 'route-voice-judge', {
    path: '/api/skydrive/voice/judge',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const parsed = await readJsonObjectBody(request)
      if (!parsed.ok) return parsed.response
      if (typeof parsed.body.transcript !== 'string') {
        return jsonError(400, 'INVALID_TRANSCRIPT', 'Field "transcript" must be a string')
      }
      const sessionId =
        typeof parsed.body.sessionId === 'string' && parsed.body.sessionId.trim()
          ? parsed.body.sessionId.trim()
          : undefined

      // Optional utterance tracking (upstream PR #12): a late judgment of an older
      // partial, or of a partial after the final, comes back `stale` and never starts a run.
      const body = parsed.body
      const utterance = {
        utteranceId:
          typeof body.utteranceId === 'string' && body.utteranceId.trim()
            ? body.utteranceId.trim().slice(0, 128)
            : undefined,
        seq: typeof body.seq === 'number' && Number.isFinite(body.seq) ? body.seq : undefined,
        final: body.final === true,
      }

      try {
        const result = await runner.judgeVoiceIntent(
          parsed.body.transcript,
          sessionId,
          request.signal,
          utterance,
        )
        return jsonOk({ result })
      } catch (err) {
        return jsonError(
          500,
          'VOICE_JUDGE_ERROR',
          err instanceof Error ? err.message : String(err),
        )
      }
    },
  })
}
