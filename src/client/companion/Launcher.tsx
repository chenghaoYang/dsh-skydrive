/**
 * The SkyDrive entry point: one small round button in DSH's own seat for
 * sidebar-footer actions (`sidebar.footer.action`, the row just above the
 * account name). Clicking it shows or hides the pill at the top of the window;
 * an arc travels around its ring while a run is live, and it carries a dot
 * when something waits for the user's OK.
 *
 * Contract: module-scope component, no ctx; state only through the
 * selector-narrowed `props.useState(selector)`. Wrapped in `sky-overlay-root`
 * so the DOM bridge never clicks SkyDrive's own entry.
 */

import './companion.css'
import React, { useEffect, useMemo } from 'react'
import { SkyDriveOrbGlyph } from '../brand/Mark'
import {
  fallbackStateHook,
  makeTranslate,
  NOOP_ACTIONS,
  type SkyDriveClientActions,
  type StateSelectorHook,
  type TranslateFn,
} from '../shared/state'
import { COMPANION_COPY } from './copy'
import { hotkeyLabel, isLiveRun } from './model'

export interface SkyDriveLauncherProps {
  t?: TranslateFn
  wide?: boolean
  useState?: StateSelectorHook
  actions?: SkyDriveClientActions
}

export function SkyDriveLauncher(props: SkyDriveLauncherProps): React.ReactElement {
  const t = useMemo(() => makeTranslate(props.t, COMPANION_COPY), [props.t])
  const useSlice = props.useState ?? fallbackStateHook
  const actions = props.actions ?? NOOP_ACTIONS

  const open = useSlice((s) => s.popoverOpen)
  const busy = useSlice((s) => s.busyAction === 'run' || s.runs.some((r) => isLiveRun(r)))
  const waiting = useSlice(
    (s) =>
      s.runs.some((r) => r.status === 'waiting_confirm') ||
      s.pendingApprovals.some((a) => a.status !== 'resolved'),
  )

  // Tell the overlay the launcher exists; without it (sidebar hidden, older
  // DSH) the overlay shows its own small fallback entry.
  const setMounted = actions.setLauncherMounted
  useEffect(() => {
    setMounted(true)
    return () => setMounted(false)
  }, [setMounted])

  const label = open ? t('companion.launcher.hide') : t('companion.launcher.show')
  return (
    <span className="sky-overlay-root sky-launcher-wrap">
      <button
        type="button"
        className="sky-launcher"
        data-open={open ? 'true' : undefined}
        data-busy={busy ? 'true' : undefined}
        aria-pressed={open}
        aria-label={label}
        title={`${label} · ${hotkeyLabel()}`}
        onClick={() => actions.togglePopover()}
      >
        <SkyDriveOrbGlyph size={20} busy={busy && !waiting} />
        {waiting ? <span className="sky-launcher-dot" aria-hidden="true" /> : null}
      </button>
    </span>
  )
}
