import type { UiMark, UiSnapshot } from './host/types.js'

const LITERAL = /^(?:请)?(指出|指一下|指给我看|point to\s+|点击|点一下|click\s+)\s*[「“"]?([^「」“”"。！？!?，,\n]+?)[」”"]?\s*[。.!！]?$/i
const ORDINAL = /^(?:(?:请)?(?:点击|点一下|点)第([一二三四1234])个|click\s+(?:number\s+)?([1-4]))[。.!！]?$/i

/** Keep the numbers stable when a mark disappears. Never renumber a later
 * control into the place the user named. */
export function followUpId(text: string, point?: string, marks?: UiMark[]): string | null | undefined {
  const match = ORDINAL.exec(text)
  const ordinal = match?.[1] ?? match?.[2]
  if (!ordinal) return point
  const index = '一二三四'.indexOf(ordinal)
  // A missing ordinal in a numbered guide must not be reinterpreted as
  // a position on the page. No guide at all leaves ordinary requests alone.
  return marks ? marks[index < 0 ? Number(ordinal) - 1 : index]?.id ?? null : undefined
}

export function clearsMarks(text: string): boolean {
  return /^(?:请)?(?:清除标注|清除指针|清掉标注|隐藏标注|clear (?:the )?(?:marks|annotations|pointer))[。.!！]?$/i.test(text)
}

function exactControls(snapshot: UiSnapshot, label: string) {
  return snapshot.elements.filter((el) =>
    el.rect && (el.label || el.text || el.placeholder)?.trim().toLowerCase() === label.toLowerCase(),
  )
}

/** Reserve space for all exact matches before filling the planner's budget.
 * Do not renumber nodes or expose input values to the matching logic. */
export function taskSnapshot(page: UiSnapshot, task: string, ids: string[] = [], limit = 80): UiSnapshot {
  if (page.elements.length <= limit) return page
  const query = task.toLowerCase()
  const keep = new Set<string>()
  const add = (id?: string) => { if (id && keep.size < limit) keep.add(id) }
  const names = page.elements.map(el => (el.label || el.text || el.placeholder || '').trim().toLowerCase())
  const relevant = new Set<string>()
  const exact = locationQuery(query) ?? LITERAL.exec(query)?.[2].trim()
  page.elements.forEach((el, i) => {
    if (el.id === page.hoveredId || el.id === page.focusedId || ids.includes(el.id)) {
      add(el.id)
      relevant.add(names[i])
    }
  })
  if (exact) page.elements.forEach((el, i) => { if (names[i] === exact) add(el.id) })
  page.elements.forEach((el, i) => {
    const name = names[i]
    if (name && (query.includes(name) || relevant.has(name))) add(el.id)
  })
  for (const el of page.elements) {
    if (el.selectedOption || el.role === 'menuitem' || el.panel) add(el.id)
  }
  for (const el of page.elements) add(el.id)
  return { ...page, elements: page.elements.filter(el => keep.has(el.id)) }
}

/** A single location question, with no instruction to act or give a second answer. */
export function locationQuery(text: string): string | undefined {
  // “Only look at the current DSH controls, don't click” narrows a question.
  // Keep any actual follow-up instruction out of the shortcut.
  text = text.replace(/[?？，,。]\s*只看当前\s*(?:DSH\s*)?(?:的)?(?:可见控件|可见区域|画面|界面)(?:[，,]\s*(?:不要|不|别)点击)?[。！!]?$/i, '')
  if (text.length > 64 || /[,，、；;。\n?!？！].|然后|接着|并且|并|顺便|再|以及|和|或者|点击|点开|打开|帮我改|解释|介绍|告诉我|如何|怎么|为什么|\b(?:and|then|or|click|open|explain|how|why)\b/i.test(text)) return
  const query = text.replace(/[?？。!！.]$/, '').trim()
  const match = /^(?:请)?(?:帮我)?(?:只?指(?:出|一下|给我看)|找一下|point to\s+|where (?:is|are)\s+|在哪(?:里|儿)?)(.+)$/i.exec(query)
    ?? /^(.+?)在哪(?:里|儿)?$/.exec(query)
  return match?.[1].trim().replace(/^[「“"]|[」”"]$/g, '') || undefined
}

function groupLabels(guide: string): string[] | undefined {
  const group = /^(?:请)?(?:只|同时|依次)?(?:圈出|标出|指出)\s*((?:「[^「」\n]+」\s*(?:和|与|、|，|,)?\s*){1,3}「[^「」\n]+」)[。！!]?$/u.exec(guide)
  const pair = /^point to\s+["“]([^"“”\n]+)["”]\s+and\s+["“]([^"“”\n]+)["”][.!]?$/i.exec(guide)
  if (pair) return pair.slice(1)
  if (group) return Array.from(group[1].matchAll(/「([^「」]+)」/g), match => match[1])
}

/** A direct pointing command never grants permission to manipulate the page,
 * even when a control is absent or more than one control shares its name. */
export function pointingOnly(text: string): string | undefined {
  const names = groupLabels(text)
  if (names) return names.join(' / ')
  if (/^(?:请)?(?:只?指(?:出|一下|给我看)|point to\s+)/i.test(text)) return locationQuery(text)
  return /^(?:请)?(?:只)?(?:圈出|标出)\s*「([^「」\n]+)」[。！!]?$/u.exec(text)?.[1]
}

/** Require a unique visible label or a direct reference to the hovered control. Clicks still use the normal gate. */
export function instantTarget(text: string, snapshot: UiSnapshot | null, pointedId?: string) {
  if (!snapshot) return
  // Only an exact field and an exact requested value bypass planning.
  // The renderer must still locate the option in that field's own menu.
  const set = /^(?:请)?(?:把|将)?\s*[「“"]?([^「」“”"，,。；;\n]{1,32}?)[」”"]?\s*(?:改成|改为|设为|设置为|选为|选成)\s*[「“"]?([^「」“”"，,。；;\n]{1,48}?)[」”"]?[。！!]?$/.exec(text)
  const read = /^(?:请问)?[「“"]?([^「」“”"，,。；;\n]{1,32}?)[」”"]?(?:现在|当前)?(?:选的是什么|选了什么|是什么值)[?？。]?$/.exec(text)
  if (set || read) {
    const label = (set ?? read)![1].trim()
    const fields = exactControls(snapshot, label).filter(el => el.selectedOption)
    if (fields.length !== 1) return
    const { id, selectedOption, disabled } = fields[0]
    const option = set?.[2].trim()
    if (!set || option === selectedOption) return { id, label: label + ' · ' + selectedOption, click: false }
    if (!disabled && option && !/然后|接着|再点|并且|并保存|并提交/.test(option)) {
      return { id, label, click: true, option, expectedOption: selectedOption }
    }
    return
  }
  // Coaching can use the same zero-click path as direct pointing. Only
  // strip a presentation request, never a navigation or editing clause.
  const guide = text
    .replace(/^(?:请)?(?:用)?(?:画圈|圈圈|标注)(?:的方式)?(?:教我|告诉我|带我)?(?:在当前\s*DSH\s*(?:页面|界面)上?)?(?:找到|找出|标出|指出|圈出)?(?=「)/i, '圈出')
    .replace(/[，,]\s*(?:不要|别|不)(?:替我|帮我|代我)?点(?:击)?[。！!]?$/, '')
  const names = groupLabels(guide)
  if (names) {
    const marks: UiMark[] = []
    for (const name of names) {
      const matches = exactControls(snapshot, name.trim())
      if (matches.length !== 1 || marks.some((m) => m.id === matches[0].id)) return
      marks.push({ id: matches[0].id, note: name.trim() })
    }
    return { id: marks[0].id, label: marks.map((m, i) => (i + 1) + '. ' + m.note).join('　'), click: false, marks }
  }
  // "It" is the ring that is still on screen. "Here" refers to the user's
  // pointer. Don't use an old conversation or label match to guess either.
  const pointed = snapshot.elements.find((el) => el.id === pointedId && el.rect)
  const follow = /^(?:请|那就|帮我)?(?:点它|点一下它|点击它|点击刚才那个|click it)[。.!！]?$/i
  const toggle = /^(?:请|那就|帮我)?(打开它|开启它|关闭它|关掉它|turn it on|turn it off)[。.!！]?$/i.exec(text)
  if (pointedId && (!pointed || pointed.disabled) && (follow.test(text) || ORDINAL.test(text) || toggle)) {
    const label = /[a-z]/i.test(text)
      ? 'The highlighted control is no longer available. Please point it out again.'
      : '刚才标注的控件已不可用，请重新指定。'
    return { id: undefined, label, click: false as const }
  }
  if (pointed && !pointed.disabled) {
    const label = pointed.label || pointed.text || pointed.placeholder
    if (label && (follow.test(text) || ORDINAL.test(text)) && (pointed.tag === 'button' || pointed.role === 'button' || pointed.role === 'tab')) {
      return { id: pointed.id, label, click: true }
    }
    if (label && toggle && typeof pointed.checked === 'boolean' && (pointed.role === 'switch' || pointed.role === 'checkbox')) {
      const desired = /^(?:开|打)| on$/i.test(toggle[1])
      if (desired === pointed.checked) {
        const state = /^turn/i.test(toggle[1]) ? (desired ? 'already on' : 'already off') : (desired ? '已开启' : '已关闭')
        return { id: pointed.id, label: label + ' · ' + state, click: false }
      }
      return { id: pointed.id, label, click: true, expectedChecked: pointed.checked }
    }
  }
  const hovered = snapshot.elements.find((el) => el.id === snapshot.hoveredId && el.rect)
  const name = hovered?.label || hovered?.placeholder || (hovered?.role !== 'textbox' && hovered?.tag !== 'textarea' ? hovered?.text : undefined)
  if (hovered && name) {
    if (/^(?:请)?(?:这个按钮叫什么|鼠标指着什么|鼠标下的(?:按钮|控件)叫什么|what is this button called)[?？。!！]?$/i.test(text)) {
      return { id: hovered.id, label: name, click: false }
    }
    if (typeof hovered.checked === 'boolean' && /^(?:这个开关开了吗|这个开关是开还是关|这里勾选了吗)[?？。]?$/u.test(text)) {
      return { id: hovered.id, label: name + (hovered.checked ? ' · 已开启' : ' · 已关闭'), click: false }
    }
    if (/^(?:请)?(?:点击这里|点一下这里|点击这个按钮|click here|click this button)[。.!！]?$/i.test(text)
        && !hovered.disabled && (hovered.tag === 'button' || hovered.role === 'button' || hovered.role === 'tab')) {
      return { id: hovered.id, label: name, click: true }
    }
  }
  const query = locationQuery(text) ??
    /^(?:请)?(?:只)?(?:圈出|标出|指出)\s*「([^「」\n]+)」[。！!]?$/u.exec(guide)?.[1].trim()
  if (query) {
    const matches = exactControls(snapshot, query)
    if (matches.length === 1) return { id: matches[0].id, label: query, click: false }
  }
  const correction = text.replace(/^(?:停下[，,]\s*|改成)(?=只?指)/, '')
  const instruction = /^(?:请)?只?指/.test(correction)
    ? correction.replace(/^(?:请)?只(?=指)/, '').replace(/[，,]\s*(?:不要|别|不)点(?:击)?[。！!]?$/, '')
    : correction
  const match = LITERAL.exec(instruction)
  if (!match) return
  const click = /^(?:点|click)/i.test(match[1])
  const label = match[2].trim()
  if (!label) return
  const matches = exactControls(snapshot, label)
  if (click && matches.length > 1) {
    const english = /^click/i.test(match[1])
    const numbered = matches.length <= 4 && matches.every(el => !el.disabled &&
      (el.tag === 'button' || el.role === 'button' || el.role === 'tab'))
    const question = english
      ? numbered ? 'Which one? Type “click 1” or choose another number.' : 'Which one? Specify its panel or point to it.'
      : numbered ? '你想点哪一个？请按标号输入指令，例如「点第二个」。' : '有多个同名控件，请指定区域或用鼠标指向目标。'
    return { id: undefined, label: question, click: false as const, needsReply: true,
      marks: numbered ? matches.map(el => ({ id: el.id, note: el.panel || label })) : undefined }
  }
  if (matches.length !== 1) return
  const el = matches[0]
  if (click && (el.disabled || !(el.tag === 'button' || el.role === 'button' || el.role === 'tab'))) return
  return { id: el.id, label, click }
}
