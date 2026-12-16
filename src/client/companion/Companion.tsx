/**
 * SkyDrive companion for the DSH `shell.overlay` slot.
 *
 * Hidden until summoned from the sidebar-footer launcher (or ⌃Space). Then it
 * is one small pill at the top-centre of the window and stays exactly that: a
 * one-line composer. Nothing else moves into it.
 *
 *   - Enter starts the task; the field clears and stays usable. While a run is
 *     live a stop button joins the pill, and a new instruction replaces the run.
 *   - The agent pointer appears just under the pill and glides to whatever
 *     SkyDrive acts on. What it is doing rides in a small tag next to it; what
 *     it says, and its final answer, appear in a light bubble beside it.
 *   - Things that need the user drop down under the pill: a confirmation, an
 *     error with retry, or the small menu (run mode, auto-confirm, recent runs).
 *   - A quiet chip under the pill carries status only when there is some.
 *
 * Contract: module-scope component, no ctx; reactive state only through the
 * selector-narrowed `props.useState(selector)`. The root carries
 * `sky-overlay-root` so the DOM bridge never targets SkyDrive's own UI, and
 * every visible floating surface carries `data-window-drag-exclude`.
 */

import './companion.css'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { UiElement } from '../../host/types'
import { clearsMarks, followUpId } from '../../instant-target'
import { Marks } from './Marks'
import { SkyDriveOrbGlyph } from '../brand/Mark'
import {
  fallbackStateHook,
  formatElapsed,
  makeTranslate,
  NOOP_ACTIONS,
  type SkyDriveClientActions,
  type StateSelectorHook,
  type TranslateFn,
} from '../shared/state'
import { AgentPointer } from './AgentPointer'
import { ConfirmCard } from './ConfirmCard'
import { COMPANION_COPY } from './copy'
import { EdgeGlow } from './EdgeGlow'
import { IconClose } from './icons'
import {
  countActionSteps,
  currentStep,
  describeAction,
  describeStepResult,
  deriveCompanionView,
  deriveStatusChip,
  describePointerAction,
  hotkeyLabel,
  humanizeNarration,
  isDriveRun,
  localizeComputerError,
  readOnboarded,
  resolvePointerTarget,
  STOPPED_VISIBLE_MS,
  verificationLabel,
  writeOnboarded,
  type StatusChipKind,
} from './model'
import { prefersReducedMotion, type Point } from './motion'
import { ModelEditor } from './ModelEditor'
import { Onboarding } from './Onboarding'
import { ComposeRow, ErrorRow, RecentList, SettingsSheet, type BubbleRunMode } from './Pill'
import { sayVisibleMs, type Speech } from './SayBubble'
import { canRecordSpeech } from './recording'
import {
  createVoiceController,
  getSpeechRecognitionCtor,
  type VoiceController,
  type VoiceDeps,
} from './voice'

export { COMPANION_COPY } from './copy'

const EMPTY_ELEMENTS: UiElement[] = []
const INPUT_LINE_PX = 20
const INPUT_PAD_PX = 16
const INPUT_MAX_LINES = 4
export const PILL_MIN_W = 248
export const PILL_MAX_W = 440
/** Horizontal room the pill needs besides the text (padding + tool buttons). */
const PILL_CHROME_W = 110
const PILL_STOP_W = 60
const NOTICE_MS = 4200
/** Vertical gap between the dock (pill + whatever hangs under it) and the pointer's home. */
const HOME_GAP = 14

export interface SkyDriveCompanionProps {
  t?: TranslateFn
  useState?: StateSelectorHook
  actions?: SkyDriveClientActions
}

function useReducedMotion(): boolean {
  const [reduce, setReduce] = useState<boolean>(() => prefersReducedMotion())
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduce(mq.matches)
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])
  return reduce
}

/** Width the pill needs for `draft`: it grows with the text, then wraps. */
export function pillWidthFor(textWidth: number, running: boolean): number {
  const chrome = PILL_CHROME_W + (running ? PILL_STOP_W : 0)
  const wanted = Math.ceil(Math.max(0, textWidth)) + chrome
  return Math.min(PILL_MAX_W, Math.max(PILL_MIN_W, wanted))
}

export function SkyDriveCompanion(props: SkyDriveCompanionProps): React.ReactElement {
  const t = useMemo(() => makeTranslate(props.t, COMPANION_COPY), [props.t])
  const useSlice = props.useState ?? fallbackStateHook
  const actions = props.actions ?? NOOP_ACTIONS

  // Narrow selections: every value is a primitive or a store-owned reference.
  const runs = useSlice((s) => s.runs)
  const watchedRunIds = useSlice((s) => s.watchedRunIds)
  const pendingApprovals = useSlice((s) => s.pendingApprovals)
  const status = useSlice((s) => s.status)
  const voiceListening = useSlice((s) => s.voiceListening)
  const voiceNotice = useSlice((s) => s.voiceNotice)
  const popoverOpen = useSlice((s) => s.popoverOpen)
  const launcherMounted = useSlice((s) => s.launcherMounted)
  const targetRect = useSlice((s) => s.targetRect)
  const targetPulseAt = useSlice((s) => s.targetPulseAt)
  const busyAction = useSlice((s) => s.busyAction)
  const error = useSlice((s) => s.error)
  const mode = useSlice((s) => s.mode)
  const actionSpeed = useSlice((s) => s.actionSpeed)
  const autoConfirm = useSlice((s) => s.autoConfirm)
  const domBridgeEnabled = useSlice((s) => s.domBridgeEnabled)
  const selectedSessionId = useSlice((s) => s.selectedSessionId)
  const uiElements = useSlice((s) => s.uiSnapshot?.elements ?? EMPTY_ELEMENTS)

  const reduceMotion = useReducedMotion()
  const [draft, setDraft] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [editingModels, setEditingModels] = useState(false)
  useEffect(() => {
    if (!menuOpen || !popoverOpen) setEditingModels(false)
  }, [menuOpen, popoverOpen])
  const [openRecentId, setOpenRecentId] = useState<string | null>(null)
  /** Run whose answer bubble / error the user dismissed. */
  const [collapsedRunId, setCollapsedRunId] = useState<string | null>(null)
  const [removed, setRemoved] = useState<{ run: string; ids: string[] }>({ run: '', ids: [] })
  const [multiline, setMultiline] = useState(false)
  /** Height of the dock as last laid out; the pointer's home follows it. */
  const [dockHeight, setDockHeight] = useState(0)
  const [homeTick, setHomeTick] = useState(0)
  const [, setNow] = useState(() => Date.now())
  const [onboarded, setOnboarded] = useState<boolean>(() => readOnboarded())
  const [continuous, setContinuous] = useState(false)
  const provider = status?.speech
  const voiceEnabled = status?.settings?.voiceInput === true
  const voiceAvailable = voiceEnabled && (provider ? provider.ready && canRecordSpeech() : status?.settings.audioTransport === 'browser' && !!getSpeechRecognitionCtor())
  const voiceLabel = provider
    ? t(provider.cloud ? 'companion.voice.cloud' : 'companion.voice.local', { name: provider.name })
    : t('companion.voice.browser')

  const pillRef = useRef<HTMLElement | null>(null)
  const dockRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const mirrorRef = useRef<HTMLSpanElement | null>(null)
  const lastSubmittedRef = useRef('')
  const resultSeenRef = useRef<{ runId: string; at: number }>({ runId: '', at: 0 })

  const now = Date.now()
  const view = deriveCompanionView({
    runs,
    pendingApprovals,
    voiceListening: voiceListening && !continuous,
    popoverOpen,
    busyAction,
    error,
    collapsedRunId,
    now,
  })
  const { phase, liveRun, latestRun, confirm } = view
  const starting = busyAction === 'run' && !liveRun
  const running = Boolean(liveRun) || starting
  const pillOpen = popoverOpen
  const showOnboarding = pillOpen && !onboarded && !running && !confirm
  const hotkey = hotkeyLabel()

  // Latest values for timers / document listeners (avoid stale closures).
  const live = useRef({ actions, popoverOpen, menuOpen, latestRun, phase })
  live.current = { actions, popoverOpen, menuOpen, latestRun, phase }

  // --- What the pointer says -------------------------------------------------
  // The tag says what SkyDrive is doing; `say` messages and the final answer
  // go to the bubble next to the pointer.
  const activeStep = currentStep(liveRun)
  const speakingNow = activeStep?.action?.kind === 'say'
  const rawNarration = liveRun?.activeStepSummary?.trim() || ''
  const narrRef = useRef<{ runId: string; text: string }>({ runId: '', text: '' })
  if (liveRun && !speakingNow && rawNarration) narrRef.current = { runId: liveRun.id, text: rawNarration }
  const lastActionNarration = liveRun && narrRef.current.runId === liveRun.id ? narrRef.current.text : ''
  const hostNarration = speakingNow ? lastActionNarration : rawNarration || lastActionNarration
  // Between turns the host reports "thinking / observing"; while a step is in
  // hand, describe that step in the user's language instead of the host's English.
  const betweenTurns = /^(planning dsh actions|turn\s+\d+\s*\/\s*\d+\s*:)/i.test(hostNarration)
  const stepInHand =
    activeStep && !speakingNow && activeStep.status !== 'executed' && activeStep.status !== 'simulated'
      ? describeAction(activeStep.action, t)
      : activeStep?.action?.kind?.startsWith('computer_')
        ? // The host only has English for computer steps it just ran (`Clicked button "7"`).
          describeStepResult(activeStep, t) || describeAction(activeStep.action, t)
        : ''
  const narration = (!betweenTurns && stepInHand) || humanizeNarration(hostNarration, t)
  const noSteps = !liveRun || !Array.isArray(liveRun.steps) || liveRun.steps.length === 0
  const planning = starting || noSteps || liveRun?.buddyState === 'thinking'

  const sayText = liveRun?.sayText?.trim() || ''
  const sayKey = liveRun && sayText ? `${liveRun.id}|${sayText}` : ''
  const [say, setSay] = useState<{ key: string; text: string; at: number } | null>(() =>
    sayKey ? { key: sayKey, text: sayText, at: Date.now() } : null,
  )
  useEffect(() => {
    if (sayKey) setSay((cur) => (cur?.key === sayKey ? cur : { key: sayKey, text: sayText, at: Date.now() }))
  }, [sayKey])
  const shownSayKey = say?.key ?? ''
  useEffect(() => {
    if (!say) return
    const key = say.key
    const id = setTimeout(() => setSay((cur) => (cur?.key === key ? null : cur)), sayVisibleMs(say.text))
    return () => clearTimeout(id)
  }, [shownSayKey])

  // An answer is shown for a run the user just watched finish, never for an
  // old one that happens to be the latest after a reload.
  const resultRun =
    (phase === 'done' || (voiceListening && latestRun?.status === 'done' && collapsedRunId !== latestRun.id)) &&
    latestRun && watchedRunIds.includes(latestRun.id) ? latestRun : null
  const marks = resultRun?.marks
  const hasMarks = !!(marks?.length || resultRun?.pointElementId)
  const removedIds = removed.run === resultRun?.id ? removed.ids : []
  const pointFor = (text: string) => {
    const id = followUpId(text, resultRun?.pointElementId, marks)
    return id && removedIds.includes(id) ? null : id
  }
  const clearGuidance = () => { if (resultRun) setCollapsedRunId(resultRun.id) }
  useEffect(() => {
    if (!hasMarks || typeof window.requestAnimationFrame !== 'function') return
    let frame = 0
    const update = () => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        live.current.actions.captureDrivePage()
      })
    }
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [hasMarks])
  if (resultRun && resultSeenRef.current.runId !== resultRun.id) {
    resultSeenRef.current = { runId: resultRun.id, at: now }
  }
  let speech: Speech | null = null
  if (liveRun && say && say.key === sayKey) {
    speech = { key: say.key, text: say.text, startAt: say.at, kind: 'say' }
  } else if (resultRun) {
    // Only words the planner chose read as an answer; a host step log does not.
    // A run that used up its turns is not finished, whatever was said on the way.
    const incomplete = resultRun.incomplete === true
    const answered = resultRun.summarySource !== 'steps' ? resultRun.summary?.trim() : ''
    const text = incomplete
      ? t(resultRun.incompleteReason === 'stuck' ? 'companion.done.stuck' : 'companion.done.incomplete')
      : answered || t('companion.done.fallback')
    // The planner often says the answer and then finishes with the same words:
    // keep them on screen instead of typing them again.
    const alreadySaid = say && say.key.startsWith(`${resultRun.id}|`) && say.text === text
    const unverified = resultRun.verification === 'unverified' && !incomplete
    speech = {
      key: `done|${resultRun.id}`,
      text,
      startAt: alreadySaid ? say.at : resultSeenRef.current.at,
      kind: 'result',
      ...(unverified
        ? {
            qualifier: verificationLabel(resultRun, t) ?? t('companion.done.unverified'),
            qualifierHint: resultRun.verificationNote?.trim() || t('companion.done.unverifiedHint'),
          }
        : {}),
    }
  }

  // --- Voice --------------------------------------------------------------
  const voiceDepsRef = useRef<VoiceDeps | null>(null)
  voiceDepsRef.current = {
    actions,
    t,
    provider: provider?.id,
    continuous,
    running,
    pointFor,
    clearGuidance: () => { if (hasMarks) clearGuidance() },
    sessionId: selectedSessionId || undefined,
    onDraft: setDraft,
    onSubmit: (text) => {
      lastSubmittedRef.current = text
      setDraft('')
    },
  }
  const voiceRef = useRef<VoiceController | null>(null)
  const recordingProvider = useRef<string | undefined>(undefined)
  if (!voiceRef.current) {
    voiceRef.current = createVoiceController(() => voiceDepsRef.current as VoiceDeps)
  }
  // The mic must never outlive its indicator, including when toggled by a
  // global shortcut or when the provider disappears during transcription.
  useEffect(() => {
    const mic = voiceRef.current
    if (!pillOpen || !voiceAvailable || !voiceListening || recordingProvider.current !== provider?.id) {
      if (mic?.isActive()) mic.stop()
      return
    }
    const onHidden = () => { if (document.hidden) mic?.stop() }
    document.addEventListener('visibilitychange', onHidden)
    return () => document.removeEventListener('visibilitychange', onHidden)
  }, [pillOpen, voiceAvailable, voiceListening, provider?.id])
  useEffect(
    () => () => {
      const v = voiceRef.current
      if (v?.isActive()) live.current.actions.setVoiceState({ voiceListening: false })
      v?.dispose()
    },
    [],
  )

  // --- Clocks -------------------------------------------------------------
  const stoppedLeft =
    phase === 'stopped' && latestRun
      ? STOPPED_VISIBLE_MS - (now - (latestRun.finishedAt ?? latestRun.startedAt ?? now))
      : 0
  const tickMs = confirm ? 250 : running ? 1000 : 0
  useEffect(() => {
    if (!tickMs) return
    const id = setInterval(() => setNow(Date.now()), tickMs)
    return () => clearInterval(id)
  }, [tickMs])
  useEffect(() => {
    if (stoppedLeft <= 0) return
    const id = setTimeout(() => setNow(Date.now()), stoppedLeft + 30)
    return () => clearTimeout(id)
  }, [stoppedLeft > 0, latestRun?.id])

  // Something needs the user's OK: bring the pill back if it was hidden.
  const confirmKey = confirm ? confirm.stepId ?? confirm.approvalId ?? 'confirm' : ''
  useEffect(() => {
    if (confirmKey && !live.current.popoverOpen) live.current.actions.setPopoverOpen(true)
  }, [confirmKey])

  // Focus the field whenever the pill is shown.
  useEffect(() => {
    if (!pillOpen || showOnboarding) return
    const id = setTimeout(() => {
      try {
        inputRef.current?.focus({ preventScroll: true })
      } catch {
        // Ignore focus failures (detached node).
      }
    }, 0)
    return () => clearTimeout(id)
  }, [pillOpen, showOnboarding])

  // Hiding the pill (×, the launcher, the hotkey or Esc) puts away everything
  // it was showing, the answer bubble included.
  const shownResultId = resultRun?.id ?? null
  useEffect(() => {
    if (pillOpen) return
    setMenuOpen(false)
    if (shownResultId) setCollapsedRunId(shownResultId)
  }, [pillOpen])

  // The pill grows with the text (wider first, then taller, up to four lines).
  useEffect(() => {
    const el = inputRef.current
    if (!el || !el.style) return
    const pill = pillRef.current
    const mirror = mirrorRef.current
    let textWidth = 0
    if (mirror && draft) {
      const longest = draft.split('\n').reduce((a, b) => (b.length > a.length ? b : a), '')
      mirror.textContent = longest
      textWidth = mirror.getBoundingClientRect?.().width ?? 0
    }
    pill?.style?.setProperty?.('--sky-cmp-w', `${pillWidthFor(textWidth, running)}px`)
    const max = INPUT_LINE_PX * INPUT_MAX_LINES + INPUT_PAD_PX
    el.style.height = '0px'
    const natural = el.scrollHeight || INPUT_LINE_PX + INPUT_PAD_PX
    el.style.height = `${Math.min(natural, max)}px`
    el.style.overflowY = natural > max ? 'auto' : 'hidden'
    setMultiline(natural > INPUT_LINE_PX + INPUT_PAD_PX + 2)
  }, [draft, pillOpen, running])

  // Whatever hangs under the pill can keep growing after it mounts (the
  // confirmation unfolds), so follow the dock's real size, not just its content.
  useEffect(() => {
    const el = dockRef.current
    if (!el || typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(() => {
      const h = Math.round(el.getBoundingClientRect().height)
      setDockHeight((cur) => (cur === h ? cur : h))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [pillOpen && !showOnboarding])

  // Voice notices are transient.
  useEffect(() => {
    if (!voiceNotice) return
    const id = setTimeout(() => live.current.actions.setVoiceState({ voiceNotice: null }), NOTICE_MS)
    return () => clearTimeout(id)
  }, [voiceNotice])

  // Click elsewhere closes the menu (the pill itself stays).
  useEffect(() => {
    if (!menuOpen || typeof document === 'undefined') return
    const onDown = (ev: Event) => {
      const target = ev.target as Element | null
      if (!target || typeof target.closest !== 'function') return
      if (target.closest('.sky-cmp-pill, .sky-cmp-panel')) return
      setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [menuOpen])

  // --- Actions ------------------------------------------------------------
  const submit = (text: string) => {
    const trimmed = text.trim()
    if (!trimmed) return
    if (voiceRef.current?.isActive()) voiceRef.current.stop()
    lastSubmittedRef.current = trimmed
    setDraft('')
    setMenuOpen(false)
    if (error) actions.clearError()
    // A new instruction replaces whatever is running (the store stops it first).
    if (clearsMarks(trimmed)) {
      if (hasMarks) clearGuidance()
      return
    }
    const pointedId = pointFor(trimmed)
    if (pointedId === null) return actions.setVoiceState({ voiceNotice: t('companion.missingMark') })
    if (pointedId) void actions.startTask(trimmed, { pointedId })
    else void actions.startTask(trimmed)
  }

  const toggleVoice = () => {
    if (voiceListening) voiceRef.current?.stop()
    else {
      setMenuOpen(false)
      recordingProvider.current = provider?.id
      voiceRef.current?.start()
    }
  }

  const stop = () => {
    if (voiceListening) voiceRef.current?.stop()
    void actions.stopActiveRun(liveRun?.id)
  }

  const hide = () => {
    if (voiceRef.current?.isActive()) voiceRef.current.stop()
    if (resultRun) setCollapsedRunId(resultRun.id)
    actions.setPopoverOpen(false)
  }

  const decide = (approved: boolean) => {
    if (!confirm) return
    if (confirm.kind === 'step' && confirm.runId && confirm.stepId) {
      void actions.confirmRunStep(confirm.runId, confirm.stepId, approved)
    } else if (confirm.approvalId) {
      void actions.decideApproval(confirm.approvalId, approved ? 'allowed-once' : 'rejected')
    }
  }

  const retryRun = view.errorFromRun ? latestRun : null
  const canRetry = retryRun ? Boolean(retryRun.text) : Boolean(lastSubmittedRef.current)
  const retry = () => {
    actions.clearError()
    if (retryRun) {
      setCollapsedRunId(retryRun.id)
      void actions.startTask(retryRun.text, {
        ...(retryRun.sessionId ? { sessionId: retryRun.sessionId } : {}),
        ...(retryRun.requestedMode ? { mode: retryRun.requestedMode } : {}),
      })
    } else if (lastSubmittedRef.current) {
      void actions.startTask(lastSubmittedRef.current)
    }
  }

  const dismissError = () => {
    if (retryRun) setCollapsedRunId(retryRun.id)
    actions.clearError()
  }

  const finishOnboarding = () => {
    writeOnboarded()
    setOnboarded(true)
  }

  // --- Pointer / glow / chip ---------------------------------------------
  const hint = liveRun ? liveRun.targetHint ?? status?.targetHint ?? null : null
  const rectFresh = Boolean(liveRun && targetRect && targetPulseAt >= liveRun.startedAt)
  // Tie the annotation to a live element, not the position of a past click.
  const pointed = resultRun?.pointElementId
    ? uiElements.find((el) => el.id === resultRun.pointElementId)?.rect
    : null
  const pointerTarget = liveRun
    ? resolvePointerTarget(hint, rectFresh ? targetRect : null)
    : resolvePointerTarget(null, pointed ?? null)
  const pointerLabel = liveRun && pointerTarget
    ? describePointerAction(activeStep, hint, uiElements, t)
    : running
      ? narration || (planning ? t('companion.thinking') : t('companion.working'))
      : null
  // Home is just under everything the dock is showing, so the pointer never
  // sits on top of the chip or a confirmation.
  const getHome = (): Point => {
    const r = dockRef.current?.getBoundingClientRect?.()
    if (r && r.width > 0) return { x: r.left + r.width / 2, y: r.bottom + HOME_GAP }
    const vw = typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280
    return { x: vw / 2, y: 30 + HOME_GAP }
  }
  const driveActive = !liveRun?.paused && isDriveRun(liveRun, mode)

  const issue: StatusChipKind | null = deriveStatusChip(status, domBridgeEnabled)
  let chip: { kind: string; text: string; dot: boolean; hint?: string } | null = null
  if (pillOpen && !showOnboarding) {
    if (liveRun?.paused) {
      chip = { kind: 'paused', text: t(liveRun.paused === 'manual' ? 'companion.paused' : 'companion.pointerHold'), dot: false }
    } else if (voiceNotice) {
      chip = { kind: 'notice', text: voiceNotice, dot: false }
    } else if (issue) {
      chip = {
        kind: issue,
        text: t(`companion.chip.${issue}`),
        dot: true,
        hint: issue === 'computerAccess' ? t('companion.chip.computerAccessHint') : t('companion.chip.hint'),
      }
    } else if (liveRun) {
      const count = countActionSteps(liveRun)
      const time = formatElapsed(liveRun.startedAt)
      chip = {
        kind: 'progress',
        text: count > 0 ? t('companion.chip.progress', { count, time }) : t('companion.chip.thinking', { time }),
        dot: false,
      }
    } else if (phase === 'stopped' && stoppedLeft > 0) {
      chip = { kind: 'stopped', text: t('companion.stopped'), dot: false }
    }
  }

  // --- What drops down under the pill ------------------------------------
  const bubbleMode: BubbleRunMode =
    mode === 'drive' || mode === 'dry-run' ? mode : mode === 'live' ? 'drive' : 'background'
  const recentRuns = useMemo(
    () => runs.filter((r) => r.status !== 'running' && r.status !== 'waiting_confirm').slice(0, 5),
    [runs],
  )

  let panel: React.ReactNode = null
  let panelKind = ''
  if (confirm) {
    panelKind = 'confirm'
    panel = (
      <ConfirmCard
        key={confirmKey}
        t={t}
        info={confirm}
        now={now}
        onDecide={decide}
      />
    )
  } else if (phase === 'error') {
    panelKind = 'error'
    const rawError = view.errorText ?? ''
    // Computer-use failures the user can fix read in their language; the
    // host's English stays on hover.
    const localError = view.errorFromRun ? localizeComputerError(rawError, t) : ''
    panel = (
      <ErrorRow
        t={t}
        message={localError || rawError}
        detail={localError ? rawError : undefined}
        canRetry={canRetry}
        onRetry={retry}
        onDismiss={dismissError}
      />
    )
  } else if (menuOpen) {
    panelKind = 'menu'
    panel = editingModels ? (
      <ModelEditor t={t} close={() => setEditingModels(false)} saved={() => {
        setEditingModels(false)
        void actions.refreshAll()
        actions.setVoiceState({ voiceNotice: t('companion.models.saved') })
      }} />
    ) : (
      <>
        <SettingsSheet
          editModels={() => {
            if (voiceRef.current?.isActive()) voiceRef.current.stop()
            setEditingModels(true)
          }}
          status={status}
          t={t}
          mode={bubbleMode}
          actionSpeed={actionSpeed}
          onActionSpeed={actions.setActionSpeed}
          autoConfirm={autoConfirm}
          voiceLabel={voiceEnabled && provider && !voiceAvailable ? t('companion.voice.notReady') : voiceAvailable ? voiceLabel : undefined}
          continuous={continuous}
          onContinuous={voiceAvailable ? (v) => {
            if (voiceRef.current?.isActive()) voiceRef.current.stop()
            setContinuous(v)
          } : undefined}
          onMode={(m) => actions.setMode(m)}
          onAutoConfirm={(v) => actions.setAutoConfirm(v)}
        />
        <RecentList
          t={t}
          runs={recentRuns}
          openRunId={openRecentId}
          now={now}
          onToggle={(id) => setOpenRecentId((cur) => (cur === id ? null : id))}
        />
      </>
    )
  }

  const showPill = pillOpen && !showOnboarding
  // Once whatever just appeared under the pill has finished unfolding, take
  // the home position again. A covered window delivers no resize observations,
  // so this does not rely on them.
  const dockShape = `${showPill ? 1 : 0}|${panelKind}|${chip ? 1 : 0}`
  useEffect(() => {
    const id = setTimeout(() => setHomeTick((n) => n + 1), 320)
    return () => clearTimeout(id)
  }, [dockShape])
  const showFallbackEntry = !pillOpen && !launcherMounted

  return (
    <div
      className="sky-overlay-root sky-cmp-root"
      data-phase={phase}
      data-open={pillOpen ? 'true' : 'false'}
    >
      <EdgeGlow active={driveActive} />
      {resultRun && marks?.length ? (
        <Marks marks={marks} elements={uiElements} t={t} removed={removedIds}
          remove={(id) => setRemoved({ run: resultRun.id, ids: [...removedIds, id] })} />
      ) : null}

      <AgentPointer
        active={(running && !liveRun?.paused) || Boolean(pointed)}
        target={pointerTarget}
        label={pointerLabel}
        labelBusy={!pointerTarget && planning}
        pulseKey={rectFresh ? targetPulseAt : 0}
        reduceMotion={reduceMotion}
        getHome={getHome}
        homeKey={`${showPill ? 1 : 0}|${panelKind}|${chip ? 1 : 0}|${dockHeight}|${homeTick}`}
        speech={speech}
        dismissLabel={t('companion.dismiss')}
        onDismissSpeech={clearGuidance}
      />

      {/* Screen readers hear speech here; the pointer layer is purely visual. */}
      <span className="sky-cmp-sr" role="status" aria-live="polite">
        {speech ? `${t('companion.say.label')}: ${speech.text}` : ''}
      </span>
      {showPill ? (
        <div ref={dockRef} className="sky-cmp-dock">
          <section
            ref={pillRef}
            className="sky-cmp-pill"
            data-running={running ? 'true' : undefined}
            data-multiline={multiline ? 'true' : undefined}
            data-listening={voiceListening ? 'true' : undefined}
            data-window-drag-exclude=""
            aria-label="SkyDrive"
          >
            <button
              type="button"
              className="sky-cmp-close"
              aria-label={t('companion.hide')}
              title={`${t('companion.hide')} · ${hotkey}`}
              onClick={hide}
            >
              <IconClose size={9} />
            </button>
            <ComposeRow
              t={t}
              draft={draft}
              listening={voiceListening}
              voiceLabel={voiceLabel}
              continuous={continuous}
              running={running}
              voiceAvailable={voiceAvailable}
              inputRef={inputRef}
              onDraft={setDraft}
              onSubmit={() => submit(draft)}
              onToggleVoice={toggleVoice}
              onStop={stop}
              paused={liveRun?.paused === 'manual'}
              onPause={liveRun?.status === 'running' && liveRun.origin !== 'tool'
                ? () => void actions.pauseActiveRun(liveRun.id, liveRun.paused === 'manual' ? 'resume' : 'manual')
                : undefined}
              menuOpen={menuOpen}
              onToggleMenu={() => {
                if (phase === 'error') {
                  dismissError()
                  setMenuOpen(true)
                } else setMenuOpen(v => !v)
              }}
              onEscape={() => {
                if (!live.current.menuOpen) return false
                setMenuOpen(false)
                return true
              }}
            />
            <span ref={mirrorRef} className="sky-cmp-mirror" aria-hidden="true" />
          </section>

          {panel ? (
            <div className="sky-cmp-panel" data-kind={panelKind} data-window-drag-exclude="">
              {panel}
            </div>
          ) : null}

          {chip ? (
            <span
              className="sky-cmp-chip"
              data-kind={chip.kind}
              data-window-drag-exclude=""
              role="status"
              title={chip.hint}
            >
              {chip.dot ? <span className="sky-cmp-chip-dot" aria-hidden="true" /> : null}
              <span className={chip.kind === 'progress' ? 'sky-cmp-num' : undefined}>{chip.text}</span>
            </span>
          ) : null}
        </div>
      ) : null}

      {showFallbackEntry ? (
        <button
          type="button"
          className="sky-cmp-entry"
          data-busy={running ? 'true' : undefined}
          data-window-drag-exclude=""
          aria-label={t('companion.entry.label')}
          title={t('companion.entry.tooltip', { hotkey })}
          onClick={() => actions.setPopoverOpen(true)}
        >
          <SkyDriveOrbGlyph size={20} busy={running} />
        </button>
      ) : null}

      {showOnboarding ? (
        <Onboarding
          t={t}
          hotkey={hotkey}
          onStart={finishOnboarding}
          onExample={(prompt) => {
            finishOnboarding()
            submit(prompt)
          }}
          onClose={() => {
            finishOnboarding()
            actions.setPopoverOpen(false)
          }}
        />
      ) : null}
    </div>
  )
}
