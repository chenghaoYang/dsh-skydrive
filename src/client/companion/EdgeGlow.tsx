/**
 * "In control" edge glow: while a Drive-mode run is live, a thin sky-gradient
 * line plus a faint inner haze rims the window so it is obvious that SkyDrive
 * is operating the UI. Purely decorative (pointer-events: none, aria-hidden);
 * breathing is disabled under prefers-reduced-motion.
 */

import React from 'react'

export function EdgeGlow(props: { active: boolean }): React.ReactElement {
  return (
    <div className="sky-cmp-edge" data-active={props.active ? 'true' : 'false'} aria-hidden="true">
      <span className="sky-cmp-edge-haze" />
      <span className="sky-cmp-edge-line" />
    </div>
  )
}
