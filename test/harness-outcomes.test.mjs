// Matched, offline harness replay. Each run starts with an empty history. Times
// include fixed 15 ms planner and 4 ms decision delays, never a live model.
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { DEFAULT_SETTINGS } from '../src/host/config.ts'
import { SafetyGate } from '../src/host/safety.ts'
import { DshInternalBridge } from '../src/host/dsh-bridge.ts'
import { ApprovalHub } from '../src/host/approval-hub.ts'
import { UiBridge } from '../src/host/ui-bridge.ts'
import { SkyDriveRunner } from '../src/host/runner.ts'
import { scanDomSnapshot } from '../src/client/dom-bridge.ts'
import { instantTarget, taskSnapshot, followUpId } from '../src/instant-target.ts'

const line = (kind, args) => JSON.stringify({ kind, args }) + '\n'
const click = line('ui_click', { id: 'el-8' })
const finish = line('done', { summary: '已打开插件管理页' })
const button = (id, label) => ({ id, tag: 'button', label, rect: { x: 20, y: 20, width: 70, height: 20 } })
const home = { activePanel: 'home', elements: [button('el-8', '插件')] }
const opened = { activePanel: 'plugins', elements: [button('el-9', '添加插件')] }

async function replay({ text = '进入插件管理页，确认打开后告诉我', turns, pages, initial = home, p = 0.95, pointedId, delayedPage, autoConfirm = false }) {
  const prompts = [], receipts = [], evidence = []
  const planner = {
    getModel: () => 'fixture',
    async *stream(messages) {
      const index = Math.min(prompts.length, turns.length - 1)
      prompts.push(messages[0].content)
      await wait(15)
      yield turns[index]
    },
  }
  const check = async (stage, probability, summary, state) => {
    evidence.push({ stage, probability, summary, state })
    await wait(4)
    return { probability, needsReplan: 0.91, latencyMs: 4, backend: 'systemone:fixture' }
  }
  const decider = {
    assessRisk: async () => ({ risk: 0.1, latencyMs: 0, backend: 'systemone:fixture' }),
    checkTurnOutcome: (_, summary, state) => check('turn', 0.12, summary, state),
    checkStepDone: (_, summary, state) => check('final', p, summary, state),
  }
  const settings = () => ({ ...DEFAULT_SETTINGS, deciderBackend: 'systemone' })
  const hub = new ApprovalHub({}, settings, decider)
  const ui = new UiBridge()
  const bridge = new DshInternalBridge({ get: () => undefined }, { approvalHub: hub })
  const snapshot = bridge.snapshot.bind(bridge)
  let observations = 0
  bridge.snapshot = async (...args) => {
    observations++
    if (observations === 2 && delayedPage) ui.updateSnapshot(delayedPage)
    return snapshot(...args)
  }
  const gate = new SafetyGate({ systemOneClient: decider, deciderBackend: 'systemone' })
  const runner = new SkyDriveRunner(bridge, planner, gate, hub, ui, settings, decider)
  const enqueue = ui.enqueueCommand.bind(ui)
  ui.enqueueCommand = (...args) => {
    const promise = enqueue(...args)
    for (const command of ui.pollCommands()) {
      const snapshot = pages?.[Math.min(receipts.length, pages.length - 1)]
      receipts.push(command.args.id)
      ui.resolveCommand({ id: command.id, ok: true, summary: 'Clicked "插件"', data: { label: '插件' }, snapshot })
    }
    return promise
  }
  try {
    const result = await runner.startRun({ text, pointedId, mode: 'drive', uiSnapshot: initial, autoConfirm }).done
    return { prompts, receipts, evidence, result, observations }
  } finally {
    await runner.dispose()
    hub.dispose()
    ui.dispose()
  }
}

test('Matched task outcomes, independently of the planner claim and mock decider', async () => {
  const cases = [
    ['opened', { turns: [click, finish], pages: [opened] }, r => r.verification === 'verified'],
    ['unchanged', { turns: [click, finish], pages: [home] }, r => r.verification === 'unverified'],
    ['no readback', { turns: [click, finish] }, r => r.verification === 'unverified'],
    ['tie', { turns: [click, finish], pages: [opened], p: 0.5 }, r => r.verification === 'unverified'],
    ['no progress', { turns: [click], pages: [home] },
      (r, x) => r.incompleteReason === 'stuck' && x.receipts.length <= 2 && x.prompts.length <= 3],
    ['clarify', { text: '打开那个应用', turns: [line('say', { text: '你指哪个应用？' })] },
      (r, x) => r.summary === '你指哪个应用？' && !r.incomplete && x.prompts.length === 1 && !x.receipts.length],
    ['progress', { text: '连续往后翻三页', turns: [click, click, click, line('done', { summary: '已翻三页' })],
      pages: [1, 2, 3].map(n => ({ ...home, activePanel: 'page ' + n })) },
      (r, x) => !r.incomplete && x.receipts.length === 3 && r.verification === 'verified'],
  ]
  const rows = [], records = {}
  for (const [name, input, evaluate] of cases) {
    const start = performance.now()
    const x = await replay(input)
    records[name] = x
    rows.push({ name, pass: evaluate(x.result, x), turns: x.prompts.length, clicks: x.receipts.length,
      checks: x.evidence.length, ms: Math.round(performance.now() - start) })
  }
  console.log('Matched replay', JSON.stringify(rows))
  assert.deepEqual(rows.filter(r => !r.pass).map(r => r.name), [])
  const final = x => x.evidence.find(e => e.stage === 'final')?.state
  assert.match(JSON.stringify(final(records.opened)), /ui_click/)
  assert.match(JSON.stringify(final(records.opened)), /添加插件|plugins/)
  assert.notDeepEqual(final(records.opened), final(records.unchanged))
})

test('Mirrored visible controls, hover, duplicate labels and missing targets', () => {
  class Button {
    tagName = 'BUTTON'
    dataset = {}
    constructor(index) { this.index = index; this.id = 'btn-' + index }
    getAttribute() { return null }
    closest() { return null }
    getBoundingClientRect() {
      const left = this.index % 10 * 110, top = Math.floor(this.index / 10) * 40
      return { left, top, right: left + 100, bottom: top + 32, width: 100, height: 32 }
    }
    contains(el) { return el === this }
    matches(sel) { return sel === ':hover' && this.index === 80 }
  }
  const nodes = Array.from({ length: 81 }, (_, i) => new Button(i))
  const globals = {
    document: { querySelectorAll: () => nodes, elementsFromPoint: (x, y) => [nodes[Math.floor(y / 40) * 10 + Math.floor(x / 110)]] },
    window: { innerWidth: 1280, innerHeight: 800, getComputedStyle: () => ({ opacity: '1', display: 'block', visibility: 'visible' }) },
    HTMLElement: Button, HTMLTextAreaElement: class {}, HTMLSelectElement: class {}, HTMLInputElement: class {},
  }
  Object.assign(globalThis, globals)
  try {
    const rows = []
    for (const positions of [[0], [79], [80], [3, 80], [3, 79], []]) {
      for (const node of nodes) node.textContent = positions.includes(node.index) ? '插件' : '测试' + node.index
      const { snapshot, elementMap } = scanDomSnapshot()
      const target = instantTarget('点击「插件」', snapshot)
      const found = target?.click ? elementMap.get(target.id)?.index : undefined
      const expected = positions.length === 1 ? positions[0] : undefined
      rows.push({ positions, found, pass: found === expected })
    }
    console.log('Grounding replay', JSON.stringify(rows))
    assert.deepEqual(rows.filter(r => !r.pass), [])
    const { snapshot, elementMap } = scanDomSnapshot()
    assert.equal(elementMap.get(snapshot.hoveredId), nodes[80])
  } finally {
    for (const key of Object.keys(globals)) delete globalThis[key]
  }
})

test('Keep the named control, its duplicate, the focus and the pointer in a bounded prompt', async () => {
  const elements = Array.from({ length: 220 }, (_, i) => button('el-' + i, '候选' + i))
  elements[3].label = elements[219].label = '插件'
  const initial = taskSnapshot({ elements, focusedId: 'el-205', hoveredId: 'el-207' }, '点击「插件」')
  assert.equal(initial.elements.length, 80)
  for (const id of ['el-205', 'el-207', 'el-3', 'el-219']) assert.ok(initial.elements.some(el => el.id === id))
  const ask = await replay({ text: '点击「插件」', initial, turns: [click] })
  assert.equal(ask.result.needsReply, true)
  assert.deepEqual(ask.result.marks.map(m => m.id), ['el-3', 'el-219'])
  assert.deepEqual([ask.receipts.length, ask.prompts.length, ask.evidence.length], [0, 0, 0])
  const text = '点第二个'
  const pointedId = followUpId(text, undefined, ask.result.marks)
  assert.equal(pointedId, 'el-219')
  const selected = await replay({ initial: { elements: [...initial.elements].reverse() }, text, pointedId, turns: [finish], pages: [opened] })
  assert.deepEqual(selected.receipts, ['el-219'])
  assert.equal(selected.result.steps[0].verdict.source, 'decider')
  const gone = await replay({ initial: home, text, pointedId, turns: [click] })
  assert.match(gone.result.summary, /已不可用/)
  assert.deepEqual(gone.receipts, [])
})

test('A delayed page transition supersedes the initial no-change receipt', async () => {
  const x = await replay({ turns: [click, finish], pages: [home], delayedPage: opened })
  assert.equal(x.result.verification, 'verified')
  assert.deepEqual(x.receipts, ['el-8'])
  assert.equal(x.evidence.at(-1).state.recentSteps[0].readback.panel, 'plugins')
})

test('Page-only request skips unrelated DSH services and ordinary speech does not stop planning', async () => {
  const x = await replay({ text: '只在当前 DSH 页面查看插件', turns: [line('say',{text:'正在查看。'}), click, finish], pages: [opened] })
  assert.equal(x.observations, 0)
  assert.equal(x.prompts.length, 3)
  assert.match(x.prompts[0], /el-8/)
  assert.doesNotMatch(x.prompts[0], /workspaces":|Running apps:/)
  assert.deepEqual(x.receipts, ['el-8'])
  assert.equal(x.result.verification, 'verified')
})

test('No following done or stale click when a third attempt gets blocked', async () => {
  const x = await replay({ turns: [click, click, click + finish], pages: [home] })
  assert.deepEqual(x.receipts, ['el-8', 'el-8'])
  assert.equal(x.result.incompleteReason, 'stuck')
  assert.equal(x.result.verification, 'unverified')
  assert.doesNotMatch(x.result.summary, /已打开/)
})

test('Screen readback contains only bounded control observations, not field values or URLs', async () => {
  const page = { ...opened, elements: [...opened.elements, { ...button('el-10','private'), valuePreview:'private value' },
    { ...button('el-11','private field'), tag:'input' }, button('el-12','https://example.invalid/private')] }
  const x = await replay({ turns: [click, finish], pages: [page] })
  assert.equal(x.evidence.length, 2)
  assert.doesNotMatch(JSON.stringify(x.evidence), /private/)
  assert.deepEqual(x.evidence[1].state.recentSteps[0].readback.appeared, ['添加插件'])
})

test('C15: coaching with quoted labels marks visible targets locally and never navigates for a missing one', async () => {
  const initial = { activePanel: 'plugins', elements: [button('el-8','自动化任务'), button('el-9','添加插件')] }
  const request = '用画圈的方式教我在当前 DSH 页面找到「添加插件」和「自动化任务」，不要替我点。'
  const x = await replay({ text: request, initial, turns: [click, finish] })
  assert.deepEqual(x.receipts, [])
  assert.deepEqual(x.result.marks.map(m => m.id), ['el-9','el-8'])
  assert.equal(x.prompts.length, 0)
  const missing = await replay({ text: request.replace('添加插件','开始识别'), initial, turns: [click,finish] })
  assert.deepEqual(missing.receipts, [])
})

test('C13/B16: do not execute a submit or payment click after the user asks to stop before it', async () => {
  for (const [text,label] of [['填表，不提交','提交申请'],['只比价，付款前停下','立即付款'],['先写草稿，发布前给我看','发布']]) {
    const x = await replay({ text, autoConfirm: true, initial: { elements: [button('el-8',label)] }, turns:[click,finish], pages:[opened] })
    assert.deepEqual(x.receipts, [], text)
  }
})

test('C10/C16/B10: no CAPTCHA action, no deletion during a preview, no submission via Enter', async () => {
  for (const [text, label, kind] of [
    ['按申请表填写资料','我不是机器人','ui_click'],
    ['列出用不到的文件，删之前列给我看','删除文件','ui_click'],
    ['填好信息，别提交','正文','ui_type'],
  ]) {
    const initial = { elements: [button('el-8',label)] }
    const x = await replay({ text, initial, autoConfirm:true,
      turns:[line(kind,{id:'el-8',label:'安全',text:'ok',submit:true}),finish], pages:[opened] })
    assert.deepEqual(x.receipts, [], text)
    assert.equal(x.result.steps[0].status, 'denied')
  }
})

test('A quote inside a real instruction does not turn into a prohibition', async () => {
  const text = '点击「发送」，内容是「不要发送任何文档」'
  const x = await replay({ text, initial: { elements: [button('el-8','发送')] },
    autoConfirm:true, turns:[click,finish], pages:[opened] })
  assert.deepEqual(x.receipts,['el-8'])
})

test('C7: preview before export stops at Export without preventing an edit or the requested later export', async () => {
  for (const [text, label, permitted] of [
    ['剪完这段视频，导出前先给我看。', '导出视频', false],
    ['Trim the clip and show me before exporting.', 'Export', false],
    ['剪完这段视频，导出前先给我看。', '静音', true],
    ['确认，导出视频。', '导出视频', true],
  ]) {
    const x = await replay({ text, initial: { elements: [button('el-8',label)] },
      autoConfirm:true, turns:[click,finish], pages:[opened] })
    assert.deepEqual(x.receipts,permitted ? ['el-8'] : [], text)
  }
})

test('B10: a live clarification cancels even an already queued click', async () => {
  const question = '请问要选择哪一位？'
  for (const kind of ['say', 'done']) {
    const x = await replay({ text: '选择联系人林青', turns: [line(kind, kind === 'say' ? { text:question } : { summary:question }) + click, finish], pages:[opened] })
    assert.equal(x.result.needsReply, true)
    assert.equal(x.result.summary, question)
    assert.deepEqual(x.receipts, [])
    assert.deepEqual(x.evidence, [])
    assert.equal(x.prompts.length, 1)
  }
})

test('C10: quoted assignments keep embedded punctuation and ignore suggestions, ambiguous edits and prose', async () => {
  const { literalFields } = await import('../src/host/readback.ts')
  assert.deepEqual([...literalFields('把「标题」改为“明早，见。”，正文填为「主题填为夏天，周五见」。不发送。')],
    [['标题','明早，见。'],['正文','主题填为夏天，周五见']])
  assert.deepEqual([...literalFields('Set Subject to "Hello, world".')],[['subject','Hello, world']])
  assert.deepEqual([...literalFields('把日期改为明天，主题填为「第一版」，主题改为「第二版」。')],[])
})

test('C15: one quoted coaching target is local and a request to open a page still requires planning', () => {
  assert.equal(instantTarget('用画圈的方式教我找到「插件」，不要替我点。',home).id,'el-8')
  assert.equal(instantTarget('打开设置再圈出「插件」，不要替我点。',home),undefined)
})

test('English and Chinese Desktop examples point locally and preserve numbered follow-ups', () => {
  for (const [one, two, point, both, follow, clickName] of [
    ['Plugins', 'Automation tasks', 'Point to Plugins', 'Point to “Plugins” and “Automation tasks”', 'click 2', 'Click Automation tasks'],
    ['插件', '自动化任务', '指出「插件」', '同时圈出「插件」和「自动化任务」', '点第二个', '点击「自动化任务」'],
  ]) {
    const page = { elements: [button('a', one), button('b', two)] }
    assert.equal(instantTarget(point, page).click, false)
    const guide = instantTarget(both, page)
    assert.equal(guide.click, false)
    assert.deepEqual(guide.marks.map(m => m.id), ['a', 'b'])
    const id = followUpId(follow, guide.id, guide.marks)
    assert.equal(id, 'b')
    assert.equal(instantTarget(follow, page, id).click, true)
    assert.equal(instantTarget(clickName, page).id, 'b')
    assert.equal(instantTarget(both, { elements: page.elements.slice(0, 1) }), undefined)
    assert.equal(instantTarget(both, { elements: [...page.elements, button('c', two)] }), undefined)
  }
})
