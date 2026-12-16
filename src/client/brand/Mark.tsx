/** DSH SkyDrive. The navigation arrow and its contrail share a 24-unit grid. */
import React, { useId } from 'react'
import type { BuddyState } from '../../host/types'
import './tokens.css'

// ---------------------------------------------------------------------------
// Geometry (24 x 24 design grid)
// ---------------------------------------------------------------------------

/** Continuous-corner tile ("squircle"): straight edges, one cubic per corner. */
const TILE_D =
  'M8.6 0H15.4C22.8 0 24 1.2 24 8.6V15.4C24 22.8 22.8 24 15.4 24H8.6C1.2 24 0 22.8 0 15.4V8.6C0 1.2 1.2 0 8.6 0Z'

const CURSOR_D =
  'M4.1 11.3 18.8 4.4Q20.3 3.8 19.8 5.4L13.7 19.8Q13.1 21 12.5 19.7L10.1 14.4 16.7 7.4 9.2 13.1 4.2 12.5Q2.8 12.2 4.1 11.3Z'

const TRAIL_D = 'M4.5 18.8 7.9 15.6'

/** Agent pointer, tip exactly at (0, 0). Upper left points exactly to the target. */
const POINTER_D =
  'M-0.1 0.57L1.16 13.06Q1.34 14.76 2.57 13.59L4.46 11.81Q5.19 11.13 6.18 11.07L9.54 10.89Q11.24 10.8 10.02 9.61L0.51 0.28Q-0.2 -0.42 -0.1 0.57Z'

/** Short comet tail for the agent pointer (first ~70% of the mark's arc). */
const POINTER_TRAIL_D = 'M9.1 14.07Q14.82 13.49 17.62 18.81'



// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Gradient / clip ids must be unique per instance and safe inside `url(#...)`. */
function useSvgId(): string {
  return `sky${useId().replace(/[^A-Za-z0-9_-]/g, '')}`
}

function cx(...names: Array<string | false | undefined>): string {
  return names.filter(Boolean).join(' ')
}

const sky1 = { stopColor: 'var(--sky-ink-1)' }
const sky2 = { stopColor: 'var(--sky-ink-2)' }
const sky3 = { stopColor: 'var(--sky-ink-3)' }
const onSky = (stopOpacity = 1) => ({ stopColor: 'var(--sky-on-sky)', stopOpacity })

/** Tile + glyph artwork in the 24-unit grid; shared by the mark and the active rail icon. */
function MarkArt(props: { uid: string; sheen?: boolean }): React.ReactElement {
  const sky = `${props.uid}-sky`
  const trail = `${props.uid}-trail`
  const clip = `${props.uid}-clip`
  const sheen = `${props.uid}-sheen`
  return (
    <>
      <defs>
        <linearGradient id={sky} x1="7" y1="0" x2="17" y2="24" gradientUnits="userSpaceOnUse">
          <stop offset="0" style={sky1} />
          <stop offset="0.56" style={sky2} />
          <stop offset="1" style={sky3} />
        </linearGradient>
        <linearGradient id={trail} x1="8" y1="15.5" x2="4.5" y2="18.8" gradientUnits="userSpaceOnUse">
          <stop offset="0" style={onSky()} />
          <stop offset="1" style={onSky(0.45)} />
        </linearGradient>
        {props.sheen ? (
          <>
            <linearGradient id={sheen} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" style={onSky(0)} />
              <stop offset="0.5" style={onSky(0.34)} />
              <stop offset="1" style={onSky(0)} />
            </linearGradient>
            <clipPath id={clip}>
              <path d={TILE_D} />
            </clipPath>
          </>
        ) : null}
      </defs>
      <path className="sky-brand-tile" d={TILE_D} fill={`url(#${sky})`} />
      {props.sheen ? (
        <g clipPath={`url(#${clip})`}>
          <g transform="skewX(-18)">
            <rect className="sky-brand-sheen" x="-10" y="-2" width="8" height="28" fill={`url(#${sheen})`} />
          </g>
        </g>
      ) : null}
      <g className="sky-brand-glyph">
        <path
          className="sky-brand-trail"
          d={TRAIL_D}
          stroke={`url(#${trail})`}
          strokeWidth={1.85}
          strokeLinecap="round"
        />
        <path className="sky-brand-cursor" d={CURSOR_D} style={{ fill: 'var(--sky-on-sky)' }} />
      </g>
    </>
  )
}

// ---------------------------------------------------------------------------
// SkyDriveMark
// ---------------------------------------------------------------------------

export interface SkyDriveMarkProps {
  size?: number
  state?: BuddyState
  className?: string
  title?: string
}

/**
 * The SkyDrive mark. `state` adds a quiet treatment (working: sheen + hover,
 * thinking: breathing trail, listening: pulse, waiting/paused: dimmed trail,
 * error: desaturated). All motion is disabled under `prefers-reduced-motion`.
 */
export function SkyDriveMark(props: SkyDriveMarkProps): React.ReactElement {
  const uid = useSvgId()
  const size = props.size ?? 24
  const state: BuddyState = props.state ?? 'idle'
  return (
    <svg
      className={cx('sky-brand-mark', props.className)}
      data-state={state}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      role={props.title ? 'img' : undefined}
      aria-hidden={props.title ? undefined : true}
      aria-label={props.title}
    >
      {props.title ? <title>{props.title}</title> : null}
      <MarkArt uid={uid} sheen={state === 'working'} />
    </svg>
  )
}

// ---------------------------------------------------------------------------
// SkyDrivePointerGlyph
// ---------------------------------------------------------------------------

export interface SkyDrivePointerGlyphProps {
  size?: number
  className?: string
}

/**
 * The on-screen agent pointer. The tip sits exactly at the viewBox origin, i.e.
 * the element's top-left corner, so callers place the element's `left/top` (or
 * `translate(x, y)`) at the target point with no offset. The casing and shadow
 * draw outside the box (`overflow: visible`), keeping the pointer legible on
 * both light and dark surfaces.
 */
export function SkyDrivePointerGlyph(props: SkyDrivePointerGlyphProps): React.ReactElement {
  const uid = useSvgId()
  const size = props.size ?? 24
  const body = `${uid}-body`
  const tail = `${uid}-tail`
  return (
    <svg
      className={cx('sky-brand-pointer', props.className)}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      overflow="visible"
      focusable="false"
      aria-hidden
    >
      <defs>
        <linearGradient id={body} x1="0" y1="0" x2="5.2" y2="13" gradientUnits="userSpaceOnUse">
          <stop offset="0" style={sky1} />
          <stop offset="1" style={sky2} />
        </linearGradient>
        <linearGradient id={tail} x1="9.1" y1="14.07" x2="17.62" y2="18.81" gradientUnits="userSpaceOnUse">
          <stop offset="0" style={sky2} />
          <stop offset="0.55" style={{ ...sky3, stopOpacity: 0.8 }} />
          <stop offset="1" style={{ ...sky3, stopOpacity: 0 }} />
        </linearGradient>
      </defs>
      <path
        className="sky-brand-pointer-tail"
        d={POINTER_TRAIL_D}
        stroke={`url(#${tail})`}
        strokeWidth={2.4}
        strokeLinecap="round"
      />
      <path
        className="sky-brand-pointer-body"
        d={POINTER_D}
        fill={`url(#${body})`}
        strokeWidth={1.5}
        strokeLinejoin="round"
        style={{ stroke: 'var(--sky-pointer-outline)', paintOrder: 'stroke' }}
      />
    </svg>
  )
}

// ---------------------------------------------------------------------------
// SkyDriveOrbGlyph
// ---------------------------------------------------------------------------

export interface SkyDriveOrbGlyphProps {
  size?: number
  /** A run is live: the ring turns into a travelling arc. */
  busy?: boolean
  className?: string
}

/**
 * The quiet entry glyph: a thin ring around the SkyDrive pointer, drawn in
 * `currentColor` so it sits in a toolbar like any other native icon. While a
 * run is live a short accent arc travels around the ring.
 */
export function SkyDriveOrbGlyph(props: SkyDriveOrbGlyphProps): React.ReactElement {
  const size = props.size ?? 20
  return (
    <svg
      className={cx('sky-brand-orb', props.className)}
      data-busy={props.busy ? 'true' : undefined}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden
    >
      <circle className="sky-brand-orb-ring" cx="12" cy="12" r="9.25" stroke="currentColor" strokeWidth="1.5" />
      <circle
        className="sky-brand-orb-arc"
        cx="12"
        cy="12"
        r="9.25"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray="14 44.12"
        style={{ stroke: 'var(--sky-accent)' }}
      />
      <g transform="translate(12 12) scale(0.73) translate(-12 -12)">
        <path d={CURSOR_D} fill="currentColor" />
      </g>
    </svg>
  )
}
