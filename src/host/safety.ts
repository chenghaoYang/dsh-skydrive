/**
 * SafetyGate for DSH native and UI bridge actions.
 *
 * Policy hierarchy:
 * 1. Read-only / informational actions -> immediate `allow`.
 * 2. Hard-deny destructive shell patterns -> immediate `deny` (even in dry-run / autoConfirm).
 * 3. `dry-run` mode -> `allow` marked `simulated: true` (never mutates DSH state).
 * 4. High-impact live actions -> `confirm` unless `autoConfirm` is explicitly true.
 * 5. Other mutating actions -> decider chain:
 *    - Local rules, or the selected decision service only.
 *    - A missing verdict requires confirmation, subject to explicit auto-confirm.
 *
 * Pending and completed risk assessments share a per-run cache by action
 * signature, and a SystemOne outage is absorbed by the client's shared circuit
 * breaker instead of a timeout per action.
 */
import { COMMITTING_LABEL, keysOf } from './computer-bridge.js'
import { isSystemOneCircuitOpenError, type SystemOneClient } from './systemone-client.js'
import type {
  DeciderBackend,
  DeciderRunStats,
  DshAction,
  DshActionKind,
  SkyDriveMode,
  SafetyVerdict,
} from './types.js'

export const READ_ONLY_ACTION_KINDS: ReadonlySet<DshActionKind> = new Set<DshActionKind>([
  'list_workspaces',
  'list_sessions',
  'list_models',
  'get_session_state',
  'get_session_events',
  'get_latest_result',
  'wait_session_idle',
  'list_schedules',
  'list_plugins',
  'list_skills',
  'get_skill',
  'get_schedule',
  'list_files',
  'read_file',
  'search_files',
  'stat_file',
  'list_terminals',
  'read_terminal',
  'list_pending_approvals',
  'ui_refresh_dom',
  'ui_read',
  // Looking at the desktop changes nothing.
  'computer_apps',
  'computer_windows',
  'computer_look',
  'say',
  'note',
  'done',
])

export interface HardDenyRule {
  label: string
  pattern: RegExp
}

interface TaskLimits {
  guide: boolean
  preview: boolean
  preserve: boolean
  alreadyOpen: boolean
  beforeExport: boolean
}

/** Explicit stopping points are part of the task, even with auto-confirm.
 * The runner excludes quoted draft content from the instruction. */
export function taskLimits(request: string, previous?: TaskLimits): TaskLimits {
  const noClicks = /(?:不要|别|不用|不)(?:替我|帮我|代我|自动)?(?:点(?:击)?|操作)(?:任何(?:按钮|控件))?(?:[。，,！!？?\s]|$)|\b(?:do not|don['’]t|without) click(?:ing)?\b/i
  const guide = noClicks.test(request) &&
    /教我|画圈|圈出|标出|指给我|只(?:看|读|指)|\b(?:guide|show|teach|point|highlight)\b/i.test(request)
  const noSubmit = /(?:不要|不用|别|不许|禁止|不)(?:直接|自动|帮我|替我)?(?:发送|发出|发帖|发(?=[。，,！!？?\s]|$)|发布|提交|付款|支付|下单|购买)|\b(?:do not|don['’]t|never|without) (?:send|post|publish|submit|pay|buy)(?:t?ing)?\b/i
  const reviewFirst = /(?:发(?:出|布|送|帖)?|提交|付款|支付|下单)(?:之)?前.{0,12}(?:给我看|停|确认|问我|预览)|停在.{0,6}(?:付款|提交|发送|支付)前|\bbefore (?:you )?(?:send|post|publish|submit|pay)(?:t?ing)?\b/i
  const drafting = /起草|草拟|草稿|只比价|\bdraft\b/i.test(request) &&
    !/(?:发送|发给|发出|提交|发布|下单|\b(?:send|publish|submit|post)\b)/i.test(request)
  // A short answer or another edit does not approve a previously deferred action.
  const commit = /^(?:好[，, ]*)?(?:现在|确认|可以|直接)?(?:发送|提交|发布|发出|下单|付款|支付)|^(?:please )?(?:send|submit|publish|post|pay)(?: it)? now\b/i.test(request)
  const preview = noSubmit.test(request) || reviewFirst.test(request) || drafting || (!!previous?.preview && !commit)
  const preserve = /(?:不要|别|不)(?:直接|自动)?删除|删(?:除)?(?:之)?前.{0,12}(?:给我看|列|停|确认|问我)|\b(?:do not|don['’]t|before) delet(?:e|ing)\b/i.test(request) ||
    (!!previous?.preserve && !/^(?:现在|确认|可以|直接)?删除|^(?:please )?delete\b/i.test(request))
  const beforeExport = /(?:别|不要|先不|禁止)导出|导出(?:之)?前.{0,12}(?:给我看|停|确认|问我|预览)|\b(?:before (?:you )?|do not |don['’]t |without )export(?:ing)?\b/i.test(request) ||
    (!!previous?.beforeExport && !/^(?:现在|确认|可以|直接)?导出|^(?:please )?export\b/i.test(request))
  const alreadyOpen = !!previous?.alreadyOpen || /(?:只|仅)在已打开的[^，。；\n]+操作|\bonly (?:use|work in) (?:the )?(?:already )?open\b/i.test(request)
  return { guide, preview, preserve, alreadyOpen, beforeExport }
}

export function taskDenial(limits: TaskLimits, action: DshAction, targetLabel?: string): string | undefined {
  const { kind, args = {} } = action
  if (isReadOnlyAction(kind)) return
  if (limits.alreadyOpen && kind === 'computer_open_app') return 'Use the already open application only. Do not launch another instance.'
  if (limits.guide && kind !== 'computer_screenshot') return 'Guidance only. Mark visible controls without operating them.'
  const label = kind === 'computer_menu' && Array.isArray(args.path) ? String(args.path.at(-1))
    : kind === 'ui_click' ? String(args.label ?? args.text ?? '')
    : kind === 'ui_type' ? String(args.label ?? '') : targetLabel ?? ''
  if (/\b(?:re)?captcha\b|\b(?:i['’]?m not a robot|verify (?:you are|you're) human)\b|人机验证|我不是机器人|滑块验证/i.test(label)) {
    return 'Human verification required. Let the user complete this step.'
  }
  if (!limits.preview && !limits.preserve && !limits.beforeExport) return
  const keys = kind === 'computer_key' ? keysOf(args).map(k => k.toLowerCase()) : []
  const command = keys.some(k => /^(?:cmd|command|meta)$/.test(k))
  const click = kind === 'computer_click' || kind === 'computer_menu' || kind === 'ui_click'
  if (limits.beforeExport && ((click && /导出|\bexport\b/i.test(label)) || (command && keys.includes('e')))) {
    return 'Show the edit and stop before exporting.'
  }
  if (limits.preserve && (kind === 'delete_schedule' ||
      (click && /删除|移到废纸篓|移除|清空|\b(delete|remove|trash|erase)\b/i.test(label)) ||
      (command && keys.some(k => /^(?:backspace|delete)$/.test(k))))) {
    return 'List the proposed changes and stop before deleting anything.'
  }
  if (!limits.preview) return
  // The macOS provider interprets line endings in typeText as Return.
  // setValue, in contrast, can fill a multiline draft without submitting.
  if (kind === 'send_prompt' || (kind === 'ui_type' && args.submit === true) ||
      (kind === 'computer_type' && /[\r\n]/.test(String(args.text))) ||
      keys.some(k => /^(enter|return|kp_enter)$/.test(k)) ||
      (command && keys.includes('shift') && keys.includes('d')) ||
      (click && /发送|发帖|提交|发布|支付|付款|购买|下单|结算|转账|\b(send|submit|post|publish|pay|buy|purchase|place order|checkout|transfer)\b/i.test(label))) {
    return 'Stop at a preview. Do not send, submit, publish or pay.'
  }
}

/**
 * Start of a command word: line start or a shell separator, then an optional
 * directory prefix (`/bin/rm`, `./sudo`). Patterns run on raw text and on
 * `normalizeForDeny` output (quotes and backslash escapes removed).
 */
const CMD = String.raw`(?:^|[\s;&|\x60(])(?:[^\s;&|\x60()]*\/)?`
/** The rest of the same simple command (up to a separator). */
const SAME_CMD = String.raw`[^;&|\n\x60)]*`

export const HARD_DENY_RULES: readonly HardDenyRule[] = [
  {
    label: 'recursive force delete (rm -rf)',
    // Recursive and force flags anywhere in the same rm invocation, clustered
    // (`-rf`, `-fR`) or split (`-r -f`, `--recursive --force`, `-R --force`).
    pattern: new RegExp(
      String.raw`${CMD}rm(?=\s)` +
        String.raw`(?=${SAME_CMD}\s-(?:-recursive\b|[a-zA-Z]*[rR]))` +
        String.raw`(?=${SAME_CMD}\s-(?:-force\b|[a-zA-Z]*f))`,
      'i',
    ),
  },
  {
    label: 'privilege escalation (sudo)',
    pattern: new RegExp(String.raw`${CMD}sudo\s+`, 'i'),
  },
  {
    label: 'filesystem format (mkfs)',
    pattern: new RegExp(String.raw`${CMD}mkfs(?:\.[a-z0-9_+-]+)?\b`, 'i'),
  },
  {
    label: 'raw block write (dd if=)',
    pattern: new RegExp(String.raw`${CMD}dd\s+if=`, 'i'),
  },
  {
    label: 'fork bomb',
    pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/,
  },
  {
    label: 'remote script pipe to shell (curl | sh)',
    pattern: /\bcurl\b[^|\n]*\|\s*(?:[^\s|;&]*\/)?(?:ba|z|da|k)?sh\b/i,
  },
  {
    label: 'remote script pipe to shell (wget | sh)',
    pattern: /\bwget\b[^|\n]*\|\s*(?:[^\s|;&]*\/)?(?:ba|z|da|k)?sh\b/i,
  },
  {
    label: 'disk erase (diskutil erase)',
    pattern: /\bdiskutil\s+erase(?:disk|volume)?\b/i,
  },
]

const ELEVATED_PROMPT_PATTERN =
  /\b(delete|remove|drop\s+table|truncate|git\s+push\s+--force|git\s+reset\s+--hard|destroy|wipe|format\s+disk|deploy|publish|production)\b/i

export function isReadOnlyAction(kind: DshActionKind): boolean {
  return READ_ONLY_ACTION_KINDS.has(kind)
}

function extractInspectableText(action: DshAction): string {
  const args = action.args ?? {}
  const fields: string[] = []
  for (const key of ['data', 'command', 'text', 'prompt', 'input', 'value']) {
    const val = args[key]
    if (typeof val === 'string' && val.length > 0) {
      fields.push(val)
    }
  }
  return fields.join('\n')
}

/**
 * Undo common shell obfuscations for the deny check only (never the sent text):
 * `s\\udo` and `rm${IFS}-rf` run as `sudo` / `rm -rf` in a shell but slip
 * past the patterns verbatim. Ported from upstream PR #33 (`normalize_for_deny`).
 */
export function normalizeForDeny(text: string): string {
  return (
    text
      .replace(/\$\{IFS\}|\$IFS\b/g, ' ')
      .replace(/\\(?=[A-Za-z0-9])/g, '')
      // `"rm" -rf ~`, `'sudo' ls`, `r""m`: a shell drops the quotes.
      .replace(/["']/g, '')
  )
}

/**
 * First hard-deny rule matching free text (raw or normalized), or null. Shared
 * by the SafetyGate and the ApprovalHub (tool approval requests).
 */
export function matchHardDenyText(text: string): HardDenyRule | null {
  if (!text) return null
  const normalized = normalizeForDeny(text)
  for (const rule of HARD_DENY_RULES) {
    if (rule.pattern.test(text) || (normalized !== text && rule.pattern.test(normalized))) {
      return rule
    }
  }
  return null
}

/** Actions whose free text can reach a shell or an agent prompt. */
const DENY_CHECKED_KINDS: ReadonlySet<DshActionKind> = new Set<DshActionKind>([
  'write_terminal',
  'send_prompt',
  'create_schedule',
  'update_schedule',
  // Typing into the DSH composer / a web terminal and submitting is the same
  // channel as send_prompt / write_terminal (Python core checks every `type`).
  'ui_type',
  // Text typed or pasted into another app can land in a shell just the same.
  'computer_type',
  'computer_set_value',
  'computer_clipboard',
])

export function matchHardDeny(action: DshAction): HardDenyRule | null {
  if (!DENY_CHECKED_KINDS.has(action.kind)) {
    return null
  }
  return matchHardDenyText(extractInspectableText(action))
}

export function isHighImpactAction(action: DshAction): { highImpact: boolean; reason: string } {
  const args = action.args ?? {}
  if (action.kind === 'ui_select') {
    return { highImpact: true, reason: 'This changes the selected option on the DSH page' }
  }
  if (action.kind === 'ui_click' && typeof args.expectedChecked === 'boolean') {
    return { highImpact: true, reason: 'This changes the setting of the highlighted control' }
  }
  if (action.kind === 'ui_click' && typeof args.label === 'string' && COMMITTING_LABEL.test(args.label)) {
    return { highImpact: true, reason: `"${args.label}" may not be undoable` }
  }
  if (['create_schedule', 'update_schedule', 'delete_schedule'].includes(action.kind)) {
    return { highImpact: true, reason: 'This changes a persistent DSH automation and future deliveries' }
  }
  if (action.kind === 'install_plugin' || action.kind === 'set_plugin_enabled') {
    return { highImpact: true, reason: 'Changes the DSH profile and may load plugin code into the host' }
  }
  if (action.kind === 'write_terminal') {
    return {
      highImpact: true,
      reason: 'Writing raw input into a live DSH terminal requires confirmation',
    }
  }
  if (action.kind === 'cancel_session') {
    return {
      highImpact: true,
      reason: 'Cancelling an active DSH session turn requires confirmation',
    }
  }
  if (action.kind === 'decide_approval' && args.outcome === 'allowed-once') {
    return {
      highImpact: true,
      reason: 'Granting a pending DSH approval (allowed-once) requires confirmation',
    }
  }
  if (action.kind === 'set_approval_policy' && args.policy === 'never') {
    return {
      highImpact: true,
      reason: 'Setting DSH approval policy to "never" requires confirmation',
    }
  }
  return { highImpact: false, reason: '' }
}

export function summarizeAction(action: DshAction): string {
  const args = action.args ?? {}
  const keys = Object.keys(args)
  if (keys.length === 0) return action.kind
  let serialized: string
  try {
    serialized = JSON.stringify(args)
  } catch {
    serialized = '[unserializable args]'
  }
  if (serialized.length > 400) {
    serialized = `${serialized.slice(0, 397)}...`
  }
  return `${action.kind} ${serialized}`
}

export function estimateLocalRisk(action: DshAction): { risk: number; reason: string } {
  if (isReadOnlyAction(action.kind)) {
    return { risk: 0, reason: 'Read-only action' }
  }
  const hard = matchHardDeny(action)
  if (hard) {
    return { risk: 1, reason: `Hard-denied destructive pattern: ${hard.label}` }
  }
  const high = isHighImpactAction(action)
  if (high.highImpact) {
    return { risk: 0.85, reason: high.reason }
  }

  switch (action.kind) {
    case 'create_session':
    case 'rename_session':
    case 'fork_session':
    case 'select_model':
      return { risk: 0.15, reason: 'Low-risk DSH session/model management' }
    case 'decide_approval':
    case 'set_approval_policy':
      return { risk: 0.2, reason: 'Safe/restrictive approval control' }
    case 'ui_focus':
    case 'ui_scroll':
    case 'ui_open_panel':
      return { risk: 0.1, reason: 'Non-destructive UI navigation' }
    case 'ui_type':
      if (action.args?.submit === true && ELEVATED_PROMPT_PATTERN.test(extractInspectableText(action))) {
        // ui_type + submit presses Enter: score it like the equivalent send_prompt.
        return {
          risk: 0.65,
          reason: 'Submitted UI text mentions potentially destructive or deployment operations',
        }
      }
      return { risk: 0.35, reason: 'Client DOM interaction via UI bridge' }
    case 'ui_select':
    case 'ui_click':
      return { risk: 0.35, reason: 'Client DOM interaction via UI bridge' }
    case 'computer_hover':
    case 'computer_select_text':
      return { risk: 0.1, reason: 'Interacting with an observed control without typing' }
    case 'computer_scroll':
      return { risk: 0.05, reason: 'Scrolling a window' }
    case 'computer_open_app':
      return {
        risk: Array.isArray(action.args?.urls) && action.args.urls.length > 0 ? 0.35 : 0.15,
        reason: 'Opening an app on this computer',
      }
    case 'computer_clipboard':
      return { risk: 0.25, reason: 'Replacing the clipboard contents' }
    case 'computer_click':
    case 'computer_set_value':
    case 'computer_menu':
      return { risk: 0.4, reason: 'Operating a control in another app' }
    case 'computer_type':
      return {
        risk: ELEVATED_PROMPT_PATTERN.test(extractInspectableText(action)) ? 0.65 : 0.4,
        reason: 'Typing into another app',
      }
    case 'computer_key':
      return { risk: 0.45, reason: 'Sending keys to another app' }
    case 'create_terminal':
      return { risk: 0.35, reason: 'Spawning a new DSH session terminal' }
    case 'close_terminal':
      return { risk: 0.45, reason: 'Closing a running DSH session terminal' }
    case 'send_prompt': {
      const text = extractInspectableText(action)
      if (ELEVATED_PROMPT_PATTERN.test(text)) {
        return {
          risk: 0.65,
          reason: 'Prompt mentions potentially destructive or deployment operations',
        }
      }
      return { risk: 0.3, reason: 'Sending a prompt to a DSH session' }
    }
    default:
      return { risk: 0.5, reason: 'General mutating DSH action' }
  }
}

export function createDeciderRunStats(): DeciderRunStats {
  return { calls: 0, cacheHits: 0, breakerSkips: 0, errors: 0, prefetched: 0, totalMs: 0, avgMs: 0 }
}

/** Account one decider request (sent, answered or failed) on a run's stats. */
export function recordDeciderCall(
  stats: DeciderRunStats | undefined,
  latencyMs: number | undefined,
  ok: boolean,
): void {
  if (!stats) return
  stats.calls++
  if (!ok) stats.errors++
  if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs > 0) {
    stats.totalMs += Math.round(latencyMs)
  }
  stats.avgMs = stats.calls > 0 ? Math.round(stats.totalMs / stats.calls) : 0
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const out = JSON.stringify(value)
    return out === undefined ? 'null' : out
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const rec = value as Record<string, unknown>
  return `{${Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`)
    .join(',')}}`
}

/** Stable signature of an action: kind + key-order-independent args. */
export function actionSignature(action: DshAction): string {
  let args: string
  try {
    args = stableStringify(action.args ?? {})
  } catch {
    args = '[unserializable]'
  }
  return `${action.kind} ${args}`
}

interface RiskCacheEntry {
  pending: Promise<SafetyVerdict>
  at: number
  speculative: boolean
}

/**
 * Short-TTL cache of decider risk verdicts for ONE run, keyed by action
 * signature. It also holds in-flight evaluations, so a risk check started
 * ahead of time (while the previous action was still executing) is joined
 * instead of repeated. Only the verdict is cached, never a user confirmation.
 */
export class RiskVerdictCache {
  private readonly entries = new Map<string, RiskCacheEntry>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(opts: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? 60_000
    this.maxEntries = opts.maxEntries ?? 64
    this.now = opts.now ?? Date.now
  }

  get size(): number {
    return this.entries.size
  }

  has(key: string): boolean {
    return this.peek(key) !== undefined
  }

  private peek(key: string): RiskCacheEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (this.now() - entry.at > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  /** A live entry for `key`; a real (non-speculative) reader adopts a prefetched one. */
  take(key: string, speculative: boolean): Promise<SafetyVerdict> | undefined {
    const entry = this.peek(key)
    if (!entry) return undefined
    if (!speculative) entry.speculative = false
    return entry.pending
  }

  /** Store an evaluation; it is dropped again once it settles as not cacheable. */
  put(
    key: string,
    evaluation: Promise<{ verdict: SafetyVerdict; cacheable: boolean }>,
    speculative: boolean,
  ): void {
    const pending = evaluation.then((r) => r.verdict)
    // A joined speculative evaluation must never surface as an unhandled rejection.
    pending.catch(() => {})
    const entry: RiskCacheEntry = { pending, at: this.now(), speculative }
    this.entries.set(key, entry)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined || oldest === key) break
      this.entries.delete(oldest)
    }
    const drop = () => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
    }
    evaluation.then((r) => {
      if (!r.cacheable) drop()
    }, drop)
  }

  /** Forget prefetched verdicts nobody consumed (the action before them failed). */
  dropSpeculative(): number {
    let dropped = 0
    for (const [key, entry] of this.entries) {
      if (entry.speculative) {
        this.entries.delete(key)
        dropped++
      }
    }
    return dropped
  }

  clear(): void {
    this.entries.clear()
  }
}

export interface SafetyGateOptions {
  systemOneClient?: SystemOneClient
  deciderBackend?: DeciderBackend
  riskThreshold?: number
  systemOneTimeoutMs?: number
}

export interface SafetyEvaluateOptions {
  mode?: SkyDriveMode
  autoConfirm?: boolean
  riskThreshold?: number
  deciderBackend?: DeciderBackend
  context?: string
  signal?: AbortSignal
  /**
   * A decision the caller already made from facts the gate cannot see (what a
   * computer action is aimed at). Applied after the hard-deny rules and before
   * any model is asked; `confirm` yields to auto-confirm like other policy.
   */
  policy?: { decision: 'deny' | 'confirm'; reason: string }
  /** Per-run verdict cache (also joins in-flight prefetched evaluations). */
  cache?: RiskVerdictCache
  /** Per-run decider counters, updated in place. */
  stats?: DeciderRunStats
  /**
   * Evaluate ahead of time for an action that is not due yet. The verdict is
   * only stored in `cache`; nothing is decided or executed from this call.
   */
  speculative?: boolean
}

interface DeciderAttempt {
  verdict?: SafetyVerdict
  error?: string
}

export class SafetyGate {
  private readonly systemOneClient?: SystemOneClient
  private readonly defaultDeciderBackend?: DeciderBackend
  private readonly defaultRiskThreshold: number
  private readonly systemOneTimeoutMs: number

  constructor(options: SafetyGateOptions = {}) {
    this.systemOneClient = options.systemOneClient
    this.defaultDeciderBackend = options.deciderBackend
    this.defaultRiskThreshold = options.riskThreshold ?? 0.6
    this.systemOneTimeoutMs = options.systemOneTimeoutMs ?? 2_500
  }

  private resolveBackend(opts: SafetyEvaluateOptions): DeciderBackend {
    return opts.deciderBackend ?? this.defaultDeciderBackend ?? 'local'
  }

  /**
   * True when `evaluate` would consult a remote decider for this action, i.e.
   * it is worth starting the evaluation ahead of time.
   */
  wouldConsultDecider(action: DshAction, opts: SafetyEvaluateOptions = {}): boolean {
    if (isReadOnlyAction(action.kind)) return false
    if ((opts.mode ?? 'live') === 'dry-run') return false
    if (matchHardDeny(action)) return false
    if (isHighImpactAction(action).highImpact) return false
    return this.resolveBackend(opts) !== 'local' && !!this.systemOneClient
  }

  private async trySystemOne(
    action: DshAction,
    context: string,
    riskThreshold: number,
    autoConfirm: boolean,
    parentSignal?: AbortSignal,
    stats?: DeciderRunStats,
  ): Promise<DeciderAttempt> {
    if (!this.systemOneClient || parentSignal?.aborted) return {}
    const started = Date.now()
    try {
      // The client owns the deadline (adaptive, capped here) and the shared
      // circuit breaker; an open circuit throws immediately without a request.
      const res = await this.systemOneClient.assessRisk(
        summarizeAction(action),
        context,
        parentSignal,
        { timeoutMs: this.systemOneTimeoutMs },
      )
      recordDeciderCall(stats, res.latencyMs, true)
      const needsConfirm = res.risk >= riskThreshold && !autoConfirm
      return {
        verdict: {
          decision: needsConfirm ? 'confirm' : 'allow',
          risk: res.risk,
          reason: res.reason,
          source: 'decider',
          backend: res.backend,
          latencyMs: res.latencyMs,
        },
      }
    } catch (err) {
      if (isSystemOneCircuitOpenError(err)) {
        if (stats) stats.breakerSkips++
      } else if (!parentSignal?.aborted) {
        recordDeciderCall(stats, Date.now() - started, false)
      }
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * The explicitly selected decider could not answer: require confirmation
   * rather than trusting the local heuristic (upstream PR #33). `autoConfirm`
   * keeps its meaning (the user already accepted mutating actions for this run).
   */
  private failClosed(
    label: string,
    detail: string | undefined,
    heuristic: { risk: number; reason: string },
    riskThreshold: number,
    autoConfirm: boolean,
  ): SafetyVerdict {
    const why = `${label} decider unavailable${detail ? ` (${detail.slice(0, 100)})` : ''}`
    return {
      decision: autoConfirm ? 'allow' : 'confirm',
      risk: Math.max(heuristic.risk, riskThreshold),
      reason: autoConfirm
        ? `${why}; auto-confirmed. Local estimate: ${heuristic.reason}`
        : `${why}; confirmation required. Local estimate: ${heuristic.reason}`,
      source: 'policy',
      backend: 'local',
      failClosed: true,
    }
  }

  private async assessAction(
    action: DshAction,
    heuristic: { risk: number; reason: string },
    p: {
      backend: DeciderBackend
      context: string
      riskThreshold: number
      autoConfirm: boolean
      signal?: AbortSignal
      stats?: DeciderRunStats
    },
  ): Promise<{ verdict: SafetyVerdict; cacheable: boolean }> {
    if (p.backend !== 'local') {
      const reply = await this.trySystemOne(action, p.context, p.riskThreshold, p.autoConfirm, p.signal, p.stats)
      if (reply.verdict) return { verdict: reply.verdict, cacheable: true }
      return {
        verdict: this.failClosed(p.backend === 'openai' ? 'OpenAI' : 'SystemOne',
          reply.error ?? 'not configured', heuristic, p.riskThreshold, p.autoConfirm),
        cacheable: false,
      }
    }

    const needsConfirm = heuristic.risk >= p.riskThreshold && !p.autoConfirm
    return {
      verdict: {
        decision: needsConfirm ? 'confirm' : 'allow',
        risk: heuristic.risk,
        reason: heuristic.reason,
        source: 'heuristic',
        backend: 'local',
      },
      // Heuristics are free to recompute, and not caching them lets a recovered
      // decider take over immediately.
      cacheable: false,
    }
  }

  async evaluate(
    action: DshAction,
    opts: SafetyEvaluateOptions = {},
  ): Promise<SafetyVerdict> {
    if (isReadOnlyAction(action.kind)) {
      return {
        decision: 'allow',
        risk: 0,
        reason: 'Read-only or informational action',
        source: 'readonly',
      }
    }

    const hardDeny = matchHardDeny(action)
    if (hardDeny) {
      return {
        decision: 'deny',
        risk: 1,
        reason: `Blocked by hard safety deny rule: ${hardDeny.label}`,
        source: 'policy',
      }
    }

    const mode: SkyDriveMode = opts.mode ?? 'live'
    const heuristic = estimateLocalRisk(action)

    if (mode === 'dry-run') {
      return {
        decision: 'allow',
        risk: heuristic.risk,
        reason: `Dry-run simulation (${heuristic.reason})`,
        source: 'dry-run',
        simulated: true,
      }
    }

    const autoConfirm = opts.autoConfirm === true
    if (opts.policy?.decision === 'deny') {
      return { decision: 'deny', risk: 1, reason: opts.policy.reason, source: 'policy' }
    }
    if (opts.policy?.decision === 'confirm') {
      return {
        decision: autoConfirm ? 'allow' : 'confirm',
        risk: 0.85,
        reason: autoConfirm ? `${opts.policy.reason} (auto-confirmed)` : opts.policy.reason,
        source: 'policy',
      }
    }
    const highImpact = isHighImpactAction(action)
    if (highImpact.highImpact) {
      return {
        decision: autoConfirm ? 'allow' : 'confirm',
        risk: 0.85,
        reason: autoConfirm
          ? `${highImpact.reason} (auto-confirmed)`
          : highImpact.reason,
        source: 'policy',
      }
    }

    // Everything above is decided locally: no request, no cache entry.
    const riskThreshold = opts.riskThreshold ?? this.defaultRiskThreshold
    const backend = this.resolveBackend(opts)
    const chain = {
      backend,
      context: opts.context ?? '',
      riskThreshold,
      autoConfirm,
      signal: opts.signal,
      stats: opts.stats,
    }

    const cache = backend === 'local' ? undefined : opts.cache
    if (!cache) {
      return (await this.assessAction(action, heuristic, chain)).verdict
    }

    const speculative = opts.speculative === true
    const key = `${backend}|${riskThreshold}|${autoConfirm ? 1 : 0}|${actionSignature(action)}`
    const hit = cache.take(key, speculative)
    if (hit) {
      const verdict = await hit
      if (speculative) return verdict
      if (opts.stats) opts.stats.cacheHits++
      return { ...verdict, cached: true, latencyMs: 0 }
    }

    const evaluation = this.assessAction(action, heuristic, chain)
    cache.put(key, evaluation, speculative)
    return (await evaluation).verdict
  }
}
