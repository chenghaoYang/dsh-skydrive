/**
 * Native DSH Web / Desktop Client Cordis v4 plugin entry for `dsh-skydrive`.
 *
 * Registers:
 *  - Locale dictionary (`en` & `zh` from locale/*.json)
 *  - The SkyDrive bubble (`shell.overlay`, id `skydrive-companion`, kept for config stability):
 *    the only UI surface. It is decoupled from DSH's pages and layout; history lives inside it.
 *  - Hybrid-C Client DOM Bridge + global keyboard shortcuts (`Ctrl+Space` / Double-`Esc` kill switch)
 *
 * Compatible with DSH Desktop `0.3.0-rc.1+` and CLI Web `0.2.2-rc.3+`.
 */

import enLocale from '../../locale/en.json'
import zhLocale from '../../locale/zh.json'
import type { ActionSpeed, DshActionKind, RunModeInput, UiElementRect } from '../host/types'
import {
  confirmStep,
  decideApproval,
  executeAction,
  fetchRunById,
  fetchRuns,
  fetchSnapshot,
  fetchStatus,
  judgeVoice,
  pauseRun,
  startRun,
  stopRun,
} from './api'
import { createClientDomBridge } from './dom-bridge'
import { taskSnapshot } from '../instant-target'
import { SkyDriveCompanion } from './companion/Companion'
import { SkyDriveLauncher } from './companion/Launcher'
import {
  INITIAL_CLIENT_STATE,
  type SkyDriveClientActions,
  type SkyDriveClientState,
  type TranslateFn,
  type VoiceUtteranceRef,
  watchLiveRuns,
} from './shared/state'

export const name = 'skydrive-client'
export const inject = ['slots', 'locale']

const LOCALE_NS = 'skydrive'

interface ObservableStore<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
  update(updater: (prev: T) => T): void
}

function createObservableStore<T>(initial: T): ObservableStore<T> {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    update(updater: (prev: T) => T) {
      const next = updater(state)
      if (Object.is(next, state)) return
      state = next
      for (const listener of listeners) {
        try {
          listener()
        } catch {
          // Protect other subscribers if one throws.
        }
      }
    },
  }
}

interface SlotsServiceLike {
  inject(name: string, factory: () => (() => void) | void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

interface LocaleServiceLike {
  register(ns: string, dicts: Record<string, Record<string, string>>): () => void
  bind(ns: string): TranslateFn
}

interface LayoutServiceLike {
  selectPanel?: (panelId: string | null) => void
  panelInfo?: { getSnapshot(): { activePanelId: string | null } }
}

interface ClientContextLike {
  slots: SlotsServiceLike
  locale: LocaleServiceLike
  layout?: LayoutServiceLike
  get?: (serviceName: string) => unknown
  effect(fn: () => (() => void) | void, label?: string): () => void
}

export function apply(ctx: ClientContextLike): void {
  // 1. Register plugin locale dictionaries (auto-disposed via ctx.effect)
  ctx.effect(
    () =>
      ctx.locale.register(LOCALE_NS, {
        en: enLocale.ui,
        zh: zhLocale.ui,
      }),
    'skydrive: locale',
  )

  const t = ctx.locale.bind(LOCALE_NS)
  // The bubble's own settings (run mode, auto-confirm) persist per browser profile.
  const PREFS_KEY = 'skydrive.prefs.v1'
  type Prefs = { mode?: RunModeInput; actionSpeed?: ActionSpeed; autoConfirm?: boolean; popoverOpen?: boolean }
  function readPrefs(): Prefs {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PREFS_KEY) : null
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      const mode = parsed.mode
      return {
        ...(mode === 'background' || mode === 'drive' || mode === 'dry-run' ? { mode } : {}),
        ...(['fast', 'balanced', 'deliberate'].includes(parsed.actionSpeed as string)
          ? { actionSpeed: parsed.actionSpeed as ActionSpeed } : {}),
        ...(typeof parsed.autoConfirm === 'boolean' ? { autoConfirm: parsed.autoConfirm } : {}),
        ...(typeof parsed.popoverOpen === 'boolean' ? { popoverOpen: parsed.popoverOpen } : {}),
      }
    } catch {
      return {}
    }
  }
  function writePrefs(patch: Prefs): void {
    try {
      if (typeof localStorage === 'undefined') return
      localStorage.setItem(PREFS_KEY, JSON.stringify({ ...readPrefs(), ...patch }))
    } catch {
      // Storage unavailable: the choice lasts for this page only.
    }
  }
  const initialPrefs = readPrefs()
  let modeChosenByUser = initialPrefs.mode !== undefined

  const store = createObservableStore<SkyDriveClientState>({
    ...INITIAL_CLIENT_STATE,
    ...initialPrefs,
  })

  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let refreshInFlight = false
  let requestNumber = 0
  let pendingMode: RunModeInput | undefined
  let lastFullPoll = 0
  let fetchAbort = new AbortController()
  let lastEscAt = 0

  function getLayout(): LayoutServiceLike | undefined {
    try {
      if (typeof ctx.get === 'function') {
        const fromGet = ctx.get('layout')
        return fromGet && typeof fromGet === 'object' ? (fromGet as LayoutServiceLike) : undefined
      }
      return ctx.layout
    } catch {
      return undefined
    }
  }

  function selectPanel(panelId: string): boolean {
    const layout = getLayout()
    if (layout && typeof layout.selectPanel === 'function') {
      try {
        layout.selectPanel(panelId)
        return true
      } catch {
        return false
      }
    }
    return false
  }

  function scheduleNextPoll(): void {
    if (disposed) return
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    const snap = store.getSnapshot()
    const live = snap.runs.find((r) => r.status === 'running' || r.status === 'waiting_confirm')
    const delayMs = live ? 200 : snap.pendingApprovals.length ? 850 : snap.popoverOpen ? 2200 : 4500
    pollTimer = setTimeout(async () => {
      // A permission card or result must not wait behind a health check or model catalog.
      if (!live || Date.now() - lastFullPoll >= 2200) void refreshAll()
      if (live) {
        try {
          const run = await fetchRunById(live.id, fetchAbort.signal)
          if (!disposed && run && store.getSnapshot().runs.includes(live)) {
            store.update((prev) => ({ ...prev, runs: prev.runs.map((r) => r === live ? run : r) }))
          }
        } catch {
          // The full runs list reconciles removals and host reloads.
        }
      }
      scheduleNextPoll()
    }, delayMs)
  }

  async function refreshAll(): Promise<void> {
    if (disposed || refreshInFlight) return
    refreshInFlight = true
    lastFullPoll = Date.now()
    const signal = fetchAbort.signal
    const before = store.getSnapshot()
    const currentSession = before.selectedSessionId || undefined

    try {
      const [statusRes, snapRes, runsRes] = await Promise.allSettled([
        fetchStatus(signal),
        fetchSnapshot(currentSession, signal),
        fetchRuns(signal),
      ])
      if (disposed) return

      store.update((prev) => {
        const nextStatus = statusRes.status === 'fulfilled' ? statusRes.value : prev.status
        const settings = nextStatus?.settings
        // Keep the selected radio, the pointer and the submitted mode in sync
        // on a new profile. A choice in this profile always takes precedence.
        const mode = modeChosenByUser || !settings
          ? prev.mode
          : settings.defaultMode === 'dry-run' ? 'dry-run' : settings.runStyle
        const nextSnap = snapRes.status === 'fulfilled' ? snapRes.value.snapshot : prev.snapshot
        const nextUiSnap =
          snapRes.status === 'fulfilled' && snapRes.value.uiSnapshot && prev.uiSnapshot === before.uiSnapshot
            ? snapRes.value.uiSnapshot
            : prev.uiSnapshot
        const nextPending =
          snapRes.status === 'fulfilled' ? snapRes.value.pendingApprovals : prev.pendingApprovals
        const nextHistory =
          snapRes.status === 'fulfilled' ? snapRes.value.approvalHistory : prev.approvalHistory
        const nextRuns = runsRes.status === 'fulfilled' && prev.runs === before.runs ? runsRes.value : prev.runs

        return {
          ...prev,
          mode,
          status: nextStatus,
          snapshot: nextSnap,
          uiSnapshot: nextUiSnap,
          pendingApprovals: nextPending,
          approvalHistory: nextHistory,
          runs: nextRuns,
          watchedRunIds: watchLiveRuns(prev.watchedRunIds, nextRuns),
          loading: false,
        }
      })
    } finally {
      refreshInFlight = false
    }
  }

  // 2. Hybrid-C Client DOM Bridge
  const domBridge = createClientDomBridge({
    getTask: () => store.getSnapshot().runs.find(r => r.status === 'running')?.text ?? '',
    getActivePanel: () => getLayout()?.panelInfo?.getSnapshot().activePanelId ?? undefined,
    getActiveSessionId: () => store.getSnapshot().selectedSessionId || undefined,
    openPanel: (panelId) => selectPanel(panelId),
    onSnapshot: (uiSnapshot) => {
      store.update((prev) => ({ ...prev, uiSnapshot }))
    },
    onCommandExecuted: () => {
      store.update((prev) => ({
        ...prev,
        recentBridgeCommands: domBridge.getRecentCommands(),
      }))
    },
    onTargetRect: (rect: UiElementRect) => {
      store.update((prev) => ({
        ...prev,
        targetRect: rect,
        targetPulseAt: Date.now(),
      }))
    },
  })

  const actions: SkyDriveClientActions = {
    refreshAll: async () => {
      store.update((prev) => ({ ...prev, loading: true, error: null }))
      await refreshAll()
      scheduleNextPoll()
    },

    captureDrivePage: () => {
      const mode = store.getSnapshot().mode
      return (mode === 'drive' || mode === 'live') && domBridge.isEnabled() ? domBridge.captureNow() : null
    },

    startTask: async (text: string, opts = {}) => {
      const trimmed = text.trim()
      if (!trimmed) return
      const cur = store.getSnapshot()
      const live = cur.runs.find((r) => r.status === 'running' || r.status === 'waiting_confirm')
      if (live && /^(?:停止|停下|取消操作|stop)[。.!！]?$/i.test(trimmed)) return actions.stopActiveRun(live.id)
      if (live && live.origin !== 'tool') {
        if (/^(?:暂停|暂停一下|先等等|pause)[。.!！]?$/i.test(trimmed)) {
          if (live.status === 'running') return actions.pauseActiveRun(live.id, 'manual')
          return
        }
        if (/^(?:继续|继续执行|resume|continue)[。.!！]?$/i.test(trimmed)) {
          if (live.paused) return actions.pauseActiveRun(live.id, 'resume')
          return
        }
      }
      const request = ++requestNumber
      const mode = opts.mode ?? cur.mode
      pendingMode = mode
      const sessionId = opts.sessionId ?? (cur.selectedSessionId || undefined)
      store.update((prev) => ({ ...prev, busyAction: 'run', error: null }))
      try {
        // One task at a time: a new instruction replaces whatever is running.
        const superseded = cur.runs.filter(
          (r) => r.origin !== 'tool' && (r.status === 'running' || r.status === 'waiting_confirm'),
        )
        for (const live of superseded) {
          try {
            const res = await stopRun(live.id, fetchAbort.signal, true)
            if (res.run) {
              store.update((prev) => ({
                ...prev,
                runs: prev.runs.map((r) => (r.id === res.run!.id ? res.run! : r)),
              }))
            }
          } catch (err) {
            // An expired run is gone. A transport error may leave it acting.
            if ((err as { status?: number }).status !== 404) throw err
          }
        }
        if (request !== requestNumber || disposed) return
        // POST /run already delivers this snapshot. Do not upload it twice.
        const uiSnap = domBridge.isEnabled() ? opts.uiSnapshot ?? domBridge.captureNow() : null
        const run = await startRun(
          {
            text: trimmed,
            ...(opts.voice ? { origin: 'voice' as const } : {}),
            ...(opts.pointedId ? { pointedId: opts.pointedId } : {}),
            ...(sessionId ? { sessionId } : {}),
            mode,
            actionSpeed: cur.actionSpeed,
            autoConfirm: opts.voice === 'continuous' ? false : cur.autoConfirm,
            ...(uiSnap ? { uiSnapshot: taskSnapshot(uiSnap, trimmed, opts.pointedId ? [opts.pointedId] : []) } : {}),
          },
          fetchAbort.signal,
        )
        if (request !== requestNumber || disposed) {
          if (run.status === 'running' || run.status === 'waiting_confirm') await stopRun(run.id)
          return
        }
        store.update((prev) => ({
          ...prev,
          busyAction: null,
          runs: [run, ...prev.runs.filter((r) => r.id !== run.id)].slice(0, 50),
          // Started here, so its answer belongs on screen even if it finishes between polls.
          watchedRunIds: prev.watchedRunIds.includes(run.id)
            ? prev.watchedRunIds
            : [...prev.watchedRunIds, run.id].slice(-24),
        }))
        scheduleNextPoll()
      } catch (err) {
        if (request !== requestNumber || disposed) return
        store.update((prev) => ({
          ...prev,
          busyAction: null,
          error: err instanceof Error ? err.message : String(err),
        }))
      }
    },

    pauseActiveRun: async (id, reason) => {
      const ui = reason === 'resume' && domBridge.isEnabled() ? domBridge.captureNow() : undefined
      try {
        const text = store.getSnapshot().runs.find(r => r.id === id)?.text ?? ''
        const run = await pauseRun(id, reason, ui && taskSnapshot(ui, text), fetchAbort.signal)
        if (disposed) return
        store.update((prev) => ({ ...prev, runs: prev.runs.map((r) =>
          r.id === id && r.status === 'running' && !(r.paused === 'manual' && reason === 'pointer') ? run : r) }))
      } catch (err) {
        if (!disposed) store.update((prev) => ({ ...prev, error: err instanceof Error ? err.message : String(err) }))
      }
    },

    stopActiveRun: async (runId?: string) => {
      const cur = store.getSnapshot()
      if (cur.busyAction === 'run') {
        requestNumber++
        store.update((prev) => ({ ...prev, busyAction: null }))
      }
      const target =
        (runId ? cur.runs.find((r) => r.id === runId) : undefined) ??
        cur.runs.find((r) => r.status === 'running' || r.status === 'waiting_confirm')
      if (!target) return
      try {
        const res = await stopRun(target.id, fetchAbort.signal)
        if (res.run) {
          store.update((prev) => ({
            ...prev,
            runs: prev.runs.map((r) => (r.id === res.run!.id ? res.run! : r)),
          }))
        }
        void refreshAll()
      } catch (err) {
        store.update((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }))
      }
    },

    confirmRunStep: async (runId: string, stepId: string, approved: boolean) => {
      try {
        const res = await confirmStep(runId, stepId, approved, fetchAbort.signal)
        if (res.run) {
          store.update((prev) => ({
            ...prev,
            runs: prev.runs.map((r) => (r.id === res.run!.id ? res.run! : r)),
          }))
        }
        void refreshAll()
      } catch (err) {
        store.update((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }))
      }
    },

    decideApproval: async (id: string, outcome: 'allowed-once' | 'rejected') => {
      try {
        await decideApproval(id, outcome, fetchAbort.signal)
        void refreshAll()
      } catch (err) {
        store.update((prev) => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }))
      }
    },

    runDirectAction: async (
      kind: DshActionKind,
      args: Record<string, unknown> = {},
      opts: { autoConfirm?: boolean } = {},
    ) => {
      const cur = store.getSnapshot()
      store.update((prev) => ({ ...prev, busyAction: kind, error: null }))
      try {
        const res = await executeAction(
          {
            kind,
            args,
            mode: cur.mode,
            autoConfirm: opts.autoConfirm ?? cur.autoConfirm,
          },
          fetchAbort.signal,
        )
        store.update((prev) => ({ ...prev, busyAction: null }))
        if (!res.result.ok) {
          store.update((prev) => ({
            ...prev,
            error: res.result.error || res.result.summary,
          }))
        }
        void refreshAll()
        return res.result
      } catch (err) {
        store.update((prev) => ({
          ...prev,
          busyAction: null,
          error: err instanceof Error ? err.message : String(err),
        }))
        return null
      }
    },

    setMode: (mode: RunModeInput) => {
      modeChosenByUser = true
      writePrefs({ mode })
      store.update((prev) => ({ ...prev, mode }))
    },

    setAutoConfirm: (autoConfirm: boolean) => {
      writePrefs({ autoConfirm })
      store.update((prev) => ({ ...prev, autoConfirm }))
    },

    setActionSpeed: (actionSpeed) => {
      writePrefs({ actionSpeed })
      store.update((prev) => ({ ...prev, actionSpeed }))
    },


    selectSession: (selectedSessionId: string) => {
      store.update((prev) => ({ ...prev, selectedSessionId }))
      void refreshAll()
    },

    setDomBridgeEnabled: (enabled: boolean) => {
      domBridge.setEnabled(enabled)
      store.update((prev) => ({ ...prev, domBridgeEnabled: enabled }))
    },

    syncDomNow: async () => {
      await domBridge.syncNow()
      void refreshAll()
    },

    setPopoverOpen: (popoverOpen: boolean) => {
      store.update((prev) => ({ ...prev, popoverOpen }))
      writePrefs({ popoverOpen })
      if (popoverOpen) void refreshAll()
    },

    togglePopover: (sessionId?: string) => {
      store.update((prev) => ({
        ...prev,
        ...(sessionId ? { selectedSessionId: sessionId } : {}),
        popoverOpen: !prev.popoverOpen,
      }))
      const open = store.getSnapshot().popoverOpen
      writePrefs({ popoverOpen: open })
      if (open) void refreshAll()
    },

    setLauncherMounted: (launcherMounted: boolean) => {
      if (store.getSnapshot().launcherMounted === launcherMounted) return
      store.update((prev) => ({ ...prev, launcherMounted }))
    },


    setVoiceState: (patch) => {
      store.update((prev) => ({ ...prev, ...patch }))
    },

    judgeVoice: async (transcript: string, sessionId?: string, utterance?: VoiceUtteranceRef) => {
      const trimmed = transcript.trim()
      if (!trimmed) return null
      try {
        return await judgeVoice(
          trimmed,
          sessionId ?? (store.getSnapshot().selectedSessionId || undefined),
          fetchAbort.signal,
          utterance,
        )
      } catch {
        return null
      }
    },

    clearError: () => {
      store.update((prev) => ({ ...prev, error: null }))
    },
  }

  // Stable injected object (zero ctx props, selector-narrowed hooks)
  const overlayInjected = {
    hooks: { state: store },
    actions,
  }

  // 3. Two seats: the entry button in the sidebar footer, and the pill itself
  //    floating above the window.
  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'skydrive-companion',
            order: 80,
            locale: LOCALE_NS,
            inject: () => overlayInjected,
          },
          SkyDriveCompanion,
        ),
      ),
    'skydrive: overlay',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'skydrive-launcher',
            order: 10,
            locale: LOCALE_NS,
            inject: () => overlayInjected,
          },
          SkyDriveLauncher,
        ),
      ),
    'skydrive: launcher',
  )

  // 4. Lifecycle effect: DOM bridge, adaptive polling, Ctrl+Space & Double-Esc global shortcuts
  ctx.effect(() => {
    disposed = false
    fetchAbort = new AbortController()
    domBridge.setEnabled(store.getSnapshot().domBridgeEnabled)
    void refreshAll().finally(() => scheduleNextPoll())

    // A form or popup may consume Esc before bubbling reaches the window.
    // Count both presses in capture, but leave the first one to the focused UI.
    const onStopShortcut = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.isComposing || ev.keyCode === 229 || ev.repeat) return
      const now = Date.now()
      const current = store.getSnapshot()
      const active = current.voiceListening || current.busyAction === 'run' || current.runs.some((r) => r.status === 'running' || r.status === 'waiting_confirm')
      if (active && lastEscAt && now - lastEscAt <= 1000) {
        lastEscAt = 0
        ev.preventDefault()
        ev.stopPropagation()
        if (current.voiceListening) actions.setVoiceState({ voiceListening: false })
        void actions.stopActiveRun()
      } else {
        lastEscAt = active ? now : 0
      }
    }
    // Real user input in the controlled page takes precedence. DOM commands
    // synthesize untrusted events, and using the pill itself is not a takeover.
    let lastPointerHold = 0
    const onTakeover = (ev: Event) => {
      if (!ev.isTrusted || (ev.target as Element | null)?.closest?.('.sky-overlay-root, .sky-launcher')) return
      if (ev.type === 'keydown') {
        const key = ev as KeyboardEvent
        if (key.isComposing || ['Escape', 'Control', 'Alt', 'Shift', 'Meta'].includes(key.key) ||
            (key.code === 'Space' && (key.ctrlKey || key.altKey))) return
      }
      const current = store.getSnapshot()
      const live = current.runs.find((r) =>
        r.origin !== 'tool' && r.status === 'running' && (r.requestedMode === 'drive' || r.requestedMode === 'live'))
      if (live?.paused === 'manual') return
      if (ev.type === 'pointermove') {
        if (live && Date.now() - lastPointerHold >= 250) {
          lastPointerHold = Date.now()
          void actions.pauseActiveRun(live.id, 'pointer')
        }
        return
      }
      const startingDrive = current.busyAction === 'run' && (pendingMode === 'drive' || pendingMode === 'live')
      if (live || startingDrive) void actions.stopActiveRun(live?.id)
    }
    const takeoverEvents = ['pointermove', 'pointerdown', 'keydown', 'wheel']
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.code === 'Space' && (ev.ctrlKey || ev.altKey) && !ev.metaKey) {
        ev.preventDefault()
        actions.togglePopover()
        return
      }
      if (ev.key === 'Escape') {
        // Esc that cancels an IME composition is not for us.
        if (ev.isComposing || ev.keyCode === 229) return
        // A single Esc hides the pill only when it is the thing being used;
        // Esc pressed elsewhere in DSH belongs to DSH.
        const focused = typeof document !== 'undefined' ? document.activeElement : null
        const inPill = Boolean(focused && typeof focused.closest === 'function' && focused.closest('.sky-cmp-dock'))
        if (inPill && store.getSnapshot().popoverOpen) {
          actions.setPopoverOpen(false)
        }
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onStopShortcut, true)
      window.addEventListener('keydown', onKeyDown)
      for (const type of takeoverEvents) window.addEventListener(type, onTakeover, true)
    }

    return () => {
      disposed = true
      if (pollTimer !== null) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
      fetchAbort.abort()
      domBridge.dispose()
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onStopShortcut, true)
        window.removeEventListener('keydown', onKeyDown)
        for (const type of takeoverEvents) window.removeEventListener(type, onTakeover, true)
      }
    }
  }, 'skydrive: client-runtime')
}
