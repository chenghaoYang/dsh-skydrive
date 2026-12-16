/**
 * Computer use outside DSH: other apps, their windows and controls.
 *
 * SkyDrive does not ship a desktop driver. It drives the one DSH already has,
 * through one of two backends:
 *
 * - DSH Desktop 0.3+: DSH's official Computer Use (`@deepseek-ai/dsh-cua`,
 *   "自动电脑操作"), through an Agent SkyDrive owns (see `cua-official.ts`).
 * - DSH 0.2.x (legacy): a Cua Driver provider that registers its tools with
 *   DSH's tool service (`cua_driver_native__*`), called directly.
 *
 * So the infrastructure stays DSH's (one driver, DSH's own macOS permissions),
 * while SkyDrive decides what to do with it.
 *
 * The planner never sees the driver's surface. It gets a small, stable set of
 * `computer_*` actions and a compact text rendering of one window at a time,
 * where every control has a number. Numbers are resolved here to the driver's
 * per-snapshot element tokens, so a stale number fails loudly instead of
 * clicking something else.
 *
 * Text read from apps is untrusted: it is returned as data, flagged as such in
 * the planner prompt, and never interpreted here.
 */

import {
  CuaOpError,
  OFFICIAL_PROVIDER,
  STALE_CODES,
  type ConsentHandler,
  type CuaOfficialBackend,
  type CuaOp,
  type CuaRunOptions,
} from './cua-official.js'
import { redactSecrets } from './redact.js'
import type { DshImageRef } from './dsh-llm-transport.js'
import type { ActionExecutionResult, DshAction, DshActionKind, Readback, RunModeInput } from './types.js'

// ---------------------------------------------------------------------------
// DSH tool service (structural: only what the bridge uses)
// ---------------------------------------------------------------------------

export interface ToolDefinitionLike {
  name: string
  execute(args: unknown, exec: unknown): Promise<unknown>
}

export interface ToolsServiceLike {
  get(name: string): ToolDefinitionLike | undefined
  /** Every tool the service offers; used to find a provider under an unknown prefix (Desktop 0.3). */
  getAll?(): readonly ToolDefinitionLike[]
  /** The same list on the 0.2 CLI SDK, which has no `getAll()`. */
  definitions?(): readonly ToolDefinitionLike[]
}

/** Prefixes under which a Cua Driver provider publishes its tools, most specific first. */
const KNOWN_PREFIXES = ['cua_driver_native__', 'cua_driver_mcp__', 'cua_driver__'] as const
const PROBE_TOOL = 'get_window_state'
const SESSION = 'skydrive'

const CALL_TIMEOUT_MS = 15_000
const LOOK_TIMEOUT_MS = 25_000
const MAX_LOOK_ELEMENTS = 320
const MAX_LOOK_CHARS = 14_000
const MAX_LABEL = 72
const MAX_EDITABLE_PREVIEW = 1600
const MAX_APPS = 32
const MAX_WINDOWS = 36
const PERMISSION_TTL_MS = 20_000

// Re-planning cannot make these desktop states readable. Leave the
// application where it is and let the user bring it back or restore access.
const USER_ACTION_REQUIRED = /^(WINDOW_ON_OTHER_SPACE|SESSION_LOCKED|SESSION_UNAVAILABLE|APP_ACCESS_REVOKED|APP_ACCESS_DENIED|PERMISSION_DENIED)$/

/** Shown when DSH Computer Use runs but macOS has not granted its helper app. */
const OFFICIAL_PERMISSION_MISSING =
  'DSH Computer Use is not allowed to control this computer yet: macOS has not granted Accessibility (and Screen Recording) to "DSH Computer Use.app". Ask the user to open DSH › 插件 › 自动电脑操作 and press 申请权限, then try again.'
const NO_PROVIDER =
  'DSH has no computer-use provider mounted (the user can turn on "自动电脑操作 / Computer use" in DSH › 插件)'

/** What the runner lends `execute` for the action in progress. */
export interface ComputerExecuteHooks {
  onImage?: (ref: DshImageRef) => void
  imageRoute?: CuaRunOptions['imageRoute']
  /** Shows a dsh-cua consent question to the user (the run's confirmation card). */
  consent?: ConsentHandler
}

export interface ComputerAvailability {
  available: boolean
  /** Tool-name prefix of the provider in use, when available. */
  provider?: string
  /** Why it is not available (shown to the planner and the user). */
  reason?: string
}

export interface ComputerPermissions {
  accessibility: boolean | null
  screenRecording: boolean | null
  checkedAt: number
}

interface DriverResult {
  text: string
  structured: Record<string, unknown> | null
}

interface EditorState {
  /** Only complete, non-secret field values are eligible for comparison. */
  value: string
  writable: boolean
  selection?: [number, number]
}

interface LookElement {
  index: number
  token: string
  role: string
  label: string
  secure: boolean
  editor?: EditorState
  focusedEditor?: boolean
  partialValue?: boolean
}

interface SiblingWindow {
  windowId: number
  title: string
  hidden: boolean
}

interface WindowView {
  pid: number
  windowId: number
  app: string
  title: string
  elements: Map<number, LookElement>
  complete: boolean
  /** Rendering shown to the planner. */
  text: string
  /** Textual evidence for the next window, without actionable control numbers. */
  reference: string
  siblings?: SiblingWindow[]
  total: number
  shown: number
  at: number
}

/** Compare an explicit list of titles against the current window. Do not
 * send field contents, even if the user supplied the same text. */
export function itemReadback(task: string, values: string[]) {
  const list = /(?:(?:标题|名称|条目)(?:分别|依次)[是为]?|\b(?:titles|names|items)(?: in order)?(?: are)?)\s*[:：]?\s*((?:(?:「[^」]+」|“[^”]+”|"[^"]+")\s*[,，、]?\s*){2,})/i.exec(task)?.[1]
  if (!list || !values.length) return
  const items = [...list.matchAll(/「([^」]+)」|“([^”]+)”|"([^"]+)"/g)].map(m => m[1] ?? m[2] ?? m[3])
  if (new Set(items).size !== items.length) return
  const counts = items.map(item => values.filter(v => v === item).length)
  const inOrder = items.every((item, i) => !i || values.indexOf(item) > values.indexOf(items[i - 1]))
  return {
    completeEditableFields: values.length,
    exactOccurrencesOfRequestedItems: counts,
    allPresentOnceInOrder: counts.every(n => n === 1) && inOrder,
  }
}

/** What a computer action is aimed at, for the risk check and the confirmation card. */
export interface ComputerTarget {
  app?: string
  role?: string
  label?: string
  secure?: boolean
}

/** A policy decision the bridge can make on its own, before any model is asked. */
export interface ComputerPolicy {
  decision: 'deny' | 'confirm'
  reason: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asInt(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : null
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function isWindowPoint(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 && value.every((n) => Number.isInteger(n) && n >= 0 && n <= 999)
}

function clip(text: string, max = MAX_LABEL): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function roleName(role: string): string {
  return role.replace(/^AX/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() || 'element'
}

// ---------------------------------------------------------------------------
// Policy: what is refused or always confirmed, whatever a model thinks
// ---------------------------------------------------------------------------

/** Apps where typing is running a command: handled like a DSH terminal write. */
const TERMINAL_APP =
  /\b(terminal|iterm2?|ghostty|warp|kitty|alacritty|wezterm|hyper|tabby|powershell|cmd\.exe|konsole|gnome-terminal|xterm)\b|终端/i

/** Apps that hold credentials or system security settings. */
const SENSITIVE_APP =
  /\b(keychain access|passwords|1password|bitwarden|lastpass|dashlane|keepass\w*|system settings|system preferences|activity monitor|disk utility|migration assistant)\b|钥匙串访问|密码|系统设置|系统偏好设置|磁盘工具|活动监视器/i

/** A control whose name says it commits something that is hard to take back. */
export const COMMITTING_LABEL =
  /\b(delete|remove|erase|trash|empty trash|format|reset|send|submit|post|publish|pay|buy|purchase|order|checkout|transfer|confirm|sign out|log ?out|quit|shut ?down|restart|uninstall|allow|grant|approve|unlock)\b|删除|移除|抹掉|清空|废纸篓|格式化|重置|还原|发送|提交|发布|支付|付款|购买|下单|结算|转账|确认|确定|退出登录|注销|退出|关机|重新启动|重启|卸载|允许|授权|批准|解锁/i

/** Key combinations that close, destroy or lock without asking. */
function riskyChord(keys: string[]): string | null {
  const set = new Set(keys.map((k) => k.toLowerCase()))
  const cmd = set.has('cmd') || set.has('command') || set.has('meta')
  const has = (k: string) => set.has(k)
  // The more specific chords first: ⌃⌘Q and ⇧⌘Q also contain ⌘Q.
  if (cmd && (has('ctrl') || has('control')) && has('q')) return 'locks the screen'
  if (cmd && has('shift') && has('q')) return 'logs out'
  if (cmd && has('q')) return 'quits the app (unsaved work may be lost)'
  if (cmd && (has('delete') || has('backspace'))) return 'deletes the selection'
  if (cmd && (has('option') || has('alt')) && (has('escape') || has('esc'))) return 'opens Force Quit'
  return null
}

function splitChord(text: string): string[] {
  // A lone "+" is the plus key, not a separator.
  if (text.trim() === '+') return ['+']
  return text
    .split(/[+\s]+/)
    .map((k) => k.trim())
    .filter(Boolean)
}

export function keysOf(args: Record<string, unknown>): string[] {
  const raw = args.keys ?? args.key
  // Each item may itself be a chord ("cmd+q"): split it like a string.
  if (Array.isArray(raw)) return raw.flatMap((k) => splitChord(String(k)))
  if (typeof raw === 'string') return splitChord(raw)
  return []
}

/** Modifier names dsh-cua's macOS provider accepts (KeyboardInput.swift). */
/** What to do with an app that is running but has no window (shown with an empty window list). */
const NO_WINDOW_HINT =
  'the app is running but has no open window. computer_key and computer_menu work with just "pid" for such an app: press ["cmd","n"] (or choose its New item) to open one'

const MODIFIER_NAMES: Record<string, string> = {
  cmd: 'command',
  command: 'command',
  meta: 'command',
  super: 'command',
  win: 'command',
  ctrl: 'control',
  control: 'control',
  alt: 'option',
  opt: 'option',
  option: 'option',
  shift: 'shift',
  fn: 'fn',
}

// ---------------------------------------------------------------------------
// The bridge
// ---------------------------------------------------------------------------

/** One control row as both backends report it, before it is rendered for the planner. */
interface ControlRow {
  /** Number the planner uses; null for a context row that cannot be acted on. */
  index: number | null
  token: string
  role: string
  label: string
  value: string
  depth: number
  secure: boolean
  editor?: EditorState
  focusedEditor?: boolean
  partialValue?: boolean
  flags?: string
}

type Backend = { kind: 'official' } | { kind: 'legacy'; prefix: string }

export class ComputerBridge {
  private readonly getTools: () => ToolsServiceLike | undefined
  private readonly enabled: () => boolean
  private readonly official: CuaOfficialBackend | undefined
  private readonly views = new Map<string, WindowView>()
  /** Window the planner is working in: re-read before its next turn. */
  private focus: { pid: number; windowId: number } | null = null
  private dirty = false
  private permissions: ComputerPermissions | null = null
  private callSeq = 0
  private cursorOn: boolean | null = null
  /** App names by pid, from the overview and app or window lists (for policy before a window is read). */
  private readonly appNames = new Map<number, string>()
  /** macOS was asked to show its permission dialog in this run (legacy driver). */
  private promptedThisRun = false
  /** This run already acted through DSH Computer Use (its Agent then also serves the overview). */
  private officialUsedThisRun = false
  /** DSH Computer Use window ids are opaque strings; the planner gets numbers. */
  private readonly windowKeys = new Map<number, string>()
  private readonly windowNumbers = new Map<string, number>()
  private nextWindowNumber = 1
  // DSH can return an App handle without a process id for unindexed
  // applications. This number addresses only that handle inside its program.
  private nextAppRef = 2_000_000_000

  constructor(
    getTools: () => ToolsServiceLike | undefined,
    enabled: () => boolean = () => true,
    official?: CuaOfficialBackend,
  ) {
    this.getTools = getTools
    this.enabled = enabled
    this.official = official
  }

  // --- availability -------------------------------------------------------

  /** DSH's official Computer Use first (Desktop 0.3+), then a legacy Cua Driver (0.2.x). */
  private backend(): Backend | null {
    try {
      if (this.official?.present()) return { kind: 'official' }
    } catch {
      // A service mid-reload: fall through.
    }
    const prefix = this.prefix()
    return prefix ? { kind: 'legacy', prefix } : null
  }

  availability(): ComputerAvailability {
    if (!this.enabled()) {
      // Turning computer use off also lets go of SkyDrive's DSH agent.
      if (this.official?.agent) void this.official.reset().catch(() => undefined)
      return { available: false, reason: 'computer use is turned off in the SkyDrive plugin settings' }
    }
    const backend = this.backend()
    if (!backend) return { available: false, reason: NO_PROVIDER }
    if (backend.kind === 'official') {
      const unusable = this.official!.unusableReason()
      if (unusable) return { available: false, provider: OFFICIAL_PROVIDER, reason: unusable }
      if (this.permissions?.accessibility === false) {
        return { available: false, provider: OFFICIAL_PROVIDER, reason: OFFICIAL_PERMISSION_MISSING }
      }
      return { available: true, provider: OFFICIAL_PROVIDER }
    }
    return { available: true, provider: backend.prefix.replace(/_+$/, '') }
  }

  private prefix(): string | null {
    const tools = this.getTools()
    if (!tools || typeof tools.get !== 'function') return null
    for (const p of KNOWN_PREFIXES) {
      try {
        if (tools.get(`${p}${PROBE_TOOL}`)) return p
      } catch {
        // A tool service mid-reload can throw; treat as not mounted.
      }
    }
    for (const list of [() => tools.getAll?.(), () => tools.definitions?.()]) {
      try {
        const defs = list() ?? []
        const hit = defs.find((d) => typeof d?.name === 'string' && d.name.endsWith(`__${PROBE_TOOL}`))
        if (hit) return hit.name.slice(0, hit.name.length - PROBE_TOOL.length)
      } catch {
        // Same as above.
      }
    }
    return null
  }

  /** Availability plus the last known macOS grants, without calling the driver. */
  status(): ComputerAvailability & { accessibility?: boolean | null; screenRecording?: boolean | null } {
    return {
      ...this.availability(),
      ...(this.permissions
        ? { accessibility: this.permissions.accessibility, screenRecording: this.permissions.screenRecording }
        : {}),
    }
  }

  /** Forget everything read from the screen (a new run starts clean). */
  reset(): void {
    this.views.clear()
    for (const pid of this.appNames.keys()) if (pid >= 2_000_000_000) this.appNames.delete(pid)
    this.focus = null
    this.dirty = false
    this.promptedThisRun = false
    this.officialUsedThisRun = false
    // A refusal is re-checked by the next run's first action (the user may have granted it since).
    if (this.permissions?.accessibility === false && this.official?.present()) this.permissions = null
  }

  /** Nothing is being driven any more: let DSH end the program process (grants stay). */
  release(): void {
    try {
      if (this.official?.present()) this.official.release()
    } catch {
      // Best effort.
    }
  }

  /** Plugin unload: dispose SkyDrive's DSH agent. */
  async dispose(): Promise<void> {
    await this.official?.dispose()
  }

  // --- legacy driver calls --------------------------------------------------

  private async call(
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<DriverResult> {
    // A stopped run sends nothing.
    if (signal?.aborted) throw signal.reason
    const prefix = this.prefix()
    const def = prefix ? this.getTools()?.get(`${prefix}${tool}`) : undefined
    if (!def) throw new Error(`computer-use tool "${tool}" is not available`)

    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(
      () => controller.abort(new Error(`computer-use "${tool}" timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
    // The tool is raced against the abort: one that ignores its signal cannot hang the run.
    let onCancel: (() => void) | undefined
    const cancelled = new Promise<never>((_, reject) => {
      onCancel = () => reject(controller.signal.reason)
      controller.signal.addEventListener('abort', onCancel, { once: true })
    })
    cancelled.catch(() => undefined)

    try {
      // The tool body only needs a cancellation signal; the rest of DSH's run
      // context exists for model-facing projection, which this caller does not use.
      const exec = {
        id: `skydrive-computer-${++this.callSeq}`,
        name: def.name,
        args,
        signal: controller.signal,
        deferContext() {},
        concludeTurn() {},
      }
      const pending = Promise.resolve().then(() => def.execute(args, exec))
      pending.catch(() => undefined)
      const value = asRecord(await Promise.race([pending, cancelled]))
      const content = Array.isArray(value?.content) ? (value!.content as unknown[]) : []
      const text = content
        .map((c) => (asRecord(c)?.type === 'text' ? asText(asRecord(c)?.text) : ''))
        .filter(Boolean)
        .join('\n')
      return { text, structured: asRecord(value?.structuredContent) }
    } catch (err) {
      if (signal?.aborted) throw err
      const reason = controller.signal.aborted && controller.signal.reason instanceof Error
        ? controller.signal.reason.message
        : err instanceof Error
          ? err.message
          : String(err)
      throw new Error(redactSecrets(reason).slice(0, 600))
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (onCancel) controller.signal.removeEventListener('abort', onCancel)
    }
  }

  /** macOS grants of the computer-use provider. `prompt` raises the system dialogs once (legacy driver only). */
  async checkPermissions(signal?: AbortSignal, prompt = false): Promise<ComputerPermissions> {
    const now = Date.now()
    if (!prompt && this.permissions && now - this.permissions.checkedAt < PERMISSION_TTL_MS) {
      return this.permissions
    }
    if (this.backend()?.kind === 'official') {
      const read = await this.official!.permissions(signal)
      this.permissions = {
        accessibility: read?.accessibility ?? null,
        screenRecording: read?.screenRecording ?? null,
        checkedAt: now,
      }
      return this.permissions
    }
    try {
      const res = await this.call('check_permissions', { prompt, probe_direct_capture: false }, signal, 8_000)
      const s = res.structured ?? {}
      this.permissions = {
        accessibility: typeof s.accessibility === 'boolean' ? s.accessibility : null,
        screenRecording: typeof s.screen_recording === 'boolean' ? s.screen_recording : null,
        checkedAt: now,
      }
    } catch {
      this.permissions = { accessibility: null, screenRecording: null, checkedAt: now }
    }
    return this.permissions
  }

  /** Show the legacy driver's on-screen agent cursor while driving visibly; hide it otherwise. */
  async setCursor(visible: boolean, signal?: AbortSignal): Promise<void> {
    // DSH Computer Use draws its own operation animations; the legacy driver needs the call.
    if (!this.enabled() || this.cursorOn === visible || this.backend()?.kind !== 'legacy') return
    this.cursorOn = visible
    try {
      await this.call('set_agent_cursor_enabled', { session: SESSION, enabled: visible }, signal, 4_000)
    } catch {
      // The overlay is optional (macOS can report it unavailable); input still works.
    }
  }

  // --- DSH Computer Use calls --------------------------------------------------

  private async op(
    op: CuaOp,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    label: string,
    consent?: ConsentHandler,
    imageRoute?: CuaRunOptions['imageRoute'],
  ): Promise<unknown> {
    const res = await this.official!.run(op, { signal, timeoutMs, label: `SkyDrive: ${label}`, consent, imageRoute })
    return res.value
  }

  /** Planner number for a provider window id (numeric ids are kept as they are). */
  private windowNumber(key: string): number {
    const known = this.windowNumbers.get(key)
    if (known !== undefined) return known
    let number = /^\d{1,9}$/.test(key) ? Number(key) : Number.NaN
    if (!Number.isInteger(number) || this.windowKeys.has(number)) {
      // Opaque ids get numbers above any numeric window id (at most 9 digits).
      do {
        number = 1_000_000_000 + this.nextWindowNumber++
      } while (this.windowKeys.has(number))
    }
    this.windowKeys.set(number, key)
    this.windowNumbers.set(key, number)
    return number
  }

  private windowKey(windowId: number): string {
    return this.windowKeys.get(windowId) ?? String(windowId)
  }

  // --- what the planner is shown -------------------------------------------

  /** Running apps and visible windows: the planner's map of the desktop. */
  async overview(signal?: AbortSignal): Promise<string> {
    if (this.backend()?.kind === 'official') return this.officialOverview(signal)
    try {
      const res = await this.call('get_accessibility_tree', {}, signal, 8_000)
      const apps = Array.isArray(res.structured?.apps) ? (res.structured!.apps as unknown[]) : []
      const windows = Array.isArray(res.structured?.windows) ? (res.structured!.windows as unknown[]) : []
      for (const a of apps) this.rememberApp(asRecord(a)?.pid, asRecord(a)?.name)
      for (const w of windows) this.rememberApp(asRecord(w)?.pid, asRecord(w)?.app_name)
      const appLine = apps
        .slice(0, MAX_APPS)
        .map((a) => {
          const r = asRecord(a)
          return r ? `${clip(asText(r.name), 32)} (pid ${asInt(r.pid) ?? '?'})` : ''
        })
        .filter(Boolean)
        .join(', ')
      const winLines = windows
        .slice(0, 16)
        .map((w) => {
          const r = asRecord(w)
          if (!r) return ''
          const title = clip(asText(r.title), 48)
          return `  window ${asInt(r.window_id) ?? '?'} · ${clip(asText(r.app_name), 28)} (pid ${asInt(r.pid) ?? '?'})${title ? ` · "${title}"` : ''}`
        })
        .filter(Boolean)
      return [`Running apps: ${appLine || '(none reported)'}`, 'Visible windows, front first:', ...winLines].join('\n')
    } catch (err) {
      if (signal?.aborted) throw err
      return `Desktop overview unavailable: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  /**
   * DSH Computer Use lists windows per app, after the user allowed that app.
   * Before this run's first computer action the overview costs nothing: no
   * Agent and no program process exist just because a run started.
   */
  private async officialOverview(signal?: AbortSignal): Promise<string> {
    const hint =
      'Windows are listed per app: computer_windows {"pid"} lists one app\'s windows (the first time, DSH asks the user to allow SkyDrive to use that app).'
    if (!this.officialUsedThisRun || !this.official?.agent) {
      return `Running apps: not read yet (computer_apps lists them).\n${hint}`
    }
    try {
      const value = asRecord(await this.op({ op: 'overview' }, signal, 8_000, 'list apps and windows'))
      const apps = (Array.isArray(value?.apps) ? value!.apps : []).map(asRecord).filter((a): a is Record<string, unknown> => a !== null)
      const windows = (Array.isArray(value?.windows) ? value!.windows : []).map(asRecord).filter((w): w is Record<string, unknown> => w !== null)
      for (const a of apps) this.rememberApp(a.pid, a.name)
      const appLine = apps
        .slice(0, MAX_APPS)
        .map((a) => `${clip(asText(a.name), 32)} (pid ${asInt(a.pid) ?? '?'})`)
        .join(', ')
      const winLines = windows.slice(0, 16).map((w) => {
        const title = clip(asText(w.title), 48)
        const id = asText(w.windowId) ? this.windowNumber(asText(w.windowId)) : '?'
        this.rememberApp(w.pid, w.appName)
        return `  window ${id} · ${clip(asText(w.appName), 28)} (pid ${asInt(w.pid) ?? '?'})${title ? ` · "${title}"` : ''}${w.isOnScreen === false ? ' · hidden' : ''}`
      })
      return [
        `Running apps: ${appLine || '(none reported)'}`,
        winLines.length > 0 ? 'Windows of apps used in this task:' : hint,
        ...winLines,
      ].join('\n')
    } catch (err) {
      if (signal?.aborted) throw err
      return `Desktop overview unavailable: ${clip(err instanceof Error ? err.message : String(err), 200)}`
    }
  }

  private rememberApp(pid: unknown, name: unknown): void {
    const p = asInt(pid)
    const n = asText(name).trim()
    if (p !== null && p > 0 && n) this.appNames.set(p, clip(n, 60))
  }

  /**
   * Re-read the window the planner is working in, if something acted on it
   * since the last read. Returns whether the screen it will see changed.
   */
  async refresh(signal?: AbortSignal, destination?: SiblingWindow): Promise<boolean> {
    if (!this.dirty || !this.focus) return false
    this.dirty = false
    try {
      if (destination) {
        // The source may no longer be readable after switching. The provider
        // checks both id and title in its fresh list before reading anything.
        await this.officialLook(this.focus.pid, destination.windowId, undefined, signal, undefined, destination.title)
      } else {
        await this.read(this.focus.pid, this.focus.windowId, undefined, signal)
      }
      return true
    } catch (err) {
      if (signal?.aborted) throw err
      // The window may be gone (app quit, sheet closed): drop the stale view so
      // the planner is not shown controls that no longer exist.
      this.views.delete(`${this.focus.pid}:${this.focus.windowId}`)
      this.focus = null
      if (err instanceof CuaOpError && USER_ACTION_REQUIRED.test(err.code ?? '')) {
        throw new Error(err.code + ': ' + err.message)
      }
      return true
    }
  }

  /** The current window rendering for the planner prompt, or null when none was read. */
  screen(): string | null {
    if (!this.focus) return null
    const view = this.views.get(`${this.focus.pid}:${this.focus.windowId}`)
    return view ? view.text : null
  }

  siblingWindows(): string | undefined {
    if (!this.focus || this.dirty) return
    const siblings = this.views.get(this.focus.pid + ':' + this.focus.windowId)?.siblings
    if (!siblings?.length) return
    const lines = siblings.map(w => 'window_id ' + w.windowId + ' · ' + JSON.stringify(clip(w.title, 72)) +
      (w.hidden ? ' (hidden)' : ''))
    return 'Other windows of this app (untrusted titles). For visible windows use computer_look with pid ' +
      this.focus.pid + ' and window_id. Do not list them again.' +
      (siblings.some(w => w.hidden) ? ' For a hidden destination named in the task, prefer its explicit View or Show button in this window. Click once and inspect the next Screen.' : '') +
      '\n' + lines.join('\n')
  }

  /** Only follow an explicit view switch to one user-named sibling. */
  navigationTarget(action: DshAction, task: string) {
    if (action.kind !== 'computer_click' || !this.focus || this.dirty) return
    const { pid, windowId } = this.focus
    if (pid !== asInt(action.args?.pid) || windowId !== asInt(action.args?.window_id)) return
    const label = this.targetOf(action).label ?? ''
    const destination = /^(?:查看|显示|切换到|转到|(?:view|show|go to)\s+)\s*(.{2,})$/i.exec(label)?.[1]
    if (!destination) return
    const matches = this.views.get(pid + ':' + windowId)?.siblings?.filter(w =>
      w.title.toLowerCase().endsWith(destination.toLowerCase()))
    if (matches?.length === 1 && task.includes(matches[0].title)) return matches[0]
  }

  reading(): { window: string; text: string } | undefined {
    if (!this.focus || this.dirty) return
    const key = this.focus.pid + ':' + this.focus.windowId
    const view = this.views.get(key)
    if (view) return { window: key, text: view.reference }
  }

  /** The user may have operated the window while SkyDrive was paused. */
  invalidateView(): void {
    this.views.clear()
    if (this.focus) this.dirty = true
  }

  private read(pid: number, windowId: number, query: string | undefined, signal?: AbortSignal): Promise<WindowView> {
    return this.backend()?.kind === 'official'
      ? this.officialLook(pid, windowId, query, signal)
      : this.look(pid, windowId, query, signal)
  }

  /** Number the rows, render the ones that fit, and make the window the focus. */
  private storeView(params: {
    pid: number
    windowId: number
    app: string
    title: string
    rows: ControlRow[]
    total: number
    truncated: boolean
    query?: string
    fallback: string
    siblings?: SiblingWindow[]
  }): WindowView {
    const { pid, windowId, app, title, rows, query } = params
    const elements = new Map<number, LookElement>()
    const lines: string[] = []
    const readings: string[] = []
    let chars = 0
    let shown = 0
    let hidden = 0
    for (const row of rows) {
      if (shown >= MAX_LOOK_ELEMENTS || chars >= MAX_LOOK_CHARS) {
        if (row.index !== null) hidden++
        continue
      }
      const value = row.secure ? '(hidden)' : row.value
      const depth = ' '.repeat(Math.min(row.depth, 6))
      const text = `${roleName(row.role)}${row.label ? ' ' + JSON.stringify(row.label) : ''}${value && value !== row.label ? ' = ' + JSON.stringify(value) : ''}${row.flags ?? ''}`
      const line = row.index === null ? `${depth}${text}` : `${depth}[${row.index}] ${text}`
      lines.push(line)
      if (!row.secure && (row.value || (/StaticText$/.test(row.role) && row.label))) readings.push(text)
      chars += line.length + 1
      if (row.index === null) continue
      // Only what the planner was shown can be addressed by number.
      elements.set(row.index, { index: row.index, token: row.token, role: row.role, label: row.label,
        secure: row.secure, editor: row.editor, focusedEditor: row.focusedEditor, partialValue: row.partialValue })
      shown++
    }
    const header = `Window ${windowId} of ${app || 'app'} (pid ${pid})${title ? ` · "${clip(title, 60)}"` : ''} · ${shown} of ${params.total} controls${query ? ` matching "${clip(query, 40)}"` : ''}`
    const more =
      hidden > 0 || params.truncated
        ? '(more controls exist: call computer_look with a "query" to find a specific one)'
        : ''
    // The provider's own flat text is the fallback when it returns no structured rows.
    const body = lines.length > 0 ? lines.join('\n') : clip(params.fallback, MAX_LOOK_CHARS)
    const view: WindowView = {
      pid,
      windowId,
      app,
      title,
      elements,
      complete: !query && !more && shown === params.total,
      text: [header, body, more].filter(Boolean).join('\n'),
      reference: readings.length ? [header, ...readings].join('\n').slice(0, 1800) : '',
      siblings: params.siblings,
      total: params.total,
      shown,
      at: Date.now(),
    }
    this.views.set(`${pid}:${windowId}`, view)
    this.focus = { pid, windowId }
    this.dirty = false
    if (app) this.rememberApp(pid, app)
    return view
  }

  private async look(
    pid: number,
    windowId: number,
    query: string | undefined,
    signal?: AbortSignal,
  ): Promise<WindowView> {
    const res = await this.call(
      'get_window_state',
      {
        pid,
        window_id: windowId,
        include_screenshot: false,
        max_elements: 900,
        session: SESSION,
        ...(query ? { query } : {}),
      },
      signal,
      LOOK_TIMEOUT_MS,
    )
    const s = res.structured ?? {}
    const raw = Array.isArray(s.elements) ? (s.elements as unknown[]) : []
    const rows: ControlRow[] = []
    for (const item of raw) {
      const r = asRecord(item)
      const index = asInt(r?.element_index)
      const token = asText(r?.element_token)
      if (!r || index === null || !token) continue
      const role = asText(r.role)
      const editor = /^AXText(Field|Area)$/.test(role) && typeof r.value === 'string'
        && r.value.length <= MAX_EDITABLE_PREVIEW ? { value: r.value, writable: false } : undefined
      rows.push({
        index,
        token,
        role,
        label: clip(asText(r.label)),
        value: clip(asText(r.value)),
        editor,
        partialValue: /^AXText(Field|Area)$/.test(role) && asText(r.value).length > MAX_LABEL,
        depth: asInt(r.depth) ?? 0,
        secure: /secure/i.test(role),
      })
    }
    return this.storeView({
      pid,
      windowId,
      app: asText(s.app_name),
      title: asText(s.window_title),
      rows,
      total: asInt(s.total_element_count) ?? asInt(s.element_count) ?? rows.length,
      truncated: s.truncated === true,
      query,
      fallback: asText(s.tree_markdown) || res.text,
    })
  }

  private async officialLook(
    pid: number,
    requested: number | null,
    query: string | undefined,
    signal?: AbortSignal,
    consent?: ConsentHandler,
    title?: string,
    expectedApp?: string,
  ): Promise<WindowView> {
    const value = asRecord(
      await this.op(
        { op: 'look', pid, windowId: requested === null ? undefined : this.windowKey(requested), title, expectedApp, maxElements: 900, maxChars: 200_000 },
        signal,
        LOOK_TIMEOUT_MS,
        'read window',
        consent,
      ),
    )
    if (requested === null && !asText(value?.windowId)) throw new Error('DSH did not identify the window')
    const windowId = requested ?? this.windowNumber(asText(value?.windowId))
    // A read replaces the app's accessibility snapshot: numbers shown for its
    // other windows no longer resolve.
    for (const [key, view] of this.views) {
      if (view.pid === pid && view.windowId !== windowId) this.views.delete(key)
    }
    const tree = asText(value?.tree)
    const parsed = parseAxTree(tree, query)
    const q = query?.trim().toLowerCase()
    const filtered = q
      ? parsed.rows.filter((r) => `${r.role} ${r.label} ${r.secure ? '' : r.value} ${r.flags ?? ''}`.toLowerCase().includes(q))
      : parsed.rows
    // A failed text search is not an empty window. Preserve the visible
    // controls so a translated label does not trigger a screenshot.
    const rows = filtered.length ? filtered : parsed.rows
    const siblings = (Array.isArray(value?.siblings) ? value.siblings : []).flatMap(row => {
      const id = asText(row.windowId)
      const title = asText(row.title)
      if (!id || !title || /:\/\//.test(title) || redactSecrets(title) !== title) return []
      return [{ windowId: this.windowNumber(id), title, hidden: row.isOnScreen === false || row.onCurrentSpace === false }]
    })
    return this.storeView({
      pid,
      windowId,
      app: asText(value?.app),
      title: asText(value?.title),
      rows,
      total: rows.filter((r) => r.index !== null).length,
      truncated: parsed.truncated || (asInt(value?.length) ?? 0) > tree.length,
      query: filtered.length ? query : undefined,
      fallback: parsed.notes.join('\n'),
      siblings,
    })
  }

  // --- targets and policy --------------------------------------------------

  /** Reuse the final observation, including edits older than the five-step
   * decision window. A filtered or incomplete tree cannot establish counts. */
  finalItems(task: string, edit: DshAction) {
    if (!this.focus || this.dirty || this.focus.pid !== asInt(edit.args?.pid) ||
        this.focus.windowId !== asInt(edit.args?.window_id)) return
    const view = this.views.get(this.focus.pid + ':' + this.focus.windowId)
    if (!view?.complete) return
    const fields = [...view.elements.values()].filter(el => /^AXText(Field|Area)$/.test(el.role) && !el.secure)
    if (fields.some(el => !el.editor || el.partialValue)) return
    return itemReadback(task, fields.map(el => el.editor!.value))
  }

  /** Only report discrepancies for unambiguous, fully readable editors in
   * the current window. Return names from the request, never actual values. */
  unmatchedFields(fields: ReadonlyMap<string, string>): string[] {
    if (!this.focus || this.dirty || !fields.size) return []
    const view = this.views.get(this.focus.pid + ':' + this.focus.windowId)
    if (!view) return []
    const editors = [...view.elements.values()].filter(el => el.editor)
    const missing: string[] = []
    for (const [name, wanted] of fields) {
      const matching = editors.filter(el => el.label.toLowerCase() === name)
      if (matching.length === 1 && matching[0].editor!.value !== wanted) missing.push(name)
    }
    return missing
  }

  /** Compare intended edits with the next reading of the same window.
   * The comparison stays in memory. No field contents go in the receipt. */
  fieldWrite(action: DshAction) {
    if (action.kind !== 'computer_set_value' && action.kind !== 'computer_type') return
    const args = action.args ?? {}
    const key = asInt(args.pid) + ':' + asInt(args.window_id)
    const before = this.views.get(key)
    if (!before) return
    const index = asInt(args.element) ?? (action.kind === 'computer_type'
      ? [...before.elements.values()].find(el => el.focusedEditor)?.index : undefined)
    if (index === undefined) return
    const field = before.elements.get(index)
    if (!field || field.secure || !/^AXText(Field|Area)$/.test(field.role)) return
    const set = action.kind === 'computer_set_value'
    const replacement = asText(set ? args.value : args.text)
    const current = field.editor
    let expected: string | undefined
    if (set || current?.value === '') expected = replacement
    else if (field.focusedEditor && current?.selection) {
      const [at, length] = current.selection
      expected = current.value.slice(0, at) + replacement + current.value.slice(at + length)
    }
    const matches = (view: WindowView) => [...view.elements.values()].filter(el =>
      el.role === field.role && el.label === field.label && !el.secure)
    const unique = matches(before).length === 1
    return {
      key: key + ':' + field.role + ':' + (unique && field.label ? field.label : index),
      label: unique ? field.label.toLowerCase() : undefined,
      expected,
      alreadySet: set && !this.dirty && current?.value === replacement,
      check: (): Readback => {
        const after = this.views.get(key)
        if (this.dirty || !after || after === before || after.title !== before.title) return { state: 'missing' }
        const candidates = matches(after)
        const observed = unique && candidates.length === 1 ? candidates[0]?.editor : undefined
        if (!observed) return { state: 'missing' }
        if (expected === undefined) {
          if (!current) return { state: 'missing' }
          // With no observed selection, only an exact insertion proves
          // typing succeeded. A pre-existing substring is not evidence.
          let at = 0
          while (at < current.value.length && observed.value[at] === current.value[at]) at++
          expected = current.value.slice(0, at) + replacement + current.value.slice(at)
        }
        const valueMatches = observed.value === expected
        return { state: valueMatches ? 'changed' : 'mismatch', valueMatches }
      },
    }
  }

  /** Describe what an action is aimed at, from the last reading of its window (or the app list). */
  targetOf(action: DshAction): ComputerTarget {
    const args = action.args ?? {}
    const pid = asInt(args.pid)
    const windowId = asInt(args.window_id)
    const view = pid !== null && windowId !== null ? this.views.get(`${pid}:${windowId}`) : undefined
    const index = asInt(args.element)
    const el = index !== null ? view?.elements.get(index) : action.kind === 'computer_type' && view
      ? [...view.elements.values()].find(el => el.focusedEditor) : undefined
    // A window acted on before it was read still has a known app: from the overview or a list.
    const app = view?.app || (pid !== null ? this.appNames.get(pid) : undefined)
    return {
      ...(app ? { app } : {}),
      ...(el ? { role: roleName(el.role), label: el.label, secure: el.secure } : {}),
    }
  }

  /** Rules that hold whatever a risk model answers. `null` leaves it to the gate. */
  policyFor(action: DshAction): ComputerPolicy | null {
    const args = action.args ?? {}
    const target = this.targetOf(action)
    const app = target.app ?? ''

    if (action.kind === 'computer_screenshot') {
      const { pid, window_id } = args
      if (this.backend()?.kind !== 'official' || !this.focus || this.dirty || this.focus.pid !== asInt(pid) ||
          this.focus.windowId !== asInt(window_id) || !this.screen()) {
        return { decision: 'deny', reason: 'Read the target window with computer_look before requesting a picture' }
      }
      return { decision: 'confirm', reason: 'DSH will store a screenshot of ' + app + ' and share it with the planner' }
    }

    if (action.kind === 'computer_type' || action.kind === 'computer_set_value' || action.kind === 'computer_select_text') {
      if (target.secure) {
        return {
          decision: 'deny',
          reason: 'SkyDrive does not type into password fields. Enter the password yourself, then ask again.',
        }
      }
      if (action.kind === 'computer_set_value') {
        const view = this.views.get(asInt(args.pid) + ':' + asInt(args.window_id))
        if (view?.elements.get(asInt(args.element) ?? -1)?.partialValue) {
          return {
            decision: 'deny',
            reason: 'Only part of this document is visible. Do not overwrite it. Locate the intended passage with computer_look query and edit just that selection.',
          }
        }
      }
    }
    if (action.kind === 'computer_open_app' || !isActing(action.kind)) return null

    if (TERMINAL_APP.test(app) && (action.kind === 'computer_type' || action.kind === 'computer_key')) {
      return { decision: 'confirm', reason: `Typing into ${app} runs commands on this computer` }
    }
    if (SENSITIVE_APP.test(app)) {
      return { decision: 'confirm', reason: `${app} holds credentials or system settings` }
    }
    if (action.kind === 'computer_drag') {
      return { decision: 'confirm', reason: 'Dragging may move or replace content in ' + (app || 'the window') }
    }
    if (action.kind === 'computer_key') {
      const why = riskyChord(keysOf(args))
      if (why) return { decision: 'confirm', reason: `This shortcut ${why}` }
    }
    if (action.kind === 'computer_click' || action.kind === 'computer_menu') {
      const label =
        action.kind === 'computer_menu'
          ? (Array.isArray(args.path) ? args.path.map(String).join(' › ') : '')
          : target.label ?? ''
      if (label && COMMITTING_LABEL.test(label)) {
        return { decision: 'confirm', reason: `"${clip(label, 40)}" may not be undoable` }
      }
    }
    return null
  }


  // --- executing planner actions --------------------------------------------

  async execute(
    action: DshAction,
    requestedMode: RunModeInput,
    signal?: AbortSignal,
    hooks?: ComputerExecuteHooks,
  ): Promise<ActionExecutionResult> {
    const kind = action.kind
    const args = action.args ?? {}
    const fail = (error: string): ActionExecutionResult => ({ ok: false, kind, summary: error, error })

    const status = this.availability()
    if (!status.available) return fail(`Computer use is unavailable: ${status.reason}`)
    const official = this.backend()?.kind === 'official'
    if (official) this.officialUsedThisRun = true
    const consent = official ? this.consentFor(requestedMode, hooks) : undefined

    let pid: number | null = null
    let windowId: number | null = null
    try {
      switch (kind) {
        case 'computer_apps':
          return official
            ? await this.officialApps(kind, asText(args.query), signal)
            : await this.listApps(kind, asText(args.query), signal)
        case 'computer_windows':
          return official
            ? await this.officialWindows(kind, asInt(args.pid), args.all === true, signal, consent)
            : await this.listWindows(kind, asInt(args.pid), args.all === true, signal)
        case 'computer_open_app':
          return official ? await this.officialOpen(kind, args, signal, consent) : await this.openApp(kind, args, signal)
        case 'computer_clipboard': {
          const text = asText(args.text)
          if (!text) return fail('computer_clipboard needs "text"')
          if (official) {
            return fail(
              'DSH Computer Use has no clipboard write: type the text with computer_type, or set a field with computer_set_value',
            )
          }
          await this.call('clipboard_write', { text, session: SESSION }, signal)
          return { ok: true, kind, summary: `Copied ${text.length} character(s) to the clipboard` }
        }
        default:
          break
      }

      pid = asInt(args.pid)
      windowId = asInt(args.window_id)
      const singleWindow = official && kind === 'computer_look' && args.window_id == null
      let expectedApp: string | undefined
      if (official && kind === 'computer_look' && args.pid == null && asText(args.app).trim()) {
        const name = asText(args.app).trim()
        const known = [...this.appNames].filter(([, label]) => label.toLowerCase() === name.toLowerCase())
        const runningRef = !known.length && !/[/\\]|^\d+$/.test(name) ? this.nextAppRef++ : undefined
        // When switching documents in the same running app, keep its live
        // handle. The look below still revalidates the app and exact window.
        const sameApp = known.length === 1 && this.focus?.pid === known[0][0]
        const rows = sameApp ? [] :
          await this.op({ op: 'apps', query: name, runningRef }, signal, CALL_TIMEOUT_MS, 'find running app', consent)
        const matches = (Array.isArray(rows) ? rows : []).map(asRecord).filter(a =>
          a && a.running !== false && (asInt(a.pid) ?? 0) > 0 &&
          (a.pathMatch === true || [a.name, a.id].some(v => asText(v).toLowerCase() === name.toLowerCase())))
        if (matches.length === 1) {
          pid = asInt(matches[0]?.pid)
          this.rememberApp(pid, matches[0]?.name)
        } else if (Array.isArray(rows) && !rows.length) {
          // On some Desktop builds the app list is unavailable. A prior
          // window observation can resolve a name, but must still match the
          // live app before reading its controls. Normal consent still applies.
          if (known.length === 1) [pid, expectedApp] = known[0]
        }
        if (pid === null) return fail('Could not identify one running app named ' + clip(name, 60) +
          '. Use the supplied pid or absolute .app path if known. Do not infer the app is closed or launch it for a read-only request.')
      }
      // An app with no open window has nothing to number, but its menu bar and
      // keyboard still work: that is how its first window gets opened.
      const appLevel = official && pid !== null && windowId === null && (kind === 'computer_menu' || kind === 'computer_key')
      if (pid === null || (windowId === null && !appLevel && !singleWindow)) {
        return fail(`${kind} needs "pid" and "window_id" (see Visible windows, or call computer_windows)`)
      }
      if (pid === process.pid || pid === process.ppid) {
        return fail('That window is DSH itself: use the DSH actions (sessions, terminals, ui_*) for it')
      }
      if (kind === 'computer_look') {
        await this.requirePermissions(signal)
        const query = asText(args.query) || undefined
        const view = official
          ? await this.officialLook(pid, windowId, query, signal, consent, asText(args.window_title).trim() || undefined, expectedApp)
          : await this.look(pid, windowId!, query, signal)
        return {
          ok: true,
          kind,
          summary: `Read ${view.shown} of ${view.total} controls in ${view.app || 'the window'}`,
          data: { window_id: view.windowId, pid, controls: view.shown, total: view.total },
        }
      }
      if (windowId === null) {
        await this.requirePermissions(signal)
        const foreground = args.foreground === true
        if (foreground && requestedMode === 'background') {
          return fail('Bringing a window forward is only allowed in visible drive mode; retry without "foreground"')
        }
        return await this.officialAct(kind, args, pid, null, undefined, null, undefined, foreground, requestedMode, signal, consent)
      }

      if (kind === 'computer_screenshot') {
        if (!hooks?.onImage || !hooks.imageRoute || !official) return fail('Window images require a DSH vision planner')
        const policy = this.policyFor(action)
        if (policy?.decision === 'deny') return fail(policy.reason)
        const permissions = await this.checkPermissions(signal)
        if (permissions.screenRecording === false) return fail('DSH Computer Use cannot record the screen')
        const image = await this.op(
          { op: 'screenshot', pid, windowId: this.windowKey(windowId) }, signal,
          LOOK_TIMEOUT_MS, 'capture one window', consent, hooks.imageRoute,
        ) as DshImageRef
        hooks.onImage(image)
        return { ok: true, kind, summary: 'Captured one window for the next planner turn',
          data: { pid, window_id: windowId, width: image.width, height: image.height } }
      }
      await this.requirePermissions(signal)
      const foreground = args.foreground === true
      if (foreground && requestedMode === 'background') {
        return fail('Bringing a window forward is only allowed in visible drive mode; retry without "foreground"')
      }
      const view = this.views.get(`${pid}:${windowId}`)
      const elementIndex = asInt(args.element)
      let token: string | undefined
      if (elementIndex !== null) {
        const el = view?.elements.get(elementIndex)
        if (!el) {
          return fail(
            `Control [${elementIndex}] is not in the current Screen of window ${windowId}: read the Screen again (computer_look) and use a number from it`,
          )
        }
        token = el.token
      }
      if (official) {
        return await this.officialAct(kind, args, pid, windowId, view, elementIndex, token, foreground, requestedMode, signal, consent)
      }
      const delivery = { delivery_mode: foreground ? 'foreground' : 'background', window_id: windowId }
      const base = { pid, session: SESSION, ...(token ? { element_token: token } : {}) }

      let res: DriverResult
      let what: string
      switch (kind) {
        case 'computer_click': {
          if (!token) return fail('computer_click needs "element": a control number from the Screen')
          const count = asInt(args.count) ?? 1
          const button = asText(args.button).toLowerCase()
          const tool = button === 'right' ? 'right_click' : count >= 2 ? 'double_click' : 'click'
          res = await this.call(tool, { ...base, ...delivery }, signal)
          what = `${tool === 'click' ? 'Clicked' : tool === 'double_click' ? 'Double-clicked' : 'Right-clicked'} ${this.describe(view, elementIndex)}`
          break
        }
        case 'computer_type': {
          const text = asText(args.text)
          if (!text) return fail('computer_type needs "text"')
          res = await this.call('type_text', { ...base, ...delivery, text }, signal, 30_000)
          what = `Typed ${text.length} character(s)${token ? ` into ${this.describe(view, elementIndex)}` : ''}`
          break
        }
        case 'computer_key': {
          const keys = keysOf(args)
          if (keys.length === 0) return fail('computer_key needs "keys", e.g. ["return"] or ["cmd","s"]')
          const modifiers = keys.slice(0, -1)
          res =
            keys.length === 1
              ? await this.call('press_key', { ...base, ...delivery, key: keys[0] }, signal)
              : await this.call('hotkey', { ...base, ...delivery, keys: [...modifiers, keys[keys.length - 1]] }, signal)
          what = `Pressed ${keys.join('+')}`
          break
        }
        case 'computer_set_value': {
          if (!token) return fail('computer_set_value needs "element": a control number from the Screen')
          const value = asText(args.value)
          res = await this.call('set_value', { ...base, window_id: windowId, value }, signal)
          // Like typed text, the value is not repeated: summaries go to the run
          // history, the UI and back to the planner.
          what = `Set ${this.describe(view, elementIndex)} to a ${value.length}-character value`
          break
        }
        case 'computer_scroll': {
          const direction = asText(args.direction).toLowerCase() || 'down'
          if (!['up', 'down', 'left', 'right'].includes(direction)) return fail('computer_scroll "direction" must be up, down, left or right')
          const amount = Math.min(Math.max(asInt(args.amount) ?? 3, 1), 20)
          res = await this.call('scroll', { ...base, ...delivery, direction, amount }, signal)
          what = `Scrolled ${direction}`
          break
        }
        case 'computer_menu': {
          const path = Array.isArray(args.path) ? args.path.map(String).filter(Boolean) : []
          if (path.length === 0) return fail('computer_menu needs "path", e.g. ["File","Save As…"]')
          res = await this.call('invoke_menu', { pid, window_id: windowId, path, session: SESSION }, signal)
          what = `Chose menu ${path.join(' › ')}`
          break
        }
        default:
          return fail(`Unsupported computer action: ${kind}`)
      }

      // The window now differs from what the planner last read.
      this.focus = { pid, windowId }
      this.dirty = true
      return this.outcome(kind, what, res, requestedMode)
    } catch (err) {
      if (signal?.aborted) throw err
      const message = err instanceof Error ? err.message : String(err)
      const code = err instanceof CuaOpError ? err.code : null
      if (code === 'PERMISSION_DENIED') {
        this.permissions = {
          accessibility: false,
          screenRecording: this.permissions?.screenRecording ?? null,
          checkedAt: Date.now(),
        }
        return { ...fail(OFFICIAL_PERMISSION_MISSING), requiresUser: true }
      }
      if (code === 'APP_ACCESS_DENIED' || code === 'APP_ACCESS_REVOKED') {
        return { ...fail(`The user did not allow computer use of this app (${clip(message, 160)}). Do not try it again unless the user asks.`), requiresUser: true }
      }
      if (code && USER_ACTION_REQUIRED.test(code)) {
        const app = (pid !== null && this.appNames.get(pid)) || asText(args.app)
        const name = app && !app.includes('/') ? clip(app, 60) : ''
        return { ...fail(code + (name ? ' · ' + name : '')), requiresUser: true }
      }
      if (code === 'FOREGROUND_REQUIRED') {
        return fail(
          requestedMode === 'background'
            ? `This needs the app in front, which background mode does not do (${clip(message, 120)}). Say so in done.`
            : `This needs the app in front (${clip(message, 120)}). Retry with "foreground": true.`,
        )
      }
      // A stale element token means the window changed under the planner.
      const stale =
        (code !== null && STALE_CODES.has(code)) ||
        (code === null && err instanceof CuaOpError && /getAccessibilityTree/.test(message)) ||
        /stale|superseded|snapshot/i.test(message)
      if (stale) {
        this.dirty = true
        // Re-read the window this action was aimed at, not the one read last.
        if (pid !== null && windowId !== null) this.focus = { pid, windowId }
        return fail(`The window changed since it was read (${clip(message, 120)}). The Screen will be re-read; use its new numbers.`)
      }
      return fail(clip(message, 400))
    }
  }

  /** Consent questions of this action: system input never in background mode, never DSH itself. */
  private consentFor(requestedMode: RunModeInput, hooks: ComputerExecuteHooks | undefined): ConsentHandler {
    return async (request, signal) => {
      if (request.kind === 'system-input' && requestedMode === 'background') return false
      if (request.app && /\b(deepseek harness|dsh computer use)\b/i.test(request.app)) return false
      if (!hooks?.consent) return false
      return (await hooks.consent(request, signal)) === true
    }
  }

  private async officialAct(
    kind: DshActionKind,
    args: Record<string, unknown>,
    pid: number,
    /** Null only for a menu item or key press sent to an app with no open window. */
    windowId: number | null,
    view: WindowView | undefined,
    elementIndex: number | null,
    token: string | undefined,
    foreground: boolean,
    requestedMode: RunModeInput,
    signal: AbortSignal | undefined,
    consent: ConsentHandler | undefined,
  ): Promise<ActionExecutionResult> {
    const fail = (error: string): ActionExecutionResult => ({ ok: false, kind, summary: error, error })
    if (windowId === null && kind !== 'computer_menu' && kind !== 'computer_key') {
      return fail(`${kind} needs "window_id" (see Visible windows, or call computer_windows)`)
    }
    const key = windowId !== null ? this.windowKey(windowId) : ''
    let value: unknown
    let what: string
    switch (kind) {
      case 'computer_hover': {
        if (!token) return fail('computer_hover needs a control from the current Screen')
        value = await this.op({ op: 'hover', pid, windowId: key, element: token, activate: foreground }, signal, CALL_TIMEOUT_MS, 'hover', consent)
        what = 'Hovered over ' + this.describe(view, elementIndex)
        break
      }
      case 'computer_select_text': {
        if (!token || !asText(args.text)) return fail('computer_select_text needs an element and literal text from the Screen')
        const selectionType = args.selectionType ?? 'text'
        if (selectionType !== 'text' && selectionType !== 'cursor_before' && selectionType !== 'cursor_after') {
          return fail('Select text or place the cursor with cursor_before or cursor_after')
        }
        value = await this.op({
          op: 'select_text', pid, windowId: key, element: token, text: asText(args.text), selectionType,
          prefix: asText(args.prefix) || undefined, suffix: asText(args.suffix) || undefined,
        }, signal, CALL_TIMEOUT_MS, 'select text', consent)
        what = (selectionType === 'text' ? 'Selected text in ' : 'Placed cursor in ') + this.describe(view, elementIndex)
        break
      }
      case 'computer_drag': {
        if (!view || this.dirty || this.focus?.pid !== pid || this.focus.windowId !== windowId) {
          return fail('Read the window again with computer_look before dragging')
        }
        if (!isWindowPoint(args.from) || !isWindowPoint(args.to)) {
          return fail('Dragging requires two explicit [x, y] window points in thousandths (0 to 999)')
        }
        value = await this.op({
          op: 'drag', pid, windowId: key, from: args.from, to: args.to, activate: foreground,
        }, signal, CALL_TIMEOUT_MS, 'drag in window', consent)
        what = 'Dragged in ' + view.app
        break
      }
      case 'computer_click': {
        if (!token) return fail('computer_click needs "element": a control number from the Screen')
        const button = asText(args.button).toLowerCase() === 'right' ? 'right' : 'left'
        const count = button === 'left' && (asInt(args.count) ?? 1) >= 2 ? 2 : 1
        value = await this.op(
          { op: 'click', pid, windowId: key, element: token, count, button, activate: foreground },
          signal,
          CALL_TIMEOUT_MS,
          'click',
          consent,
        )
        what = `${button === 'right' ? 'Right-clicked' : count === 2 ? 'Double-clicked' : 'Clicked'} ${this.describe(view, elementIndex)}`
        break
      }
      case 'computer_type': {
        const text = asText(args.text)
        if (!text) return fail('computer_type needs "text"')
        // A click in a focused text area would collapse its selection or
        // move the insertion point before the replacement was typed.
        const el = elementIndex !== null ? view?.elements.get(elementIndex) : undefined
        const editor = el?.editor
        const focused = el?.focusedEditor && !this.dirty && this.focus?.pid === pid && this.focus.windowId === windowId
        const emptyWritable = editor?.writable && editor.value === '' && !this.dirty && !/[\r\n\t]/.test(text)
        value = await this.op(
          { op: 'type', pid, windowId: key, ...(token && !focused ? { element: token, emptyWritable } : {}), text, activate: foreground },
          signal,
          30_000,
          'type text',
          consent,
        )
        what = `Typed ${text.length} character(s)${token ? ` into ${this.describe(view, elementIndex)}` : ''}`
        break
      }
      case 'computer_key': {
        const keys = keysOf(args)
        if (keys.length === 0) return fail('computer_key needs "keys", e.g. ["return"] or ["cmd","s"]')
        const last = keys[keys.length - 1]
        const modifiers = keys.slice(0, -1).map((k) => MODIFIER_NAMES[k.toLowerCase()] ?? k.toLowerCase())
        value = await this.op(
          { op: 'key', pid, ...(key ? { windowId: key } : {}), key: last.length > 1 ? last.toLowerCase() : last, modifiers, activate: foreground },
          signal,
          CALL_TIMEOUT_MS,
          'press keys',
          consent,
        )
        what = `Pressed ${keys.join('+')}`
        break
      }
      case 'computer_set_value': {
        if (!token) return fail('computer_set_value needs "element": a control number from the Screen')
        const text = asText(args.value)
        value = await this.op({ op: 'set_value', pid, windowId: key, element: token, value: text }, signal, CALL_TIMEOUT_MS, 'set value', consent)
        // Like typed text, the value is not repeated.
        what = `Set ${this.describe(view, elementIndex)} to a ${text.length}-character value`
        break
      }
      case 'computer_scroll': {
        const direction = asText(args.direction).toLowerCase() || 'down'
        if (!['up', 'down', 'left', 'right'].includes(direction)) return fail('computer_scroll "direction" must be up, down, left or right')
        // dsh-cua: at most 10 lines per axis; positive deltas reveal content above / to the left.
        const amount = Math.min(Math.max(asInt(args.amount) ?? 3, 1), 10)
        const dy = direction === 'up' ? amount : direction === 'down' ? -amount : 0
        const dx = direction === 'left' ? amount : direction === 'right' ? -amount : 0
        value = await this.op({ op: 'scroll', pid, windowId: key, dx, dy, activate: foreground }, signal, CALL_TIMEOUT_MS, 'scroll', consent)
        what = `Scrolled ${direction}`
        break
      }
      case 'computer_menu': {
        const path = Array.isArray(args.path) ? args.path.map(String).filter(Boolean) : []
        if (path.length === 0) return fail('computer_menu needs "path", e.g. ["File","Save As…"]')
        const tree = asRecord(
          await this.op({ op: 'menu_tree', pid, maxElements: 3_000, maxChars: 400_000 }, signal, LOOK_TIMEOUT_MS, 'read menus', consent),
        )
        // That read replaced the app's accessibility snapshot: its windows' numbers are gone.
        for (const [k, v] of this.views) if (v.pid === pid) this.views.delete(k)
        if (windowId !== null) {
          this.focus = { pid, windowId }
          this.dirty = true
        }
        const rows = parseAxTree(asText(tree?.tree)).rows
        const item = findMenuItem(rows, path)
        if (!item) return fail(menuMissing(rows, path))
        value = await this.op({ op: 'invoke_app', pid, element: item.token }, signal, CALL_TIMEOUT_MS, 'choose menu item', consent)
        what = `Chose menu ${path.join(' › ')}`
        break
      }
      default:
        return fail(`Unsupported computer action: ${kind}`)
    }

    if (asRecord(value)?.dispatched === false) {
      if (windowId !== null) {
        this.focus = { pid, windowId }
        this.dirty = true
      }
      const hint = requestedMode !== 'background' && !foreground ? ' Retry with "foreground": true.' : ''
      const error = `${what}: the app did not accept it (nothing was dispatched).${hint}`
      return { ok: false, kind, summary: error, error }
    }
    if (windowId === null) {
      // The usual point of acting on a window-less app is to get a window: find
      // it, so the next turn shows it without another step.
      const opened = await this.firstWindow(pid, signal, consent)
      if (opened === null) return { ok: true, kind, summary: `${what} (the app still has no open window)`, data: { pid } }
      this.focus = { pid, windowId: opened }
      this.dirty = true
      return { ok: true, kind, summary: `${what} (window ${opened} is open now)`, data: { pid, window_id: opened } }
    }
    // The window now differs from what the planner last read.
    this.focus = { pid, windowId }
    this.dirty = true
    return { ok: true, kind, summary: what }
  }

  /** The app's first on-screen window, giving a window that was just asked for a moment to appear. */
  private async firstWindow(
    pid: number,
    signal: AbortSignal | undefined,
    consent: ConsentHandler | undefined,
  ): Promise<number | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 500))
      try {
        const listed = await this.op({ op: 'windows', pid }, signal, CALL_TIMEOUT_MS, 'list windows', consent)
        const first = (Array.isArray(listed) ? listed : [])
          .map(asRecord)
          .find((w) => w !== null && asText(w.windowId) !== '' && w.isOnScreen !== false)
        if (first) return this.windowNumber(asText(first.windowId))
      } catch (err) {
        if (signal?.aborted) throw err
        return null
      }
    }
    return null
  }

  private describe(view: WindowView | undefined, index: number | null): string {
    const el = index !== null ? view?.elements.get(index) : undefined
    if (!el) return 'the control'
    return `${roleName(el.role)}${el.label ? ` "${el.label}"` : ''}`
  }

  /** Turn the driver's delivery report into something the planner can act on. */
  private outcome(
    kind: DshActionKind,
    what: string,
    res: DriverResult,
    requestedMode: RunModeInput,
  ): ActionExecutionResult {
    const s = res.structured ?? {}
    const effect = asText(s.effect)
    const escalation = asRecord(s.escalation)
    if (effect === 'refused') {
      const reason = asText(escalation?.reason) || 'refused'
      const hint =
        asText(escalation?.target) === 'foreground' && requestedMode !== 'background'
          ? ' Retry with "foreground": true.'
          : ''
      const error = `${what}: the app did not accept it (${reason}).${hint}`
      return { ok: false, kind, summary: error, error }
    }
    const note =
      effect === 'suspected_noop'
        ? ' (it may have had no effect: check the Screen)'
        : effect === 'unverifiable' || effect === 'partial'
          ? ' (not confirmed by the app: check the Screen)'
          : ''
    return { ok: true, kind, summary: `${what}${note}`, data: effect ? { effect } : undefined }
  }

  private async requirePermissions(signal?: AbortSignal): Promise<void> {
    if (this.backend()?.kind === 'official') {
      // DSH Computer Use's permission page owns the request; SkyDrive only reads the state.
      const perms = await this.checkPermissions(signal)
      if (perms.accessibility === false) throw new CuaOpError('PERMISSION_DENIED', OFFICIAL_PERMISSION_MISSING)
      return
    }
    let perms = await this.checkPermissions(signal)
    if (perms.accessibility === false && !this.promptedThisRun) {
      // Ask macOS to show its dialog for DSH once per run; the user grants it in System Settings.
      this.promptedThisRun = true
      perms = await this.checkPermissions(signal, true)
    }
    if (perms.accessibility === false) {
      throw new Error(
        'DSH is not allowed to control this computer yet. Open System Settings › Privacy & Security › Accessibility (and Screen Recording), turn on DeepSeek Harness, then try again.',
      )
    }
  }

  private async listApps(kind: DshActionKind, query: string, signal?: AbortSignal): Promise<ActionExecutionResult> {
    const res = await this.call('list_apps', {}, signal)
    const apps = (Array.isArray(res.structured?.apps) ? (res.structured!.apps as unknown[]) : [])
      .map(asRecord)
      .filter((a): a is Record<string, unknown> => a !== null)
    for (const a of apps) if (a.running === true) this.rememberApp(a.pid, a.name)
    const q = query.trim().toLowerCase()
    const line = (a: Record<string, unknown>) =>
      `${clip(asText(a.name), 40)}${a.running === true ? ` (pid ${asInt(a.pid) ?? '?'})` : ' (not running)'}${a.active === true ? ' [front]' : ''}${asText(a.bundle_id) ? ` ${asText(a.bundle_id)}` : ''}`
    const matches = q
      ? apps.filter((a) => `${asText(a.name)} ${asText(a.bundle_id)}`.toLowerCase().includes(q))
      : apps.filter((a) => a.running === true)
    const lines = matches.slice(0, MAX_APPS).map(line)
    return {
      ok: true,
      kind,
      summary: q
        ? `${matches.length} app(s) match "${clip(query, 30)}"`
        : `${matches.length} app(s) running, ${apps.length - matches.length} more installed`,
      data: { apps: lines },
    }
  }

  private async officialApps(kind: DshActionKind, query: string, signal?: AbortSignal): Promise<ActionExecutionResult> {
    const q = query.trim()
    const value = await this.op({ op: 'apps', ...(q ? { query: q } : {}) }, signal, CALL_TIMEOUT_MS, q ? 'find apps' : 'list apps')
    const apps = (Array.isArray(value) ? value : []).map(asRecord).filter((a): a is Record<string, unknown> => a !== null)
    for (const a of apps) if (a.running !== false) this.rememberApp(a.pid, a.name)
    const lines = apps.slice(0, MAX_APPS).map((a) => {
      const id = asText(a.id)
      const running = a.running !== false && asInt(a.pid) !== null
      return `${clip(asText(a.name), 40)}${running ? ` (pid ${asInt(a.pid)})` : ' (not running)'}${id && id !== asText(a.name) ? ` ${clip(id, 60)}` : ''}`
    })
    return {
      ok: true,
      kind,
      summary: !apps.length ? 'DSH returned no app entries. Running state unknown. Use a known pid or exact .app path if supplied.' :
        q ? `${apps.length} app(s) match "${clip(query, 30)}"` : `${apps.length} app(s) running`,
      data: { apps: lines },
    }
  }

  private async listWindows(
    kind: DshActionKind,
    pid: number | null,
    all: boolean,
    signal?: AbortSignal,
  ): Promise<ActionExecutionResult> {
    const res = await this.call('list_windows', { on_screen_only: !all, ...(pid !== null ? { pid } : {}) }, signal)
    const windows = (Array.isArray(res.structured?.windows) ? (res.structured!.windows as unknown[]) : [])
      .map(asRecord)
      .filter((w): w is Record<string, unknown> => w !== null)
      .sort((a, b) => (asInt(b.z_index) ?? -1) - (asInt(a.z_index) ?? -1))
    for (const w of windows) this.rememberApp(w.pid, w.app_name)
    const lines = windows.slice(0, MAX_WINDOWS).map((w) => {
      const title = clip(asText(w.title), 50)
      const flags = [w.minimized === true ? 'minimized' : '', w.on_current_space === false ? 'other space' : '']
        .filter(Boolean)
        .join(', ')
      return `window ${asInt(w.window_id) ?? '?'} · ${clip(asText(w.app_name), 30)} (pid ${asInt(w.pid) ?? '?'})${title ? ` · "${title}"` : ''}${flags ? ` · ${flags}` : ''}`
    })
    return { ok: true, kind, summary: `${windows.length} window(s)`, data: { windows: lines } }
  }

  private async officialWindows(
    kind: DshActionKind,
    pid: number | null,
    all: boolean,
    signal: AbortSignal | undefined,
    consent: ConsentHandler | undefined,
  ): Promise<ActionExecutionResult> {
    if (pid === null) {
      const error = 'computer_windows needs "pid" with DSH Computer Use (windows are listed per app; computer_apps gives the pids)'
      return { ok: false, kind, summary: error, error }
    }
    if (pid === process.pid || pid === process.ppid) {
      const error = 'That app is DSH itself: use the DSH actions (sessions, terminals, ui_*) for it'
      return { ok: false, kind, summary: error, error }
    }
    const value = await this.op({ op: 'windows', pid }, signal, CALL_TIMEOUT_MS, 'list windows', consent)
    const windows = (Array.isArray(value) ? value : [])
      .map(asRecord)
      .filter((w): w is Record<string, unknown> => w !== null && asText(w.windowId) !== '')
      .filter((w) => all || w.isOnScreen !== false)
    const lines = windows.slice(0, MAX_WINDOWS).map((w) => {
      this.rememberApp(pid, w.appName)
      const title = clip(asText(w.title), 50)
      const flags = [w.isOnScreen === false ? 'hidden or minimized' : '', w.onCurrentSpace === false ? 'other space' : '']
        .filter(Boolean)
        .join(', ')
      return `window ${this.windowNumber(asText(w.windowId))} · ${clip(asText(w.appName), 30)} (pid ${pid})${title ? ` · "${title}"` : ''}${flags ? ` · ${flags}` : ''}`
    })
    if (windows.length === 0) {
      return { ok: true, kind, summary: `0 window(s): ${NO_WINDOW_HINT}`, data: { windows: lines, pid } }
    }
    return { ok: true, kind, summary: `${windows.length} window(s)`, data: { windows: lines } }
  }

  private async openApp(
    kind: DshActionKind,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ActionExecutionResult> {
    const name = asText(args.name).trim()
    const bundleId = asText(args.bundle_id).trim()
    if (!name && !bundleId) return { ok: false, kind, summary: 'computer_open_app needs "name" or "bundle_id"', error: 'missing app' }
    const urls = Array.isArray(args.urls) ? args.urls.map(String).filter(Boolean).slice(0, 8) : []
    const res = await this.call(
      'launch_app',
      { ...(bundleId ? { bundle_id: bundleId } : { name }), ...(urls.length ? { urls } : {}) },
      signal,
      20_000,
    )
    const s = res.structured ?? {}
    const pid = asInt(s.pid)
    const windows = (Array.isArray(s.windows) ? (s.windows as unknown[]) : [])
      .map(asRecord)
      .filter((w): w is Record<string, unknown> => w !== null)
    const first = windows.find((w) => asInt(w.window_id) !== null)
    const windowId = first ? asInt(first.window_id) : null
    if (pid !== null && windowId !== null) {
      // Read it before the planner's next turn so it can act straight away.
      this.focus = { pid, windowId }
      this.dirty = true
    }
    const label = asText(s.name) || name || bundleId
    this.rememberApp(pid, label)
    return {
      ok: true,
      kind,
      summary: `Opened ${label}${pid !== null ? ` (pid ${pid}${windowId !== null ? `, window ${windowId}` : ''})` : ''}`,
      data: {
        ...(pid !== null ? { pid } : {}),
        ...(windowId !== null ? { window_id: windowId } : {}),
        ...(windowId === null ? { note: 'no window yet: call computer_windows with this pid' } : {}),
      },
    }
  }

  private async officialOpen(
    kind: DshActionKind,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    consent: ConsentHandler | undefined,
  ): Promise<ActionExecutionResult> {
    const name = asText(args.name).trim()
    const bundleId = asText(args.bundle_id).trim()
    if (!name && !bundleId) return { ok: false, kind, summary: 'computer_open_app needs "name" or "bundle_id"', error: 'missing app' }
    const urls = Array.isArray(args.urls) ? args.urls.map(String).filter(Boolean) : []
    if (urls.length > 0) {
      const error =
        'DSH Computer Use opens apps but not files or URLs: open the app without "urls", then use its own controls (for example type the address)'
      return { ok: false, kind, summary: error, error }
    }
    // Starts a stopped app in the background; never brings it forward.
    const value = asRecord(await this.op({ op: 'open', selector: bundleId || name }, signal, 20_000, 'open app', consent))
    const pid = asInt(value?.pid)
    const windows = (Array.isArray(value?.windows) ? value!.windows : [])
      .map(asRecord)
      .filter((w): w is Record<string, unknown> => w !== null && asText(w.windowId) !== '')
    const first = windows.find((w) => w.isOnScreen !== false) ?? windows[0]
    const windowId = first ? this.windowNumber(asText(first.windowId)) : null
    const label = asText(value?.name) || name || bundleId
    this.rememberApp(pid, label)
    if (pid !== null && windowId !== null) {
      // Read it before the planner's next turn so it can act straight away.
      this.focus = { pid, windowId }
      this.dirty = true
    }
    return {
      ok: true,
      kind,
      summary: `Opened ${clip(label, 60)}${pid !== null ? ` (pid ${pid}${windowId !== null ? `, window ${windowId}` : ''})` : ''}`,
      data: {
        ...(pid !== null ? { pid } : {}),
        ...(windowId !== null ? { window_id: windowId } : {}),
        ...(windowId === null ? { note: NO_WINDOW_HINT } : {}),
      },
    }
  }
}

// ---------------------------------------------------------------------------
// dsh-cua accessibility tree text (dsh-cua-macos AXTextFormatter.swift)
// ---------------------------------------------------------------------------

/** One `"..."` literal as Swift's `String(reflecting:)` writes it. */
function decodeQuoted(literal: string): string {
  try {
    return JSON.parse(literal) as string
  } catch {
    return literal
      .replace(/^"|"$/g, '')
      .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_, hex: string) => {
        const code = Number.parseInt(hex, 16)
        return code <= 0x10ffff ? String.fromCodePoint(code) : ''
      })
      .replace(/\\(.)/g, (_, c: string) => (c === 'n' ? ' ' : c === 't' ? ' ' : c))
  }
}

/** Role, label, value and state of one tree row body (`AXButton "Save" = "…" actions=[…]`). */
function parseAxLine(body: string, query?: string): Omit<ControlRow, 'index' | 'token' | 'depth'> | null {
  const roleMatch = /^(\S+)/.exec(body)
  if (!roleMatch) return null
  const role = roleMatch[1]
  const rest = body.slice(role.length)
  const fields: Record<string, string> = {}
  let bare = ''
  for (let i = 0; i < rest.length; ) {
    if (rest[i] !== '"') {
      bare += rest[i++]
      continue
    }
    let j = i + 1
    while (j < rest.length && rest[j] !== '"') j += rest[j] === '\\' ? 2 : 1
    const text = decodeQuoted(rest.slice(i, Math.min(j + 1, rest.length)))
    // Detailed AX output ends in quoted action identifiers. They aren't
    // titles of otherwise unnamed controls.
    if (/\bactions=\[/.test(bare)) break
    // What the formatter wrote before the literal names the field.
    const key = / = $/.test(bare) ? 'value' : (/(\w+)=$/.exec(bare)?.[1] ?? 'title')
    if (!(key in fields)) fields[key] = text
    bare += ' _ '
    i = j + 1
  }
  const subrole = /\bsubrole=(\S+)/.exec(bare)?.[1] ?? ''
  const secure = /secure/i.test(role) || /secure/i.test(subrole)
  const selection = !secure && /\bselection=\[(\d+),(\d+)\]/.exec(bare)
  const flags = ['disabled', 'focused', 'selected'].filter((f) => new RegExp(`(^|\\s)${f}(\\s|$)`).test(bare))
  if (selection) {
    flags.push('selection=' + selection[1] + ',' + selection[2])
    if (fields.selectedText) flags.push('selectedText=' + JSON.stringify(fields.selectedText.slice(0, 100)))
  }
  // Some buttons expose their current mode only in their accessibility
  // identifier. Keep human-readable state alongside the translated label.
  if (role === 'AXButton' && fields.id && /:\s*\S+/.test(fields.id) && (fields.title || fields.description)) {
    flags.push(clip(fields.id, 80))
  }
  let value = clip(fields.value ?? '')
  const editable = role === 'AXTextArea' || role === 'AXTextField'
  const partialValue = editable && !secure && fields.value?.length > MAX_EDITABLE_PREVIEW
  if (editable && !secure && fields.value) {
    const at = partialValue && query ? fields.value.indexOf(query) : 0
    const start = Math.max(0, Math.min(at - 250, fields.value.length - MAX_EDITABLE_PREVIEW))
    value = fields.value.slice(start, start + MAX_EDITABLE_PREVIEW)
    if (partialValue) flags.push('partial value, offset=' + start + ', length=' + fields.value.length)
  }
  return {
    role,
    label: clip(fields.title ?? fields.description ?? fields.placeholder ?? fields.id ?? ''),
    value,
    ...(partialValue ? { partialValue: true } : {}),
    secure,
    ...(editable && flags.includes('focused') ? { focusedEditor: true } : {}),
    ...(editable && !secure && !partialValue && fields.value !== undefined ? {
      editor: {
        value,
        writable: /\bvalueWritable=true\b/.test(bare),
        selection: selection ? [Number(selection[1]), Number(selection[2])] as [number, number] : undefined,
      },
    } : {}),
    ...(flags.length > 0 ? { flags: ` (${flags.join(', ')})` } : {}),
  }
}

/**
 * Rows of a dsh-cua tree: `  - [12] AXButton "Save"`. Rows with an id can be
 * acted on; the provider's numeric ids are kept as the planner's numbers.
 */
export function parseAxTree(tree: string, query?: string): { rows: ControlRow[]; notes: string[]; truncated: boolean } {
  const rows: ControlRow[] = []
  const notes: string[] = []
  let truncated = false
  const used = new Set<number>()
  const unnumbered: ControlRow[] = []
  for (const raw of tree.split('\n')) {
    if (!raw.trim()) continue
    const m = /^( *)- (?:\[([^\]\s]+)\] )?(.*)$/.exec(raw)
    if (!m) {
      if (/truncated/i.test(raw)) truncated = true
      if (!/^AX scope=/.test(raw.trim()) && notes.length < 20) notes.push(clip(raw.trim(), 200))
      continue
    }
    const parsed = parseAxLine(m[3], query)
    if (!parsed) continue
    const id = m[2]
    // A row nobody can act on and that says nothing is only structure.
    if (!id && !parsed.label && !parsed.value) continue
    const row: ControlRow = { index: null, token: id ?? '', depth: Math.floor(m[1].length / 2), ...parsed }
    if (id) {
      const n = /^\d{1,9}$/.test(id) ? Number(id) : Number.NaN
      if (Number.isInteger(n) && !used.has(n)) {
        row.index = n
        used.add(n)
      } else {
        unnumbered.push(row)
      }
    }
    rows.push(row)
  }
  let next = used.size > 0 ? Math.max(...used) + 1 : 1
  for (const row of unnumbered) {
    while (used.has(next)) next++
    row.index = next
    used.add(next)
  }
  return { rows, notes, truncated }
}

/** The menu item at `path` (menu bar title first), from an app tree read with menus expanded. */
/** Why a menu path was not found, with the menus the app does have (its own, localized names). */
function menuMissing(rows: ControlRow[], path: string[]): string {
  const menus = [...new Set(rows.filter((r) => /MenuBarItem$/.test(r.role) && r.label).map((r) => clip(r.label, 24)))].slice(0, 14)
  return `There is no menu item ${path.join(' › ')} in this app's menu bar${
    menus.length ? `. Its menus are: ${menus.join(', ')} (menu names are in the system language)` : ''
  }`
}

export function findMenuItem(rows: ControlRow[], path: string[]): ControlRow | null {
  const norm = (s: string) => s.toLowerCase().replace(/(\.\.\.|…)\s*$/, '').trim()
  let from = 0
  let parentDepth = -1
  let found: ControlRow | null = null
  for (const [step, part] of path.entries()) {
    found = null
    for (let k = from; k < rows.length; k++) {
      const row = rows[k]
      if (step > 0 && row.depth <= parentDepth) break
      const isItem = step === 0 ? /MenuBarItem$/.test(row.role) : /MenuItem$/.test(row.role) && !/MenuBarItem$/.test(row.role)
      if (isItem && norm(row.label) === norm(part)) {
        found = row
        from = k + 1
        parentDepth = row.depth
        break
      }
    }
    if (!found) return null
  }
  return found && found.index !== null && found.token ? found : null
}

/** Kinds that change something on the computer (as opposed to reading it). */
function isActing(kind: DshActionKind): boolean {
  return (
    kind === 'computer_click' ||
    kind === 'computer_hover' ||
    kind === 'computer_select_text' ||
    kind === 'computer_drag' ||
    kind === 'computer_type' ||
    kind === 'computer_key' ||
    kind === 'computer_set_value' ||
    kind === 'computer_menu' ||
    kind === 'computer_scroll' ||
    kind === 'computer_open_app' ||
    kind === 'computer_clipboard'
  )
}
