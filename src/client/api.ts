/**
 * Document-relative HTTP/IPC client for dsh-skydrive.
 * ALWAYS uses document-relative `api/skydrive/...` paths (never leading-slash paths)
 * so requests work identically over Electron `file://` IPC and subpath `dsh web` mounts.
 */

import type {
  ActionExecutionResult,
  ActionSpeed,
  RunPause,
  DshActionKind,
  DshSnapshot,
  PendingApproval,
  PluginStatus,
  ModelSettings,
  RunModeInput,
  RunRecord,
  SafetyVerdict,
  UiBridgeCommand,
  UiBridgeCommandResult,
  UiSnapshot,
  VoiceJudgeResult,
} from '../host/types'

export class SkyDriveApiError extends Error {
  readonly code: string
  readonly status: number

  constructor(message: string, code = 'API_ERROR', status = 500) {
    super(message)
    this.name = 'SkyDriveApiError'
    this.code = code
    this.status = status
  }
}

interface ApiFailureEnvelope {
  ok: false
  error?: {
    code?: string
    message?: string
  }
}

export interface SnapshotResponse {
  snapshot: DshSnapshot
  uiSnapshot: UiSnapshot | null
  pendingApprovals: PendingApproval[]
  approvalHistory: PendingApproval[]
}

export interface StartRunRequest {
  text: string
  pointedId?: string
  actionSpeed?: ActionSpeed
  origin?: 'voice'
  sessionId?: string
  mode?: RunModeInput
  autoConfirm?: boolean
  maxTurns?: number
  uiSnapshot?: UiSnapshot | null
  wait?: boolean
}

export interface ExecuteActionRequest {
  kind: DshActionKind
  args?: Record<string, unknown>
  mode?: RunModeInput
  autoConfirm?: boolean
}

export interface ExecuteActionResponse {
  verdict: SafetyVerdict
  result: ActionExecutionResult
  needsConfirm?: boolean
}

async function requestJson<T>(
  path: string,
  init: {
    method?: 'GET' | 'POST'
    body?: unknown
    signal?: AbortSignal
  } = {},
): Promise<T> {
  const method = init.method ?? 'GET'
  const headers: Record<string, string> = {
    accept: 'application/json',
  }
  const fetchInit: RequestInit = {
    method,
    headers,
    signal: init.signal,
  }
  if (method === 'POST') {
    headers['content-type'] = 'application/json'
    fetchInit.body = JSON.stringify(init.body ?? {})
  }

  const response = await fetch(path, fetchInit)
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    if (!response.ok) {
      throw new SkyDriveApiError(
        `HTTP ${response.status} ${response.statusText}`,
        `HTTP_${response.status}`,
        response.status,
      )
    }
    throw new SkyDriveApiError('Invalid JSON response from SkyDrive Host', 'INVALID_JSON', response.status)
  }

  if (
    !response.ok ||
    (parsed && typeof parsed === 'object' && (parsed as ApiFailureEnvelope).ok === false)
  ) {
    const errObj = (parsed as ApiFailureEnvelope | null)?.error
    throw new SkyDriveApiError(
      errObj?.message || `HTTP ${response.status} request failed`,
      errObj?.code || `HTTP_${response.status}`,
      response.status,
    )
  }

  return parsed as T
}

export async function loadModels(signal?: AbortSignal) {
  const res = await requestJson<{ models: ModelSettings }>('api/skydrive/models', { signal })
  return res.models
}

export async function saveModels(body: ModelSettings) {
  await requestJson('api/skydrive/models', { method: 'POST', body })
}

export async function transcribeVoice(providerId: string, audio: ArrayBuffer, signal: AbortSignal): Promise<string> {
  const response = await fetch('api/skydrive/voice/transcribe?provider=' + encodeURIComponent(providerId), {
    method: 'POST', headers: { 'content-type': 'audio/wav' }, body: audio, signal,
  })
  if (!response.ok) throw new Error('transcription')
  return (await response.json()).text
}

export async function fetchStatus(signal?: AbortSignal): Promise<PluginStatus> {
  const res = await requestJson<{ ok: true; status: PluginStatus }>('api/skydrive/status', {
    method: 'GET',
    signal,
  })
  return res.status
}

export async function fetchSnapshot(
  sessionId?: string,
  signal?: AbortSignal,
): Promise<SnapshotResponse> {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
  const res = await requestJson<{ ok: true } & SnapshotResponse>(
    `api/skydrive/snapshot${query}`,
    {
      method: 'GET',
      signal,
    },
  )
  return {
    snapshot: res.snapshot,
    uiSnapshot: res.uiSnapshot ?? null,
    pendingApprovals: Array.isArray(res.pendingApprovals) ? res.pendingApprovals : [],
    approvalHistory: Array.isArray(res.approvalHistory) ? res.approvalHistory : [],
  }
}

export async function fetchRuns(signal?: AbortSignal): Promise<RunRecord[]> {
  const res = await requestJson<{ ok: true; runs: RunRecord[] }>('api/skydrive/runs', {
    method: 'GET',
    signal,
  })
  return Array.isArray(res.runs) ? res.runs : []
}

export async function fetchRunById(id: string, signal?: AbortSignal): Promise<RunRecord> {
  const res = await requestJson<{ ok: true; run: RunRecord }>(
    `api/skydrive/runs?id=${encodeURIComponent(id)}`,
    {
      method: 'GET',
      signal,
    },
  )
  return res.run
}

export async function startRun(req: StartRunRequest, signal?: AbortSignal): Promise<RunRecord> {
  const res = await requestJson<{ ok: true; run: RunRecord }>('api/skydrive/run', {
    method: 'POST',
    body: req,
    signal,
  })
  return res.run
}

export async function pauseRun(runId: string, reason: RunPause | 'resume', uiSnapshot?: UiSnapshot | null, signal?: AbortSignal): Promise<RunRecord> {
  const data = await requestJson<{ run: RunRecord }>('api/skydrive/runs/pause', {
    method: 'POST', body: { runId, reason, uiSnapshot }, signal,
  })
  return data.run
}

export async function stopRun(
  runId: string,
  signal?: AbortSignal,
  replacing = false,
): Promise<{ stopped: boolean; run?: RunRecord }> {
  const res = await requestJson<{ ok: true; stopped: boolean; run?: RunRecord }>(
    'api/skydrive/runs/stop',
    {
      method: 'POST',
    body: { runId, ...(replacing ? { replacing: true } : {}) },
      signal,
    },
  )
  return { stopped: Boolean(res.stopped), run: res.run }
}

export async function executeAction(
  req: ExecuteActionRequest,
  signal?: AbortSignal,
): Promise<ExecuteActionResponse> {
  const res = await requestJson<{ ok: true } & ExecuteActionResponse>('api/skydrive/action', {
    method: 'POST',
    body: req,
    signal,
  })
  return {
    verdict: res.verdict,
    result: res.result,
    needsConfirm: res.needsConfirm,
  }
}

export async function decideApproval(
  id: string,
  outcome: 'allowed-once' | 'rejected',
  signal?: AbortSignal,
): Promise<{ decided: boolean; approval?: PendingApproval }> {
  const res = await requestJson<{ ok: true; decided: boolean; approval?: PendingApproval }>(
    'api/skydrive/approvals/decide',
    {
      method: 'POST',
      body: { id, outcome },
      signal,
    },
  )
  return { decided: Boolean(res.decided), approval: res.approval }
}

export async function confirmStep(
  runId: string,
  stepId: string,
  approved: boolean,
  signal?: AbortSignal,
): Promise<{ confirmed: boolean; run?: RunRecord }> {
  const res = await requestJson<{ ok: true; confirmed: boolean; run?: RunRecord }>(
    'api/skydrive/confirm',
    {
      method: 'POST',
      body: { runId, stepId, approved },
      signal,
    },
  )
  return { confirmed: Boolean(res.confirmed), run: res.run }
}

export async function pushUiSnapshot(
  snapshot: UiSnapshot,
  signal?: AbortSignal,
): Promise<{ receivedAt: number; elementCount: number }> {
  const res = await requestJson<{ ok: true; receivedAt: number; elementCount: number }>(
    'api/skydrive/ui-bridge/snapshot',
    {
      method: 'POST',
      body: snapshot,
      signal,
    },
  )
  return { receivedAt: res.receivedAt, elementCount: res.elementCount }
}

export async function pollUiCommands(
  signal?: AbortSignal,
): Promise<{ commands: UiBridgeCommand[]; serverTime: number }> {
  const res = await requestJson<{ ok: true; commands: UiBridgeCommand[]; serverTime: number }>(
    'api/skydrive/ui-bridge/poll?wait=1',
    {
      method: 'GET',
      signal,
    },
  )
  return {
    commands: Array.isArray(res.commands) ? res.commands : [],
    serverTime: res.serverTime ?? Date.now(),
  }
}

export async function postUiResult(
  result: UiBridgeCommandResult,
  signal?: AbortSignal,
): Promise<{ resolved: boolean }> {
  const res = await requestJson<{ ok: true; resolved: boolean }>(
    'api/skydrive/ui-bridge/result',
    {
      method: 'POST',
      body: result,
      signal,
    },
  )
  return { resolved: Boolean(res.resolved) }
}

export async function judgeVoice(
  transcript: string,
  sessionId?: string,
  signal?: AbortSignal,
  utterance?: { utteranceId: string; seq: number; final: boolean },
): Promise<VoiceJudgeResult> {
  const res = await requestJson<{ ok: true; result: VoiceJudgeResult }>(
    'api/skydrive/voice/judge',
    {
      method: 'POST',
      body: {
        transcript,
        ...(sessionId ? { sessionId } : {}),
        ...(utterance ?? {}),
      },
      signal,
    },
  )
  return res.result
}
