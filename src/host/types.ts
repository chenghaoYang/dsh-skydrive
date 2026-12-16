/**
 * Shared Host/Client types for dsh-skydrive.
 * Compatible with DSH 0.2.2-rc.3..5 (Cordis 4.1) and 0.3.0-rc.1+ (Cordis 4.2).
 */

export type SkyDriveMode = 'dry-run' | 'live'
export type RunModeInput = SkyDriveMode | 'background' | 'drive'
export type ActionSpeed = 'fast' | 'balanced' | 'deliberate'
export type RunPause = 'manual' | 'pointer'
export type ApprovalMode = 'manual' | 'decider' | 'passthrough'
export type DeciderBackend = 'systemone' | 'openai' | 'local'
export type PlannerTransportSetting = 'openai' | 'anthropic' | 'dsh'
export type RunStyleSetting = 'background' | 'drive'
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
export type ApprovalPolicy = 'ask' | 'never'
export type BuddyState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'working'
  | 'waiting'
  | 'paused'
  | 'error'
  | 'done'

export interface TargetHint {
  x?: number
  y?: number
  selector?: string
  panel?: string
}

export const DSH_ACTION_KINDS = [
  'list_workspaces',
  'list_sessions',
  'create_session',
  'rename_session',
  'fork_session',
  'list_models',
  'select_model',
  'send_prompt',
  'get_session_state',
  'get_session_events',
  'get_latest_result',
  'wait_session_idle',
  'cancel_session',
  'list_schedules',
  'get_schedule',
  'create_schedule',
  'update_schedule',
  'delete_schedule',
  'list_plugins',
  'install_plugin',
  'set_plugin_enabled',
  'list_skills',
  'get_skill',
  'list_files',
  'read_file',
  'search_files',
  'stat_file',
  'list_terminals',
  'create_terminal',
  'read_terminal',
  'write_terminal',
  'close_terminal',
  'list_pending_approvals',
  'decide_approval',
  'set_approval_policy',
  'ui_click',
  'ui_type',
  'ui_select',
  'ui_focus',
  'ui_open_panel',
  'ui_read',
  'ui_scroll',
  'ui_refresh_dom',
  // Computer use outside DSH (other apps), through DSH's computer-use provider.
  'computer_apps',
  'computer_windows',
  'computer_open_app',
  'computer_look',
  'computer_screenshot',
  'computer_click',
  'computer_hover',
  'computer_select_text',
  'computer_drag',
  'computer_type',
  'computer_key',
  'computer_set_value',
  'computer_scroll',
  'computer_menu',
  'computer_clipboard',
  'say',
  'note',
  'done',
] as const

export type DshActionKind = (typeof DSH_ACTION_KINDS)[number]

export const UI_BRIDGE_ACTION_KINDS = [
  'ui_click',
  'ui_type',
  'ui_select',
  'ui_focus',
  'ui_open_panel',
  'ui_read',
  'ui_scroll',
  'ui_refresh_dom',
] as const

export type UiBridgeCommandKind = (typeof UI_BRIDGE_ACTION_KINDS)[number]

const ACTION_KIND_SET = new Set<string>(DSH_ACTION_KINDS)
const UI_ACTION_KIND_SET = new Set<string>(UI_BRIDGE_ACTION_KINDS)

export function isDshActionKind(value: unknown): value is DshActionKind {
  return typeof value === 'string' && ACTION_KIND_SET.has(value)
}

export function isUiBridgeActionKind(kind: DshActionKind): kind is UiBridgeCommandKind {
  return UI_ACTION_KIND_SET.has(kind)
}

/** Actions on the computer outside DSH (see `computer-bridge.ts`). */
export function isComputerActionKind(kind: DshActionKind): boolean {
  return kind.startsWith('computer_')
}

export interface DshAction {
  kind: DshActionKind
  args?: Record<string, unknown>
  raw?: string
}

export interface ActionExecutionResult {
  ok: boolean
  kind: DshActionKind
  data?: unknown
  summary: string
  error?: string
  simulated?: boolean
  /** The service accepted the write but the resulting state could not be read. */
  readbackError?: string
  /** The current desktop or permission state requires manual intervention. */
  requiresUser?: boolean
  readback?: Readback
  durationMs?: number
}

export type SafetyDecision = 'allow' | 'confirm' | 'deny'

export interface SafetyVerdict {
  decision: SafetyDecision
  consent?: { kind: 'app-access' | 'system-input'; app?: string }
  risk: number
  reason: string
  source: 'readonly' | 'policy' | 'heuristic' | 'decider' | 'dry-run'
  backend?: string
  latencyMs?: number
  simulated?: boolean
  /** Reused from this run's verdict cache (same action signature): no request was sent. */
  cached?: boolean
  /**
   * The explicitly selected decider (`deciderBackend` = `systemone` / `openai`)
   * could not answer, so this mutating action requires confirmation instead of
   * silently using the local heuristic (upstream PR #33, fail-closed).
   */
  failClosed?: boolean
}

/** Decider usage of one run (shown as a quiet "System-1" line in run details). */
export interface DeciderRunStats {
  /** Decider requests actually sent for this run (risk + completion checks). */
  calls: number
  /** Risk verdicts reused from the run's cache instead of a new request. */
  cacheHits: number
  /** Decisions that skipped SystemOne because its circuit breaker was open. */
  breakerSkips: number
  /** Decider requests that failed (timeout, network, bad answer). */
  errors: number
  /** Risk checks started ahead of time while the previous action was still running. */
  prefetched: number
  /** Sum of decider latency over `calls` (ms). */
  totalMs: number
  /** `totalMs / calls`, rounded (0 when no call was made). */
  avgMs: number
}

export interface PendingApproval {
  id: string
  sessionId?: string
  agentId?: string
  toolName: string
  callId?: string
  reason?: string
  createdAt: number
  resolvedAt?: number
  status: 'pending' | 'resolved'
  outcome?: ApprovalOutcome
  decidedBy?:
    | 'manual'
    | 'decider'
    | 'dsh-ui'
    | 'passthrough'
    | 'signal'
    | 'dispose'
  risk?: number
  riskReason?: string
}

export interface UiElementRect {
  x: number
  y: number
  width: number
  height: number
}

export interface UiElement {
  id: string
  tag: string
  role?: string
  panel?: string
  text?: string
  label?: string
  placeholder?: string
  selector: string
  disabled?: boolean
  checked?: boolean
  selected?: boolean
  expanded?: boolean
  /** Current label of a single-choice field. Never a text input's contents. */
  selectedOption?: string
  valuePreview?: string
  rect?: UiElementRect
}

export interface UiSnapshot {
  /** Visible DSH control under the user's actual pointer at capture time. */
  hoveredId?: string
  focusedId?: string
  url?: string
  title?: string
  activePanel?: string
  activeSessionId?: string
  viewport?: {
    width: number
    height: number
  }
  elements: UiElement[]
  capturedAt: number
}

export interface UiBridgeCommand {
  id: string
  kind: UiBridgeCommandKind
  args: Record<string, unknown>
  createdAt: number
}

export interface UiBridgeCommandResult {
  id: string
  ok: boolean
  summary: string
  error?: string
  data?: unknown
  snapshot?: UiSnapshot
  completedAt?: number
}

export type RunStepStatus =
  | 'planned'
  | 'waiting_confirm'
  | 'running'
  | 'executed'
  | 'simulated'
  | 'denied'
  | 'error'

export interface RunStepTiming {
  obsMs: number
  netMs: number
  infMs: number
  execMs: number
  totalMs: number
}

/** Evidence for one dispatched action. Never store a window or field body here. */
export interface Readback {
  state: 'changed' | 'unchanged' | 'missing' | 'mismatch'
  /** Exact field comparison in the host. Never include the field value. */
  valueMatches?: boolean
  panel?: string
  checked?: boolean
  selected?: boolean
  expanded?: boolean
  selectedOption?: string
  appeared?: string[]
}

export interface RunStep {
  stepId: string
  turn: number
  action: DshAction
  status: RunStepStatus
  verdict?: SafetyVerdict
  /** The actual answer, separate from a policy verdict that merely requested one. */
  confirmation?: 'approved' | 'declined' | 'expired' | 'automatic'
  result?: ActionExecutionResult
  verifiedP?: number
  deciderBackend?: string
  deciderMs?: number
  timing: RunStepTiming
  startedAt: number
  finishedAt?: number
}

export type RunStatus = 'running' | 'waiting_confirm' | 'done' | 'stopped' | 'error'

/**
 * How a finished run's completion was checked (ported from upstream PR #16).
 * - `verified`: a direct readback, or SystemOne above the threshold.
 * - `unverified`: the planner said done but SystemOne gave no verdict (timeout,
 *   error) or a low one; the run is not repeated, only flagged.
 * - `skipped`: no completion check applies (dry-run or SystemOne disabled).
 */
export type CompletionVerification = 'verified' | 'unverified' | 'skipped'

/**
 * Who started a run: the user (panel / slash command), the user's voice, or a
 * DSH agent through the `skydrive_dsh_run` tool. Only user and voice runs are
 * replayed to the planner as earlier tasks, and tool runs never auto-confirm.
 */
export type RunOrigin = 'user' | 'voice' | 'tool'

export interface UiMark {
  id: string
  note: string
}

export interface RunRecord {
  id: string
  text: string
  /** Model selected for the latest planning turn. */
  plannerModel?: string
  /** Read-only guidance attached to a final answer in the DSH window. */
  pointElementId?: string
  marks?: UiMark[]
  origin?: RunOrigin
  sessionId?: string
  mode: SkyDriveMode
  requestedMode?: RunModeInput
  actionSpeed?: ActionSpeed
  paused?: RunPause
  autoConfirm: boolean
  maxTurns: number
  status: RunStatus
  buddyState?: BuddyState
  sayText?: string
  activeStepSummary?: string
  confirmRemainingMs?: number
  confirmExpiresAt?: number
  targetHint?: TargetHint
  verifiedP?: number
  verification?: CompletionVerification
  verificationNote?: string
  deciderBackend?: string
  deciderMs?: number
  /** Aggregate decider usage for this run (calls, cache hits, breaker skips, avg ms). */
  deciderStats?: DeciderRunStats
  /**
   * The planner's closing words, a spoken answer, a local guidance result,
   * or the host step log. Only the step log is hidden from the answer bubble.
   */
  summarySource?: 'planner' | 'spoken' | 'local' | 'systemone' | 'steps'
  /** A question that needs the user's next instruction, not a completed task. */
  needsReply?: boolean
  /** The run used up its turns before the planner finished: the task is not complete. */
  incomplete?: boolean
  /** Why an incomplete run stopped: the step budget ran out, or it kept failing without progress. */
  incompleteReason?: 'budget' | 'stuck'
  turn: number
  startedAt: number
  finishedAt?: number
  summary?: string
  error?: string
  pendingConfirmStepId?: string
  steps: RunStep[]
}

export interface WorkspaceSummary {
  id: string
  name: string
  title: string
  path: string
  sessionIds: string[]
  createdAt?: number
  updatedAt?: number
}

export interface SessionSummaryItem {
  sessionId: string
  title?: string
  cwd?: string
  running: boolean
  blank?: boolean
  agentAvailable?: boolean
  updatedAt?: number
  parentSessionId?: string
}

export interface ModelCatalogEntry {
  id: string
  name: string
  description?: string
  reasoningEfforts?: string[]
}

export interface ModelProviderSummary {
  id: string
  name: string
  models: ModelCatalogEntry[]
}

export interface ModelCatalogSummary {
  default?: {
    provider: string
    model: string
    reasoningEffort?: string
  }
  routableProviders: string[]
  groups: ModelProviderSummary[]
  failures: Array<{
    id: string
    name: string
    message: string
  }>
}

export interface TerminalSummary {
  id: string
  sessionId: string
  title?: string
  cwd?: string
  state?: string
  origin?: string
  control?: string
  cols?: number
  rows?: number
  exitCode?: number | null
}

export interface ActiveSessionSnapshot {
  sessionId: string
  title?: string
  cwd?: string
  state?: {
    cursor: number
    active: boolean
    running: boolean
    queueCount: number
    pendingInput: string[]
  }
  latestAssistantText?: string
  latestAssistantSeq?: number
  latestUserText?: string
}

export type DshCapabilities = Record<string, boolean>

export interface DshSnapshot {
  capturedAt: number
  activeSessionId?: string
  workspaces: WorkspaceSummary[]
  sessions: SessionSummaryItem[]
  models: ModelCatalogSummary
  activeSession?: ActiveSessionSnapshot
  terminals: TerminalSummary[]
  pendingApprovals: PendingApproval[]
  capabilities: DshCapabilities
}

export interface SkyDriveSettingsSnapshot {
  plannerTransport: PlannerTransportSetting
  /** How the bubble runs tasks by default: background (DSH APIs) or drive (visible agent pointer). */
  runStyle: RunStyleSetting
  /** Offer voice input in the pill. Off by default: the mic stays hidden until it is turned on. */
  voiceInput: boolean
  /** Let SkyDrive operate other apps on this computer through DSH's computer-use provider. */
  computerUse: boolean
  /** How hard the planner thinks per step: adaptive, the DSH selection, always low, or always high. */
  plannerThinking: 'auto' | 'model' | 'fast' | 'deep'
  plannerUrl: string
  plannerModel: string
  plannerApiKeyEnv: string
  dshProvider: string
  dshModel: string
  audioTransport: 'dsh' | 'openai' | 'browser'
  audioUrl: string
  audioModel: string
  audioApiKeyEnv: string
  deciderUrl: string
  deciderModel: string
  deciderApiKeyEnv: string
  deciderBackend: DeciderBackend
  defaultMode: SkyDriveMode
  approvalMode: ApprovalMode
  maxTurns: number
  maxTokens: number
  riskThreshold: number
  autoApproveSafe: boolean
}

export const MODEL_FIELDS = [
  'plannerTransport', 'dshProvider', 'dshModel', 'plannerUrl', 'plannerModel', 'plannerApiKeyEnv',
  'deciderBackend', 'deciderUrl', 'deciderModel', 'deciderApiKeyEnv',
  'voiceInput', 'audioTransport', 'audioUrl', 'audioModel', 'audioApiKeyEnv',
  'computerUse',
] as const
export type ModelSettings = Pick<SkyDriveSettingsSnapshot, (typeof MODEL_FIELDS)[number]>

export interface PlannerHealthStatus {
  missingKey?: boolean
  reachable: boolean
  status?: number
  detail: string
}

/** Circuit-breaker + adaptive-deadline state of the SystemOne decider. */
export interface SystemOneCircuitStatus {
  /** `closed`: in use. `open`: skipped until `retryAt`. `half-open`: the next decision probes it. */
  state: 'closed' | 'open' | 'half-open'
  consecutiveFailures: number
  /** Length of the current cooldown (0 when closed). */
  cooldownMs: number
  /** Epoch ms when the decider is tried again (only while `open`). */
  retryAt?: number
  retryInMs?: number
  /** Smoothed request latency (ms); absent before the first successful decision. */
  ewmaMs?: number
  /** Deadline the next single-question decision would get (ms). */
  timeoutMs: number
  /** The keep-alive connection was used recently (handshake already paid). */
  warm: boolean
  /** Lifetime counters for this plugin instance. */
  calls: number
  failures: number
  skipped: number
  lastError?: string
  lastSuccessAt?: number
  lastFailureAt?: number
}

export interface VoiceJudgeResult {
  addressed: number
  intentReady: number
  shouldStart: boolean
  backend: string
  latencyMs: number
  /** A newer partial or the final transcript of the same utterance superseded this one. */
  stale?: boolean
}

export interface PluginStatus {
  /** The recognizer chosen by DSH. Absent when speech input is not mounted. */
  speech?: { id: string; name: string; cloud: boolean; ready: boolean }
  pluginName: string
  pluginVersion: string
  buddyState?: BuddyState
  activeRunId?: string
  sayText?: string
  activeStepSummary?: string
  confirmRemainingMs?: number
  targetHint?: TargetHint
  planner: PlannerHealthStatus & {
    /** Effective planner transport for the next call. */
    transport?: PlannerTransportSetting | 'none'
    model: string
  }
  decision: { backend: DeciderBackend; model?: string; circuit?: SystemOneCircuitStatus }
  /** Computer use outside DSH: whether a provider is mounted and what macOS has granted DSH. */
  computer?: {
    available: boolean
    provider?: string
    reason?: string
    /** Last known grants; null until a computer action has checked them. */
    accessibility?: boolean | null
    screenRecording?: boolean | null
  }
  settings: SkyDriveSettingsSnapshot
  capabilities: DshCapabilities
  counts: {
    activeRuns: number
    totalRuns: number
    pendingApprovals: number
    uiBridgeConnected: boolean
    uiBridgeElements: number
  }
  uiBridge: {
    connected: boolean
    lastSnapshotAt: number | null
    elementCount: number
    pendingCommands: number
    recentCommands: UiBridgeCommandResult[]
  }
}

export interface ApprovalHubLike {
  listPending(): PendingApproval[]
  history?(): PendingApproval[]
  decide(id: string, outcome: 'allowed-once' | 'rejected'): boolean
}

export interface DshContextLike {
  get?: (name: string) => unknown
  logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
    debug?: (...args: unknown[]) => void
  }
  [key: string]: unknown
}
