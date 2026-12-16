/**
 * Shared client state contract for dsh-skydrive.
 * Single source of truth for the observable store shape, the action surface
 * injected into every slot, translation helper, and run-state derivation.
 */

import type {
  ActionExecutionResult,
  ActionSpeed,
  RunPause,
  BuddyState,
  DshActionKind,
  DshSnapshot,
  PendingApproval,
  PluginStatus,
  RunModeInput,
  RunRecord,
  TargetHint,
  UiBridgeCommandResult,
  UiElementRect,
  UiSnapshot,
  VoiceJudgeResult,
} from '../../host/types'

export type TranslateFn = (key: string, params?: Record<string, unknown>) => string

export interface SkyDriveClientState {
  status: PluginStatus | null
  snapshot: DshSnapshot | null
  uiSnapshot: UiSnapshot | null
  pendingApprovals: PendingApproval[]
  approvalHistory: PendingApproval[]
  runs: RunRecord[]
  /** Runs this page saw while they were live; only those get an answer bubble. */
  watchedRunIds: string[]
  selectedSessionId: string
  mode: RunModeInput
  actionSpeed: ActionSpeed
  autoConfirm: boolean
  domBridgeEnabled: boolean
  recentBridgeCommands: UiBridgeCommandResult[]
  popoverOpen: boolean
  /** True while the sidebar-footer launcher is mounted (else the overlay shows a fallback entry). */
  launcherMounted: boolean
  voiceListening: boolean
  voiceTranscript: string
  voiceNotice: string | null
  targetRect: UiElementRect | null
  targetPulseAt: number
  loading: boolean
  busyAction: string | null
  error: string | null
}

export const INITIAL_CLIENT_STATE: SkyDriveClientState = {
  status: null,
  snapshot: null,
  uiSnapshot: null,
  pendingApprovals: [],
  approvalHistory: [],
  runs: [],
  watchedRunIds: [],
  selectedSessionId: '',
  mode: 'drive',
  actionSpeed: 'fast',
  autoConfirm: false,
  domBridgeEnabled: true,
  recentBridgeCommands: [],
  popoverOpen: false,
  launcherMounted: false,
  voiceListening: false,
  voiceTranscript: '',
  voiceNotice: null,
  targetRect: null,
  targetPulseAt: 0,
  loading: false,
  busyAction: null,
  error: null,
}

/** Per-utterance ordering so the host can drop stale partial transcripts. */
export interface VoiceUtteranceRef {
  utteranceId: string
  seq: number
  final: boolean
}

/** Add any live runs to the watched list (newest last, bounded). */
export function watchLiveRuns(watched: string[], runs: RunRecord[]): string[] {
  let next = watched
  for (const r of runs) {
    if ((r.status === 'running' || r.status === 'waiting_confirm') && !next.includes(r.id)) {
      next = next === watched ? [...watched, r.id] : [...next, r.id]
    }
  }
  return next.length > 24 ? next.slice(-24) : next
}

export type StateSelectorHook = <T>(selector: (state: SkyDriveClientState) => T) => T

export const fallbackStateHook: StateSelectorHook = (selector) => selector(INITIAL_CLIENT_STATE)

export interface SkyDriveClientActions {
  refreshAll: () => Promise<void>
  startTask: (text: string, opts?: { sessionId?: string; mode?: RunModeInput; voice?: 'single' | 'continuous'; uiSnapshot?: UiSnapshot; pointedId?: string }) => Promise<void>
  captureDrivePage: () => UiSnapshot | null
  stopActiveRun: (runId?: string) => Promise<void>
  pauseActiveRun: (runId: string, reason: RunPause | 'resume') => Promise<void>
  confirmRunStep: (runId: string, stepId: string, approved: boolean) => Promise<void>
  decideApproval: (id: string, outcome: 'allowed-once' | 'rejected') => Promise<void>
  runDirectAction: (
    kind: DshActionKind,
    args?: Record<string, unknown>,
    opts?: { autoConfirm?: boolean },
  ) => Promise<ActionExecutionResult | null>
  setMode: (mode: RunModeInput) => void
  setActionSpeed: (speed: ActionSpeed) => void
  setAutoConfirm: (value: boolean) => void
  selectSession: (sessionId: string) => void
  setDomBridgeEnabled: (enabled: boolean) => void
  syncDomNow: () => Promise<void>
  setPopoverOpen: (open: boolean) => void
  togglePopover: (sessionId?: string) => void
  setLauncherMounted: (mounted: boolean) => void
  setVoiceState: (patch: {
    voiceListening?: boolean
    voiceTranscript?: string
    voiceNotice?: string | null
  }) => void
  judgeVoice: (
    transcript: string,
    sessionId?: string,
    utterance?: VoiceUtteranceRef,
  ) => Promise<VoiceJudgeResult | null>
  clearError: () => void
}

export const NOOP_ACTIONS: SkyDriveClientActions = {
  refreshAll: async () => {},
  startTask: async () => {},
  captureDrivePage: () => null,
  stopActiveRun: async () => {},
  pauseActiveRun: async () => {},
  confirmRunStep: async () => {},
  decideApproval: async () => {},
  runDirectAction: async () => null,
  setMode: () => {},
  setActionSpeed: () => {},
  setAutoConfirm: () => {},
  selectSession: () => {},
  setDomBridgeEnabled: () => {},
  syncDomNow: async () => {},
  setPopoverOpen: () => {},
  togglePopover: () => {},
  setLauncherMounted: () => {},
  setVoiceState: () => {},
  judgeVoice: async () => null,
  clearError: () => {},
}

/**
 * Build a translate function: plugin locale first, then the caller's fallback
 * copy, then the raw key. `{name}` placeholders are interpolated.
 */
export function makeTranslate(
  propT: TranslateFn | undefined,
  fallback: Record<string, string> = {},
): TranslateFn {
  return (key: string, params?: Record<string, unknown>) => {
    let raw: string | undefined
    if (propT) {
      try {
        const res = propT(key, params)
        if (res && res !== key) raw = res
      } catch {
        // Fall through to fallback copy.
      }
    }
    let text = raw ?? fallback[key] ?? key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        // A function replacer: `$&`, `$1`… in a value (an app or control name) stay literal.
        text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), () => String(v))
      }
    }
    return text
  }
}

export function deriveBuddyState(state: SkyDriveClientState): {
  buddyState: BuddyState
  activeRun: RunRecord | null
  sayText: string | null
  labelText: string
  targetHint: TargetHint | null
} {
  const activeRun =
    state.runs.find((r) => r.status === 'waiting_confirm' || r.status === 'running') ??
    state.runs[0] ??
    null

  if (state.voiceListening) {
    return {
      buddyState: 'listening',
      activeRun,
      sayText: state.voiceTranscript || null,
      labelText: 'Listening',
      targetHint: null,
    }
  }

  const pendingApproval = state.pendingApprovals[0]
  if (pendingApproval) {
    return {
      buddyState: 'waiting',
      activeRun,
      sayText: activeRun?.sayText ?? state.status?.sayText ?? null,
      labelText: 'Waiting for you',
      targetHint: activeRun?.targetHint ?? state.status?.targetHint ?? null,
    }
  }

  let buddyState: BuddyState = state.status?.buddyState ?? 'idle'
  if (activeRun) {
    if (activeRun.buddyState) {
      buddyState = activeRun.buddyState
    } else if (activeRun.status === 'waiting_confirm') {
      buddyState = 'waiting'
    } else if (activeRun.status === 'running') {
      buddyState = activeRun.steps.length > 0 ? 'working' : 'thinking'
    } else if (activeRun.status === 'error') {
      buddyState = 'error'
    } else if (activeRun.status === 'done') {
      const recentlyDone = activeRun.finishedAt && Date.now() - activeRun.finishedAt < 8000
      buddyState = recentlyDone ? 'done' : 'idle'
    } else if (activeRun.status === 'stopped') {
      buddyState = 'idle'
    }
  }

  const sayText = activeRun?.sayText ?? state.status?.sayText ?? null
  const labelText =
    buddyState === 'error'
      ? activeRun?.error || state.error || 'Error'
      : activeRun?.activeStepSummary || state.status?.activeStepSummary || ''

  return {
    buddyState,
    activeRun,
    sayText,
    labelText,
    targetHint: activeRun?.targetHint ?? state.status?.targetHint ?? null,
  }
}

export function formatElapsed(startedAt: number, finishedAt?: number): string {
  const sec = Math.max(0, Math.floor(((finishedAt ?? Date.now()) - startedAt) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function formatDurationSeconds(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  if (ms < 1000) return `${(ms / 1000).toFixed(1)} s`
  return `${(ms / 1000).toFixed(1)} s`
}

export function formatAgeSeconds(createdAt: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - createdAt) / 1000))
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)}m ${sec % 60}s`
}
