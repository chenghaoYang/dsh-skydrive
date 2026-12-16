/**
 * The pill's composer row plus the pieces that drop down under it (settings,
 * recent runs, an error line). The pill surface itself lives in Companion.tsx.
 */

import React from 'react'
import { SkyDriveMark } from '../brand/Mark'
import type { ActionSpeed, RunRecord, RunStep, PluginStatus } from '../../host/types'
import { formatDurationSeconds, formatElapsed, type TranslateFn } from '../shared/state'
import {
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconClose,
  IconDashedCircle,
  IconDot,
  IconMic,
  IconSliders,
  IconRetry,
  IconSkip,
} from './icons'
import { describeAction, describeStepResult, localizeComputerError, localizeComputerReason, verificationLabel } from './model'

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

export function StopButton(props: { t: TranslateFn; onStop: () => void }): React.ReactElement {
  const label = props.t('companion.stop')
  return (
    <button type="button" className="sky-cmp-stop" aria-label={label} title={label} onClick={props.onStop}>
      <span className="sky-cmp-stop-glyph" aria-hidden="true" />
    </button>
  )
}

function LevelBars(): React.ReactElement {
  return (
    <span className="sky-cmp-bars" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  )
}

// ---------------------------------------------------------------------------
// The composer: the pill's one and only row
// ---------------------------------------------------------------------------

export interface ComposeRowProps {
  t: TranslateFn
  draft: string
  listening: boolean
  /** A run is live: the composer stays usable and a stop button joins it. */
  running: boolean
  /** Speech recognition exists here; without it the mic is not offered. */
  voiceAvailable: boolean
  voiceLabel?: string
  continuous?: boolean
  inputRef: { current: HTMLTextAreaElement | null }
  onDraft: (text: string) => void
  onSubmit: () => void
  onToggleVoice: () => void
  onStop: () => void
  paused?: boolean
  onPause?: () => void
  menuOpen: boolean
  onToggleMenu: () => void
  /** Esc inside the field: return true when it was consumed (e.g. closed the menu). */
  onEscape?: () => boolean
}

export function ComposeRow(props: ComposeRowProps): React.ReactElement {
  const { t, draft, listening, running } = props
  const hasText = draft.trim().length > 0

  const onKeyDown = (ev: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (ev.metaKey && ev.code === 'KeyD' && !ev.shiftKey && !ev.altKey &&
        (listening || (props.voiceAvailable && !hasText))) {
      ev.preventDefault()
      ev.stopPropagation()
      if (!ev.repeat) props.onToggleVoice()
      return
    }
    if (ev.key === 'Escape') {
      if (props.onEscape?.()) {
        ev.preventDefault()
        ev.stopPropagation()
        ev.nativeEvent?.stopPropagation?.()
      }
      return
    }
    if (ev.key !== 'Enter' || ev.shiftKey) return
    if (listening) {
      ev.preventDefault()
      return
    }
    // Never submit while an IME (pinyin etc.) is still composing.
    const native = ev.nativeEvent as KeyboardEvent | undefined
    if (native?.isComposing || native?.keyCode === 229) return
    ev.preventDefault()
    props.onSubmit()
  }

  return (
    <form
      className="sky-cmp-row sky-cmp-row-compose"
      onSubmit={(ev) => {
        ev.preventDefault()
        props.onSubmit()
      }}
    >
      <SkyDriveMark size={20} className="sky-cmp-emblem" state={listening ? 'listening' : running ? 'working' : 'idle'} />
      <textarea
        ref={(el) => {
          props.inputRef.current = el
        }}
        className="sky-cmp-input"
        rows={1}
        value={draft}
        readOnly={listening}
        placeholder={listening ? t(props.continuous ? 'companion.voice.live' : 'companion.voice.listening') : t('companion.compose.placeholder')}
        aria-label={t('companion.compose.label')}
        spellCheck={false}
        onChange={(ev) => props.onDraft(ev.target.value)}
        onKeyDown={onKeyDown}
      />
      <span className="sky-cmp-row-tools">
        <button
          type="button"
          className="sky-cmp-icon-btn sky-cmp-menu-btn"
          aria-pressed={props.menuOpen ? 'true' : 'false'}
          aria-label={t('companion.settings.open')}
          title={t('companion.settings.open')}
          onClick={props.onToggleMenu}
        >
          <IconSliders size={15} />
        </button>
        {listening ? (
          <button
            type="button"
            className="sky-cmp-icon-btn sky-cmp-mic"
            data-active="true"
            aria-pressed="true"
            aria-label={t('companion.voice.stop')}
            title={t('companion.voice.stop')}
            onClick={props.onToggleVoice}
          >
            <LevelBars />
          </button>
        ) : hasText ? (
          <button
            type="submit"
            className="sky-cmp-icon-btn sky-cmp-send"
            aria-label={t('companion.compose.send')}
            title={t('companion.compose.send')}
          >
            <IconArrowUp size={14} />
          </button>
        ) : props.voiceAvailable ? (
          <button
            type="button"
            className="sky-cmp-icon-btn sky-cmp-mic"
            aria-pressed="false"
            aria-label={t('companion.voice.start')}
            title={[t('companion.voice.start'), props.voiceLabel].filter(Boolean).join(' · ')}
            onClick={props.onToggleVoice}
          >
            <IconMic size={15} />
          </button>
        ) : null}
        {running && props.onPause ? (
          <button type="button" className="sky-cmp-icon-btn sky-cmp-pause"
            title={t(props.paused ? 'companion.resume' : 'companion.pause')}
            aria-label={t(props.paused ? 'companion.resume' : 'companion.pause')}
            onClick={props.onPause}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
              {props.paused ? <path d="M4 2L14 8L4 14Z" /> : <path d="M3.5 2.5h3v11h-3zm6 0h3v11h-3z" />}
            </svg>
          </button>
        ) : null}
        {running ? <StopButton t={t} onStop={props.onStop} /> : null}
      </span>
    </form>
  )
}

// ---------------------------------------------------------------------------
// Run detail (history) / error
// ---------------------------------------------------------------------------

function stepStatusKey(step: RunStep): 'executed' | 'simulated' | 'denied' | 'error' | 'pending' {
  switch (step.status) {
    case 'executed':
      return step.result?.ok === false || step.result?.readback?.valueMatches === false ? 'error' : 'executed'
    case 'simulated':
      return 'simulated'
    case 'denied':
      return 'denied'
    case 'error':
      return 'error'
    default:
      return 'pending'
  }
}

function StepIcon(props: { status: ReturnType<typeof stepStatusKey> }): React.ReactElement {
  switch (props.status) {
    case 'executed':
      return <IconCheck size={14} />
    case 'simulated':
      return <IconDashedCircle size={14} />
    case 'denied':
      return <IconSkip size={14} />
    case 'error':
      return <IconClose size={14} />
    default:
      return <IconDot size={14} />
  }
}

/** What the host recorded for a step (English): kept as the hover detail. */
function stepHostText(step: RunStep): string {
  return step.result?.summary?.trim() || step.verdict?.reason?.trim() || (step.action?.kind ?? '').replace(/_/g, ' ')
}

function stepText(step: RunStep, t: TranslateFn): string {
  const args = (step.action?.args ?? {}) as Record<string, unknown>
  if (step.action?.kind === 'say' && typeof args.text === 'string' && args.text.trim()) {
    return args.text.trim()
  }
  return describeStepResult(step, t) || describeAction(step.action, t) || stepHostText(step)
}

/**
 * Why one step failed or was refused, shown under it: a run that struggles
 * should say what went wrong without a hover. Localized where the host's
 * wording is known, else the host's own (English) sentence.
 */
function stepWhy(step: RunStep, t: TranslateFn, shown: string): string {
  const denied = step.status === 'denied'
  const raw = ((denied ? step.verdict?.reason : step.result?.error) ?? '').trim()
  if (!raw) return ''
  if (denied) {
    if (/^Stop at a preview/.test(raw)) return t('companion.error.preview')
    if (/^List the proposed changes/.test(raw)) return t('companion.error.noDelete')
    if (/^Guidance only/.test(raw)) return t('companion.error.guidance')
    if (/^The proposed value differs/.test(raw)) return t('companion.error.fieldText')
    if (/^Human verification required/.test(raw)) return t('companion.error.humanCheck')
  }
  const text = (denied ? localizeComputerReason(raw, t) : localizeComputerError(raw, t)) || raw
  if (text === shown) return ''
  return text.length > 220 ? `${text.slice(0, 219)}…` : text
}

/**
 * Why the run could not do its work, in the user's language: the run's own
 * error, else a computer-use failure a step hit (no access, feature off) that
 * the user can fix. `raw` is the host's English for the hover title.
 */
function runFailure(run: RunRecord, t: TranslateFn): { text: string; raw: string } | null {
  if (run.status === 'error' && run.error) {
    return { text: localizeComputerError(run.error, t) || run.error, raw: run.error }
  }
  for (const [index, step] of (run.steps ?? []).entries()) {
    if (step.result?.ok !== false || !step.action?.kind?.startsWith('computer_')) continue
    const raw = step.result.error?.trim() || step.result.summary?.trim() || ''
    // A later read can find an app's window by title. Keep the original
    // error on its step without presenting it again as the final outcome.
    const target = step.action.args
    if (step.action.kind === 'computer_look' && /No visible window for pid/.test(raw) &&
        run.steps.slice(index + 1).some(s => s.action.kind === 'computer_look' && s.result?.ok &&
          ((target?.pid && target.pid === s.action.args?.pid) || (target?.app && target.app === s.action.args?.app)))) continue
    const text = localizeComputerError(raw, t)
    if (text) return { text, raw }
  }
  return null
}

/** Detail of one run: the task, every step with status and timing, and a meta line. */
export function RunSheet(props: { t: TranslateFn; run: RunRecord }): React.ReactElement {
  const { t, run } = props
  const elapsed = formatElapsed(run.startedAt, run.finishedAt)
  const steps = (run.steps ?? []).filter((s) => s.action?.kind !== 'done')
  const incomplete = run.incomplete === true
  const unverified = run.verification === 'unverified' && !incomplete
  const failed = runFailure(run, t)
  // "Ran out of turns …" is the host's English; the incomplete note says it.
  const result =
    run.status === 'done' && !(incomplete && run.summarySource === 'steps') ? run.summary?.trim() : ''
  // How much the fast decision model was asked, and how quickly it answered.
  const stats = run.deciderStats
  const decider =
    stats && stats.calls > 0 ? { count: stats.calls, ms: Math.round(stats.avgMs) } : null
  return (
    <div className="sky-cmp-sheet">
      <p className="sky-cmp-sheet-task" title={run.text}>
        {run.text}
      </p>
      {run.status === 'stopped' ? <p className="sky-cmp-sheet-note">{t('companion.stopped')}</p> : null}
      {incomplete ? (
        <p className="sky-cmp-sheet-note" title={run.verificationNote}>
          {t(run.incompleteReason === 'stuck' ? 'companion.done.stuck' : 'companion.done.incomplete')}
        </p>
      ) : null}
      {unverified ? (
        <p className="sky-cmp-sheet-note" title={run.verificationNote}>
          {verificationLabel(run, t) ?? t('companion.done.unverifiedHint')}
        </p>
      ) : null}
      {steps.length > 0 ? (
        <ol className="sky-cmp-steps">
          {steps.map((step) => {
            const status = stepStatusKey(step)
            const dur = formatDurationSeconds(step.timing?.totalMs ?? step.result?.durationMs)
            const text = stepText(step, t)
            const detail = step.action?.kind === 'say' ? text : stepHostText(step)
            const matched = step.result?.readback?.valueMatches
            const why = matched === false ? t('companion.done.fieldMismatch') :
              status === 'error' || status === 'denied' ? stepWhy(step, t, text) : ''
            return (
              <li key={step.stepId} className="sky-cmp-step" data-status={status}>
                <span className="sky-cmp-step-icon" role="img" aria-label={t(`companion.step.${status}`)}>
                  <StepIcon status={status} />
                </span>
                <span className="sky-cmp-step-text" title={detail && detail !== text ? detail : text}>
                  {matched ? text + ' · ' + t('companion.receipt.matched') : text}
                </span>
                {dur ? <span className="sky-cmp-step-dur sky-cmp-num">{dur}</span> : null}
                {step.confirmation ? (
                  <span className="sky-cmp-step-why">{t('companion.receipt.' + step.confirmation)}</span>
                ) : null}
                {why ? (
                  <span className="sky-cmp-step-why" title={why}>
                    {why}
                  </span>
                ) : null}
              </li>
            )
          })}
        </ol>
      ) : run.pointElementId || run.marks?.length || run.summarySource === 'systemone' || run.summarySource === 'local' ? null : (
        <p className="sky-cmp-faint">{t('companion.done.noSteps')}</p>
      )}
      {failed ? (
        <p className="sky-cmp-sheet-note" data-tone="error" title={failed.raw !== failed.text ? failed.raw : undefined}>
          {failed.text}
        </p>
      ) : null}
      {result ? <p className="sky-cmp-sheet-result">{result}</p> : null}
      <div className="sky-cmp-sheet-foot">
        {run.summarySource === 'local' ? <span className="sky-cmp-meta">{t('companion.done.local')}</span> : null}
        {run.summarySource === 'systemone' ? <span className="sky-cmp-meta">{t('companion.done.semantic')}</span> : null}
        {run.plannerModel ? <span className="sky-cmp-meta">{run.plannerModel}</span> : null}
        <span className="sky-cmp-meta sky-cmp-num">
          {t('companion.done.meta', { count: run.steps?.length ?? 0, time: elapsed })}
        </span>
        {decider ? (
          <span className="sky-cmp-meta sky-cmp-num" title={run.deciderBackend}>
            {[t('companion.done.decider', decider), run.deciderBackend].filter(Boolean).join(' · ')}
          </span>
        ) : null}
      </div>
    </div>
  )
}

export type BubbleRunMode = 'background' | 'drive' | 'dry-run'

export interface SettingsSheetProps {
  editModels: () => void
  status?: PluginStatus | null
  t: TranslateFn
  mode: BubbleRunMode
  autoConfirm: boolean
  actionSpeed?: ActionSpeed
  onActionSpeed?: (value: ActionSpeed) => void
  voiceLabel?: string
  continuous?: boolean
  onContinuous?: (value: boolean) => void
  onMode: (mode: BubbleRunMode) => void
  onAutoConfirm: (value: boolean) => void
}

const RUN_MODES: Array<{ id: BubbleRunMode; key: string }> = [
  { id: 'background', key: 'background' },
  { id: 'drive', key: 'drive' },
  { id: 'dry-run', key: 'dryRun' },
]

function ModelSummary({ t, status, editModels }: Pick<SettingsSheetProps, 't' | 'status' | 'editModels'>) {
  const config = status?.settings
  if (!config) return null
  const planner = status?.planner?.model || (config.plannerTransport === 'dsh' && status?.planner?.reachable ? t('companion.models.dsh') : t('companion.models.unset'))
  const decision = config.deciderBackend === 'local' ? t('companion.models.rules') : config.deciderModel || t('companion.models.unset')
  const speech = !config.voiceInput ? t('companion.models.off') : config.audioTransport === 'browser'
    ? t('companion.voice.browser') : status?.speech?.name || t('companion.models.unset')
  return (
    <section className="sky-cmp-models">
      <div className="sky-model-heading">
        <span>{t('companion.models.title')}</span>
        <button type="button" onClick={editModels}>{t('companion.models.edit')}</button>
      </div>
      <dl>
        <dt>{t('companion.models.planner')}</dt><dd title={planner}>{planner}</dd>
        <dt>{t('companion.models.decider')}</dt><dd title={decision}>{decision}</dd>
        <dt>{t('companion.models.speech')}</dt><dd title={speech}>{speech}</dd>
      </dl>
    </section>
  )
}


export function SettingsSheet(props: SettingsSheetProps): React.ReactElement {
  const { t, mode, autoConfirm } = props
  const current = RUN_MODES.find((m) => m.id === mode) ?? RUN_MODES[0]
  return (
        <div className="sky-cmp-settings">
          <div className="sky-cmp-recent-label">{t('companion.settings.mode')}</div>
          <div className="sky-cmp-seg" role="radiogroup" aria-label={t('companion.settings.mode')}>
            {RUN_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={m.id === mode}
                className="sky-cmp-seg-btn"
                onClick={() => props.onMode(m.id)}
              >
                {t(`companion.settings.mode.${m.key}`)}
              </button>
            ))}
          </div>
          <p className="sky-cmp-settings-hint">{t(`companion.settings.mode.${current.key}Hint`)}</p>
          {mode === 'drive' && props.onActionSpeed ? (
            <label className="sky-cmp-pace">
              {t('companion.speed')}
              <select className="sky-cmp-pace-select" value={props.actionSpeed || 'fast'}
                onChange={(e) => props.onActionSpeed?.(e.target.value as ActionSpeed)}>
                <option value="fast">{t('companion.speed.fast')}</option>
                <option value="balanced">{t('companion.speed.balanced')}</option>
                <option value="deliberate">{t('companion.speed.deliberate')}</option>
              </select>
            </label>
          ) : null}
          <button
            type="button"
            role="switch"
            aria-checked={autoConfirm}
            className="sky-cmp-switch-row"
            onClick={() => props.onAutoConfirm(!autoConfirm)}
          >
            <span className="sky-cmp-switch-text">
              <span>{t('companion.settings.autoConfirm')}</span>
              <span className="sky-cmp-settings-hint">{t('companion.settings.autoConfirmHint')}</span>
            </span>
            <span className="sky-cmp-switch" data-on={autoConfirm ? 'true' : undefined} aria-hidden="true" />
          </button>
          {props.onContinuous ? (
            <button type="button" role="switch" className="sky-cmp-switch-row" aria-checked={!!props.continuous}
              onClick={() => props.onContinuous?.(!props.continuous)}>
              <span className="sky-cmp-switch-text">
                <span>{t('companion.voice.continuous')}</span>
                <span className="sky-cmp-settings-hint">{props.voiceLabel} · {t('companion.voice.continuousHint')}</span>
              </span>
              <span className="sky-cmp-switch" data-on={props.continuous ? 'true' : undefined} aria-hidden="true" />
            </button>
          ) : props.voiceLabel ? <p className="sky-cmp-settings-hint">{props.voiceLabel}</p> : null}
          <ModelSummary t={t} status={props.status} editModels={props.editModels} />
        </div>
  )
}

function relativeTime(t: TranslateFn, at: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - at) / 1000))
  if (sec < 60) return t('companion.recent.justNow')
  if (sec < 3600) return t('companion.recent.minutes', { n: Math.floor(sec / 60) })
  if (sec < 86400) return t('companion.recent.hours', { n: Math.floor(sec / 3600) })
  return t('companion.recent.days', { n: Math.floor(sec / 86400) })
}

export interface RecentListProps {
  t: TranslateFn
  runs: RunRecord[]
  openRunId: string | null
  now: number
  onToggle: (runId: string) => void
}

/** History inside the bubble: shown under an empty composer, Spotlight-style. */
export function RecentList(props: RecentListProps): React.ReactElement | null {
  const { t, runs, openRunId, now } = props
  if (runs.length === 0) return null
  return (
        <div className="sky-cmp-recent">
          <div className="sky-cmp-recent-label">{t('companion.recent.title')}</div>
          <ul className="sky-cmp-recent-list">
            {runs.map((run) => {
              const open = run.id === openRunId
              return (
                <li key={run.id} className="sky-cmp-recent-item" data-open={open ? 'true' : undefined}>
                  <button
                    type="button"
                    className="sky-cmp-recent-btn"
                    aria-expanded={open}
                    onClick={() => props.onToggle(run.id)}
                  >
                    <span
                      className="sky-cmp-recent-dot"
                      data-status={run.incomplete === true ? 'incomplete' : run.status}
                      aria-hidden="true"
                    />
                    <span className="sky-cmp-recent-text" title={run.text}>
                      {run.text}
                    </span>
                    <span className="sky-cmp-meta sky-cmp-num">{relativeTime(t, run.finishedAt ?? run.startedAt, now)}</span>
                    <span className="sky-cmp-chevron" data-open={open ? 'true' : undefined} aria-hidden="true">
                      <IconChevronDown size={14} />
                    </span>
                  </button>
                  {open ? <RunSheet t={t} run={run} /> : null}
                </li>
              )
            })}
          </ul>
        </div>
  )
}

export interface ErrorRowProps {
  t: TranslateFn
  message: string
  /** The original wording when `message` is a translation of it (hover). */
  detail?: string
  canRetry: boolean
  onRetry: () => void
  onDismiss: () => void
}

export function ErrorRow(props: ErrorRowProps): React.ReactElement {
  const { t } = props
  const msg = props.message || t('companion.error.title')
  return (
    <div className="sky-cmp-row sky-cmp-row-error" role="alert">
      <span className="sky-cmp-err-dot" aria-hidden="true" />
      <span className="sky-cmp-err-text" title={props.detail || msg}>
        {msg}
      </span>
      {props.canRetry ? (
        <button type="button" className="sky-cmp-text-btn" onClick={props.onRetry}>
          <IconRetry size={14} />
          <span>{t('companion.error.retry')}</span>
        </button>
      ) : null}
      <button
        type="button"
        className="sky-cmp-icon-btn sky-cmp-icon-btn-sm"
        aria-label={t('companion.dismiss')}
        title={t('companion.dismiss')}
        onClick={props.onDismiss}
      >
        <IconClose size={14} />
      </button>
    </div>
  )
}
