/**
 * The agent pointer: a separate on-screen cursor that shows where SkyDrive is
 * acting and carries what it has to say. It never moves the user's own cursor.
 *
 * - Appears just under the pill when a run starts (its "home"), glides along a
 *   gentle Bézier arc to whatever it acts on (requestAnimationFrame, transforms
 *   written straight to the DOM, so no React re-render per frame), leans
 *   slightly into its motion and leaves a short fading trail.
 * - On landing the target gets a soft focus ring; every DOM-bridge action
 *   (`targetPulseAt`) replays a small "press" on the ring and pointer.
 * - A small tag next to the tip says what it is doing ("Click · New session");
 *   speech and the final answer appear in a light bubble beside it.
 * - When the run ends the glyph fades out in place while the answer bubble
 *   stays where the pointer finished, until it is dismissed or the next run.
 * - prefers-reduced-motion: jumps straight to the target, no trail, no lean.
 */

import React, { useEffect, useId, useRef, useState } from 'react'
import { SkyDrivePointerGlyph } from '../brand/Mark'
import type { PointerTarget } from './model'
import { clamp, planGlide, sampleGlide, trailPath, type Point } from './motion'
import { SpeechBubble, type Speech } from './SayBubble'

export interface AgentPointerProps {
  /** A run is live: the glyph is visible. */
  active: boolean
  /** Where the run is acting; `null` keeps the pointer at home. */
  target: PointerTarget | null
  /** Short tag next to the tip while active. */
  label: string | null
  /** The tag describes planning (shimmers) rather than an action. */
  labelBusy?: boolean
  /** `targetPulseAt` from the store when it belongs to this run, else 0. */
  pulseKey: number
  reduceMotion: boolean
  /** Home position: just under the pill (or the top centre when it is hidden). */
  getHome: () => Point
  /** Changes whenever home may have moved (something appeared under the pill). */
  homeKey?: string
  speech: Speech | null
  dismissLabel?: string
  onDismissSpeech?: () => void
}

const EDGE = 6
const RING_PAD = 4
const PULSE_FRESH_MS = 1500
/** Room the notes (tag + bubble) need to the right of the tip before flipping. */
const NOTES_ROOM = 340
const HOME_SNAP = 3
/** Longest a glide may take before the pointer is simply put on its target. */
const GLIDE_GUARD_MS = 1600

export function AgentPointer(props: AgentPointerProps): React.ReactElement {
  const gradId = `sky-cmp-trail-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const pointerRef = useRef<HTMLDivElement | null>(null)
  const leanRef = useRef<HTMLSpanElement | null>(null)
  const trailRef = useRef<SVGPathElement | null>(null)
  const gradRef = useRef<SVGLinearGradientElement | null>(null)
  const posRef = useRef<Point | null>(null)
  const homeRef = useRef(props.getHome)
  homeRef.current = props.getHome

  const [landed, setLanded] = useState(false)
  const [flip, setFlip] = useState(false)
  const [atHome, setAtHome] = useState(true)

  const hasTarget = props.target !== null
  const tx = props.target ? Math.round(props.target.x) : null
  const ty = props.target ? Math.round(props.target.y) : null
  const present = props.active || props.speech !== null

  const place = (p: Point, tilt: number) => {
    posRef.current = p
    const el = pointerRef.current
    if (el?.style) el.style.transform = `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0)`
    const lean = leanRef.current
    if (lean?.style) lean.style.transform = Math.abs(tilt) > 0.05 ? `rotate(${tilt.toFixed(2)}deg)` : ''
  }

  // Nothing left to show: forget the position so the next run starts at home.
  useEffect(() => {
    if (present) return
    setLanded(false)
    const timer = setTimeout(() => {
      posRef.current = null
      setAtHome(true)
    }, 260)
    return () => clearTimeout(timer)
  }, [present])

  // A bubble with no run before it (e.g. a result restored after a reload).
  useEffect(() => {
    if (!present || props.active || posRef.current) return
    place(homeRef.current(), 0)
    setAtHome(true)
    setFlip(false)
  }, [present, props.active])

  // The run is over and its answer rests at home: when the dock shrinks (the
  // progress chip leaves) the bubble settles up under the pill with it.
  useEffect(() => {
    if (props.active || !props.speech || !atHome || !posRef.current) return
    place(homeRef.current(), 0)
  }, [props.active, props.homeKey, atHome, props.speech !== null])

  useEffect(() => {
    if (!props.active || typeof window === 'undefined') return
    const vw = window.innerWidth || 0
    const vh = window.innerHeight || 0
    const home = homeRef.current()
    const raw = tx !== null && ty !== null ? { x: tx, y: ty } : home
    const dest = {
      x: clamp(raw.x, EDGE, Math.max(EDGE, vw - EDGE)),
      y: clamp(raw.y, EDGE, Math.max(EDGE, vh - EDGE)),
    }
    const from = posRef.current ?? home
    const fadeTrail = () => {
      const path = trailRef.current
      if (path?.style) path.style.opacity = '0'
    }

    setFlip(hasTarget && vw > 0 && dest.x > vw - NOTES_ROOM)
    setAtHome(!hasTarget)
    setLanded(false)

    const distance = Math.hypot(dest.x - from.x, dest.y - from.y)
    // A hidden or covered window gets no animation frames: go straight there.
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
    if (
      props.reduceMotion ||
      hidden ||
      distance < HOME_SNAP ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      place(dest, 0)
      fadeTrail()
      setLanded(true)
      return
    }

    place(from, 0)
    const start = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const glide = planGlide(from, dest, start)
    let raf = 0
    let arrived = false
    const arrive = () => {
      if (arrived) return
      arrived = true
      place(dest, 0)
      fadeTrail()
      setLanded(true)
    }
    // Frames can stop mid-glide (window covered, tab throttled); never leave
    // the pointer stranded short of its target.
    const guard = setTimeout(arrive, GLIDE_GUARD_MS)
    const frame = (ts: number) => {
      if (arrived) return
      const s = sampleGlide(glide, ts)
      place(s.point, s.tilt)
      const path = trailRef.current
      if (path) {
        const trail = trailPath(glide, ts)
        if (trail) {
          path.setAttribute('d', trail.d)
          path.style.opacity = '1'
          const g = gradRef.current
          if (g) {
            g.setAttribute('x1', trail.tail.x.toFixed(1))
            g.setAttribute('y1', trail.tail.y.toFixed(1))
            g.setAttribute('x2', trail.head.x.toFixed(1))
            g.setAttribute('y2', trail.head.y.toFixed(1))
          }
        } else {
          fadeTrail()
        }
      }
      if (s.done) {
        clearTimeout(guard)
        arrive()
      } else {
        raf = window.requestAnimationFrame(frame)
      }
    }
    raf = window.requestAnimationFrame(frame)
    return () => {
      clearTimeout(guard)
      window.cancelAnimationFrame(raf)
    }
  }, [props.active, hasTarget, tx, ty, props.reduceMotion, hasTarget ? '' : props.homeKey])

  const rect = props.target?.rect ?? null
  const showRing = landed && props.active && rect !== null
  const pulseFresh = props.pulseKey > 0 && Date.now() - props.pulseKey < PULSE_FRESH_MS
  const showTag = props.active && Boolean(props.label)

  return (
    <div className="sky-cmp-pointer-layer">
      <svg className="sky-cmp-trail" width="100%" height="100%" aria-hidden="true">
        <defs>
          <linearGradient id={gradId} ref={gradRef} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" className="sky-cmp-trail-stop-a" />
            <stop offset="1" className="sky-cmp-trail-stop-b" />
          </linearGradient>
        </defs>
        <path ref={trailRef} className="sky-cmp-trail-path" d="" stroke={`url(#${gradId})`} />
      </svg>

      {showRing && rect ? (
        <div
          key={`ring-${props.pulseKey}-${Math.round(rect.x)}-${Math.round(rect.y)}`}
          className="sky-cmp-focus-ring"
          data-pulse={pulseFresh ? 'true' : undefined}
          data-reduce-motion={props.reduceMotion ? 'true' : undefined}
          aria-hidden="true"
          style={{
            left: rect.x - RING_PAD,
            top: rect.y - RING_PAD,
            width: rect.width + RING_PAD * 2,
            height: rect.height + RING_PAD * 2,
          }}
        />
      ) : null}

      <div
        ref={pointerRef}
        className="sky-cmp-pointer"
        data-visible={present ? 'true' : 'false'}
        data-active={props.active ? 'true' : 'false'}
        data-landed={landed ? 'true' : undefined}
        data-home={atHome ? 'true' : undefined}
        data-flip={flip ? 'true' : undefined}
      >
        <span
          key={`press-${pulseFresh ? props.pulseKey : 0}`}
          className="sky-cmp-pointer-press"
          data-pulse={pulseFresh ? 'true' : undefined}
          aria-hidden="true"
        >
          <span
            ref={(el) => {
              leanRef.current = el
            }}
            className="sky-cmp-pointer-lean"
          >
            <SkyDrivePointerGlyph size={22} className="sky-cmp-pointer-glyph" />
          </span>
        </span>
        <div className="sky-cmp-notes">
          {showTag ? (
            <span className="sky-cmp-tag" data-busy={props.labelBusy ? 'true' : undefined} aria-hidden="true">
              {props.label}
            </span>
          ) : null}
          {props.speech ? (
            <SpeechBubble
              key={props.speech.key}
              speech={props.speech}
              reduceMotion={props.reduceMotion}
              dismissLabel={props.dismissLabel}
              onDismiss={props.speech.kind === 'result' ? props.onDismissSpeech : undefined}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}
