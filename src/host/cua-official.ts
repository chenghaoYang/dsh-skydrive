/**
 * DSH's official Computer Use stack (`@deepseek-ai/dsh-cua`, DSH Desktop 0.3+),
 * driven the way DSH's own model-less frontend (`@deepseek-ai/dsh-cua-mcp`) does:
 *
 * - SkyDrive owns one Agent, created on the first computer action and disposed
 *   with the plugin. dsh-cua registers `cua_run_code` in that Agent's scope.
 * - Every request is one call of the Agent's `cua_run_code` with a FIXED
 *   program written here. What varies (pid, window, element, text, keys) is
 *   JSON-encoded into a string literal and parsed inside the program, so no
 *   planner or app text is ever evaluated as code.
 * - dsh-cua asks for application access (and system input) through DSH's
 *   User Questions waterfall. SkyDrive answers only its own Agent's questions,
 *   and only through the consent handler of the action in progress (the run's
 *   confirmation card); with no action in progress the answer is "deny".
 *
 * Nothing here imports `@deepseek-ai/*`: the services are read structurally,
 * so the plugin still loads on a DSH without them.
 */

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'

import { redactSecrets } from './redact.js'
import type { DshImageRef } from './dsh-llm-transport.js'

// ---------------------------------------------------------------------------
// DSH services (structural: only what this backend uses)
// ---------------------------------------------------------------------------

/** `@deepseek-ai/dsh-agent` Agent: the members this backend calls. */
export interface CuaAgentLike {
  readonly id: string
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  cancel?(cause: { kind: string }, options?: { keepInbox?: boolean }): void
  whenIdle?(): Promise<void>
}

export interface CuaAgentHandleLike {
  agent: CuaAgentLike
  dispose(): Promise<void>
}

/** `ctx.agents` (AgentRegistry). */
export interface CuaAgentsLike {
  create(options: {
    sessionId: string
    meta?: { cwd?: string; agentPreset?: string }
    agentOptions?: { readonly provider?: string; readonly model?: string }
    setup?: (agentCtx: unknown) => Promise<void>
  }): Promise<CuaAgentHandleLike>
  get?(id: string): CuaAgentLike | undefined
  withInitiator?<T>(agent: CuaAgentLike, operation: () => T): T
}

/** `ctx.agentPresets` (AgentPresetRegistry). */
export interface CuaAgentPresetsLike {
  resolve?(id?: string): Promise<{ id: string; broken?: string }>
  list?(): Promise<Array<{ id: string; broken?: string }>>
  mount(agentCtx: unknown, id?: string): Promise<unknown>
}

interface ToolContentLike {
  type?: string
  text?: string
  attachment?: DshImageRef
}

/** One settled call of `ctx.tools.execute()`. */
interface ToolExecutionResultLike {
  isError?: boolean
  value?: unknown
  content?: ToolContentLike[]
  error?: { message?: string; info?: { code?: string } }
}

/** `ctx.tools` (ToolsService, Desktop 0.3). */
export interface CuaToolsLike {
  get(name: string, scope?: unknown): { name: string; parameters?: unknown } | undefined
  execute(input: {
    calls: Array<{ type: 'tool-call'; id: string; name: string; arguments: string }>
    agent: CuaAgentLike
    signal: AbortSignal
  }): Promise<{ results: Array<{ callId?: string; result: ToolExecutionResultLike }> }>
}

/** `ctx.cuaPrograms`, published while dsh-cua's program runtime runs. */
export interface CuaProgramsLike {
  release(agent: CuaAgentLike): Promise<void>
}

/** `ctx.cuaAccess`: system permissions without an Agent. */
export interface CuaAccessLike {
  systemStatus(): Promise<unknown>
}

/** `ctx.computerUse`: the registered provider. */
export interface ComputerUseRegistryLike {
  readonly providerName?: string
}

/** The plugin context: optional services are read with `get()` when used. */
export interface CuaHostLike {
  get?: (name: string) => unknown
  on?: (event: string, listener: (...args: never[]) => unknown, prepend?: boolean) => () => unknown
  logger?: { warn?: (...args: unknown[]) => void; debug?: (...args: unknown[]) => void }
}

/** `@deepseek-ai/dsh-user-questions` request and answer (the fields used here). */
interface QuestionLike {
  id: string
  question?: string
  detail?: string
  options?: Array<{ label: string }>
  intent?: {
    kind?: string
    approve?: string
    reject?: string
    subject?: { name?: string }
  }
}

interface QuestionRequestLike {
  questions?: QuestionLike[]
  agent?: unknown
  signal?: AbortSignal
}

interface AnswerLike {
  answers: Array<{ id: string; selected: string[] }>
}

// ---------------------------------------------------------------------------
// Public surface used by ComputerBridge
// ---------------------------------------------------------------------------

export const OFFICIAL_PROVIDER = 'dsh-cua'
export const PROGRAM_TOOL = 'cua_run_code'
/** Prefix of the single line every program prints with its JSON result. */
export const RESULT_MARK = '@@skydrive-cua@@'
/** Question ids dsh-cua uses (dsh-cua/src/application-access.ts, system-input.ts). */
export const APP_ACCESS_QUESTION = 'cua-app-access'
export const SYSTEM_INPUT_QUESTION = 'cua-system-input'

/** Error codes after which the controls the planner was shown are no longer valid. */
export const STALE_CODES = new Set([
  'STALE_SNAPSHOT',
  'WINDOW_CHANGED',
  'SCREENSHOT_REQUIRED',
  'STALE_APP',
  'WINDOW_UNAVAILABLE',
  'WINDOW_NOT_FOUND',
])

/** Every request SkyDrive sends. Fields are data; the program text never changes. */
export type CuaOp =
  | { op: 'apps'; query?: string; runningRef?: number }
  | { op: 'overview' }
  | { op: 'windows'; pid: number }
  | { op: 'open'; selector: string }
  | { op: 'look'; pid: number; windowId?: string; title?: string; expectedApp?: string; maxElements: number; maxChars: number }
  | { op: 'screenshot'; pid: number; windowId: string }
  | { op: 'menu_tree'; pid: number; maxElements: number; maxChars: number }
  | { op: 'invoke_app'; pid: number; element: string }
  | { op: 'hover'; pid: number; windowId: string; element: string; activate: boolean }
  | { op: 'select_text'; pid: number; windowId: string; element: string; text: string; prefix?: string; suffix?: string; selectionType: 'text' | 'cursor_before' | 'cursor_after' }
  | { op: 'drag'; pid: number; windowId: string; from: [number, number]; to: [number, number]; activate: boolean }
  | {
      op: 'click'
      pid: number
      windowId: string
      element: string
      count: 1 | 2
      button: 'left' | 'right'
      activate: boolean
    }
  | { op: 'type'; pid: number; windowId: string; element?: string; text: string; activate: boolean; emptyWritable?: boolean }
  | { op: 'key'; pid: number; /** Absent for an app that has no open window. */ windowId?: string; key: string; modifiers: string[]; activate: boolean }
  | { op: 'set_value'; pid: number; windowId: string; element: string; value: string }
  | { op: 'scroll'; pid: number; windowId: string; dx: number; dy: number; activate: boolean }

export interface CuaOpResult {
  ok: boolean
  value?: unknown
  code?: string | null
  message?: string
}

/** A question dsh-cua asked for SkyDrive's Agent, reduced to what the user is shown. */
export interface ConsentRequest {
  kind: 'app-access' | 'system-input'
  /** Application name dsh-cua reports (untrusted text from the computer). */
  app?: string
  question: string
}

/** Decides one consent question; resolves true to approve. */
export type ConsentHandler = (request: ConsentRequest, signal?: AbortSignal) => Promise<boolean>

export interface CuaRunOptions {
  signal?: AbortSignal
  timeoutMs: number
  /** Short label shown in DSH's program row ("SkyDrive: read window"). */
  label: string
  /** Asked when dsh-cua needs the user's consent during this call; absent means deny. */
  consent?: ConsentHandler
  /** Only the confirmed screenshot call may supply a request-image target. */
  imageRoute?: { provider: string; model: string }
}

/** The provider failed in a way the planner can act on; `code` is dsh-cua's (e.g. STALE_SNAPSHOT). */
export class CuaOpError extends Error {
  readonly code: string | null
  constructor(code: string | null, message: string) {
    super(message)
    this.name = 'CuaOpError'
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// The fixed program
// ---------------------------------------------------------------------------

/**
 * The only program SkyDrive runs in `cua_run_code`. It reads its request from a
 * JSON string literal, dispatches on `op`, and prints one `RESULT_MARK` line.
 * App objects are kept in the Agent's program environment (`__skydriveCua`)
 * so the facade's per-app accessibility snapshot survives between calls.
 */
const PROGRAM_BODY = String.raw`
const S = (globalThis.__skydriveCua ??= { apps: new Map(), keyboard: null })
const MARK = ${JSON.stringify(RESULT_MARK)}
const done = (v) => { inspect(MARK + JSON.stringify(v)) }
const clip = (t, n) => (typeof t === 'string' && t.length > n ? t.slice(0, n) : t)
// Listing every app validates every process, and one odd row (seen live on
// macOS: a process reported with pid 0) rejects the whole list, with or without
// an empty query. A named search is not affected, so nothing here depends on
// the full list: it is a hint for the planner and may come back empty.
const running = async () => {
  try { return await cua.listApps() } catch (e) {
    // Desktop rejects an entire list for an invalid pid. An access
    // refusal, on the other hand, must not become another discovery call.
    if (!/pid/i.test(String(e && e.message))) throw e
    return []
  }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const app = async (pid) => {
  let found = S.apps.get(pid)
  if (!found && pid >= 2000000000) throw new Error('STALE_APP: Read the application by name again')
  if (!found) { found = await cua.getApp(String(pid)); S.apps.set(pid, found) }
  return found
}
const keyboard = async (target, windowId) => {
  if (S.keyboard === null) {
    try { S.keyboard = (await cua.getCapabilities()).keyboard ?? [] } catch { S.keyboard = [] }
  }
  return S.keyboard.includes('app') || !S.keyboard.includes('window') || !windowId ? target : await target.getWindow(windowId)
}
try {
  switch (a.op) {
    case 'apps': {
      let rows = a.query ? await cua.findApps(a.query) : await running()
      // macOS installation search skips apps launched from build directories.
      // If available, the running process list also covers those instances.
      if (a.query && !rows.length) {
        const name = a.query.toLowerCase()
        const live = await running()
        rows = live.filter(r => [r.displayName, r.id, r.identity].some(v => v && v.toLowerCase() === name))
        // macOS getApp checks running processes by exact name. Its launch
        // fallback uses the same installation index that just returned no
        // matches. Only a *named look*, never a listing, can ask for access.
        if (!live.length && a.runningRef && (await cua.getCapabilities()).platform === 'macos') {
          const target = await cua.getApp(a.query)
          S.apps.set(a.runningRef, target)
          return done({ ok: true, value: [{ name: a.query, pid: a.runningRef, running: true }] })
        }
      }
      return done({ ok: true, value: rows.map((r) => ({ name: r.displayName, id: r.id, pid: r.pid ?? null, running: r.isRunning,
        pathMatch: !!a.query && a.query === r.identity })) })
    }
    case 'overview': {
      const rows = await running()
      const windows = []
      for (const [pid, target] of [...S.apps].slice(0, 6)) {
        try {
          for (const w of await target.getWindows()) windows.push({ pid, windowId: w.windowId, appName: w.appName, title: w.title, isOnScreen: w.isOnScreen })
        } catch { S.apps.delete(pid) }
      }
      return done({ ok: true, value: { apps: rows.map((r) => ({ name: r.displayName, pid: r.pid ?? null })), windows } })
    }
    case 'windows': {
      const target = await app(a.pid)
      return done({ ok: true, value: await target.getWindows() })
    }
    case 'open': {
      // getApp wants a provider id, or an exact name it knows; a planner often
      // has another spelling ("Calculator" on a system that calls it "计算器"),
      // so resolve the words through discovery first.
      const wanted = a.selector.toLowerCase()
      const same = (r) => r.id === a.selector || r.identity === a.selector || String(r.displayName).toLowerCase() === wanted
      let selector = a.selector
      let found = []
      try { found = await cua.findApps(a.selector) } catch {}
      const exact = found.filter(same)
      const live = exact.filter((r) => r.isRunning)
      if (live.length > 1 || (!live.length && exact.length > 1)) {
        return done({ ok: false, code: 'AMBIGUOUS_APP', message: 'Several copies match. Ask which application path to use.' })
      }
      const pick = live[0] ?? exact[0] ?? (found.length === 1 ? found[0] : undefined)
      if (pick) selector = pick.identity ?? pick.id
      const target = await cua.getApp(selector)
      // The process id of what was just opened, from a named search (a stopped
      // app needs a moment to appear as running).
      const mine = (r) => r.pid != null && (pick && pick.identity ? r.identity === pick.identity : r.id === selector || r.identity === selector || same(r))
      let row
      for (let attempt = 0; attempt < 4 && !row; attempt++) {
        if (attempt > 0) await pause(350)
        try { row = (await cua.findApps(a.selector)).find(mine) } catch {}
      }
      if (!row) row = (await running()).find(mine)
      if (row) S.apps.set(row.pid, target)
      let windows = []
      try { windows = await target.getWindows() } catch {}
      return done({ ok: true, value: { pid: row ? row.pid : null, name: row ? row.displayName : a.selector, windows } })
    }
    case 'look': {
      const target = await app(a.pid)
      const windows = await target.getWindows()
      if (a.expectedApp && !windows.some(w => w.appName === a.expectedApp)) {
        return done({ ok: false, code: 'APP_UNAVAILABLE', message: 'The previously observed app is no longer at this process. No document read.' })
      }
      let matches = windows.filter((w) => a.windowId ? w.windowId === a.windowId : a.title ? w.title === a.title : w.isOnScreen !== false)
      if (a.title) {
        matches = matches.filter(w => w.title === a.title)
        if (matches.length !== 1) return done({ ok: false, code: 'AMBIGUOUS_WINDOW', message: 'Expected one window with the requested exact title. Check computer_windows. No document read.' })
      }
      // macOS can report a main window on another Space as hidden, alongside
      // untitled surfaces or an overlay literally named "Window".
      if (!a.windowId && !a.title && matches.length !== 1) {
        const titled = (matches.length ? matches : windows).filter(w => w.title && w.title.trim() && w.title !== 'Window')
        if (titled.length === 1 && titled[0].title === titled[0].appName &&
            (matches.length || titled[0].onCurrentSpace === false)) matches = titled
      }
      if (matches.length > 1) return done({ ok: false, code: 'AMBIGUOUS_WINDOW', message: 'Several windows are visible. Call computer_windows for pid ' + a.pid + ' and choose the requested one.' })
      const info = matches[0]
      if (!info) return done({ ok: false, code: a.windowId ? 'WINDOW_NOT_FOUND' : 'NO_VISIBLE_WINDOW', message: a.windowId ? 'Window ' + a.windowId + ' is not open in this app any more' : 'No visible window for pid ' + a.pid + '. Do not repeat this lookup.' })
      const w = await target.getWindow(info.windowId)
      const tree = await w.getAccessibilityTree({ maxElements: a.maxElements, details: true, showDiff: false })
      // getWindows was already needed to select the document. Surface
      // siblings so transfers don't have to click through the app again.
      const siblings = windows.filter(w => w.windowId !== info.windowId && w.title && w.title !== 'Window')
        .slice(0, 16).map(w => ({ windowId: w.windowId, title: w.title, isOnScreen: w.isOnScreen, onCurrentSpace: w.onCurrentSpace }))
      return done({ ok: true, value: { windowId: info.windowId, app: info.appName, title: info.title, siblings, tree: clip(tree, a.maxChars), length: tree.length } })
    }
    case 'screenshot': {
      const target = await app(a.pid)
      const w = await target.getWindow(a.windowId)
      const image = await w.getScreenshot()
      inspect(image)
      return done({ ok: true, value: { width: image.width, height: image.height } })
    }
    case 'menu_tree': {
      const target = await app(a.pid)
      const tree = await target.getAccessibilityTree({ includeMenus: true, maxElements: a.maxElements })
      return done({ ok: true, value: { tree: clip(tree, a.maxChars) } })
    }
    case 'invoke_app': {
      const target = await app(a.pid)
      return done({ ok: true, value: await target.invoke(a.element) })
    }
    case 'hover': {
      const target = await app(a.pid)
      if (a.activate) await target.activate()
      const w = await target.getWindow(a.windowId)
      return done({ ok: true, value: await w.mouseMove(a.element) })
    }
    case 'select_text': {
      const w = await (await app(a.pid)).getWindow(a.windowId)
      const options = { selectionType: a.selectionType }
      if (a.prefix) options.prefix = a.prefix
      if (a.suffix) options.suffix = a.suffix
      return done({ ok: true, value: await w.selectText(a.element, a.text, options) })
    }
    case 'drag': {
      const target = await app(a.pid)
      if (a.activate) await target.activate()
      const w = await target.getWindow(a.windowId)
      return done({ ok: true, value: await w.drag(a.from, a.to, { relative: true }) })
    }
    case 'click': {
      const target = await app(a.pid)
      if (a.activate) await target.activate()
      const w = await target.getWindow(a.windowId)
      if (a.button === 'left' && a.count === 1) {
        const pressed = await w.invoke(a.element)
        if (pressed.dispatched) return done({ ok: true, value: { ...pressed, route: 'invoke' } })
      }
      const options = {}
      if (a.button !== 'left') options.mouseButton = a.button
      if (a.count === 2) options.clickCount = 2
      return done({ ok: true, value: { ...(await w.click(a.element, options)), route: 'click' } })
    }
    case 'type': {
      const target = await app(a.pid)
      if (a.activate) await target.activate()
      if (a.element !== undefined) {
        const w = await target.getWindow(a.windowId)
        try {
          const focus = await w.click(a.element)
          if (focus.dispatched === false) return done({ ok: true, value: focus })
        } catch (e) {
          // A new inline editor may be writable before it has a frame.
          // Setting an empty field is equivalent to typing into it. Never
          // replace existing text or type at an unknown focus after failure.
          if (!a.emptyWritable || !/Element has no pointer bounds/i.test(e.message)) throw e
          return done({ ok: true, value: await w.setValue(a.element, a.text) })
        }
      }
      return done({ ok: true, value: await (await keyboard(target, a.windowId)).typeText(a.text) })
    }
    case 'key': {
      const target = await app(a.pid)
      if (a.activate) await target.activate()
      return done({ ok: true, value: await (await keyboard(target, a.windowId)).pressKey(a.key, a.modifiers) })
    }
    case 'set_value': {
      const target = await app(a.pid)
      return done({ ok: true, value: await (await target.getWindow(a.windowId)).setValue(a.element, a.value) })
    }
    case 'scroll': {
      const target = await app(a.pid)
      if (a.activate) await target.activate()
      const w = await target.getWindow(a.windowId)
      return done({ ok: true, value: await w.scroll({ x: 500, y: 500, relative: true, deltaLinesX: a.dx, deltaLinesY: a.dy }) })
    }
    default:
      return done({ ok: false, code: 'BAD_OP', message: 'unknown request' })
  }
} catch (e) {
  const message = String((e && e.message) || e)
  const code = (e && typeof e.code === 'string' && e.code) || (e && e.info && typeof e.info.code === 'string' && e.info.code) || ((/^([A-Z][A-Z0-9_]{2,}):/.exec(message) || [])[1]) || null
  if (typeof a.pid === 'number' && code && /^(STALE_APP|APP_ACCESS_REVOKED|APP_ACCESS_REQUIRED|APP_UNAVAILABLE|APPLICATION_UNAVAILABLE)$/.test(code)) S.apps.delete(a.pid)
  return done({ ok: false, code, message: message.slice(0, 800) })
}
`

/**
 * The complete program for one request: the fixed body above, wrapped in an
 * async function whose single argument is the request parsed from a JSON
 * string literal. `JSON.stringify` twice yields a JS string literal that can
 * hold any text without ever leaving the literal.
 */
export function buildProgram(op: CuaOp): string {
  const literal = JSON.stringify(JSON.stringify(op))
  return `await (async (a) => {${PROGRAM_BODY}})(JSON.parse(${literal}))`
}

/** Find the result line a program printed (in a successful value or a failure's captured output). */
export function parseProgramOutput(text: string): CuaOpResult | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const at = lines[i].indexOf(RESULT_MARK)
    if (at < 0) continue
    try {
      const parsed = JSON.parse(lines[i].slice(at + RESULT_MARK.length)) as unknown
      if (parsed && typeof parsed === 'object' && typeof (parsed as CuaOpResult).ok === 'boolean') {
        return parsed as CuaOpResult
      }
    } catch {
      // A truncated line: keep looking.
    }
  }
  return null
}

function outputText(result: ToolExecutionResultLike): string {
  const parts: string[] = []
  const value = result.value as { logs?: unknown } | undefined
  if (value && Array.isArray(value.logs)) parts.push(value.logs.map(String).join(''))
  if (Array.isArray(result.content)) {
    for (const c of result.content) if (c && c.type === 'text' && typeof c.text === 'string') parts.push(c.text)
  }
  if (result.error?.message) parts.push(result.error.message)
  return parts.join('\n')
}

// ---------------------------------------------------------------------------
// A host-side deadline that pauses while the user answers a consent question
// ---------------------------------------------------------------------------

class PausableDeadline {
  private timer: ReturnType<typeof setTimeout> | undefined
  private remaining: number
  private startedAt = 0
  private readonly onExpire: () => void
  private paused = false
  private cleared = false

  constructor(ms: number, onExpire: () => void) {
    this.remaining = ms
    this.onExpire = onExpire
    this.arm()
  }

  private arm(): void {
    this.startedAt = Date.now()
    this.timer = setTimeout(this.onExpire, Math.max(0, this.remaining))
    if (typeof this.timer === 'object' && typeof this.timer.unref === 'function') this.timer.unref()
  }

  pause(): void {
    if (this.paused || !this.timer) return
    this.paused = true
    clearTimeout(this.timer)
    this.timer = undefined
    this.remaining -= Date.now() - this.startedAt
  }

  resume(): void {
    if (!this.paused || this.cleared) return
    this.paused = false
    this.arm()
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.cleared = true
  }
}

// ---------------------------------------------------------------------------
// The backend
// ---------------------------------------------------------------------------

/** Room on top of an action's own budget for the user to answer a consent card (SkyDrive's cap is 60 s). */
const CONSENT_ROOM_MS = 75_000
const CREATE_ATTEMPTS = 3
const IDLE_WAIT_MS = 5_000

export class CuaOfficialBackend {
  private readonly ctx: CuaHostLike
  private handle: CuaAgentHandleLike | undefined
  private creating: Promise<CuaAgentHandleLike> | undefined
  private preset: string | undefined
  private presetResolved = false
  private queue: Promise<unknown> = Promise.resolve()
  private releasing: Promise<void> | undefined
  /** A cancelled program that has not stopped yet. */
  private lingering: Promise<void> | undefined
  private calls = 0
  private disposed = false
  /** The call in progress: its consent handler and deadline (calls are serialized). */
  private active: { consent?: ConsentHandler; deadline: PausableDeadline; imageRoute?: CuaRunOptions['imageRoute'] } | undefined

  constructor(ctx: CuaHostLike) {
    this.ctx = ctx
  }

  private svc<T>(name: string): T | undefined {
    try {
      return (this.ctx.get?.(name) ?? undefined) as T | undefined
    } catch {
      return undefined
    }
  }

  /** dsh-cua is the registered computer-use provider. */
  present(): boolean {
    return this.svc<ComputerUseRegistryLike>('computerUse')?.providerName === OFFICIAL_PROVIDER
  }

  /** Why the provider is registered but cannot serve SkyDrive, or null when it can. */
  unusableReason(): string | null {
    const agents = this.svc<CuaAgentsLike>('agents')
    const tools = this.svc<CuaToolsLike>('tools')
    if (!agents || typeof agents.create !== 'function' || !tools || typeof tools.execute !== 'function') {
      return 'DSH Computer Use is loaded but DSH offers no agent or tool service to run it'
    }
    if (!this.svc<CuaProgramsLike>('cuaPrograms')) {
      return 'DSH Computer Use is loaded but its program runtime is not running (it may be restarting)'
    }
    return null
  }

  /** The Agent SkyDrive owns, when one exists (tests and diagnostics). */
  get agent(): CuaAgentLike | undefined {
    return this.handle?.agent
  }

  /**
   * Answer dsh-cua's consent questions for SkyDrive's own Agent. Register once,
   * synchronously, from the plugin's `apply` (Cordis disposes it with the plugin).
   */
  listen(): (() => unknown) | undefined {
    if (typeof this.ctx.on !== 'function') return undefined
    const listener = (request: QuestionRequestLike, next: () => Promise<AnswerLike>): Promise<AnswerLike> =>
      this.answer(request, next)
    // Prepended: another answerer (a Client card) must not claim a question
    // that only SkyDrive can show to the user. Others' questions go to `next`.
    return this.ctx.on('user-questions/request', listener as never, true)
  }

  /** The waterfall listener body (exported through `listen`; public for tests). */
  async answer(request: QuestionRequestLike, next: () => Promise<AnswerLike>): Promise<AnswerLike> {
    const own = this.handle?.agent
    const asker = request?.agent as { id?: unknown } | undefined
    if (!own || !asker || (asker !== own && asker.id !== own.id)) return next()
    const questions = Array.isArray(request.questions) ? request.questions : []
    const answers: AnswerLike['answers'] = []
    for (const q of questions) {
      const intent = q?.intent
      if (!q || intent?.kind !== 'approval' || typeof intent.approve !== 'string' || typeof intent.reject !== 'string') {
        // SkyDrive's Agent never runs a model, so nothing but an approval can be asked for it.
        throw new Error('SkyDrive answers only DSH Computer Use approval questions for its own agent')
      }
      const consent: ConsentRequest =
        q.id === SYSTEM_INPUT_QUESTION
          ? { kind: 'system-input', question: 'Let SkyDrive use the system mouse and keyboard (this interrupts your own input)?' }
          : {
              kind: 'app-access',
              app: typeof intent.subject?.name === 'string' ? intent.subject.name.slice(0, 80) : undefined,
              question: typeof q.question === 'string' ? q.question.slice(0, 240) : 'Allow computer use for this app?',
            }
      const approved = await this.decide(consent, request.signal)
      // Never one of the "remember" options: a grant lasts for SkyDrive's Agent only.
      answers.push({ id: q.id, selected: [approved ? intent.approve : intent.reject] })
    }
    return { answers }
  }

  private async decide(request: ConsentRequest, signal?: AbortSignal): Promise<boolean> {
    const active = this.active
    if (!active?.consent) return false
    active.deadline.pause()
    try {
      return (await active.consent(request, signal)) === true
    } catch {
      return false
    } finally {
      active.deadline.resume()
    }
  }

  /** macOS grants of DSH Computer Use, read without an Agent. Null when unknown. */
  async permissions(signal?: AbortSignal): Promise<{ accessibility: boolean | null; screenRecording: boolean | null } | null> {
    const access = this.svc<CuaAccessLike>('cuaAccess')
    if (!access || typeof access.systemStatus !== 'function') return null
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const status = (await raceSignal(
        Promise.race([
          access.systemStatus(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('permission check timed out')), 8_000)
            if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
          }),
        ]),
        signal,
      )) as Record<string, unknown> | null
      if (!status || typeof status !== 'object') return null
      if (status.platform === 'darwin') {
        return {
          accessibility: typeof status.accessibility === 'boolean' ? status.accessibility : null,
          screenRecording: typeof status.screenRecording === 'boolean' ? status.screenRecording : null,
        }
      }
      // Windows has no per-app privacy grants; the provider reports session state instead.
      return { accessibility: true, screenRecording: status.captureAvailable === false ? false : true }
    } catch {
      if (signal?.aborted) throw signal.reason
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** Run one request in SkyDrive's Agent. Rejects with `CuaOpError` for provider failures. */
  run(op: CuaOp, options: CuaRunOptions): Promise<CuaOpResult> {
    const { signal } = options
    if (signal?.aborted) return Promise.reject(signal.reason)
    // One program at a time: the Agent runs one maintenance task at a time.
    const next = this.queue.then(
      () => this.runNow(op, options),
      () => this.runNow(op, options),
    )
    this.queue = next.catch(() => undefined)
    return next
  }

  private async runNow(op: CuaOp, options: CuaRunOptions): Promise<CuaOpResult> {
    const { signal } = options
    if (signal?.aborted) throw signal.reason
    if (this.disposed) throw new Error('SkyDrive is unloading')
    if (this.lingering) {
      await this.lingering
      this.lingering = undefined
    }
    if (this.releasing) await this.releasing
    const agent = await raceSignal(this.ensureAgent(), signal)
    const tools = this.svc<CuaToolsLike>('tools')
    const agents = this.svc<CuaAgentsLike>('agents')
    const definition = tools?.get(PROGRAM_TOOL, agent)
    if (!tools || !definition) {
      throw new Error('DSH Computer Use is not offering its program tool right now (it may be restarting); try again shortly')
    }

    // The runtime caps its own budget; the host deadline below is the one that counts.
    const params = definition.parameters as { properties?: Record<string, unknown> } | undefined
    const acceptsTimeout = Boolean(params?.properties && 'timeoutMs' in params.properties)
    const args = {
      code: buildProgram(op),
      description: options.label,
      ...(acceptsTimeout ? { timeoutMs: options.timeoutMs + CONSENT_ROOM_MS } : {}),
    }

    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    const deadline = new PausableDeadline(options.timeoutMs, () =>
      controller.abort(new Error(`computer-use "${op.op}" timed out after ${options.timeoutMs}ms`)),
    )
    this.active = { consent: options.consent, deadline, imageRoute: op.op === 'screenshot' ? options.imageRoute : undefined }

    const callId = `skydrive-cua-${++this.calls}`
    const execute = () =>
      tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: PROGRAM_TOOL, arguments: JSON.stringify(args) }],
        agent,
        signal: controller.signal,
      })
    const withInitiator = () =>
      typeof agents?.withInitiator === 'function' ? agents.withInitiator(agent, execute) : execute()
    const work =
      typeof agent.runMaintenance === 'function'
        ? agent.runMaintenance((maintenance) => {
            const forward = () => controller.abort(maintenance.reason)
            if (maintenance.aborted) forward()
            else maintenance.addEventListener('abort', forward, { once: true })
            return withInitiator()
          })
        : withInitiator()
    // The tool is raced, never trusted to honour its signal.
    let settled = false
    work.then(
      () => (settled = true),
      () => (settled = true),
    )

    try {
      // Caller abort, timeout and Agent cancellation all abort `controller`.
      const batch = await raceSignal(work, controller.signal)
      const result = batch?.results?.[0]?.result
      if (!result) throw new Error(`DSH settled ${PROGRAM_TOOL} without a result`)
      const parsed = parseProgramOutput(outputText(result))
      if (parsed) {
        if (!parsed.ok) throw new CuaOpError(parsed.code ?? null, redactSecrets(parsed.message ?? 'failed').slice(0, 600))
        if (op.op === 'screenshot') {
          const image = result.content?.find((block) => block.type === 'image')?.attachment
          if (result.isError || !image?.attachmentId) throw new CuaOpError(null, 'DSH returned no window image')
          return { ok: true, value: image }
        }
        return parsed
      }
      const message = result.isError ? result.error?.message ?? outputText(result) : 'the program printed no result'
      throw new CuaOpError(result.error?.info?.code ?? null, redactSecrets(String(message)).slice(0, 600))
    } catch (err) {
      if (!settled) {
        controller.abort(err)
        // A program that outlives its caller is cancelled so the Agent is free for the next one.
        try {
          agent.cancel?.({ kind: 'user' }, { keepInbox: true })
        } catch {
          // Already idle.
        }
        // The next program waits for this one to stop (bounded), not this caller.
        this.lingering = Promise.race([work.then(() => undefined, () => undefined), sleep(IDLE_WAIT_MS)])
      }
      throw err
    } finally {
      deadline.clear()
      this.active = undefined
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private async ensureAgent(): Promise<CuaAgentLike> {
    if (this.disposed) throw new Error('SkyDrive is unloading')
    const agents = this.svc<CuaAgentsLike>('agents')
    const current = this.handle
    if (current) {
      const live = typeof agents?.get === 'function' ? agents.get(current.agent.id) === current.agent : true
      if (live) return current.agent
      // DSH disposed it (provider reload): start over.
      this.handle = undefined
      void current.dispose().catch(() => undefined)
    }
    this.creating ??= this.createAgent().finally(() => {
      this.creating = undefined
    })
    return (await this.creating).agent
  }

  /** Preset ids to try, most likely to offer `cua_run_code` first. */
  private async presetCandidates(presets: CuaAgentPresetsLike | undefined): Promise<Array<string | undefined>> {
    if (!presets || typeof presets.mount !== 'function') return [undefined]
    if (this.presetResolved) return [this.preset]
    let fallback: string | undefined
    try {
      fallback = (await presets.resolve?.())?.id
    } catch {
      fallback = undefined
    }
    let listed: string[] = []
    try {
      listed = ((await presets.list?.()) ?? []).filter((p) => p && !p.broken).map((p) => p.id)
    } catch {
      listed = []
    }
    // dsh-cua gives the configured PTC preset the raw `cua` tool behind a PTC
    // root, where `cua_run_code` is not an entry: try the others first.
    // DSH's shipped non-PTC preset, when this deployment declares it.
    const standard = listed.length === 0 || listed.includes('standard') ? ['standard'] : []
    const order = [fallback, ...standard, ...listed].filter((id): id is string => typeof id === 'string' && id !== '')
    const unique = [...new Set(order)]
    unique.sort((x, y) => Number(/ptc/i.test(x)) - Number(/ptc/i.test(y)))
    return unique.length > 0 ? unique.slice(0, CREATE_ATTEMPTS) : [undefined]
  }

  private async createAgent(): Promise<CuaAgentHandleLike> {
    const agents = this.svc<CuaAgentsLike>('agents')
    const tools = this.svc<CuaToolsLike>('tools')
    if (!agents || typeof agents.create !== 'function' || !tools) {
      throw new Error('DSH offers no agent service for Computer Use')
    }
    const presets = this.svc<CuaAgentPresetsLike>('agentPresets')
    // This maintenance Agent never starts a model request. DSH's screenshot
    // store consults its live agentOptions when there is no request header.
    // The route is scoped to one approved program, even on a reused Agent.
    const route = () => this.active?.imageRoute
    const tried: string[] = []
    for (const preset of await this.presetCandidates(presets)) {
      if (this.disposed) throw new Error('SkyDrive is unloading')
      let handle: CuaAgentHandleLike
      try {
        handle = await agents.create({
          sessionId: `skydrive-cua-${randomUUID()}`,
          agentOptions: {
            get provider() { return route()?.provider },
            get model() { return route()?.model },
          },
          meta: { cwd: homedir(), ...(preset ? { agentPreset: preset } : {}) },
          ...(preset && presets
            ? {
                setup: async (agentCtx: unknown) => {
                  await presets.mount(agentCtx, preset)
                },
              }
            : {}),
        })
      } catch (err) {
        // A preset that cannot compose (broken, removed): try the next one.
        tried.push(`${preset ?? '(no preset)'} (${clipText(err instanceof Error ? err.message : String(err), 80)})`)
        continue
      }
      // The plugin may have been unloaded while DSH was creating the Agent.
      if (this.disposed) {
        await handle.dispose().catch(() => undefined)
        throw new Error('SkyDrive is unloading')
      }
      let offered = false
      try {
        offered = Boolean(tools.get(PROGRAM_TOOL, handle.agent))
      } catch {
        offered = false
      }
      if (offered) {
        this.preset = preset
        this.presetResolved = true
        this.handle = handle
        return handle
      }
      tried.push(preset ?? '(no preset)')
      await handle.dispose().catch(() => undefined)
    }
    throw new Error(
      `DSH Computer Use did not give SkyDrive's agent its ${PROGRAM_TOOL} tool (tried agent presets: ${tried.join(', ') || 'none'})`,
    )
  }

  /**
   * End the Agent's program process between runs (dsh-cua `cuaPrograms.release`).
   * Grants and the native connection stay; the next request starts a new process.
   */
  release(): void {
    const agent = this.handle?.agent
    const programs = this.svc<CuaProgramsLike>('cuaPrograms')
    if (!agent || !programs || typeof programs.release !== 'function' || this.releasing) return
    // Wait for the program in flight; new programs wait for the release.
    const releasing = this.queue
      .then(() => programs.release(agent))
      .catch((err: unknown) => {
        this.ctx.logger?.debug?.('skydrive: computer-use release failed', err)
      })
      .finally(() => {
        if (this.releasing === releasing) this.releasing = undefined
      })
    this.releasing = releasing
  }

  /** Dispose SkyDrive's Agent (plugin unload, or computer use turned off). */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.shutdown()
  }

  /** Dispose the Agent but stay usable: the next request creates a new one. */
  async reset(): Promise<void> {
    await this.shutdown()
  }

  private async shutdown(): Promise<void> {
    const creating = this.creating
    const pending = this.queue
    let handle = this.handle
    this.handle = undefined
    if (creating) {
      try {
        handle = await creating
      } catch {
        // Nothing was published.
      }
      if (this.handle === handle) this.handle = undefined
    }
    if (handle) {
      try {
        handle.agent.cancel?.({ kind: 'user' }, { keepInbox: true })
      } catch {
        // Idle.
      }
    }
    await Promise.race([pending.catch(() => undefined), sleep(IDLE_WAIT_MS)])
    if (this.lingering) await this.lingering
    if (this.releasing) await this.releasing
    if (handle) await handle.dispose().catch(() => undefined)
  }
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    if (typeof t === 'object' && typeof t.unref === 'function') t.unref()
  })
}

/** Settle with `promise`, or reject with the signal's reason first; the listener is always removed. */
function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  promise.catch(() => undefined)
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}
