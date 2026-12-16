/**
 * Hybrid-C Client-Tab DOM Bridge for dsh-skydrive.
 * Scans visible interactive elements on the user's open DSH page (never reading password
 * values), pushes sanitized snapshots to `api/skydrive/ui-bridge/snapshot`, polls
 * `api/skydrive/ui-bridge/poll`, executes client-side `ui_*` commands locally, and posts
 * results back to `api/skydrive/ui-bridge/result`.
 */

import type {
  UiBridgeCommand,
  UiBridgeCommandResult,
  UiElement,
  UiElementRect,
  UiSnapshot,
} from '../host/types'
import { pollUiCommands, postUiResult, pushUiSnapshot } from './api'
import { redactSecrets } from '../host/redact'
import { taskSnapshot } from '../instant-target'

const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'textarea',
  'select',
  '[role="button"]',
  '[role="tab"]',
  '[role="textbox"]',
  '[role="menuitem"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

const SENSITIVE_FIELD_RE = /pass(word|code|phrase)?|secret|token|api[-_]?key|credential/i
const MAX_RECENT_COMMANDS = 25

// A new dialog or a reordered list must not redirect an old id to a
// different button between the planner's observation and dispatch.
const elementIds = new WeakMap<Element, { id: string; name?: string; panel?: string; role?: string }>()
let nextElementId = 0

export interface DomBridgeCallbacks {
  getTask?: () => string
  getActivePanel?: () => string | undefined
  getActiveSessionId?: () => string | undefined
  openPanel?: (panelId: string) => boolean
  onSnapshot?: (snapshot: UiSnapshot) => void
  onCommandExecuted?: (result: UiBridgeCommandResult) => void
  onTargetRect?: (rect: UiElementRect, label?: string) => void
}

export interface ClientDomBridge {
  isEnabled(): boolean
  setEnabled(enabled: boolean): void
  captureNow(): UiSnapshot | null
  syncNow(): Promise<UiSnapshot | null>
  getLastSnapshot(): UiSnapshot | null
  getRecentCommands(): UiBridgeCommandResult[]
  dispose(): void
}

function escapeCssAttr(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function isSensitiveInput(el: Element): boolean {
  if (el instanceof HTMLInputElement) {
    const t = (el.type || '').toLowerCase()
    if (t === 'password' || t === 'hidden') return true
    if (SENSITIVE_FIELD_RE.test(el.autocomplete || '')) return true
    if (SENSITIVE_FIELD_RE.test(el.name || '') || SENSITIVE_FIELD_RE.test(el.id || '')) return true
  }
  const aria = el.getAttribute('aria-label') || ''
  if (SENSITIVE_FIELD_RE.test(aria)) return true
  return false
}

function buildSelector(el: Element): string {
  if (el.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(el.id)) {
    return `#${el.id}`
  }
  const testId = el.getAttribute('data-testid')
  if (testId) {
    return `[data-testid="${escapeCssAttr(testId)}"]`
  }
  const ariaLabel = el.getAttribute('aria-label')
  const tag = el.tagName.toLowerCase()
  if (ariaLabel && ariaLabel.length <= 64) {
    return `${tag}[aria-label="${escapeCssAttr(ariaLabel)}"]`
  }

  const parts: string[] = []
  let cur: Element | null = el
  let depth = 0
  while (cur && depth < 4 && cur !== document.body && cur !== document.documentElement) {
    const curTag = cur.tagName.toLowerCase()
    const parent: Element | null = cur.parentElement
    if (!parent) {
      parts.unshift(curTag)
      break
    }
    const siblings = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName)
    const idx = siblings.indexOf(cur)
    parts.unshift(siblings.length > 1 && idx >= 0 ? `${curTag}:nth-of-type(${idx + 1})` : curTag)
    if (parent.id && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(parent.id)) {
      parts.unshift(`#${parent.id}`)
      break
    }
    cur = parent
    depth++
  }
  return parts.join(' > ') || tag
}

function extractValuePreview(el: Element): string | undefined {
  if (isSensitiveInput(el)) return undefined
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const val = el.value.trim()
    return val ? val.slice(0, 80) : undefined
  }
  if (el instanceof HTMLSelectElement) {
    const opt = el.selectedOptions[0]
    const label = (opt?.label || opt?.textContent || el.value || '').trim()
    return label ? label.slice(0, 80) : undefined
  }
  if ((el as HTMLElement).isContentEditable) {
    const txt = (el.textContent || '').trim()
    return txt ? txt.slice(0, 80) : undefined
  }
  return undefined
}

function isElementVisible(el: Element, vw: number, vh: number): DOMRect | null {
  if (el.closest('.sky-overlay-root')) return null
  if (typeof window === 'undefined' || typeof el.getBoundingClientRect !== 'function') return null
  const rect = el.getBoundingClientRect()
  if (rect.width < 2 || rect.height < 2) return null
  if (rect.bottom < 0 || rect.right < 0 || rect.top > vh || rect.left > vw) return null
  const style = window.getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
    return null
  }
  // A row inside a scroller may lie inside the window but behind a different
  // panel. Don't let that row win a literal click or hide a visible match.
  if (document.elementsFromPoint && style.pointerEvents !== 'none') {
    const x = (Math.max(0, rect.left) + Math.min(vw, rect.right)) / 2
    const y = (Math.max(0, rect.top) + Math.min(vh, rect.bottom)) / 2
    const front = document.elementsFromPoint(x, y).find((hit) => !hit.closest('.sky-overlay-root'))
    if (!front || !el.contains(front)) return null
  }
  return rect
}

function toggleState(el: Element, key: string): boolean | undefined {
  const value = el.getAttribute('aria-' + key)
  return value === 'true' ? true : value === 'false' ? false : undefined
}

function checkedState(el: Element): boolean | undefined {
  return el instanceof HTMLInputElement && /^(radio|checkbox)$/.test(el.type)
    ? el.checked : toggleState(el, 'checked') ?? toggleState(el, 'pressed')
}

// DSH's schedule fields are labelled buttons. The menu is portalled to
// document.body and linked to the button's parent via a CSS anchor.
function menuField(el: Element) {
  if (el.tagName !== 'BUTTON' || el.getAttribute('aria-haspopup') !== 'menu') return
  const anchor = el.parentElement?.style.getPropertyValue('anchor-name')
  if (!anchor || el.children.length !== 2) return
  const label = el.children[0].textContent?.trim()
  const current = el.children[1].textContent?.trim()
  if (label && current) return { label, current, anchor }
}

export function scanDomSnapshot(opts: {
  activePanel?: string
  activeSessionId?: string
} = {}): { snapshot: UiSnapshot; elementMap: Map<string, Element> } {
  const elementMap = new Map<string, Element>()
  const elements: UiElement[] = []
  let hoveredId: string | undefined
  let focusedId: string | undefined
  const now = Date.now()

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return {
      snapshot: { elements: [], capturedAt: now },
      elementMap,
    }
  }

  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 800
  const nodes = document.querySelectorAll(INTERACTIVE_SELECTOR)

  for (const el of Array.from(nodes)) {
    if (el instanceof HTMLInputElement && el.type.toLowerCase() === 'hidden') continue
    const rect = isElementVisible(el, vw, vh)
    if (!rect) continue

    const tag = el.tagName.toLowerCase()
    const role = el.getAttribute('role') || undefined
    const menu = menuField(el)
    const panel = el.closest('aside[aria-label], [role="dialog"][aria-label], form[aria-label]')?.getAttribute('aria-label') ?? undefined
    const wrappingLabel = el instanceof HTMLSelectElement ? el.labels?.[0] : undefined
    const rawLabel =
      el.getAttribute('aria-label') ||
      menu?.label ||
      (wrappingLabel?.contains(el) ? Array.from(wrappingLabel.childNodes).filter(node => node !== el)
        .map(node => node.textContent).join(' ').trim() : undefined) ||
      el.getAttribute('aria-labelledby')?.split(/\s+/).map((ref) => document.getElementById(ref)?.textContent).join(' ').trim() ||
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
        ? el.labels?.[0]?.textContent?.trim()
        : undefined) ||
      el.getAttribute('title') ||
      (el instanceof HTMLElement ? el.dataset.label : undefined) ||
      undefined
    const rawText = el instanceof HTMLSelectElement ? '' : (el.textContent || '').replace(/\s+/g, ' ').trim()
    // React can reuse the same button node for a different action (e.g.
    // "Next" becomes "Submit"). A pending decision belongs to its old name.
    const name = rawLabel || (tag === 'button' || role === 'button' || role === 'tab' ? rawText : undefined)
    let identity = elementIds.get(el)
    if (!identity || identity.name !== name || identity.panel !== panel || identity.role !== role) {
      identity = { id: `el-${++nextElementId}`, name, panel, role }
      elementIds.set(el, identity)
    }
    const { id } = identity
    // DOM order puts a nested control after its ancestors. Keep the innermost
    // one, not coordinates from the previous page or the SkyDrive overlay.
    if (el === document.activeElement) focusedId = id
    if (el.matches?.(':hover') && !isSensitiveInput(el)) hoveredId = id
    const placeholder = el.getAttribute('placeholder') || undefined
    const disabled =
      (el as HTMLButtonElement).disabled === true ||
      el.getAttribute('aria-disabled') === 'true' ||
      undefined
    const valuePreview = extractValuePreview(el)
    const selectedOption = menu?.current ?? (el instanceof HTMLSelectElement && !el.multiple ? valuePreview : undefined)
    const selector = buildSelector(el)

    elementMap.set(id, el)
    elements.push({
      id,
      tag,
      ...(role ? { role } : {}),
      ...(panel ? { panel: panel.slice(0, 80) } : {}),
      ...(rawText ? { text: rawText.slice(0, 80) } : {}),
      ...(rawLabel ? { label: rawLabel.slice(0, 80) } : {}),
      ...(placeholder ? { placeholder: placeholder.slice(0, 80) } : {}),
      selector,
      ...(disabled ? { disabled: true } : {}),
      checked: checkedState(el),
      selected: toggleState(el, 'selected'),
      expanded: toggleState(el, 'expanded'),
      ...(selectedOption ? { selectedOption } : {}),
      ...(valuePreview !== undefined ? { valuePreview } : {}),
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    })
  }

  const snapshot: UiSnapshot = {
    hoveredId,
    focusedId,
    url: typeof window.location?.href === 'string' ? window.location.href : undefined,
    title: typeof document.title === 'string' ? document.title : undefined,
    ...(opts.activePanel ? { activePanel: opts.activePanel } : {}),
    ...(opts.activeSessionId ? { activeSessionId: opts.activeSessionId } : {}),
    viewport: { width: vw, height: vh },
    elements,
    capturedAt: now,
  }
  return { snapshot, elementMap }
}

function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
  if (descriptor && typeof descriptor.set === 'function') {
    descriptor.set.call(el, value)
  } else {
    el.value = value
  }
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

function resolveTargetElement(
  args: Record<string, unknown>,
  elementMap: Map<string, Element>,
): Element | null {
  if (typeof document === 'undefined') return null

  const id = typeof args.elementId === 'string' ? args.elementId : typeof args.id === 'string' ? args.id : ''
  if (id) {
    const mapped = elementMap.get(id)
    if (mapped?.isConnected) return mapped
    if (/^el-\d+$/.test(id)) return null
  }

  const selector = typeof args.selector === 'string' ? args.selector.trim() : ''
  if (selector) {
    try {
      const found = document.querySelector(selector)
      if (found && !found.closest('.sky-overlay-root')) return found
    } catch {
      // Invalid CSS selector; fall through to label/point resolution.
    }
  }

  const label =
    typeof args.label === 'string'
      ? args.label.trim().toLowerCase()
      : typeof args.text === 'string'
        ? args.text.trim().toLowerCase()
        : ''
  if (label) {
    let found: Element | null = null
    for (const el of elementMap.values()) {
      if (!el.isConnected) continue
      const candidate = [
        el.getAttribute('aria-label') || '',
        el.getAttribute('title') || '',
        el.getAttribute('placeholder') || '',
        (el.textContent || '').trim(),
      ]
        .join(' ')
        .toLowerCase()
      if (!candidate.includes(label)) continue
      if (found) return null
      found = el
    }
    if (found) return found
  }

  if (typeof args.x === 'number' && typeof args.y === 'number' && typeof document.elementFromPoint === 'function') {
    const atPoint = document.elementFromPoint(args.x, args.y)
    if (atPoint && !atPoint.closest('.sky-overlay-root')) return atPoint
  }

  return null
}

function rectOf(el: Element): UiElementRect {
  const r = el.getBoundingClientRect()
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.round(r.height),
  }
}

function scrollArea(el: Element): Element | null {
  for (let parent = el.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /^(auto|scroll)$/.test(window.getComputedStyle(parent).overflowY)) {
      return parent
    }
  }
  const page = document.scrollingElement
  return page && page.scrollHeight > page.clientHeight ? page : null
}

// Read static copy only on demand. In DSH a clipped list can still contain
// many offscreen rows. Hit-testing a text line keeps those out of the answer.
function visibleText(root: Element): { text: string; truncated: boolean } {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let text = ''
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement
    if (!el || !node.textContent?.trim() ||
        el.closest('.sky-overlay-root, .sky-launcher, input, textarea, select, [contenteditable], [aria-hidden="true"], script, style')) continue
    if (isSensitiveInput(el) || window.getComputedStyle(el).opacity === '0') continue
    range.selectNodeContents(node)
    const lines = Array.from(range.getClientRects())
    const visible = lines.filter((r) => {
      if (r.bottom <= 0 || r.right <= 0 || r.top >= window.innerHeight || r.left >= window.innerWidth) return false
      const x = (Math.max(0, r.left) + Math.min(window.innerWidth, r.right)) / 2
      const y = (Math.max(0, r.top) + Math.min(window.innerHeight, r.bottom)) / 2
      return r.width > 0 && r.height > 0 && document.elementFromPoint(x, y) === el
    })
    if (!visible.length) continue
    // Don't include a whole conversation turn when just its tail is in view.
    let snippet = node.textContent
    if (visible.length < lines.length) {
      const first = visible[0]
      const last = visible[visible.length - 1]
      const start = document.caretRangeFromPoint(Math.max(0, first.left) + 1, Math.max(0, first.top) + 1)
      const end = document.caretRangeFromPoint(Math.min(window.innerWidth, last.right) - 1, Math.min(window.innerHeight, last.bottom) - 1)
      if (start?.startContainer !== node || end?.startContainer !== node) continue
      snippet = snippet.slice(start.startOffset, end.startOffset)
    }
    text += snippet.replace(/\s+/g, ' ').trim() + '\n'
    if (text.length > 1800) break
  }
  return { text: redactSecrets(text).slice(0, 1800).trim(), truncated: text.length > 1800 }
}

async function selectOption(el: Element, option: string, expected: string): Promise<void> {
  if (isSensitiveInput(el) || el.matches(':disabled, [aria-disabled="true"]')) throw new Error('This field is unavailable')
  if (el instanceof HTMLSelectElement && !el.multiple) {
    if (extractValuePreview(el) !== expected) throw new Error('The selected option changed')
    const matches = Array.from(el.options).filter(o => !o.closest('[hidden]') && o.label.trim() === option)
    if (matches.length !== 1 || matches[0].matches(':disabled')) throw new Error('No unique enabled option with that label')
    if (el.selectedIndex === matches[0].index) return
    el.selectedIndex = matches[0].index
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return
  }

  const field = menuField(el)
  if (!(el instanceof HTMLButtonElement) || !field || field.current !== expected) throw new Error('The menu field changed')
  if (field.current === option) return
  const openedHere = el.getAttribute('aria-expanded') === 'false'
  if (openedHere) {
    el.click()
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  if (!el.isConnected || el.getAttribute('aria-expanded') !== 'true' || menuField(el)?.current !== expected) {
    throw new Error('The menu changed before selection')
  }
  const menus = Array.from(document.querySelectorAll<HTMLElement>('[role="menu"]'))
    .filter(m => m.style.getPropertyValue('position-anchor') === field.anchor)
  const matches = menus.flatMap(m => Array.from(m.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')))
    .filter(item => item.textContent?.trim() === option && isElementVisible(item, window.innerWidth, window.innerHeight))
  if (matches.length !== 1 || matches[0].matches(':disabled, [aria-disabled="true"]')) {
    if (openedHere) el.click()
    throw new Error('No unique visible enabled option with that label')
  }
  matches[0].click()
}

export function executeUiBridgeCommand(
  cmd: UiBridgeCommand,
  elementMap: Map<string, Element>,
  callbacks: DomBridgeCallbacks,
): UiBridgeCommandResult | Promise<UiBridgeCommandResult> {
  const args = cmd.args ?? {}
  const completedAt = Date.now()
  const rescan = () =>
    scanDomSnapshot({
      activePanel: callbacks.getActivePanel?.(),
      activeSessionId: callbacks.getActiveSessionId?.(),
    }).snapshot

  try {
    switch (cmd.kind) {
      case 'ui_select': {
        const el = typeof args.id === 'string' && elementMap.get(args.id)
        if (!el || !el.isConnected || typeof args.option !== 'string' || !args.option.trim() ||
            typeof args.expectedOption !== 'string') throw new Error('Choose a visible single-choice field and an exact option')
        const rect = rectOf(el)
        callbacks.onTargetRect?.(rect, String(args.label ?? ''))
        return selectOption(el, args.option, args.expectedOption).then(
          () => ({ id: cmd.id, ok: true, summary: 'Selected option', data: { rect }, completedAt: Date.now() }),
          (err: Error) => ({ id: cmd.id, ok: false, summary: 'Selection failed', error: err.message, completedAt: Date.now() }),
        )
      }
      case 'ui_read': {
        const el = resolveTargetElement(args, elementMap)
        if ((args.id || args.elementId) && !el) throw new Error('Control no longer visible. Refresh the view.')
        const root = el
          ? el.closest('[role="dialog"], form, [role="menu"], section, aside') || scrollArea(el) || el.parentElement || el
          : document.querySelector('dialog[open], [role="dialog"]') || document.querySelector('main, [role="main"]') || document.body
        const data = visibleText(root)
        return { id: cmd.id, ok: true, summary: data.text ? 'Read visible DSH text' : 'No visible text in this area', data, completedAt }
      }
      case 'ui_scroll': {
        const el = resolveTargetElement(args, elementMap)
        if (!el) throw new Error('Choose a visible control in the panel to scroll')
        if (args.direction !== 'down' && args.direction !== 'up') throw new Error('Specify up or down')
        const area = scrollArea(el)
        if (!area) throw new Error('No scrollable panel at this control')
        const before = area.scrollTop
        const down = args.direction === 'down'
        const distance = Math.round(area.clientHeight * 0.85)
        area.scrollBy({ top: down ? distance : -distance, behavior: 'instant' })
        const delta = area.scrollTop - before
        if (!delta) throw new Error(down ? 'Already at the bottom' : 'Already at the top')
        const atEdge = down ? area.scrollTop + area.clientHeight >= area.scrollHeight - 1 : area.scrollTop <= 0
        return { id: cmd.id, ok: true, summary: 'Scrolled ' + args.direction + (atEdge ? ' to the edge' : ''),
          data: { delta, atEdge }, completedAt }
      }
      case 'ui_refresh_dom': {
        const snapshot = rescan()
        return {
          id: cmd.id,
          ok: true,
          summary: `Refreshed DOM snapshot (${snapshot.elements.length} visible controls)`,
          snapshot,
          completedAt,
        }
      }

      case 'ui_open_panel': {
        const panelId =
          typeof args.panelId === 'string'
            ? args.panelId
            : typeof args.panel === 'string'
              ? args.panel
              : typeof args.id === 'string'
                ? args.id
                : 'skydrive'
        const opened = callbacks.openPanel?.(panelId) ?? false
        if (!opened) {
          return {
            id: cmd.id,
            ok: false,
            summary: `Could not open panel "${panelId}"`,
            error: `Layout panel "${panelId}" is not registered or layout service is unavailable`,
            snapshot: rescan(),
            completedAt,
          }
        }
        return {
          id: cmd.id,
          ok: true,
          summary: `Opened DSH panel "${panelId}"`,
          data: { panelId },
          completedAt,
        }
      }

      case 'ui_focus': {
        const el = resolveTargetElement(args, elementMap)
        if (!el) {
          return {
            id: cmd.id,
            ok: false,
            summary: 'Target element not found for ui_focus',
            error: 'Element not found in active DSH viewport',
            completedAt,
          }
        }
        const r = rectOf(el)
        callbacks.onTargetRect?.(r, el.getAttribute('aria-label') || (el.textContent || '').trim().slice(0, 40))
        if (typeof (el as HTMLElement).scrollIntoView === 'function') {
          ;(el as HTMLElement).scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
        if (typeof (el as HTMLElement).focus === 'function') {
          ;(el as HTMLElement).focus()
        }
        return {
          id: cmd.id,
          ok: true,
          summary: `Focused <${el.tagName.toLowerCase()}>`,
          data: { rect: r },
          completedAt,
        }
      }

      case 'ui_click': {
        const el = resolveTargetElement(args, elementMap)
        if (!el) {
          return {
            id: cmd.id,
            ok: false,
            summary: 'Target element not found for ui_click',
            error: 'Element not found in active DSH viewport',
            completedAt,
          }
        }
        if (typeof args.expectedChecked === 'boolean' && checkedState(el) !== args.expectedChecked) {
          throw new Error('The switch changed. Check its new state before clicking.')
        }
        if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
          return { id: cmd.id, ok: false, summary: 'Control is disabled', error: 'Control is disabled', completedAt }
        }
        const r = rectOf(el)
        const name = el.getAttribute('aria-label') || (el.textContent || '').trim().slice(0, 40) || el.tagName.toLowerCase()
        callbacks.onTargetRect?.(r, name)
        if (typeof (el as HTMLElement).scrollIntoView === 'function') {
          ;(el as HTMLElement).scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
        if (typeof (el as HTMLElement).focus === 'function') {
          ;(el as HTMLElement).focus()
        }
        if (typeof (el as HTMLElement).click === 'function') {
          ;(el as HTMLElement).click()
        } else {
          el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        }
        return {
          id: cmd.id,
          ok: true,
          summary: `Clicked "${name}"`,
          data: { rect: r, label: name },
          completedAt,
        }
      }

      case 'ui_type': {
        const el = resolveTargetElement(args, elementMap)
        if (!el) {
          return {
            id: cmd.id,
            ok: false,
            summary: 'Target element not found for ui_type',
            error: 'Element not found in active DSH viewport',
            completedAt,
          }
        }
        if (isSensitiveInput(el)) {
          return {
            id: cmd.id,
            ok: false,
            summary: 'Refused to type into sensitive password field',
            error: 'Password/secret inputs are blocked by Hybrid-C DOM Bridge',
            completedAt,
          }
        }
        const text = typeof args.text === 'string' ? args.text : typeof args.value === 'string' ? args.value : ''
        const append = args.append === true
        const submit = args.submit === true
        const input = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
        if (el.getAttribute('aria-disabled') === 'true' || el.getAttribute('aria-readonly') === 'true' ||
            (input && (el.disabled || el.readOnly))) throw new Error('This field is disabled or read-only')
        const read = () => input ? el.value : (el.textContent || '')
        const nextValue = append ? read() + text : text
        const r = rectOf(el)
        callbacks.onTargetRect?.(r, el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName.toLowerCase())

        if (typeof (el as HTMLElement).focus === 'function') {
          ;(el as HTMLElement).focus()
        }
        if (input) {
          setNativeInputValue(el, nextValue)
        } else if ((el as HTMLElement).isContentEditable) {
          el.textContent = nextValue
          el.dispatchEvent(new Event('input', { bubbles: true }))
        } else {
          return {
            id: cmd.id,
            ok: false,
            summary: `Element <${el.tagName.toLowerCase()}> is not editable`,
            error: 'Target element is not an input, textarea, or contenteditable control',
            completedAt,
          }
        }

        // Controlled inputs can reject or reformat a change. Check the
        // actual value after the renderer updates, never the 80-char preview.
        if (!submit) return new Promise<UiBridgeCommandResult>(resolve => setTimeout(() => {
          const valueMatches = el.isConnected && read() === nextValue
          resolve({
            id: cmd.id, ok: valueMatches,
            summary: valueMatches ? 'Field value verified' : 'Field value not verified',
            error: valueMatches ? undefined : 'The field did not retain the requested value',
            data: { rect: r, length: text.length, submit, valueMatches },
            completedAt: Date.now(),
          })
        }, 0))
        if (!el.isConnected || read() !== nextValue) throw new Error('The field did not retain the requested value')
        if (submit) {
          el.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }),
          )
          el.dispatchEvent(
            new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }),
          )
        }

        return {
          id: cmd.id,
          ok: true,
          summary: `Typed ${text.length} char(s) into <${el.tagName.toLowerCase()}>`,
          data: { rect: r, length: text.length, submit },
          completedAt,
        }
      }

      default:
        return {
          id: cmd.id,
          ok: false,
          summary: `Unsupported UI bridge command "${String((cmd as { kind?: string }).kind)}"`,
          error: 'Unsupported UI bridge command',
          completedAt,
        }
    }
  } catch (err) {
    return {
      id: cmd.id,
      ok: false,
      summary: `${cmd.kind} failed`,
      error: err instanceof Error ? err.message : String(err),
      completedAt,
    }
  }
}

export function createClientDomBridge(callbacks: DomBridgeCallbacks = {}): ClientDomBridge {
  let enabled = false
  let disposed = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let snapshotTimer: ReturnType<typeof setInterval> | null = null
  let abortController: AbortController | null = null
  let lastSnapshot: UiSnapshot | null = null
  let lastElementMap = new Map<string, Element>()
  const recentCommands: UiBridgeCommandResult[] = []

  function recordCommand(res: UiBridgeCommandResult): void {
    recentCommands.unshift(res)
    if (recentCommands.length > MAX_RECENT_COMMANDS) {
      recentCommands.length = MAX_RECENT_COMMANDS
    }
    callbacks.onCommandExecuted?.(res)
  }

  function captureNow(): UiSnapshot | null {
    if (disposed || typeof document === 'undefined') return lastSnapshot
    const { snapshot, elementMap } = scanDomSnapshot({
      activePanel: callbacks.getActivePanel?.(),
      activeSessionId: callbacks.getActiveSessionId?.(),
    })
    lastSnapshot = snapshot
    lastElementMap = elementMap
    callbacks.onSnapshot?.(snapshot)
    return snapshot
  }

  async function syncNow(): Promise<UiSnapshot | null> {
    const snapshot = captureNow()
    if (!snapshot || disposed) return null
    try {
      await pushUiSnapshot(taskSnapshot(snapshot, callbacks.getTask?.() ?? ''), abortController?.signal)
    } catch {
      // Host endpoint may be temporarily unreachable while reloading.
    }
    return snapshot
  }

  async function pollOnce(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    let delay = 0
    try {
      const start = Date.now()
      const { commands } = await pollUiCommands(signal)
      if (signal.aborted) return
      if (!commands.length) {
        // Some hosts serve the non-waiting poll during a client hot reload.
        delay = Math.max(0, 850 - (Date.now() - start))
        return
      }
      // Rescan right before executing commands so element refs are fresh
      const fresh = scanDomSnapshot({
        activePanel: callbacks.getActivePanel?.(),
        activeSessionId: callbacks.getActiveSessionId?.(),
      })
      lastSnapshot = fresh.snapshot
      lastElementMap = fresh.elementMap

      for (const cmd of commands) {
        if (signal.aborted) break
        const result = await executeUiBridgeCommand(cmd, lastElementMap, callbacks)
        if (result.ok && cmd.kind !== 'ui_refresh_dom') {
          // Let React commit the navigation before the host plans another turn.
          await new Promise((resolve) => setTimeout(resolve, 0))
          if (signal.aborted) break
          const updated = scanDomSnapshot({
            activePanel: callbacks.getActivePanel?.(),
            activeSessionId: callbacks.getActiveSessionId?.(),
          })
          lastElementMap = updated.elementMap
          result.snapshot = updated.snapshot
        }
        if (result.snapshot) {
          lastSnapshot = result.snapshot
          callbacks.onSnapshot?.(result.snapshot)
        }
        recordCommand(result)
        try {
          const id = cmd.args.elementId ?? cmd.args.id
          const snapshot = result.snapshot && taskSnapshot(result.snapshot, callbacks.getTask?.() ?? '',
            typeof id === 'string' ? [id] : [])
          await postUiResult({ ...result, snapshot }, signal)
        } catch {
          // Best-effort result delivery.
        }
      }
    } catch {
      delay = 850
    } finally {
      if (!signal.aborted) pollTimer = setTimeout(() => void pollOnce(signal), delay)
    }
  }

  function clearTimers(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    if (snapshotTimer !== null) {
      clearInterval(snapshotTimer)
      snapshotTimer = null
    }
    if (abortController) {
      abortController.abort()
      abortController = null
    }
  }

  function setEnabled(next: boolean): void {
    if (disposed) return
    if (next === enabled) return
    enabled = next
    clearTimers()
    if (!enabled) return
    abortController = new AbortController()
    void syncNow()
    void pollOnce(abortController.signal)
    snapshotTimer = setInterval(() => {
      void syncNow()
    }, 3500)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    enabled = false
    clearTimers()
    lastElementMap.clear()
  }

  return {
    isEnabled: () => enabled,
    setEnabled,
    captureNow,
    syncNow,
    getLastSnapshot: () => lastSnapshot,
    getRecentCommands: () => recentCommands.slice(),
    dispose,
  }
}
