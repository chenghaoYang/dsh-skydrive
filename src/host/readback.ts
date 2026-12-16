import type { DshAction, Readback, RunStep, UiElement, UiSnapshot } from './types.js'
import { redactSecrets } from './redact.js'
import { isReadOnlyAction } from './safety.js'

/** Literal whole-field assignments only. Don't turn a description such as
 * “change the date to tomorrow” into a requirement to type "tomorrow".
 * Quoted spans can contain commas, line breaks and other field names. */
export function literalFields(task: string): Map<string, string> {
  const fields = new Map<string, string>()
  const ambiguous = new Set<string>()
  for (const [part] of task.matchAll(/(?:「[^」]*」|“[^”]*”|"[^"]*"|[^，,。；;\n「“"])+/g)) {
    const clause = part.trim()
    const match = /^(?:请)?(?:把|将)?\s*([^「」“”"]{1,40}?|「[^」]+」|“[^”]+”|"[^"]+")\s*(?:填为|填入|填写为|设为|设置为|改为|改成)\s*(.+)$/s.exec(clause)
      ?? /^(?:please )?(?:set|change|fill) (.{1,40}?) (?:to|with) (.+?)\.?$/is.exec(clause)
    if (!match) continue
    const label = match[1].replace(/^[「“"]|[」”"]$/g, '').trim().toLowerCase()
    const quoted = /^(?:「([^」]*)」|“([^”]*)”|"([^"]*)")$/s.exec(match[2])
    if (!quoted || !label) continue
    if (fields.has(label)) ambiguous.add(label)
    fields.set(label, quoted[1] ?? quoted[2] ?? quoted[3])
  }
  for (const label of ambiguous) fields.delete(label)
  return fields
}

function name(el: UiElement) {
  return el.label || (el.tag === 'button' || el.role === 'tab' ? el.text : undefined)
}

function sameControl(a: UiElement, b: UiElement): boolean {
  return name(a) === name(b) && a.tag === b.tag && a.role === b.role && a.panel === b.panel &&
    a.disabled === b.disabled && a.checked === b.checked && a.selected === b.selected &&
    a.expanded === b.expanded && a.selectedOption === b.selectedOption
}

// Re-rendering a button can change its id. A new id by itself isn't progress.
export function samePage(a: UiSnapshot, b: UiSnapshot): boolean {
  return a.activePanel === b.activePanel && a.activeSessionId === b.activeSessionId &&
    a.elements.length === b.elements.length && a.elements.every((el, i) => sameControl(el, b.elements[i]))
}

export function observeClick(action: DshAction, before: UiSnapshot | null, after?: UiSnapshot | null): Readback {
  if (!before || !after) return { state: 'missing' }
  const id = action.args?.elementId ?? action.args?.id
  const target = after.elements.find(el => el.id === id)
  const panel = after.activePanel && redactSecrets(after.activePanel)
  const evidence = { panel, checked: target?.checked, selected: target?.selected, expanded: target?.expanded }
  if (typeof action.args?.expectedChecked === 'boolean') {
    return { ...evidence, state: target?.checked === undefined ? 'missing' :
      target.checked === action.args.expectedChecked ? 'mismatch' : 'changed' }
  }
  if (samePage(before, after)) return { ...evidence, state: 'unchanged' }
  const previous = new Set(before.elements.map(name))
  const appeared: string[] = []
  for (const el of after.elements) {
    const label = name(el)
    if (!label || previous.has(label) || el.valuePreview !== undefined || label.length > 48 ||
        /[\n/:@]/.test(label) || redactSecrets(label) !== label) continue
    if (el.tag === 'button' || ['button', 'tab', 'menuitem'].includes(el.role ?? '')) appeared.push(label)
    if (appeared.length === 4) break
  }
  return { ...evidence, state: 'changed', appeared }
}

/** The final turn is often just done. Keep the last real operation even after several lookups. */
export function completionEvidence(steps: RunStep[]) {
  const observed = steps.filter(s => !['done', 'note', 'say'].includes(s.action.kind))
  const latest = observed.findLast(s => !isReadOnlyAction(s.action.kind))
  const recent = observed.slice(-5)
  if (latest && !recent.includes(latest)) recent[0] = latest
  return recent.map(({ action, result, status, turn }) => ({
    turn, kind: action.kind, status, ok: result?.ok ?? false,
    summary: result && redactSecrets(result.summary).slice(0, 140),
    readback: result?.readback,
  }))
}
