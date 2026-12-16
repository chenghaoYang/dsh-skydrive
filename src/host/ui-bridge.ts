/**
 * Architecture C Client-Tab DOM/UI Bridge (zero server-side Chromium).
 *
 * The connected DSH browser tab pushes live interactive DOM snapshots and
 * polls queued UI commands (`ui_click`, `ui_type`, `ui_focus`, `ui_open_panel`,
 * `ui_refresh_dom`), executing them directly inside the user's open DSH tab.
 */
import { randomUUID } from 'node:crypto'
import type {
  PluginStatus,
  UiBridgeCommand,
  UiBridgeCommandResult,
  UiElement,
  UiSnapshot,
} from './types.js'

const MAX_ELEMENTS = 200
const MAX_QUEUED_COMMANDS = 50
const MAX_RECENT_RESULTS = 25
const DEFAULT_STALE_AFTER_MS = 25_000
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000

interface PendingUiCommand {
  command: UiBridgeCommand
  resolve: (result: UiBridgeCommandResult) => void
  timer: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

export interface TargetHintLike {
  x?: number
  y?: number
  selector?: string
  panel?: string
}

function clampString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed
}

function sanitizeElement(raw: unknown, idx: number): UiElement | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const tag = clampString(r.tag, 40) ?? 'div'
  const selector = clampString(r.selector, 300) ?? `${tag}:nth-of-type(${idx + 1})`
  const id = clampString(r.id, 120) ?? `el-${idx + 1}`

  let rect: UiElement['rect']
  if (r.rect && typeof r.rect === 'object') {
    const rr = r.rect as Record<string, unknown>
    const x = Number(rr.x)
    const y = Number(rr.y)
    const width = Number(rr.width)
    const height = Number(rr.height)
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height)
    ) {
      rect = {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(0, Math.round(width)),
        height: Math.max(0, Math.round(height)),
      }
    }
  }

  return {
    id,
    tag,
    role: clampString(r.role, 60),
    panel: clampString(r.panel, 80),
    text: clampString(r.text, 240),
    label: clampString(r.label, 240),
    placeholder: clampString(r.placeholder, 160),
    selector,
    disabled: typeof r.disabled === 'boolean' ? r.disabled : undefined,
    checked: typeof r.checked === 'boolean' ? r.checked : undefined,
    selected: typeof r.selected === 'boolean' ? r.selected : undefined,
    expanded: typeof r.expanded === 'boolean' ? r.expanded : undefined,
    selectedOption: clampString(r.selectedOption, 160),
    valuePreview: clampString(r.valuePreview, 160),
    rect,
  }
}

function sanitizeSnapshot(raw: UiSnapshot): UiSnapshot {
  const rawElements = Array.isArray(raw.elements) ? raw.elements : []
  const elements: UiElement[] = []
  for (let i = 0; i < rawElements.length && elements.length < MAX_ELEMENTS; i++) {
    const clean = sanitizeElement(rawElements[i], i)
    if (clean) elements.push(clean)
  }

  let viewport: UiSnapshot['viewport']
  if (raw.viewport && typeof raw.viewport === 'object') {
    const w = Number(raw.viewport.width)
    const h = Number(raw.viewport.height)
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      viewport = { width: Math.round(w), height: Math.round(h) }
    }
  }

  return {
    url: clampString(raw.url, 500),
    hoveredId: elements.find((el) => el.id === raw.hoveredId)?.id,
    focusedId: elements.find((el) => el.id === raw.focusedId)?.id,
    title: clampString(raw.title, 200),
    activePanel: clampString(raw.activePanel, 120),
    activeSessionId: clampString(raw.activeSessionId, 160),
    viewport,
    elements,
    capturedAt:
      typeof raw.capturedAt === 'number' && Number.isFinite(raw.capturedAt)
        ? raw.capturedAt
        : Date.now(),
  }
}

export class UiBridge {
  private readonly listeners = new Set<() => void>()
  private latestSnapshot: UiSnapshot | null = null
  private lastSnapshotAt: number | null = null
  private lastPollAt: number | null = null
  private queue: UiBridgeCommand[] = []
  private pending = new Map<string, PendingUiCommand>()
  private recentResults: UiBridgeCommandResult[] = []
  private disposed = false

  updateSnapshot(snapshot: UiSnapshot): { receivedAt: number; elementCount: number } {
    const clean = sanitizeSnapshot(snapshot)
    const now = Date.now()
    this.latestSnapshot = clean
    this.lastSnapshotAt = now
    return {
      receivedAt: now,
      elementCount: clean.elements.length,
    }
  }

  getSnapshot(): UiSnapshot | null {
    return this.latestSnapshot
  }

  isConnected(staleAfterMs = DEFAULT_STALE_AFTER_MS): boolean {
    if (this.disposed) return false
    const now = Date.now()
    const last = Math.max(this.lastSnapshotAt ?? 0, this.lastPollAt ?? 0)
    return last > 0 && now - last <= staleAfterMs
  }

  getStatus(): PluginStatus['uiBridge'] {
    return {
      connected: this.isConnected(),
      lastSnapshotAt: this.lastSnapshotAt,
      elementCount: this.latestSnapshot?.elements.length ?? 0,
      pendingCommands: this.pending.size,
      recentCommands: [...this.recentResults],
    }
  }

  enqueueCommand(
    cmd: Omit<UiBridgeCommand, 'id' | 'createdAt'>,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<UiBridgeCommandResult> {
    const now = Date.now()
    if (this.disposed) {
      return Promise.resolve({
        id: '',
        ok: false,
        summary: 'UI bridge is disposed',
        error: 'UI bridge is disposed',
        completedAt: now,
      })
    }
    if (signal?.aborted) {
      return Promise.resolve({
        id: '',
        ok: false,
        summary: `UI command ${cmd.kind} cancelled`,
        error: 'Aborted',
        completedAt: now,
      })
    }
    if (this.queue.length >= MAX_QUEUED_COMMANDS) {
      return Promise.resolve({
        id: '',
        ok: false,
        summary: 'UI bridge command queue is full',
        error: 'Queue full',
        completedAt: now,
      })
    }

    const command: UiBridgeCommand = {
      id: randomUUID(),
      kind: cmd.kind,
      args: cmd.args && typeof cmd.args === 'object' ? { ...cmd.args } : {},
      createdAt: now,
    }

    const effectiveTimeout = Math.max(500, Math.min(60_000, Math.round(timeoutMs)))

    return new Promise<UiBridgeCommandResult>((resolve) => {
      let settled = false
      const finish = (result: UiBridgeCommandResult) => {
        if (settled) return
        settled = true
        const entry = this.pending.get(command.id)
        if (entry) {
          this.pending.delete(command.id)
          clearTimeout(entry.timer)
          entry.cleanupAbort?.()
        }
        // Remove from queue if never polled before timeout/abort/dispose
        const qIdx = this.queue.findIndex((c) => c.id === command.id)
        if (qIdx >= 0) this.queue.splice(qIdx, 1)
        this.recordRecent(result)
        resolve(result)
      }

      const timer = setTimeout(() => {
        finish({
          id: command.id,
          ok: false,
          summary: `Timed out waiting for DSH browser tab to execute ${command.kind}`,
          error: `Timed out after ${effectiveTimeout}ms (ensure the DSH UI tab is open and UI Bridge sync is active)`,
          completedAt: Date.now(),
        })
      }, effectiveTimeout)
      if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref()
      }

      let cleanupAbort: (() => void) | undefined
      if (signal) {
        const onAbort = () => {
          finish({
            id: command.id,
            ok: false,
            summary: `Cancelled UI command ${command.kind}`,
            error: 'Aborted',
            completedAt: Date.now(),
          })
        }
        signal.addEventListener('abort', onAbort, { once: true })
        cleanupAbort = () => signal.removeEventListener('abort', onAbort)
      }

      this.pending.set(command.id, {
        command,
        resolve: finish,
        timer,
        cleanupAbort,
      })
      this.queue.push(command)
      for (const wake of this.listeners) wake()
    })
  }

  /** Hold the renderer's poll until work arrives instead of adding a polling interval per click. */
  async waitForCommands(signal: AbortSignal): Promise<UiBridgeCommand[]> {
    if (this.disposed || signal.aborted) return []
    if (!this.queue.length) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          this.listeners.delete(wake)
          signal.removeEventListener('abort', wake)
          resolve()
        }
        const timer = setTimeout(wake, 4_000)
        this.listeners.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    }
    return signal.aborted ? [] : this.pollCommands()
  }

  pollCommands(): UiBridgeCommand[] {
    if (this.disposed) return []
    this.lastPollAt = Date.now()
    if (this.queue.length === 0) return []
    const batch = this.queue
    this.queue = []
    return batch
  }

  resolveCommand(result: UiBridgeCommandResult): boolean {
    if (result.snapshot) {
      this.updateSnapshot(result.snapshot)
    }

    const normalized: UiBridgeCommandResult = {
      id: typeof result.id === 'string' ? result.id : '',
      ok: Boolean(result.ok),
      summary:
        typeof result.summary === 'string' && result.summary.trim()
          ? result.summary
          : result.ok
            ? 'UI command completed'
            : result.error || 'UI command failed',
      error: typeof result.error === 'string' ? result.error : undefined,
      data: result.data,
      snapshot: result.snapshot ? this.latestSnapshot ?? undefined : undefined,
      completedAt:
        typeof result.completedAt === 'number' && Number.isFinite(result.completedAt)
          ? result.completedAt
          : Date.now(),
    }

    const entry = this.pending.get(normalized.id)
    if (!entry) {
      if (normalized.id) this.recordRecent(normalized)
      return false
    }

    entry.resolve(normalized)
    return true
  }

  /**
   * Resolve an approximate screen coordinate / selector hint from the latest
   * DOM snapshot so the floating SkyDrive companion can animate toward targets.
   */
  resolveTargetHint(args?: Record<string, unknown>): TargetHintLike | undefined {
    if (!args) return undefined
    const xNum = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : undefined
    const yNum = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : undefined
    const selector = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined
    const panel = typeof args.panel === 'string' && args.panel.trim() ? args.panel.trim() : undefined

    if (xNum !== undefined && yNum !== undefined) {
      return { x: xNum, y: yNum, selector, panel }
    }

    const elements = this.latestSnapshot?.elements ?? []
    const requestedId = args.elementId ?? args.id
    const idArg = typeof requestedId === 'string' ? requestedId.trim() : undefined
    const labelArg =
      typeof args.label === 'string'
        ? args.label.trim().toLowerCase()
        : typeof args.target === 'string'
          ? args.target.trim().toLowerCase()
          : undefined

    const matched = elements.find((el) => {
      if (idArg) return el.id === idArg
      if (selector && el.selector === selector) return true
      if (labelArg) {
        const hay = `${el.label ?? ''} ${el.text ?? ''} ${el.placeholder ?? ''}`.toLowerCase()
        return hay.includes(labelArg)
      }
      return false
    })

    if (matched?.rect) {
      return {
        x: Math.round(matched.rect.x + matched.rect.width / 2),
        y: Math.round(matched.rect.y + matched.rect.height / 2),
        selector: matched.selector,
        panel,
      }
    }

    if (selector || panel) {
      return { selector, panel }
    }
    return undefined
  }

  dispose(): void {
    this.disposed = true
    for (const wake of this.listeners) wake()
    this.queue = []
    const now = Date.now()
    for (const [id, entry] of [...this.pending.entries()]) {
      entry.resolve({
        id,
        ok: false,
        summary: 'UI bridge disposed',
        error: 'Disposed',
        completedAt: now,
      })
    }
    this.pending.clear()
  }

  private recordRecent(result: UiBridgeCommandResult): void {
    // Store compact copy without duplicating large snapshots in status payloads
    const compact: UiBridgeCommandResult = {
      id: result.id,
      ok: result.ok,
      summary: result.summary,
      error: result.error,
      completedAt: result.completedAt ?? Date.now(),
    }
    this.recentResults.unshift(compact)
    if (this.recentResults.length > MAX_RECENT_RESULTS) {
      this.recentResults.length = MAX_RECENT_RESULTS
    }
  }
}
