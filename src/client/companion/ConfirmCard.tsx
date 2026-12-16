/**
 * Inline confirmation: the pill grows downward into a compact card that says
 * what is about to happen, how risky it is, how long until the host skips it,
 * and offers Deny / Allow. Covers both SafetyGate run steps
 * (`actions.confirmRunStep`) and DSH tool approvals (`actions.decideApproval`).
 */

import React, { useId, useState } from 'react'
import type { TranslateFn } from '../shared/state'
import {
  confirmRemaining,
  describeAction,
  localizeComputerReason,
  riskLevel,
  scheduleDetails,
  type ConfirmInfo,
} from './model'

const RING_R = 8.25
const RING_C = 2 * Math.PI * RING_R

function CountdownRing(props: { secs: number; fraction: number; label: string }): React.ReactElement {
  return (
    <span
      className="sky-cmp-ring-count"
      data-urgent={props.secs <= 5 ? 'true' : undefined}
      role="timer"
      aria-label={props.label}
      title={props.label}
    >
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
        <circle className="sky-cmp-ring-track" cx="11" cy="11" r={RING_R} />
        <circle
          className="sky-cmp-ring-progress"
          cx="11"
          cy="11"
          r={RING_R}
          strokeDasharray={RING_C.toFixed(3)}
          strokeDashoffset={(RING_C * (1 - props.fraction)).toFixed(3)}
          transform="rotate(-90 11 11)"
        />
      </svg>
      <span className="sky-cmp-ring-num sky-cmp-num">{props.secs}</span>
    </span>
  )
}

export interface ConfirmCardProps {
  t: TranslateFn
  info: ConfirmInfo
  now: number
  onDecide: (approved: boolean) => void
}

export function ConfirmCard(props: ConfirmCardProps): React.ReactElement {
  const { t, info } = props
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const titleId = `sky-cmp-confirm-title-${uid}`
  const descId = `sky-cmp-confirm-desc-${uid}`
  const [decided, setDecided] = useState(false)
  const remaining = confirmRemaining(info, props.now)
  const level = riskLevel(info.risk)
  const isApproval = info.kind === 'approval'
  const summary = isApproval
    ? t('companion.confirm.approvalSummary', { tool: info.toolName ?? info.summary })
    : describeAction(info.action, t) || info.summary
  // Why it is asking, in the user's language; the host's own wording (English,
  // sometimes with scores) stays available on hover. Computer-use policy
  // reasons are specific (which app, which control), so they keep that.
  const computerWhy = info.consent?.kind === 'system-input'
    ? t('companion.confirm.why.systemInput')
    : info.consent?.kind === 'app-access'
      ? t('companion.confirm.why.appAccess', { app: info.consent.app || t('companion.confirm.thisApp') })
      : !isApproval && (info.action?.kind?.startsWith('computer_') || info.action?.kind === 'ui_click') ? localizeComputerReason(info.detail, t) : ''
  const action = info.action
  const change = action?.kind === 'ui_select'
    ? [action.args?.expectedOption, action.args?.option].filter(Boolean).join(' → ')
    : action?.kind === 'install_plugin' || action?.kind === 'set_plugin_enabled'
    ? [action.args?.spec || action.args?.name, t('companion.plugin.why')].join('\n')
    : action?.kind === 'computer_screenshot'
      ? t('companion.confirm.why.screenshot', { model: action.args?.model })
      : action?.kind.endsWith('_schedule') ? scheduleDetails(action, t) : ''
  const why = isApproval
    ? info.detail
    : change || computerWhy ||
      (info.failClosed
        ? t('companion.confirm.why.unavailable')
        : info.source === 'decider'
          ? t('companion.confirm.why.decider')
          : t('companion.confirm.why.policy'))

  const decide = (approved: boolean) => {
    if (decided) return
    setDecided(true)
    props.onDecide(approved)
  }

  return (
    <div className="sky-cmp-confirm" role="alertdialog" aria-labelledby={titleId} aria-describedby={descId}>
      <div className="sky-cmp-confirm-head">
        <span className="sky-cmp-confirm-dot" aria-hidden="true" />
        <span id={titleId} className="sky-cmp-confirm-title">
          {isApproval ? t('companion.confirm.approvalTitle') : t('companion.confirm.title')}
        </span>
        {level ? (
          <span className="sky-cmp-risk" data-level={level}>
            {t(`companion.risk.${level}`)}
          </span>
        ) : null}
        <span className="sky-cmp-spacer" />
        {remaining ? (
          <CountdownRing
            secs={remaining.secs}
            fraction={remaining.fraction}
            label={t('companion.confirm.skipIn', { secs: remaining.secs })}
          />
        ) : null}
      </div>
      <div className="sky-cmp-expand">
        <div className="sky-cmp-expand-inner">
          <div id={descId} className="sky-cmp-confirm-body">
            <p className="sky-cmp-confirm-summary">{summary}</p>
            {why ? (
              <p className="sky-cmp-confirm-detail" data-consent={change ? 'change' : info.consent?.kind} title={isApproval ? undefined : info.detail}>
                {why}
              </p>
            ) : null}
          </div>
          <div className="sky-cmp-confirm-actions">
            <button
              type="button"
              className="sky-cmp-btn"
              data-variant="quiet"
              disabled={decided}
              onClick={() => decide(false)}
            >
              {t('companion.confirm.deny')}
            </button>
            <button
              type="button"
              className="sky-cmp-btn"
              data-variant="primary"
              disabled={decided}
              onClick={() => decide(true)}
            >
              {t('companion.confirm.allow')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
