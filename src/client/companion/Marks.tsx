/** Multiple notes tied to live controls. Keep the labels outside the controls
 * so a person can click through a highlight and operate the page themselves. */
import React from 'react'
import type { UiElement, UiElementRect, UiMark } from '../../host/types'
import { IconClose } from './icons'
import type { TranslateFn } from '../shared/state'

function intersects(a: UiElementRect, b: UiElementRect): boolean {
  return a.x < b.x + b.width + 4 && a.x + a.width + 4 > b.x &&
    a.y < b.y + b.height + 4 && a.y + a.height + 4 > b.y
}

export function Marks({ marks, elements, t, remove, removed }: {
  marks: UiMark[]
  elements: UiElement[]
  t: TranslateFn
  remove: (id: string) => void
  removed: string[]
}): React.ReactElement {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const targets = marks.map(m => removed.includes(m.id) ? undefined : elements.find(el => el.id === m.id)?.rect)
  const occupied = targets.filter((r): r is UiElementRect => !!r)
  return (
    <div className="sky-cmp-marks">
      {marks.map(({ id, note }, i) => {
        const r = targets[i]
        if (!r) return null
        const height = 26
        const width = Math.min(186, 50 + note.length * 13)
        const y = Math.min(vh - height - 6, Math.max(6, Math.round(r.y + (r.height - height) / 2)))
        const x = Math.min(vw - width - 6, Math.max(6, r.x))
        const positions = [
          { x: r.x + r.width + 9, y },
          { x: r.x - width - 9, y },
          { x, y: r.y + r.height + 9 },
          { x, y: r.y - height - 9 },
        ]
        const free = positions.find(p => p.x >= 4 && p.x + width <= vw - 4 && p.y >= 4 && p.y + height <= vh - 4 &&
          !occupied.some(other => intersects({ ...p, width, height }, other)))
        // In a tightly packed row use only the badge; the full note stays
        // available on hover and to assistive technology.
        const pos = free ?? { x: Math.max(4, Math.min(vw - 30, r.x + r.width - 15)), y: Math.max(4, r.y - 12) }
        occupied.push({ ...pos, width: free ? width : height, height })
        return (
          <React.Fragment key={id}>
            <span className="sky-cmp-mark-ring" aria-hidden="true"
              style={{ left: r.x - 3, top: r.y - 3, width: r.width + 6, height: r.height + 6 }} />
            <button className="sky-cmp-mark" data-window-drag-exclude="" type="button"
              style={{ left: pos.x, top: pos.y, maxWidth: free ? width : height }}
              aria-label={t('companion.removeMark', { n: i + 1, note })}
              title={note} onClick={() => remove(id)}>
              <span className="sky-cmp-mark-index">{i + 1}</span>
              {free && note ? <span className="sky-cmp-mark-text">{note}</span> : null}
              <IconClose size={11} />
            </button>
          </React.Fragment>
        )
      })}
    </div>
  )
}
