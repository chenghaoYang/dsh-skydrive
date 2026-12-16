/**
 * First-run welcome (localStorage `skydrive.onboarded.v1`): a centred card over
 * a dimmed backdrop with an original sky illustration that tells the product
 * story in one picture (pill -> gliding pointer -> focused target), three
 * example prompts that start real runs, and the summon / stop hotkeys.
 */

import React, { useId } from 'react'
import { SkyDriveMark, SkyDrivePointerGlyph } from '../brand/Mark'
import type { TranslateFn } from '../shared/state'
import { IconArrowRight, IconClose } from './icons'

const STARS: Array<[number, number, number, number]> = [
  [36, 22, 1.2, 0.8],
  [74, 58, 0.9, 0.5],
  [102, 18, 0.8, 0.45],
  [118, 84, 1.1, 0.35],
  [332, 20, 1.3, 0.75],
  [372, 46, 0.9, 0.5],
  [404, 16, 0.8, 0.6],
  [416, 74, 1.1, 0.4],
  [52, 104, 0.8, 0.3],
  [258, 14, 0.9, 0.55],
]

function OnboardingArt(): React.ReactElement {
  return (
    <svg className="sky-cmp-onb-svg" viewBox="0 0 440 168" role="presentation" aria-hidden="true">
      {STARS.map(([x, y, r, o], i) => (
        <circle
          key={i}
          className="sky-cmp-onb-star"
          cx={x}
          cy={y}
          r={r}
          fill="currentColor"
          opacity={o}
          style={{ animationDelay: `${(i % 5) * 0.7}s` }}
        />
      ))}

      {/* Rolling horizon */}
      <path d="M0 146 C 70 130 150 140 222 146 S 360 128 440 140 V168 H0 Z" fill="currentColor" opacity="0.1" />
      <path d="M0 158 C 110 146 200 158 296 152 S 400 148 440 154 V168 H0 Z" fill="currentColor" opacity="0.16" />

      {/* A tiny pill near the top: where you ask */}
      <rect x="140" y="24" width="160" height="28" rx="14" fill="currentColor" opacity="0.22" />
      <circle cx="156" cy="38" r="5" fill="currentColor" opacity="0.75" />
      <rect x="168" y="35" width="82" height="6" rx="3" fill="currentColor" opacity="0.5" />
      <circle cx="285" cy="38" r="7.5" fill="currentColor" opacity="0.85" />
      <rect x="282" y="35" width="6" height="6" rx="1.6" className="sky-cmp-onb-ink" />

      {/* Pointer path to the target */}
      <path
        d="M220 56 C 232 94 268 114 316 112"
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.75"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray="0.5 6"
      />

      {/* Focused target */}
      <rect x="294" y="92" width="100" height="38" rx="13" fill="none" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1" />
      <rect x="298" y="96" width="92" height="30" rx="10" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeOpacity="0.9" strokeWidth="1.5" />
      <rect x="326" y="108" width="50" height="6" rx="3" fill="currentColor" opacity="0.6" />

      {/* The agent pointer and its label tag */}
      <g transform="translate(316 112)">
        <g className="sky-cmp-onb-float">
          <SkyDrivePointerGlyph size={22} className="sky-cmp-onb-pointer" />
          <rect x="16" y="20" width="46" height="16" rx="8" fill="currentColor" opacity="0.95" />
          <rect x="24" y="26" width="30" height="4" rx="2" className="sky-cmp-onb-ink" />
        </g>
      </g>
    </svg>
  )
}

export interface OnboardingProps {
  t: TranslateFn
  hotkey: string
  onStart: () => void
  onExample: (prompt: string) => void
  onClose: () => void
}

export function Onboarding(props: OnboardingProps): React.ReactElement {
  const { t } = props
  const titleId = `sky-cmp-onb-title-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const examples = [
    t('companion.onboarding.example1'),
    t('companion.onboarding.example2'),
    t('companion.onboarding.example3'),
  ]

  return (
    <div
      className="sky-cmp-onb-backdrop"
      data-window-drag-exclude=""
      onPointerDown={(ev) => {
        if (ev.target === ev.currentTarget) props.onClose()
      }}
    >
      <div
        className="sky-cmp-onb"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-window-drag-exclude=""
      >
        <div className="sky-cmp-onb-art">
          <OnboardingArt />
          <button
            type="button"
            className="sky-cmp-onb-close"
            aria-label={t('companion.onboarding.close')}
            title={t('companion.onboarding.close')}
            onClick={props.onClose}
          >
            <IconClose size={14} />
          </button>
        </div>
        <div className="sky-cmp-onb-body">
          <h2 id={titleId} className="sky-cmp-onb-title">
            <SkyDriveMark size={28} />
            {t('companion.onboarding.title')}
          </h2>
          <p className="sky-cmp-onb-text">{t('companion.onboarding.body')}</p>
          <div className="sky-cmp-onb-label">{t('companion.onboarding.tryLabel')}</div>
          <ul className="sky-cmp-onb-examples">
            {examples.map((ex) => (
              <li key={ex}>
                <button type="button" className="sky-cmp-onb-example" onClick={() => props.onExample(ex)}>
                  <span>{ex}</span>
                  <IconArrowRight size={14} />
                </button>
              </li>
            ))}
          </ul>
          <div className="sky-cmp-onb-foot">
            <span className="sky-cmp-onb-hint">
              <kbd className="sky-cmp-kbd">{props.hotkey}</kbd>
              <span>{t('companion.onboarding.hintSummon')}</span>
              <span className="sky-cmp-meta-sep" aria-hidden="true" />
              <kbd className="sky-cmp-kbd">Esc</kbd>
              <span>{t('companion.onboarding.hintStop')}</span>
            </span>
            <button type="button" className="sky-cmp-btn" data-variant="primary" onClick={props.onStart}>
              {t('companion.onboarding.start')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
