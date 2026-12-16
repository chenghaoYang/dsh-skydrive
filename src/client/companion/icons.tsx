/**
 * Small stroke icons for the companion (16px grid, currentColor, 1.5px
 * strokes with round caps so they sit with DSH's native iconography).
 */

import React from 'react'

interface IconProps {
  size?: number
  className?: string
}

function Svg(props: IconProps & { children: React.ReactNode }): React.ReactElement {
  const size = props.size ?? 16
  return (
    <svg
      className={props.className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {props.children}
    </svg>
  )
}

const stroke = {
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
}

export function IconMic(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" {...stroke} />
      <path d="M3.25 7.75a4.75 4.75 0 0 0 9.5 0M8 12.5v1.75" {...stroke} />
    </Svg>
  )
}

export function IconSliders(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M2.75 5h6.5M12.25 5h1M2.75 11h1M6.75 11h6.5" {...stroke} />
      <circle cx="10.75" cy="5" r="1.5" {...stroke} />
      <circle cx="5.25" cy="11" r="1.5" {...stroke} />
    </Svg>
  )
}

export function IconArrowUp(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M8 13V3.25M3.75 7.5 8 3.25l4.25 4.25" {...stroke} strokeWidth={1.75} />
    </Svg>
  )
}

export function IconCheck(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="m4 8.25 2.6 2.5L12 5.5" {...stroke} strokeWidth={1.75} />
    </Svg>
  )
}

export function IconChevronDown(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="m4.5 6.25 3.5 3.5 3.5-3.5" {...stroke} />
    </Svg>
  )
}

export function IconClose(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="m4.5 4.5 7 7m0-7-7 7" {...stroke} />
    </Svg>
  )
}

export function IconRetry(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M12.75 8a4.75 4.75 0 1 1-1.4-3.37M12.5 2.5v2.75H9.75" {...stroke} />
    </Svg>
  )
}

export function IconArrowRight(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <path d="M3.25 8h9.5M8.75 4l4 4-4 4" {...stroke} />
    </Svg>
  )
}

export function IconSkip(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5" {...stroke} />
      <path d="m4.75 11.25 6.5-6.5" {...stroke} />
    </Svg>
  )
}

export function IconDot(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="2.25" fill="currentColor" />
    </Svg>
  )
}

export function IconDashedCircle(props: IconProps): React.ReactElement {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="4.75" {...stroke} strokeDasharray="2 2.2" />
    </Svg>
  )
}
