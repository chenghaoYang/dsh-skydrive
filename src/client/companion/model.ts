/**
 * Pure state -> view derivation for the SkyDrive companion.
 *
 * Kept free of React and DOM side effects (apart from the guarded selector
 * lookup in `resolvePointerTarget`) so the phase machine can be unit tested.
 *
 * Why not reuse `deriveBuddyState` directly: the host stamps `buddyState`
 * onto every RunRecord and never clears it, so a finished run reports
 * 'done' / 'error' / 'paused' forever. The companion needs terminal states
 * that expire and can be dismissed, so it derives its phase from
 * `run.status` + `finishedAt` instead.
 */

import type {
  DshAction,
  PendingApproval,
  PluginStatus,
  RunModeInput,
  RunRecord,
  RunStep,
  SafetyVerdict,
  TargetHint,
  UiElement,
  UiElementRect,
} from '../../host/types'
import type { TranslateFn } from '../shared/state'

/** A successful edit is narrower evidence than completing the user's task. */
export function verificationLabel(run: RunRecord, t: TranslateFn) {
  const fields = run.steps.filter(s => ['computer_set_value', 'computer_type', 'ui_type'].includes(s.action.kind))
  if (fields.some(s => s.result?.readback?.valueMatches === false)) return t('companion.done.fieldMismatch')
  if (fields.length && fields.every(s => s.result?.readback?.valueMatches === true)) {
    return t('companion.done.fieldsOnly', { n: fields.length })
  }
  return undefined
}

export type CompanionPhase =
  | 'idle'
  | 'compose'
  | 'listening'
  | 'thinking'
  | 'working'
  | 'confirm'
  | 'done'
  | 'stopped'
  | 'error'

/** How long the "Stopped" chip stays under the pill. */
export const STOPPED_VISIBLE_MS = 2600
/**
 * A finished run's answer bubble stays until it is dismissed or the next run
 * starts; results older than this are not resurfaced (e.g. after a reload).
 */
export const TERMINAL_FRESH_MS = 5 * 60_000
/** Errors stay until dismissed, but stale ones are not resurfaced. */
export const ERROR_FRESH_MS = 5 * 60_000
/** Host default (runner DEFAULT_CONFIRM_TIMEOUT_MS) when a run omits it. */
export const DEFAULT_CONFIRM_TOTAL_MS = 30_000

export function isLiveRun(run: RunRecord | null | undefined): run is RunRecord {
  return Boolean(run && (run.status === 'running' || run.status === 'waiting_confirm'))
}

export function pickLiveRun(runs: RunRecord[]): RunRecord | null {
  let best: RunRecord | null = null
  for (const r of runs) {
    if (!isLiveRun(r)) continue
    if (!best || r.startedAt > best.startedAt) best = r
  }
  return best
}

export function pickLatestRun(runs: RunRecord[]): RunRecord | null {
  let best: RunRecord | null = null
  for (const r of runs) {
    if (!best || (r.startedAt ?? 0) > (best.startedAt ?? 0)) best = r
  }
  return best
}

/** The step the pointer / confirm card is about. */
export function currentStep(run: RunRecord | null): RunStep | null {
  if (!run || !Array.isArray(run.steps) || run.steps.length === 0) return null
  if (run.pendingConfirmStepId) {
    const pending = run.steps.find((s) => s.stepId === run.pendingConfirmStepId)
    if (pending) return pending
  }
  for (let i = run.steps.length - 1; i >= 0; i--) {
    const s = run.steps[i]
    if (s.status === 'waiting_confirm' || s.status === 'running' || s.status === 'planned') return s
  }
  return run.steps[run.steps.length - 1] ?? null
}

// ---------------------------------------------------------------------------
// Confirmation (run SafetyGate step OR DSH tool approval)
// ---------------------------------------------------------------------------

export interface ConfirmInfo {
  kind: 'step' | 'approval'
  consent?: SafetyVerdict['consent']
  runId?: string
  stepId?: string
  approvalId?: string
  /** For approvals: the tool name; for steps: undefined. */
  toolName?: string
  summary: string
  detail?: string
  risk?: number
  /** The step's action, so the card can describe it in the user's language. */
  action?: DshAction
  /** Who asked for the confirmation (`policy`, a decider, …); see SafetyVerdict.source. */
  source?: string
  /** The chosen decision model could not answer, so the step waits for the user. */
  failClosed?: boolean
  /** Absolute deadline after which the host auto-skips the step. */
  expiresAt?: number
  totalMs?: number
}

export function deriveConfirm(
  liveRun: RunRecord | null,
  pendingApprovals: PendingApproval[],
): ConfirmInfo | null {
  if (liveRun && liveRun.status === 'waiting_confirm') {
    const step =
      (liveRun.pendingConfirmStepId
        ? liveRun.steps.find((s) => s.stepId === liveRun.pendingConfirmStepId)
        : undefined) ?? liveRun.steps.find((s) => s.status === 'waiting_confirm')
    if (step) {
      const isLatest = liveRun.steps[liveRun.steps.length - 1]?.stepId === step.stepId
      const summary =
        (isLatest && liveRun.activeStepSummary ? liveRun.activeStepSummary : '') ||
        describeActionFallback(step)
      const reason = step.verdict?.reason?.trim()
      return {
        kind: 'step',
        runId: liveRun.id,
        stepId: step.stepId,
        summary,
        detail: reason && reason !== summary ? reason : undefined,
        action: step.action,
        consent: step.verdict?.consent,
        source: step.verdict?.source,
        failClosed: step.verdict?.failClosed === true,
        risk: step.verdict?.risk,
        expiresAt: liveRun.confirmExpiresAt,
        totalMs:
          typeof liveRun.confirmRemainingMs === 'number' && liveRun.confirmRemainingMs > 0
            ? liveRun.confirmRemainingMs
            : DEFAULT_CONFIRM_TOTAL_MS,
      }
    }
  }
  const approval = pendingApprovals.find((a) => a.status !== 'resolved') ?? null
  if (approval) {
    return {
      kind: 'approval',
      approvalId: approval.id,
      toolName: approval.toolName,
      summary: approval.toolName,
      detail: approval.reason?.trim() || approval.riskReason?.trim() || undefined,
      risk: approval.risk,
    }
  }
  return null
}

function describeActionFallback(step: RunStep): string {
  const kind = step.action?.kind ?? 'action'
  return kind.replace(/_/g, ' ')
}

export type RiskLevel = 'low' | 'medium' | 'high'

/** Host risks are normalised to 0..1 (approval hub divides the 0..4 score). */
export function riskLevel(risk: number | undefined): RiskLevel | null {
  if (typeof risk !== 'number' || !Number.isFinite(risk)) return null
  const r = Math.min(1, Math.max(0, risk))
  if (r < 0.34) return 'low'
  if (r < 0.67) return 'medium'
  return 'high'
}

export function confirmRemaining(
  info: ConfirmInfo,
  now: number,
): { secs: number; fraction: number } | null {
  if (typeof info.expiresAt !== 'number' || !Number.isFinite(info.expiresAt)) return null
  const total = info.totalMs && info.totalMs > 0 ? info.totalMs : DEFAULT_CONFIRM_TOTAL_MS
  const remainingMs = Math.max(0, info.expiresAt - now)
  return {
    secs: Math.ceil(remainingMs / 1000),
    fraction: Math.min(1, Math.max(0, remainingMs / total)),
  }
}

// ---------------------------------------------------------------------------
// Phase machine
// ---------------------------------------------------------------------------

export interface PhaseInput {
  runs: RunRecord[]
  pendingApprovals: PendingApproval[]
  voiceListening: boolean
  popoverOpen: boolean
  busyAction: string | null
  error: string | null
  /** Run id whose terminal state (done / stopped / error) was dismissed. */
  collapsedRunId: string | null
  now: number
}

export interface CompanionView {
  phase: CompanionPhase
  liveRun: RunRecord | null
  latestRun: RunRecord | null
  confirm: ConfirmInfo | null
  /** Error text for the error phase. */
  errorText: string | null
  /** Whether the error comes from the latest run (vs. a client action). */
  errorFromRun: boolean
}

export function deriveCompanionView(input: PhaseInput): CompanionView {
  const liveRun = pickLiveRun(input.runs)
  const latestRun = pickLatestRun(input.runs)
  const confirm = deriveConfirm(liveRun, input.pendingApprovals)
  const base = { liveRun, latestRun, confirm, errorText: null, errorFromRun: false }

  if (input.voiceListening) return { ...base, phase: 'listening' }
  if (confirm) return { ...base, phase: 'confirm' }
  if (liveRun) {
    // 'thinking' only before the first step exists; later planning turns stay
    // in 'working' (narration shimmers) so the step counter / timer never flicker.
    const noSteps = !Array.isArray(liveRun.steps) || liveRun.steps.length === 0
    return { ...base, phase: noSteps ? 'thinking' : 'working' }
  }
  if (input.busyAction === 'run') return { ...base, phase: 'thinking' }

  // Something the user just tried failed (e.g. the task could not start). That
  // is newer than any finished run, so it must not hide behind one.
  if (input.error && input.popoverOpen) {
    return { ...base, phase: 'error', errorText: input.error, errorFromRun: false }
  }

  if (latestRun && latestRun.id !== input.collapsedRunId) {
    const age = input.now - (latestRun.finishedAt ?? latestRun.startedAt ?? 0)
    if (latestRun.status === 'done' && age < TERMINAL_FRESH_MS) return { ...base, phase: 'done' }
    if (latestRun.status === 'stopped' && age < STOPPED_VISIBLE_MS) {
      return { ...base, phase: 'stopped' }
    }
    if (latestRun.status === 'error' && age < ERROR_FRESH_MS) {
      return {
        ...base,
        phase: 'error',
        errorText: latestRun.error || latestRun.activeStepSummary || null,
        errorFromRun: true,
      }
    }
  }

  if (input.popoverOpen) return { ...base, phase: 'compose' }
  return { ...base, phase: 'idle' }
}

// ---------------------------------------------------------------------------
// Narration
// ---------------------------------------------------------------------------

/**
 * Turn host progress strings into calm, localised narration. Host summaries
 * of concrete actions (e.g. `Create session "x"`) pass through unchanged.
 */
export function humanizeNarration(raw: string | null | undefined, t: TranslateFn): string {
  const text = (raw ?? '').trim()
  if (!text) return ''
  if (/^planning dsh actions/i.test(text)) return t('companion.narr.planning')
  const turn = /^turn\s+\d+\s*\/\s*\d+\s*:\s*/i
  if (turn.test(text)) {
    const rest = text.replace(turn, '')
    if (/^observing/i.test(rest)) return t('companion.narr.observing')
    if (/^thinking/i.test(rest)) return t('companion.narr.planning')
    return rest
  }
  return text
}

const ACTION_TEXT_MAX = 48

function clipText(text: string, max = ACTION_TEXT_MAX): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/**
 * Say what an action does in the user's language ("Run in terminal: npm test").
 * The host's own step summaries are English; this is what the tag, the
 * confirmation card and the step list show instead. Returns '' for kinds it
 * does not know, so callers can fall back to the host text.
 */
export function describeAction(action: DshAction | null | undefined, t: TranslateFn): string {
  const kind = action?.kind
  if (!kind) return ''
  const args = (action?.args ?? {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? clipText(v) : '')
  const key = `companion.act.${kind}`
  if (kind === 'ui_click' && typeof args.expectedChecked === 'boolean') {
    return [t(args.expectedChecked ? 'companion.turnOff' : 'companion.turnOn'), str(args.label)].filter(Boolean).join(' · ')
  }
  const or = (withArg: string, arg: string) => (arg ? t(`${key}.with`, { value: arg }) : t(withArg))
  switch (kind) {
    case 'get_skill':
      return [t(key), str(args.name)].filter(Boolean).join(' · ')
    case 'ui_select':
      return [t(key), str(args.label), str(args.option)].filter(Boolean).join(' · ')
    case 'list_skills':
    case 'list_plugins':
    case 'list_schedules':
      return [t(key), str(args.query), str(args.status)].filter(Boolean).join(' · ')
    case 'install_plugin':
      return [t(key), str(args.spec)].filter(Boolean).join(' · ')
    case 'set_plugin_enabled':
      return [t(args.enabled ? 'companion.act.set_plugin_enabled' : 'companion.plugin.disable'), str(args.name)].filter(Boolean).join(' · ')
    case 'get_schedule':
    case 'create_schedule':
    case 'update_schedule':
    case 'delete_schedule': {
      const verb = kind === 'update_schedule' && typeof args.active === 'boolean'
        ? t(args.active ? 'companion.schedule.resume' : 'companion.schedule.pause') : t(key)
      return [verb, str(args.title) || str(args.id)].filter(Boolean).join(' · ')
    }
    case 'create_session':
    case 'rename_session':
      return or(key, str(args.title))
    case 'select_model':
      return or(key, str(args.model))
    case 'send_prompt':
      return or(key, str(args.text) || str(args.prompt))
    case 'read_file':
    case 'stat_file':
    case 'list_files':
      return or(key, str(args.path))
    case 'search_files':
      return or(key, str(args.query))
    case 'write_terminal':
      return or(key, str(args.data) || str(args.command) || str(args.text))
    case 'set_approval_policy':
      return or(key, str(args.policy))
    case 'decide_approval':
      return t(args.outcome === 'rejected' ? `${key}.reject` : `${key}.allow`)
    case 'say':
    case 'note':
      return str(args.text)
    case 'done':
      return str(args.summary)
    case 'list_workspaces':
    case 'list_sessions':
    case 'fork_session':
    case 'list_models':
    case 'get_session_state':
    case 'get_session_events':
    case 'get_latest_result':
    case 'wait_session_idle':
    case 'cancel_session':
    case 'list_terminals':
    case 'create_terminal':
    case 'read_terminal':
    case 'close_terminal':
    case 'list_pending_approvals':
    case 'ui_refresh_dom':
    case 'ui_read':
    case 'ui_scroll':
      return t(key)
    // Computer use outside DSH. Typed text, set values and clipboard text are
    // never echoed (they may be passwords or private notes): say what kind of
    // thing happens, not its content.
    case 'computer_apps':
      return or(key, str(args.query))
    case 'computer_open_app':
      return or(key, str(args.name) || str(args.bundle_id))
    case 'computer_look':
      return or(key, str(args.query))
    case 'computer_screenshot':
      return [t(key), str(args.app), args.window_id].filter(Boolean).join(' · ')
    case 'computer_click':
      return t(clickKey(args))
    case 'computer_drag':
      return Array.isArray(args.from) && Array.isArray(args.to)
        ? t(key) + ' · (' + args.from.join(', ') + ') → (' + args.to.join(', ') + ')'
        : t(key)
    case 'computer_hover':
    case 'computer_select_text':
      return t(key)
    case 'computer_key':
      return or(key, formatKeys(args.keys ?? args.key))
    case 'computer_menu':
      return or(key, menuPath(args.path))
    case 'computer_scroll':
      return t(SCROLL_KEYS[String(args.direction ?? '').toLowerCase()] ?? key)
    case 'computer_windows':
    case 'computer_type':
    case 'computer_set_value':
    case 'computer_clipboard':
      return t(key)
    default: {
      if (!kind.startsWith('ui_')) return ''
      // Never echo typed text (it may be sensitive): name the element instead.
      const verb = t(POINTER_VERB[kind] ?? 'companion.pointer.look')
      const label = str(args.label) || str(args.target) || str(args.panel)
      return label ? `${verb} · ${label}` : ''
    }
  }
}

/** Show the proposed rule, destination and prompt before committing a persistent change. */
export function scheduleDetails(action: DshAction, t: TranslateFn): string {
  if (action.kind === 'delete_schedule') return t('companion.schedule.removal')
  const args = action.args ?? {}
  const timing = args.timing as Record<string, unknown> | undefined
  const target = args.target as { kind?: string; sessionId?: string } | undefined
  const lines = []
  if (timing) {
    const kind = String(timing.kind)
    const rule = timing[kind] as Record<string, unknown> | string | undefined
    if (kind === 'after') lines.push(t('companion.schedule.after', { n: timing.after_seconds }))
    else if (kind === 'every') lines.push(t('companion.schedule.every', { n: timing.every_seconds }))
    else if (typeof rule === 'string') lines.push(rule)
    else if (rule) {
      const cadence = kind === 'daily' ? t('companion.schedule.daily')
        : kind === 'weekly' ? t('companion.schedule.weekly', { days: String(rule.weekdays) }) : ''
      lines.push([cadence, rule.date, rule.time, rule.expression, rule.time_zone].filter(Boolean).join(' '))
    }
  }
  if (target?.kind === 'new') lines.push(t('companion.schedule.new'))
  else if (target?.kind === 'session') lines.push('DSH · ' + target.sessionId)
  else if (target || action.kind === 'create_schedule') lines.push(t('companion.schedule.new_once'))
  if (args.prompt) lines.push(String(args.prompt))
  lines.push(t('companion.schedule.why'))
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Computer use (apps outside DSH)
// ---------------------------------------------------------------------------

function clickKey(args: Record<string, unknown>): string {
  if (String(args.button ?? '').toLowerCase() === 'right') return 'companion.act.computer_click.right'
  const count = Number(args.count)
  if (Number.isFinite(count) && count >= 2) return 'companion.act.computer_click.double'
  return 'companion.act.computer_click'
}

const SCROLL_KEYS: Record<string, string> = {
  up: 'companion.act.computer_scroll.up',
  down: 'companion.act.computer_scroll.down',
  left: 'companion.act.computer_scroll.left',
  right: 'companion.act.computer_scroll.right',
}

function menuPath(raw: unknown): string {
  if (!Array.isArray(raw)) return ''
  const parts = raw.map((p) => String(p ?? '').trim()).filter(Boolean)
  return parts.length ? clipText(parts.join(' › ')) : ''
}

/** Modifier glyphs in the order macOS menus print them (⌃⌥⇧⌘). */
const MODIFIER_GLYPHS: Array<[RegExp, string]> = [
  [/^(ctrl|control)$/, '⌃'],
  [/^(option|opt|alt)$/, '⌥'],
  [/^shift$/, '⇧'],
  [/^(cmd|command|meta|super)$/, '⌘'],
]

const KEY_GLYPHS: Record<string, string> = {
  return: '↩',
  enter: '↩',
}

function capitalise(key: string): string {
  return key
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

/**
 * A key chord, compactly: ["cmd","shift","s"] -> "⇧⌘S", ["return"] -> "↩".
 * Accepts the planner's array or a "cmd+s" string (as the host does).
 */
export function formatKeys(raw: unknown): string {
  const keys = (
    Array.isArray(raw) ? raw.map((k) => String(k ?? '')) : typeof raw === 'string' ? raw.split(/[+\s]+/) : []
  )
    .map((k) => k.trim())
    .filter(Boolean)
  if (keys.length === 0) return ''
  const mods = new Set<string>()
  const rest: string[] = []
  for (const k of keys) {
    const lower = k.toLowerCase()
    const mod = MODIFIER_GLYPHS.find(([re]) => re.test(lower))
    if (mod) mods.add(mod[1])
    else rest.push(KEY_GLYPHS[lower] ?? capitalise(k))
  }
  const prefix = MODIFIER_GLYPHS.map(([, g]) => g)
    .filter((g) => mods.has(g))
    .join('')
  return clipText(`${prefix}${rest.join('+')}`, 24)
}

/** Host summary suffixes that only qualify how the app took the action. */
const RESULT_SUFFIX =
  String.raw`(?: \((?:it may have had no effect|not confirmed by the app)[^)]*\)|: the app did not accept it .*)?`
const CLICKED_RE = new RegExp(String.raw`^(Clicked|Double-clicked|Right-clicked) [a-z][a-z ]*? "(.+)"${RESULT_SUFFIX}$`, 's')
const TYPED_RE = new RegExp(String.raw`^Typed \d+ character\(s\) into [a-z][a-z ]*? "(.+)"${RESULT_SUFFIX}$`, 's')
// Lazy label: the value after it must never leak into what is shown.
const SET_RE = /^Set [a-z][a-z ]*? "(.+?)" to (?:"|a \d+-character value)/s
const OPENED_RE = /^Opened (.+?)(?: \(pid \d+(?:, window \d+)?\))?$/s
const READ_RE = /^Read \d+ of \d+ controls in (.+)$/s

const CLICK_ON_KEY: Record<string, string> = {
  Clicked: 'companion.act.computer_click.on',
  'Double-clicked': 'companion.act.computer_click.double.on',
  'Right-clicked': 'companion.act.computer_click.right.on',
}

/**
 * A finished computer step, named after what it touched. The client only knows
 * a control's number; the host's English `result.summary` carries its label
 * (`Clicked button "7"` -> "点击「7」"). Returns '' when there is nothing to add
 * to `describeAction`, and never returns typed text or set values.
 */
export function describeStepResult(step: RunStep | null | undefined, t: TranslateFn): string {
  const kind = step?.action?.kind ?? ''
  const summary = step?.result?.summary?.trim() ?? ''
  if (!kind.startsWith('computer_') || !summary) return ''
  const value = (raw: string | undefined) => (raw && raw.trim() ? clipText(raw) : '')
  let m: RegExpMatchArray | null
  switch (kind) {
    case 'computer_click':
      m = summary.match(CLICKED_RE)
      return m && value(m[2]) ? t(CLICK_ON_KEY[m[1]], { value: value(m[2]) }) : ''
    case 'computer_type':
      m = summary.match(TYPED_RE)
      return m && value(m[1]) ? t('companion.act.computer_type.into', { value: value(m[1]) }) : ''
    case 'computer_set_value':
      m = summary.match(SET_RE)
      return m && value(m[1]) ? t('companion.act.computer_set_value.on', { value: value(m[1]) }) : ''
    case 'computer_open_app':
      if (step?.result?.ok === false) return ''
      m = summary.match(OPENED_RE)
      return m && value(m[1]) ? t('companion.act.computer_open_app.with', { value: value(m[1]) }) : ''
    case 'computer_look':
      m = summary.match(READ_RE)
      return m && value(m[1]) && m[1].trim() !== 'the window'
        ? t('companion.act.computer_look.in', { value: value(m[1]) })
        : ''
    default:
      return ''
  }
}

/** What a risky shortcut does, by the stable tail of the host's reason. */
const SHORTCUT_WHY: Array<[RegExp, string]> = [
  [/^quits the app/i, 'companion.confirm.why.shortcutQuit'],
  [/^deletes the selection/i, 'companion.confirm.why.shortcutDelete'],
  [/^opens force quit/i, 'companion.confirm.why.shortcutForceQuit'],
  [/^locks the screen/i, 'companion.confirm.why.shortcutLock'],
  [/^logs out/i, 'companion.confirm.why.shortcutLogout'],
]

/**
 * The host's computer-use policy reasons (English, see computer-bridge
 * `policyFor`) in the user's language. App names and control labels inside
 * them are kept as they are. Returns '' for reasons it does not know.
 */
export function localizeComputerReason(reason: string | null | undefined, t: TranslateFn): string {
  const text = (reason ?? '').trim()
  if (!text) return ''
  let m: RegExpMatchArray | null
  if (/does not type into password fields/i.test(text)) return t('companion.confirm.why.computerPassword')
  if ((m = text.match(/^Dragging may move or replace content in (.+)$/s))) {
    return t('companion.confirm.why.computerDrag', { app: clipText(m[1], 40) })
  }
  if ((m = text.match(/^Typing into (.+) runs commands on this computer\.?$/s))) {
    return t('companion.confirm.why.computerTerminal', { app: clipText(m[1], 40) })
  }
  if ((m = text.match(/^(.+) holds credentials or system settings\.?$/s))) {
    return t('companion.confirm.why.computerSensitive', { app: clipText(m[1], 40) })
  }
  if ((m = text.match(/^This shortcut (.+)$/s))) {
    const hit = SHORTCUT_WHY.find(([re]) => re.test(m![1].trim()))
    return t(hit ? hit[1] : 'companion.confirm.why.shortcut')
  }
  if ((m = text.match(/^"(.+)" may not be undoable\.?$/s))) {
    return t('companion.confirm.why.computerCommit', { label: clipText(m[1], 40) })
  }
  return ''
}

/**
 * Actionable run errors in the user's language. Returns '' for other errors.
 */
export function localizeComputerError(message: string | null | undefined, t: TranslateFn): string {
  const text = (message ?? '').trim()
  if (!text) return ''
  if (/^DSH model .+? error: 504\b/i.test(text)) return t('companion.error.gatewayTimeout')
  if (/no API key for provider|DSH model service or selected model unavailable|configured key variable is unavailable/i.test(text)) {
    return t('companion.error.modelSetup')
  }
  if (/^Human verification required/.test(text)) return t('companion.error.humanCheck')
  if (/^The field did not retain/.test(text)) return t('companion.done.fieldMismatch')
  if (/^This field is disabled or read-only/.test(text)) return t('companion.error.readOnly')
  if (/No unique (?:visible )?enabled option/.test(text)) return t('companion.error.optionMissing')
  if (/The selected option changed|The menu (?:field )?changed|Choose a visible single-choice/.test(text)) return t('companion.error.optionChanged')
  if (/The field did not confirm the requested option/.test(text)) return t('companion.error.optionUnverified')
  if (/HOVER_UNAVAILABLE/.test(text)) {
    return t(/another Space/i.test(text) ? 'companion.computer.hoverSpace' : 'companion.computer.hoverUnavailable')
  }
  if (/No visible window for pid/.test(text)) return t('companion.computer.noVisibleWindow')
  if (/SESSION_LOCKED|SESSION_UNAVAILABLE/.test(text)) return t('companion.computer.sessionUnavailable')
  if (/WINDOW_ON_OTHER_SPACE/.test(text)) {
    const name = /^WINDOW_ON_OTHER_SPACE · (.+)$/.exec(text)?.[1]
    return (name ? name + ' · ' : '') + t('companion.computer.otherSpace')
  }
  if (/Could not identify one running app named/.test(text)) return t('companion.computer.appUnknown')
  if (/Expected one window with the requested exact title/.test(text)) return t('companion.computer.titleMismatch')
  if (/Only part of this document is visible/.test(text)) return t('companion.computer.partial')
  if (/DSH(?: Computer Use)? is not allowed to control this computer/i.test(text)) return t('companion.computer.noPermission')
  const m = text.match(/Computer use is unavailable:?\s*(.*)$/is)
  if (!m) return ''
  const why = m[1]
  if (/turned off in the SkyDrive plugin settings/i.test(why)) return t('companion.computer.off')
  if (/no computer-use provider/i.test(why)) return t('companion.computer.noProvider')
  return t('companion.computer.unavailable')
}

export function stepCounter(run: RunRecord | null): { current: number; total: number } | null {
  if (!run) return null
  const total = Number.isFinite(run.maxTurns) && run.maxTurns > 0 ? run.maxTurns : 0
  if (!total) return null
  const current = Math.min(total, Math.max(1, Number.isFinite(run.turn) ? run.turn : 1))
  return { current, total }
}

/** Steps that actually did something (speech, notes and the final `done` do not count). */
export function countActionSteps(run: RunRecord | null): number {
  if (!run || !Array.isArray(run.steps)) return 0
  let n = 0
  for (const s of run.steps) {
    const kind = s.action?.kind
    if (kind === 'say' || kind === 'note' || kind === 'done') continue
    if (s.status === 'executed' || s.status === 'simulated' || s.status === 'running') n += 1
  }
  return n
}

// ---------------------------------------------------------------------------
// Contextual status chip (only for things the user can act on)
// ---------------------------------------------------------------------------

export type StatusChipKind = 'noKey' | 'plannerOffline' | 'computerAccess' | 'bridgePaused'

export function deriveStatusChip(
  status: PluginStatus | null,
  domBridgeEnabled: boolean,
): StatusChipKind | null {
  if (status?.planner?.missingKey) return 'noKey'
  if (status?.planner?.reachable === false) return 'plannerOffline'
  // Only a known refusal: `null` means not checked yet, and a missing provider
  // is not something to nag about (the planner says so if a task needs it).
  if (status?.computer?.accessibility === false && status.settings?.computerUse !== false) {
    return 'computerAccess'
  }
  if (!domBridgeEnabled) return 'bridgePaused'
  return null
}

// ---------------------------------------------------------------------------
// Drive mode ("in control" edge glow)
// ---------------------------------------------------------------------------

export function isDriveRun(run: RunRecord | null, fallbackMode: RunModeInput): boolean {
  if (!isLiveRun(run)) return false
  const requested: RunModeInput =
    run.requestedMode ?? (run.mode === 'live' ? fallbackMode : run.mode)
  return requested === 'drive' || requested === 'live'
}

// ---------------------------------------------------------------------------
// Agent pointer target
// ---------------------------------------------------------------------------

export interface PointerTarget {
  x: number
  y: number
  rect: UiElementRect | null
}

function validRect(r: UiElementRect | null | undefined): r is UiElementRect {
  return Boolean(
    r &&
      Number.isFinite(r.x) &&
      Number.isFinite(r.y) &&
      Number.isFinite(r.width) &&
      Number.isFinite(r.height) &&
      r.width > 0 &&
      r.height > 0,
  )
}

function rectFromSelector(selector: string | undefined): UiElementRect | null {
  if (!selector || typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return null
  }
  try {
    const el = document.querySelector(selector)
    if (!el || typeof (el as Element).getBoundingClientRect !== 'function') return null
    if ((el as Element).closest?.('.sky-overlay-root')) return null
    const r = (el as Element).getBoundingClientRect()
    const rect = { x: r.left, y: r.top, width: r.width, height: r.height }
    return validRect(rect) ? rect : null
  } catch {
    return null
  }
}

/**
 * Resolve where the agent pointer should go. The plan-time `targetHint` is the
 * current step's intent; the DOM bridge's `targetRect` is the element it just
 * acted on. Prefer the hint for position, borrow the bridge rect for the focus
 * ring when it sits on the same spot.
 */
export function resolvePointerTarget(
  hint: TargetHint | null | undefined,
  freshRect: UiElementRect | null,
): PointerTarget | null {
  const bridgeRect = validRect(freshRect) ? freshRect : null
  if (hint) {
    const selRect = rectFromSelector(hint.selector)
    let point: { x: number; y: number } | null = null
    if (typeof hint.x === 'number' && typeof hint.y === 'number' && Number.isFinite(hint.x) && Number.isFinite(hint.y)) {
      point = { x: hint.x, y: hint.y }
    } else if (selRect) {
      point = { x: selRect.x + selRect.width / 2, y: selRect.y + selRect.height / 2 }
    }
    if (point) {
      let rect = selRect
      if (!rect && bridgeRect) {
        const cx = bridgeRect.x + bridgeRect.width / 2
        const cy = bridgeRect.y + bridgeRect.height / 2
        if (Math.hypot(cx - point.x, cy - point.y) <= 24) rect = bridgeRect
      }
      return { x: point.x, y: point.y, rect }
    }
  }
  if (bridgeRect) {
    return {
      x: bridgeRect.x + bridgeRect.width / 2,
      y: bridgeRect.y + bridgeRect.height / 2,
      rect: bridgeRect,
    }
  }
  return null
}

const POINTER_VERB: Record<string, string> = {
  ui_click: 'companion.pointer.click',
  ui_type: 'companion.pointer.type',
  ui_select: 'companion.act.ui_select',
  ui_focus: 'companion.pointer.focus',
  ui_open_panel: 'companion.pointer.open',
  ui_scroll: 'companion.act.ui_scroll',
  ui_read: 'companion.act.ui_read',
}

const KNOWN_PANELS = new Set(['sessions', 'models', 'conversation', 'terminals', 'files', 'approvals'])

function clip(text: string, max = 28): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/**
 * Label tag next to the pointer, e.g. "Click · New session". Never echoes the
 * text being typed (it may be sensitive); names the element instead.
 */
export function describePointerAction(
  step: RunStep | null,
  hint: TargetHint | null | undefined,
  elements: UiElement[],
  t: TranslateFn,
): string | null {
  const kind = step?.action?.kind ?? ''
  const verb = t(POINTER_VERB[kind] ?? 'companion.pointer.look')
  const args = (step?.action?.args ?? {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : '')

  let label = str(args.label) || str(args.target)
  if (!label) {
    const selector = str(args.selector) || hint?.selector || ''
    const id = str(args.id)
    const el = elements.find((e) => (id && e.id === id) || (selector && e.selector === selector))
    if (el) label = el.label || el.text || el.placeholder || ''
  }
  if (!label && kind === 'ui_click') label = str(args.text)
  const panel = str(args.panel) || hint?.panel || ''
  if (!label && panel) {
    label = KNOWN_PANELS.has(panel) ? t(`companion.panel.${panel}`) : panel
  }
  return label ? `${verb} · ${clip(label)}` : verb
}

// ---------------------------------------------------------------------------
// Misc helpers
// ---------------------------------------------------------------------------

export function hotkeyLabel(): string {
  try {
    const platform =
      (typeof document !== 'undefined' && document.documentElement?.getAttribute?.('data-platform')) ||
      (typeof navigator !== 'undefined' ? navigator.platform : '') ||
      ''
    return /darwin|mac/i.test(platform) ? '⌃Space' : 'Ctrl+Space'
  } catch {
    return 'Ctrl+Space'
  }
}

export const ONBOARDED_KEY = 'skydrive.onboarded.v1'

/** Storage that is unavailable counts as onboarded: never nag on every launch. */
export function readOnboarded(): boolean {
  try {
    const ls = typeof window !== 'undefined' ? window.localStorage : undefined
    if (!ls) return true
    return ls.getItem(ONBOARDED_KEY) === '1'
  } catch {
    return true
  }
}

export function writeOnboarded(): void {
  try {
    window.localStorage?.setItem(ONBOARDED_KEY, '1')
  } catch {
    // Ignore: private mode / file:// storage restrictions.
  }
}
