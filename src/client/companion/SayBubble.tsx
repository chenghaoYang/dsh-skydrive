/**
 * Agent speech. Whatever SkyDrive says (a `say` message while it works, the
 * answer when it finishes) appears in a light bubble next to the agent
 * pointer, the way a person would point at something and tell you about it.
 * The text types in quickly (at most 22ms per character and never longer than
 * ~0.9s overall) with a small dot at the caret, and the bubble reserves its
 * final size up front so nothing reflows while typing.
 */

import React, { useEffect, useState } from 'react'
import { IconClose } from './icons'

export const TYPE_MS_PER_CHAR = 22
export const TYPE_TOTAL_MS = 900

/** Characters revealed at `now`; clamped to [0, length] even for future starts. */
export function typewriterReveal(text: string, startAt: number, now: number): number {
  const len = text.length
  if (len === 0) return 0
  const perChar = Math.min(TYPE_MS_PER_CHAR, TYPE_TOTAL_MS / len)
  const elapsed = Math.max(0, now - startAt)
  return Math.min(len, Math.max(0, Math.floor(elapsed / perChar)))
}

/** How long a mid-run message stays: long enough to read, never lingering. */
export function sayVisibleMs(text: string): number {
  return Math.min(10_000, Math.max(4_500, 1_500 + text.length * 45))
}

export interface Speech {
  /** Identity of this message; a new key restarts the typewriter. */
  key: string
  text: string
  startAt: number
  /** 'say' is transient mid-run speech; 'result' is the answer and stays. */
  kind: 'say' | 'result'
  /** Quiet suffix, e.g. "Unverified". */
  qualifier?: string
  qualifierHint?: string
}

export interface SpeechBubbleProps {
  speech: Speech
  reduceMotion: boolean
  dismissLabel?: string
  onDismiss?: () => void
}

export function SpeechBubble(props: SpeechBubbleProps): React.ReactElement {
  const { speech } = props
  const [now, setNow] = useState(() => Date.now())
  const shown = props.reduceMotion ? speech.text.length : typewriterReveal(speech.text, speech.startAt, now)
  const typing = shown < speech.text.length

  useEffect(() => {
    if (!typing) return
    const id = setInterval(() => setNow(Date.now()), 30)
    return () => clearInterval(id)
  }, [typing, speech.startAt])

  return (
    <div
      className="sky-cmp-speech"
      data-kind={speech.kind}
      data-typing={typing ? 'true' : undefined}
      data-window-drag-exclude=""
    >
      <span className="sky-cmp-speech-text">
        <span>{speech.text.slice(0, shown)}</span>
        {typing ? <span className="sky-cmp-speech-caret" /> : null}
        <span className="sky-cmp-speech-rest">{speech.text.slice(shown)}</span>
      </span>
      {speech.qualifier && !typing ? (
        <span className="sky-cmp-speech-qualifier" title={speech.qualifierHint}>
          {speech.qualifier}
        </span>
      ) : null}
      {props.onDismiss ? (
        <button
          type="button"
          className="sky-cmp-speech-close"
          tabIndex={-1}
          aria-label={props.dismissLabel}
          title={props.dismissLabel}
          onClick={props.onDismiss}
        >
          <IconClose size={10} />
        </button>
      ) : null}
    </div>
  )
}
