/**
 * Companion (`shell.overlay` pill + `sidebar.footer.action` launcher)
 * render-tree + logic suite for `dsh-skydrive`.
 *
 * Compiles `src/client/{companion,shared,brand}/*` with esbuild into a temp dir
 * (CSS stubbed, React external) and renders the components against a tiny
 * virtual React runtime. No DOM, no ports.
 *
 * Two render modes:
 *  - `render()`: stateless, one pass; hooks return their initial value and
 *    effects never run (cheap snapshot of a given store state).
 *  - `mountCompanion()` / `mountComponent()`: a small stateful host. Hook state,
 *    refs and memos persist per component instance (keyed by type + key),
 *    effects run after each commit (with their cleanups), and `act()`
 *    re-renders until the tree settles. Timers are mocked so effects never
 *    fire on their own.
 *
 * Covers: pill hidden vs open, the fallback entry vs the launcher, composer
 * keys (Enter / Shift+Enter / IME / Esc), stop button, submit during a live
 * run, confirm (run step vs tool approval, auto-open), error with / without
 * retry, status chip priority (notice > health > progress/thinking > stopped),
 * agent pointer tag + speech (say vs answer, watched runs only, unverified
 * qualifier), the menu (settings + recent runs), phase machine, width clamp,
 * watched-run bookkeeping, glide math and the voice controller.
 */
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pluginDir = resolve(__dirname, '..')
const esbuildBin = join(pluginDir, 'node_modules/.bin/esbuild')

// ---------------------------------------------------------------------------
// Virtual React runtime (stateless by default, stateful under a hook host)
// ---------------------------------------------------------------------------

/** The hook host of the stateful render in progress, if any. */
let activeHooks = null

function createVirtualReact() {
  const Fragment = Symbol('Fragment')
  let id = 0
  const el = (type, props, key) => ({ $$typeof: Symbol.for('react.transitional.element'), type, key, props: props || {} })
  const React = {
    Fragment,
    createElement: (type, props, ...children) =>
      el(type, { ...(props || {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) }),
    useId: () => (activeHooks ? activeHooks.ref(() => `:r${++id}:`) : `:r${++id}:`),
    useState: (init) =>
      activeHooks ? activeHooks.state(init) : [typeof init === 'function' ? init() : init, () => {}],
    useMemo: (fn, deps) => (activeHooks ? activeHooks.memo(fn, deps) : fn()),
    useRef: (init) => (activeHooks ? activeHooks.ref(() => ({ current: init })) : { current: init }),
    useEffect: (fn, deps) => {
      if (activeHooks) activeHooks.effect(fn, deps)
    },
  }
  return { React, Jsx: { Fragment, jsx: el, jsxs: el } }
}

function renderTree(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderTree).filter((x) => x !== null)
  if (typeof node === 'object' && 'type' in node) {
    if (typeof node.type === 'function') {
      activeHooks?.enter(node.type, node.key)
      let out
      try {
        out = node.type(node.props || {})
      } finally {
        activeHooks?.exit()
      }
      return renderTree(out)
    }
    const children = node.props?.children !== undefined ? renderTree(node.props.children) : null
    return {
      type: node.type,
      props: node.props || {},
      children: Array.isArray(children) ? children.flat(Infinity) : children !== null ? [children] : [],
    }
  }
  return null
}

const sameDeps = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

function cleanupInstance(inst) {
  for (const s of inst.slots) {
    if (s && typeof s.cleanup === 'function') {
      const c = s.cleanup
      s.cleanup = undefined
      c()
    }
  }
}

/** Per-instance hook slots, like React's fiber hooks list (order-indexed). */
function createHookHost() {
  const instances = new Map()
  const typeIds = new Map()
  let cur = null
  let visited = new Set()
  let pending = []
  let dirty = false
  const slot = (make) => {
    const i = cur.i++
    if (!(i in cur.slots)) cur.slots[i] = make()
    return cur.slots[i]
  }
  return {
    get dirty() {
      return dirty
    },
    begin() {
      visited = new Set()
      pending = []
      dirty = false
    },
    enter(type, key) {
      if (!typeIds.has(type)) typeIds.set(type, typeIds.size)
      const k = `${typeIds.get(type)}|${key ?? ''}`
      let inst = instances.get(k)
      if (!inst) instances.set(k, (inst = { slots: [], i: 0 }))
      inst.i = 0
      visited.add(k)
      cur = inst
    },
    exit() {
      cur = null
    },
    state(init) {
      const s = slot(() => ({ v: typeof init === 'function' ? init() : init }))
      if (!s.set) {
        s.set = (u) => {
          const next = typeof u === 'function' ? u(s.v) : u
          if (!Object.is(next, s.v)) {
            s.v = next
            dirty = true
          }
        }
      }
      return [s.v, s.set]
    },
    ref(make) {
      return slot(() => ({ v: make() })).v
    },
    memo(fn, deps) {
      const i = cur.i++
      const s = cur.slots[i]
      if (s && deps && sameDeps(s.deps, deps)) return s.v
      const v = fn()
      cur.slots[i] = { v, deps }
      return v
    },
    effect(fn, deps) {
      const s = slot(() => ({ fresh: true }))
      if (s.fresh || !deps || !sameDeps(s.deps, deps)) {
        s.fresh = false
        s.deps = deps
        pending.push({ s, fn })
      }
    },
    commit() {
      for (const [k, inst] of instances) {
        if (!visited.has(k)) {
          cleanupInstance(inst)
          instances.delete(k)
        }
      }
      const run = pending
      pending = []
      for (const { s, fn } of run) {
        if (typeof s.cleanup === 'function') s.cleanup()
        const c = fn()
        s.cleanup = typeof c === 'function' ? c : undefined
      }
    },
    unmountAll() {
      for (const inst of instances.values()) cleanupInstance(inst)
      instances.clear()
    },
  }
}

function mountComponent(type, getProps) {
  const host = createHookHost()
  let tree = null
  const flush = () => {
    let n = 0
    do {
      if (++n > 25) throw new Error('virtual render loop did not settle')
      host.begin()
      activeHooks = host
      try {
        tree = renderTree({ type, props: getProps() })
      } finally {
        activeHooks = null
      }
      host.commit()
    } while (host.dirty)
  }
  flush()
  return {
    get tree() {
      return tree
    },
    act(fn) {
      const r = fn()
      flush()
      return r
    },
    rerender: flush,
    unmount: () => host.unmountAll(),
  }
}

function findAll(tree, pred, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) {
    for (const item of tree) findAll(item, pred, out)
    return out
  }
  if (pred(tree)) out.push(tree)
  for (const c of tree.children ?? []) findAll(c, pred, out)
  return out
}

const hasClass = (cls) => (n) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes(cls)
const byClass = (tree, cls) => findAll(tree, hasClass(cls))
const one = (tree, cls) => {
  const found = byClass(tree, cls)
  assert.equal(found.length, 1, `expected exactly one .${cls}, got ${found.length}`)
  return found[0]
}
function text(tree) {
  if (tree === null || tree === undefined) return ''
  if (typeof tree === 'string') return tree
  if (Array.isArray(tree)) return tree.map(text).join(' ')
  return (tree.children ?? []).map(text).join(' ')
}
/** The screen-reader live region (role=status) that mirrors the agent's speech. */
const srStatus = (tree) => {
  const found = byClass(tree, 'sky-cmp-sr').filter((n) => n.props.role === 'status')
  assert.equal(found.length, 1, `expected exactly one .sky-cmp-sr[role=status], got ${found.length}`)
  return found[0]
}
const speeches = (tree, kind) =>
  byClass(tree, 'sky-cmp-speech').filter((n) => (kind ? n.props['data-kind'] === kind : true))
function rawText(tree) {
  if (tree === null || tree === undefined) return ''
  if (typeof tree === 'string') return tree
  if (Array.isArray(tree)) return tree.map(rawText).join('')
  return (tree.children ?? []).map(rawText).join('')
}
/** Full speech text: the typed part + the reserved (still hidden) rest. */
const speechText = (node) => rawText(one(node, 'sky-cmp-speech-text'))

// ---------------------------------------------------------------------------
// Build + load the client modules once
// ---------------------------------------------------------------------------

const ENTRIES = [
  'companion/Companion.tsx',
  'companion/Launcher.tsx',
  'companion/Pill.tsx',
  'companion/SayBubble.tsx',
  'companion/model.ts',
  'companion/motion.ts',
  'companion/voice.ts',
  'shared/state.ts',
  'brand/Mark.tsx',
]
let mods = null
let buildDir = null

function load() {
  if (mods) return mods
  buildDir = mkdtempSync(join(tmpdir(), 'sky-cmp-test-'))
  const res = spawnSync(
    esbuildBin,
    [
      ...ENTRIES.map((e) => join(pluginDir, 'src/client', e)),
      '--bundle',
      '--format=cjs',
      '--platform=browser',
      '--target=es2022',
      '--jsx=automatic',
      '--loader:.css=empty',
      '--external:react',
      '--external:react/jsx-runtime',
      `--outbase=${join(pluginDir, 'src/client')}`,
      `--outdir=${buildDir}`,
      '--log-level=error',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, `esbuild failed:\n${res.stderr || res.stdout}`)
  const { React, Jsx } = createVirtualReact()
  const req = (id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return Jsx
    throw new Error(`unexpected require: ${id}`)
  }
  const loadOne = (name) => {
    const code = readFileSync(join(buildDir, name.replace(/\.tsx?$/, '.js')), 'utf8')
    const module = { exports: {} }
    new Function('module', 'exports', 'require', code)(module, module.exports, req)
    return module.exports
  }
  mods = {
    Companion: loadOne('companion/Companion.tsx'),
    Launcher: loadOne('companion/Launcher.tsx'),
    Pill: loadOne('companion/Pill.tsx'),
    Say: loadOne('companion/SayBubble.tsx'),
    model: loadOne('companion/model.ts'),
    motion: loadOne('companion/motion.ts'),
    voice: loadOne('companion/voice.ts'),
    state: loadOne('shared/state.ts'),
    Mark: loadOne('brand/Mark.tsx'),
  }
  return mods
}

test.after(() => {
  if (buildDir) rmSync(buildDir, { recursive: true, force: true })
})

const skip = !existsSync(esbuildBin) ? 'esbuild not installed (run npm install)' : false

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function fakeStorage(initial = {}) {
  const data = { ...initial }
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v)
    },
    removeItem: (k) => {
      delete data[k]
    },
  }
}

class FakeSpeechRecognition {
  start() {}
  stop() {}
}

function makeWindow(storage, { speech = false, reduce = false } = {}) {
  return {
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: storage,
    ...(speech ? { SpeechRecognition: FakeSpeechRecognition } : {}),
    ...(reduce
      ? { matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) }
      : {}),
  }
}

function withWindow(storage, fn, opts) {
  const prev = globalThis.window
  globalThis.window = makeWindow(storage, opts)
  try {
    return fn()
  } finally {
    globalThis.window = prev
  }
}

const BASE = {
  status: null,
  snapshot: null,
  uiSnapshot: null,
  pendingApprovals: [],
  approvalHistory: [],
  runs: [],
  watchedRunIds: [],
  selectedRunId: null,
  selectedSessionId: '',
  mode: 'background',
  autoConfirm: false,
  domBridgeEnabled: true,
  recentBridgeCommands: [],
  popoverOpen: false,
  launcherMounted: false,
  voiceListening: false,
  voiceTranscript: '',
  voiceNotice: null,
  targetRect: null,
  targetPulseAt: 0,
  loading: false,
  busyAction: null,
  error: null,
}

const ACTION_NAMES = [
  'pauseActiveRun', 'setActionSpeed',
  'refreshAll', 'startTask', 'stopActiveRun', 'confirmRunStep', 'decideApproval', 'runDirectAction',
  'setMode', 'setAutoConfirm', 'selectSession', 'setDomBridgeEnabled', 'syncDomNow',
  'setPopoverOpen', 'togglePopover', 'setLauncherMounted', 'setVoiceState', 'judgeVoice', 'clearError',
]

function spyActions() {
  const calls = []
  const rec = (name) => (...args) => {
    calls.push([name, ...args])
    return Promise.resolve(null)
  }
  const actions = Object.fromEntries(ACTION_NAMES.map((n) => [n, rec(n)]))
  return { actions, calls, named: (n) => calls.filter((c) => c[0] === n) }
}

const ONBOARDED = { 'skydrive.onboarded.v1': '1' }

/** One stateless pass over SkyDriveCompanion for `patch` on top of BASE. */
function render(patch = {}, { onboarded = true, t, speech = false, reduce = false } = {}) {
  const { Companion } = load()
  const spy = spyActions()
  const state = { ...BASE, ...patch }
  const storage = fakeStorage(onboarded ? ONBOARDED : {})
  const tree = withWindow(
    storage,
    () => renderTree(Companion.SkyDriveCompanion({ useState: (sel) => sel(state), actions: spy.actions, ...(t ? { t } : {}) })),
    { speech, reduce },
  )
  return { tree, spy, storage }
}

/**
 * Stateful mount of SkyDriveCompanion. Effects run; timers are mocked; call
 * `dispose()` (done by `withCompanion`) to unmount and restore globals.
 */
function mountCompanion(initial = {}, { onboarded = true, speech = false, reduce = false, document: doc } = {}) {
  const { Companion } = load()
  const spy = spyActions()
  let state = { ...BASE, ...initial }
  const storage = fakeStorage(onboarded ? ONBOARDED : {})
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = makeWindow(storage, { speech, reduce })
  if (doc) globalThis.document = doc
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let h
  try {
    h = mountComponent(Companion.SkyDriveCompanion, () => ({ useState: (sel) => sel(state), actions: spy.actions }))
  } catch (err) {
    mock.timers.reset()
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    throw err
  }
  return {
    spy,
    storage,
    get tree() {
      return h.tree
    },
    act: (fn) => h.act(fn),
    setState(patch) {
      state = { ...state, ...patch }
      h.rerender()
    },
    dispose() {
      try {
        h.unmount()
      } finally {
        mock.timers.reset()
        globalThis.window = prevWindow
        globalThis.document = prevDocument
      }
    },
  }
}

function withCompanion(initial, opts, fn) {
  const m = mountCompanion(initial, opts)
  try {
    return fn(m)
  } finally {
    m.dispose()
  }
}

/** English fallback copy (what renders when no locale `t` is injected). */
const C = (k) => {
  const v = load().Companion.COMPANION_COPY[k]
  assert.equal(typeof v, 'string', `COMPANION_COPY is missing ${k}`)
  return v
}
const tr = (k, params) => load().state.makeTranslate(undefined, load().Companion.COMPANION_COPY)(k, params)
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Whole-string regex for a copy template, with `{name}` placeholders replaced by regex sources. */
const copyRe = (k, params) =>
  new RegExp(`^${escapeRe(C(k)).replace(/\\\{(\w+)\\\}/g, (_, n) => params[n] ?? '.*')}$`)
const ELAPSED_RE = '0:1\\d'
const HOTKEY_RE = '(⌃Space|Ctrl\\+Space)'

const now = () => Date.now()
const step = (over = {}) => ({
  stepId: 's1',
  turn: 1,
  action: { kind: 'list_models', args: {} },
  status: 'executed',
  timing: { obsMs: 1, netMs: 1, infMs: 1, execMs: 1, totalMs: 1200 },
  startedAt: now(),
  ...over,
})
const run = (over = {}) => ({
  id: 'run-1',
  text: 'List models',
  mode: 'live',
  requestedMode: 'background',
  autoConfirm: false,
  maxTurns: 8,
  status: 'running',
  turn: 1,
  startedAt: now() - 12_000,
  steps: [],
  ...over,
})
const doneRun = (over = {}) =>
  run({ status: 'done', buddyState: 'done', summary: 'Listed 12 models', finishedAt: now(), steps: [step()], ...over })
const key = (over = {}) => ({
  key: 'Enter',
  shiftKey: false,
  nativeEvent: { isComposing: false },
  preventDefault() {},
  stopPropagation() {},
  ...over,
})
const typeInto = (m, value) => m.act(() => one(m.tree, 'sky-cmp-input').props.onChange({ target: { value } }))
const pressInInput = (m, over) => m.act(() => one(m.tree, 'sky-cmp-input').props.onKeyDown(key(over)))

function composeProps(over = {}) {
  return {
    t: (k) => k,
    draft: '',
    listening: false,
    running: false,
    voiceAvailable: true,
    inputRef: { current: null },
    onDraft() {},
    onSubmit() {},
    onToggleVoice() {},
    onStop() {},
    menuOpen: false,
    onToggleMenu() {},
    ...over,
  }
}

// ---------------------------------------------------------------------------
// Exports, hidden vs open, fallback entry
// ---------------------------------------------------------------------------

test('exports and copy contract', { skip }, () => {
  const { Companion, Pill, model, Mark } = load()
  assert.equal(typeof Companion.SkyDriveCompanion, 'function')
  assert.equal(Companion.SkyDriveHeaderAction, undefined, 'the pill is the only overlay surface')
  assert.equal(typeof Companion.pillWidthFor, 'function')
  assert.equal(Companion.PILL_MIN_W < Companion.PILL_MAX_W, true)
  for (const gone of ['RunningRow', 'DoneRow', 'StoppedRow', 'CrossfadeText']) {
    assert.equal(Pill[gone], undefined, `${gone} was removed with the redesign`)
  }
  for (const kept of ['ComposeRow', 'RunSheet', 'SettingsSheet', 'RecentList', 'ErrorRow', 'StopButton']) {
    assert.equal(typeof Pill[kept], 'function', `${kept} is exported`)
  }
  assert.equal(model.DONE_VISIBLE_MS, undefined, 'answers no longer time out on their own')
  assert.equal(model.TERMINAL_FRESH_MS, 5 * 60_000)
  assert.equal(typeof model.STOPPED_VISIBLE_MS, 'number')
  assert.equal(typeof Mark.SkyDriveOrbGlyph, 'function')
  const keys = Object.keys(Companion.COMPANION_COPY)
  assert.ok(keys.length > 40)
  for (const k of keys) assert.match(k, /^companion\./)
})

test('hidden: no dock/pill; root is bridge-excluded and reports closed', { skip }, () => {
  const { tree } = render({ launcherMounted: true })
  assert.equal(tree.props.className, 'sky-overlay-root sky-cmp-root')
  assert.equal(tree.props['data-open'], 'false')
  assert.equal(tree.props['data-phase'], 'idle')
  assert.equal(byClass(tree, 'sky-cmp-dock').length, 0)
  assert.equal(byClass(tree, 'sky-cmp-pill').length, 0)
  assert.equal(byClass(tree, 'sky-cmp-chip').length, 0)
  assert.equal(byClass(tree, 'sky-cmp-panel').length, 0)
  assert.equal(byClass(tree, 'sky-cmp-entry').length, 0, 'the launcher is the entry point')
  assert.equal(one(tree, 'sky-cmp-pointer').props['data-visible'], 'false')
  assert.equal(one(tree, 'sky-cmp-edge').props['data-active'], 'false')
  assert.equal(text(srStatus(tree)), '')
})

test('hidden: chips, confirm and errors stay out of sight until the pill opens', { skip }, () => {
  const { tree } = render({
    launcherMounted: true,
    status: { planner: { reachable: false, missingKey: true } },
    error: 'boom',
    pendingApprovals: [{ id: 'ap-1', toolName: 'bash', createdAt: now(), status: 'pending' }],
  })
  assert.equal(tree.props['data-phase'], 'confirm')
  assert.equal(byClass(tree, 'sky-cmp-chip').length, 0)
  assert.equal(byClass(tree, 'sky-cmp-confirm').length, 0)
})

test('hidden: a live run still shows the agent pointer (and its tag) without the pill', { skip }, () => {
  const { tree } = render({ launcherMounted: true, runs: [run({ steps: [step()], activeStepSummary: 'Open terminals' })] })
  assert.equal(byClass(tree, 'sky-cmp-pill').length, 0)
  const pointer = one(tree, 'sky-cmp-pointer')
  assert.equal(pointer.props['data-visible'], 'true')
  assert.equal(pointer.props['data-active'], 'true')
  assert.equal(text(one(tree, 'sky-cmp-tag')), 'Open terminals')
})

test('fallback entry: only while the pill is closed AND no launcher is mounted', { skip }, () => {
  const bare = render()
  const entry = one(bare.tree, 'sky-cmp-entry')
  assert.ok('data-window-drag-exclude' in entry.props)
  assert.equal(entry.props['data-busy'], undefined)
  assert.equal(entry.props['aria-label'], C('companion.entry.label'))
  assert.match(entry.props.title, copyRe('companion.entry.tooltip', { hotkey: HOTKEY_RE }))
  assert.equal(byClass(entry, 'sky-brand-orb').length, 1)
  entry.props.onClick()
  assert.deepEqual(bare.spy.named('setPopoverOpen'), [['setPopoverOpen', true]])

  assert.equal(byClass(render({ launcherMounted: true }).tree, 'sky-cmp-entry').length, 0)
  assert.equal(byClass(render({ popoverOpen: true }).tree, 'sky-cmp-entry').length, 0, 'open pill: no entry')
  assert.equal(byClass(render({ popoverOpen: true, launcherMounted: true }).tree, 'sky-cmp-entry').length, 0)

  const busy = render({ busyAction: 'run' })
  assert.equal(one(busy.tree, 'sky-cmp-entry').props['data-busy'], 'true')
  assert.equal(byClass(busy.tree, 'sky-brand-orb')[0].props['data-busy'], 'true')
})

test('open: one glass pill with the composer, close button and no phase rows', { skip }, () => {
  const zh = { 'companion.compose.placeholder': '让 SkyDrive 帮你操作 DSH…' }
  const { tree, spy } = render({ popoverOpen: true }, { t: (k) => zh[k] ?? k })
  assert.equal(tree.props['data-open'], 'true')
  assert.equal(tree.props['data-phase'], 'compose')
  const pill = one(tree, 'sky-cmp-pill')
  assert.ok('data-window-drag-exclude' in pill.props)
  assert.equal(pill.props['data-running'], undefined)
  assert.equal(pill.props['data-listening'], undefined)
  const input = one(tree, 'sky-cmp-input')
  assert.equal(input.type, 'textarea')
  assert.equal(input.props.value, '')
  assert.equal(input.props.readOnly, false)
  assert.equal(input.props.placeholder, '让 SkyDrive 帮你操作 DSH…')
  assert.equal(byClass(tree, 'sky-cmp-stop').length, 0, 'no stop button without a live run')
  assert.equal(byClass(tree, 'sky-cmp-panel').length, 0)
  assert.equal(byClass(tree, 'sky-cmp-chip').length, 0)
  assert.equal(one(tree, 'sky-cmp-menu-btn').props['aria-pressed'], 'false')
  one(tree, 'sky-cmp-close').props.onClick()
  assert.deepEqual(spy.named('setPopoverOpen'), [['setPopoverOpen', false]])
})

test('open: mic is opt-in (voiceInput setting) and needs speech recognition', { skip }, () => {
  const voiceOn = { status: { settings: { voiceInput: true, audioTransport: 'browser' } } }
  // Default: hidden, even where the browser could do speech recognition.
  assert.equal(byClass(render({ popoverOpen: true }).tree, 'sky-cmp-mic').length, 0)
  assert.equal(byClass(render({ popoverOpen: true }, { speech: true }).tree, 'sky-cmp-mic').length, 0)
  assert.equal(
    byClass(render({ popoverOpen: true, status: { settings: { voiceInput: false } } }, { speech: true }).tree, 'sky-cmp-mic').length,
    0,
  )
  // Turned on but no speech recognition here: still hidden.
  assert.equal(byClass(render({ popoverOpen: true, ...voiceOn }).tree, 'sky-cmp-mic').length, 0)
  // Turned on and supported: shown.
  const withVoice = render({ popoverOpen: true, ...voiceOn }, { speech: true })
  assert.equal(one(withVoice.tree, 'sky-cmp-mic').props['aria-pressed'], 'false')
})

test('listening: mic active with level bars, field read-only with listening placeholder', { skip }, () => {
  const { tree } = render({ popoverOpen: true, voiceListening: true, voiceTranscript: 'open term' }, { speech: true })
  assert.equal(tree.props['data-phase'], 'listening')
  assert.equal(one(tree, 'sky-cmp-pill').props['data-listening'], 'true')
  const mic = one(tree, 'sky-cmp-mic')
  assert.equal(mic.props['data-active'], 'true')
  assert.equal(byClass(mic, 'sky-cmp-bars').length, 1)
  const input = one(tree, 'sky-cmp-input')
  assert.equal(input.props.readOnly, true)
  assert.equal(input.props.placeholder, C('companion.voice.listening'))
})

// ---------------------------------------------------------------------------
// Composer keys
// ---------------------------------------------------------------------------

test('composer: Enter submits; Shift+Enter, IME composition and keyCode 229 do not', { skip }, () => {
  const { Pill } = load()
  let submits = 0
  const prevented = []
  const tree = renderTree(Pill.ComposeRow(composeProps({ draft: 'list models', onSubmit: () => submits++ })))
  assert.equal(byClass(tree, 'sky-cmp-send').length, 1, 'send replaces mic once there is text')
  assert.equal(byClass(tree, 'sky-cmp-mic').length, 0)
  const input = one(tree, 'sky-cmp-input')
  const k = (over) => key({ preventDefault: () => prevented.push(over), ...over })
  input.props.onKeyDown(k({}))
  input.props.onKeyDown(k({ shiftKey: true }))
  input.props.onKeyDown(k({ nativeEvent: { isComposing: true } }))
  input.props.onKeyDown(k({ nativeEvent: { keyCode: 229 } }))
  input.props.onKeyDown(k({ key: 'a' }))
  assert.equal(submits, 1)
  assert.equal(prevented.length, 1, 'only the submitting Enter is swallowed (Shift+Enter inserts a newline)')
  // The form path (send button is type=submit) submits too.
  let formPrevented = false
  one(tree, 'sky-cmp-row-compose').props.onSubmit({ preventDefault: () => (formPrevented = true) })
  assert.equal(submits, 2)
  assert.equal(formPrevented, true)
  assert.equal(one(tree, 'sky-cmp-send').props.type, 'submit')
})

test('composer: Esc is consumed only when onEscape says so, and never submits', { skip }, () => {
  const { Pill } = load()
  let submits = 0
  const mk = (onEscape) => one(renderTree(Pill.ComposeRow(composeProps({ draft: 'x', onSubmit: () => submits++, onEscape }))), 'sky-cmp-input')
  const record = () => {
    const log = []
    return {
      log,
      ev: key({
        key: 'Escape',
        preventDefault: () => log.push('prevent'),
        stopPropagation: () => log.push('stop'),
        nativeEvent: { stopPropagation: () => log.push('native-stop') },
      }),
    }
  }
  const consumed = record()
  mk(() => true).props.onKeyDown(consumed.ev)
  assert.deepEqual(consumed.log, ['prevent', 'stop', 'native-stop'], 'a consumed Esc must not reach the window handler')
  const passed = record()
  mk(() => false).props.onKeyDown(passed.ev)
  assert.deepEqual(passed.log, [], 'an unconsumed Esc bubbles to the global hide / double-Esc handler')
  const none = record()
  mk(undefined).props.onKeyDown(none.ev)
  assert.deepEqual(none.log, [])
  assert.equal(submits, 0)
})

test('composer: menu toggle reflects state; stop button only while running', { skip }, () => {
  const { Pill } = load()
  let toggles = 0
  let stops = 0
  const idle = renderTree(Pill.ComposeRow(composeProps({ onToggleMenu: () => toggles++ })))
  assert.equal(byClass(idle, 'sky-cmp-stop').length, 0)
  one(idle, 'sky-cmp-menu-btn').props.onClick()
  assert.equal(toggles, 1)
  const open = renderTree(Pill.ComposeRow(composeProps({ menuOpen: true })))
  assert.equal(one(open, 'sky-cmp-menu-btn').props['aria-pressed'], 'true')

  const running = renderTree(Pill.ComposeRow(composeProps({ running: true, draft: 'next task', onStop: () => stops++ })))
  assert.equal(byClass(running, 'sky-cmp-send').length, 1, 'the field stays usable while a run is live')
  const stop = one(running, 'sky-cmp-stop')
  assert.equal(stop.props['aria-label'], 'companion.stop')
  stop.props.onClick()
  assert.equal(stops, 1)
  const runningEmpty = renderTree(Pill.ComposeRow(composeProps({ running: true, voiceAvailable: false })))
  assert.equal(byClass(runningEmpty, 'sky-cmp-mic').length, 0)
  assert.equal(byClass(runningEmpty, 'sky-cmp-send').length, 0)
  assert.equal(byClass(runningEmpty, 'sky-cmp-stop').length, 1)
})

test('pausing and resuming preserves a pending draft; speed is selectable for visible drives only', { skip }, () => {
  const task = run({ requestedMode: 'drive' })
  withCompanion({ popoverOpen: true, mode: 'drive', runs: [task] }, {}, (m) => {
    typeInto(m, 'new draft')
    one(m.tree, 'sky-cmp-pause').props.onClick()
    m.setState({ runs: [{ ...task, paused: 'manual' }] })
    assert.equal(one(m.tree, 'sky-cmp-input').props.value, 'new draft')
    assert.equal(one(m.tree, 'sky-cmp-pause').props['aria-label'], C('companion.resume'))
    one(m.tree, 'sky-cmp-pause').props.onClick()
    assert.deepEqual(m.spy.named('pauseActiveRun'), [['pauseActiveRun', task.id, 'manual'], ['pauseActiveRun', task.id, 'resume']])
    m.act(() => one(m.tree, 'sky-cmp-menu-btn').props.onClick())
    one(m.tree, 'sky-cmp-pace-select').props.onChange({ target: { value: 'deliberate' } })
    assert.deepEqual(m.spy.named('setActionSpeed'), [['setActionSpeed', 'deliberate']])
    m.setState({ mode: 'background' })
    assert.equal(byClass(m.tree, 'sky-cmp-pace-select').length, 0)
  })
})

test('Cmd+D toggles speech from an empty composer without discarding a typed draft', { skip }, () => {
  const { Pill } = load()
  let toggles = 0
  for (const props of [{}, { listening: true }, { draft: 'wait' }, { voiceAvailable: false }]) {
    const tree = renderTree(Pill.ComposeRow(composeProps({ ...props, onToggleVoice: () => { toggles++ } })))
    one(tree, 'sky-cmp-input').props.onKeyDown(key({ key: 'd', code: 'KeyD', metaKey: true }))
  }
  assert.equal(toggles, 2)
})

test('the current ring is passed through to a typed follow-up', { skip }, () => {
  const task = doneRun({ pointElementId: 'el-3' })
  withCompanion({ popoverOpen: true, mode: 'drive', runs: [task], watchedRunIds: [task.id] }, {}, (m) => {
    typeInto(m, '点它')
    pressInInput(m, {})
    assert.deepEqual(m.spy.named('startTask'), [['startTask', '点它', { pointedId: 'el-3' }]])
  })
})

test('stateful: typing then Enter starts the task, clears the field and closes the menu', { skip }, () => {
  withCompanion({ popoverOpen: true }, {}, (m) => {
    typeInto(m, '  list models  ')
    assert.equal(one(m.tree, 'sky-cmp-input').props.value, '  list models  ')
    assert.equal(byClass(m.tree, 'sky-cmp-send').length, 1)
    m.act(() => one(m.tree, 'sky-cmp-menu-btn').props.onClick())
    assert.equal(one(m.tree, 'sky-cmp-panel').props['data-kind'], 'menu')
    pressInInput(m, {})
    assert.deepEqual(m.spy.named('startTask'), [['startTask', 'list models']], 'trimmed, no opts')
    assert.equal(one(m.tree, 'sky-cmp-input').props.value, '')
    assert.equal(byClass(m.tree, 'sky-cmp-panel').length, 0, 'submitting closes the menu')
    assert.equal(m.spy.named('clearError').length, 0, 'nothing to clear')
  })
})

test('stateful: whitespace-only drafts and Shift+Enter never start a run', { skip }, () => {
  withCompanion({ popoverOpen: true }, {}, (m) => {
    typeInto(m, '   ')
    pressInInput(m, {})
    typeInto(m, 'two\nlines')
    pressInInput(m, { shiftKey: true })
    pressInInput(m, { nativeEvent: { isComposing: true } })
    assert.equal(m.spy.named('startTask').length, 0)
    assert.equal(one(m.tree, 'sky-cmp-input').props.value, 'two\nlines')
  })
})

test('stateful: submit during a live run still calls startTask (the store replaces the run)', { skip }, () => {
  withCompanion({ popoverOpen: true, runs: [run({ steps: [step()] })] }, {}, (m) => {
    assert.equal(one(m.tree, 'sky-cmp-pill').props['data-running'], 'true')
    typeInto(m, 'open terminals instead')
    assert.equal(byClass(m.tree, 'sky-cmp-stop').length, 1)
    pressInInput(m, {})
    assert.deepEqual(m.spy.named('startTask'), [['startTask', 'open terminals instead']])
    assert.equal(m.spy.named('stopActiveRun').length, 0, 'the component does not stop it itself')
    m.act(() => one(m.tree, 'sky-cmp-stop').props.onClick())
    assert.deepEqual(m.spy.named('stopActiveRun'), [['stopActiveRun', 'run-1']])
  })
})

test('stateful: submitting clears a pending client error first', { skip }, () => {
  withCompanion({ popoverOpen: true, error: 'network down' }, {}, (m) => {
    assert.equal(one(m.tree, 'sky-cmp-panel').props['data-kind'], 'error')
    typeInto(m, 'try again')
    pressInInput(m, {})
    assert.deepEqual(m.spy.calls.filter((c) => c[0] === 'clearError' || c[0] === 'startTask').map((c) => c[0]), [
      'clearError',
      'startTask',
    ])
  })
})

test('stateful: Esc closes the menu first, then lets the next Esc through', { skip }, () => {
  withCompanion({ popoverOpen: true }, {}, (m) => {
    m.act(() => one(m.tree, 'sky-cmp-menu-btn').props.onClick())
    assert.equal(one(m.tree, 'sky-cmp-panel').props['data-kind'], 'menu')
    assert.equal(one(m.tree, 'sky-cmp-menu-btn').props['aria-pressed'], 'true')
    const log = []
    const esc = () =>
      key({ key: 'Escape', preventDefault: () => log.push('prevent'), stopPropagation: () => log.push('stop'), nativeEvent: {} })
    m.act(() => one(m.tree, 'sky-cmp-input').props.onKeyDown(esc()))
    assert.deepEqual(log, ['prevent', 'stop'])
    assert.equal(byClass(m.tree, 'sky-cmp-panel').length, 0)
    assert.equal(byClass(m.tree, 'sky-cmp-pill').length, 1, 'the pill itself stays')
    log.length = 0
    m.act(() => one(m.tree, 'sky-cmp-input').props.onKeyDown(esc()))
    assert.deepEqual(log, [], 'second Esc is left to the global handler (hide / double-Esc stop)')
    assert.equal(m.spy.named('setPopoverOpen').length, 0, 'the composer never hides the pill itself on Esc')
  })
})

test('stateful: pointer-down outside the pill closes the menu; inside keeps it', { skip }, () => {
  const listeners = new Map()
  const doc = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type, fn) => {
      if (listeners.get(type) === fn) listeners.delete(type)
    },
  }
  withCompanion({ popoverOpen: true }, { document: doc }, (m) => {
    assert.equal(listeners.has('pointerdown'), false, 'no listener while the menu is closed')
    m.act(() => one(m.tree, 'sky-cmp-menu-btn').props.onClick())
    const onDown = listeners.get('pointerdown')
    assert.equal(typeof onDown, 'function')
    m.act(() => onDown({ target: { closest: (sel) => (sel.includes('.sky-cmp-panel') ? {} : null) } }))
    assert.equal(one(m.tree, 'sky-cmp-panel').props['data-kind'], 'menu')
    m.act(() => onDown({ target: null }))
    assert.equal(byClass(m.tree, 'sky-cmp-panel').length, 1, 'events without a target are ignored')
    m.act(() => onDown({ target: { closest: () => null } }))
    assert.equal(byClass(m.tree, 'sky-cmp-panel').length, 0)
    assert.equal(listeners.has('pointerdown'), false, 'listener is removed once the menu closes')
  })
})

test('stateful: hiding the pill closes the menu', { skip }, () => {
  withCompanion({ popoverOpen: true }, {}, (m) => {
    m.act(() => one(m.tree, 'sky-cmp-menu-btn').props.onClick())
    m.setState({ popoverOpen: false })
    m.setState({ popoverOpen: true })
    assert.equal(byClass(m.tree, 'sky-cmp-panel').length, 0, 'the menu does not come back with the pill')
    assert.equal(one(m.tree, 'sky-cmp-menu-btn').props['aria-pressed'], 'false')
  })
})

// ---------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------

test('onboarding: first summon shows welcome; example starts a run and persists flag', { skip }, () => {
  const { tree, spy, storage } = render({ popoverOpen: true }, { onboarded: false })
  assert.equal(byClass(tree, 'sky-cmp-pill').length, 0, 'pill waits behind onboarding')
  const card = one(tree, 'sky-cmp-onb')
  assert.equal(card.props.role, 'dialog')
  assert.ok('data-window-drag-exclude' in card.props)
  const examples = byClass(tree, 'sky-cmp-onb-example')
  assert.equal(examples.length, 3)
  withWindow(storage, () => examples[1].props.onClick())
  assert.equal(storage.data['skydrive.onboarded.v1'], '1')
  assert.deepEqual(spy.named('startTask')[0], ['startTask', C('companion.onboarding.example2')])
})

test('onboarding: never blocks a live run or a confirmation; close hides the pill', { skip }, () => {
  const live = render({ popoverOpen: true, runs: [run()] }, { onboarded: false })
  assert.equal(byClass(live.tree, 'sky-cmp-onb').length, 0)
  assert.equal(byClass(live.tree, 'sky-cmp-pill').length, 1)
  const approval = render(
    { popoverOpen: true, pendingApprovals: [{ id: 'a', toolName: 'bash', createdAt: now(), status: 'pending' }] },
    { onboarded: false },
  )
  assert.equal(byClass(approval.tree, 'sky-cmp-onb').length, 0)
  assert.equal(byClass(approval.tree, 'sky-cmp-confirm').length, 1)

  const { tree, spy, storage } = render({ popoverOpen: true }, { onboarded: false })
  withWindow(storage, () => one(tree, 'sky-cmp-onb-close').props.onClick())
  assert.equal(storage.data['skydrive.onboarded.v1'], '1')
  assert.deepEqual(spy.named('setPopoverOpen'), [['setPopoverOpen', false]])
})

// ---------------------------------------------------------------------------
// Running: tag, chip, stop
// ---------------------------------------------------------------------------

test('starting (busy, no run yet): stop button and a shimmering "Thinking…" tag, no progress chip', { skip }, () => {
  const { tree, spy } = render({ popoverOpen: true, busyAction: 'run' })
  assert.equal(tree.props['data-phase'], 'thinking')
  assert.equal(one(tree, 'sky-cmp-pill').props['data-running'], 'true')
  const tag = one(tree, 'sky-cmp-tag')
  assert.equal(text(tag), C('companion.thinking'))
  assert.equal(tag.props['data-busy'], 'true')
  assert.equal(byClass(tree, 'sky-cmp-chip').length, 0, 'no run record yet, so no timer')
  one(tree, 'sky-cmp-stop').props.onClick()
  assert.deepEqual(spy.named('stopActiveRun'), [['stopActiveRun', undefined]])
})

test('thinking: no steps yet -> busy tag with humanised narration and a "Thinking · m:ss" chip', { skip }, () => {
  const { tree, spy } = render({ popoverOpen: true, runs: [run({ activeStepSummary: 'Planning DSH actions…' })] })
  assert.equal(tree.props['data-phase'], 'thinking')
  const tag = one(tree, 'sky-cmp-tag')
  assert.equal(text(tag), C('companion.narr.planning'))
  assert.equal(tag.props['data-busy'], 'true')
  const chip = one(tree, 'sky-cmp-chip')
  assert.equal(chip.props['data-kind'], 'progress')
  assert.match(text(chip), copyRe('companion.chip.thinking', { time: ELAPSED_RE }))
  assert.equal(byClass(chip, 'sky-cmp-chip-dot').length, 0)
  assert.equal(chip.props.title, undefined)
  one(tree, 'sky-cmp-stop').props.onClick()
  assert.deepEqual(spy.named('stopActiveRun')[0], ['stopActiveRun', 'run-1'])
})

test('working: action steps -> "N steps · m:ss" chip (tabular) and a calm tag', { skip }, () => {
  const steps = [
    step({ stepId: 'a' }),
    step({ stepId: 'b', action: { kind: 'say', args: { text: 'hi' } } }),
    step({ stepId: 'c', action: { kind: 'note', args: {} } }),
    step({ stepId: 'd', status: 'denied' }),
    step({ stepId: 'e', status: 'simulated' }),
    step({ stepId: 'f', status: 'running', action: { kind: 'ui_click', args: {} } }),
  ]
  const { tree } = render({
    popoverOpen: true,
    runs: [run({ turn: 3, steps, buddyState: 'working', activeStepSummary: 'Create session "Weekly"' })],
  })
  assert.equal(tree.props['data-phase'], 'working')
  const chip = one(tree, 'sky-cmp-chip')
  assert.match(text(chip), copyRe('companion.chip.progress', { count: '3', time: ELAPSED_RE }), 'say / note / denied steps do not count')
  assert.equal(byClass(chip, 'sky-cmp-num').length, 1)
  const tag = one(tree, 'sky-cmp-tag')
  assert.equal(text(tag), 'Create session "Weekly"')
  assert.equal(tag.props['data-busy'], undefined)
})

test('working: host turn prefixes are humanised in the tag', { skip }, () => {
  const { tree } = render({ runs: [run({ steps: [step()], buddyState: 'thinking', activeStepSummary: 'Turn 2/8: observing DSH…' })] })
  const tag = one(tree, 'sky-cmp-tag')
  assert.equal(text(tag), C('companion.narr.observing'))
  assert.equal(tag.props['data-busy'], 'true', 'a planning turn shimmers')
  const plain = render({ runs: [run({ steps: [step()] })] })
  assert.equal(text(one(plain.tree, 'sky-cmp-tag')), C('companion.working'), 'no narration falls back to the working label')
})

test('chip priority: voice notice > health issue > run progress > stopped', { skip }, () => {
  const live = [run({ steps: [step()] })]
  const noKey = { planner: { reachable: false, missingKey: true } }
  const kind = (patch) => {
    const chips = byClass(render({ popoverOpen: true, ...patch }).tree, 'sky-cmp-chip')
    assert.ok(chips.length <= 1)
    return chips[0]?.props['data-kind'] ?? null
  }
  assert.equal(kind({ voiceNotice: 'Got it, starting now', status: noKey, runs: live }), 'notice')
  assert.equal(kind({ status: noKey, runs: live }), 'noKey')
  assert.equal(kind({ status: { planner: { reachable: false } }, runs: live }), 'plannerOffline')
  assert.equal(kind({ domBridgeEnabled: false, runs: live }), 'bridgePaused')
  assert.equal(kind({ runs: live }), 'progress')
  assert.equal(kind({ runs: [run({ status: 'stopped', finishedAt: now() })] }), 'stopped')
  assert.equal(kind({}), null)

  const notice = one(render({ popoverOpen: true, voiceNotice: 'Got it, starting now' }).tree, 'sky-cmp-chip')
  assert.equal(text(notice), 'Got it, starting now', 'notices arrive already translated')
  assert.equal(byClass(notice, 'sky-cmp-chip-dot').length, 0)
})

test('health chip: informational span with a dot and a settings hint', { skip }, () => {
  const { tree } = render({ popoverOpen: true, status: { planner: { reachable: false, missingKey: true } } })
  const chip = one(tree, 'sky-cmp-chip')
  assert.equal(chip.type, 'span', 'there is no page to open')
  assert.equal(chip.props.role, 'status')
  assert.ok('data-window-drag-exclude' in chip.props)
  assert.equal(byClass(chip, 'sky-cmp-chip-dot').length, 1)
  assert.equal(chip.props.title, 'Options → Configure')
  assert.equal(text(chip).trim(), C('companion.chip.noKey'))
  const healthy = render({ popoverOpen: true, status: { planner: { reachable: true } } })
  assert.equal(byClass(healthy.tree, 'sky-cmp-chip').length, 0)
})

test('stopped chip is time-boxed by STOPPED_VISIBLE_MS', { skip }, () => {
  const { model } = load()
  const at = (ago) => render({ popoverOpen: true, runs: [run({ status: 'stopped', buddyState: 'paused', finishedAt: now() - ago })] })
  const fresh = at(0)
  assert.equal(fresh.tree.props['data-phase'], 'stopped')
  assert.equal(text(one(fresh.tree, 'sky-cmp-chip')), C('companion.stopped'))
  const late = at(model.STOPPED_VISIBLE_MS - 400)
  assert.equal(one(late.tree, 'sky-cmp-chip').props['data-kind'], 'stopped')
  const expired = at(model.STOPPED_VISIBLE_MS + 50)
  assert.equal(expired.tree.props['data-phase'], 'compose')
  assert.equal(byClass(expired.tree, 'sky-cmp-chip').length, 0)
  const unfinished = render({ popoverOpen: true, runs: [run({ status: 'stopped', startedAt: now() - 60_000 })] })
  assert.equal(byClass(unfinished.tree, 'sky-cmp-chip').length, 0, 'falls back to startedAt when finishedAt is missing')
})

test('drive run: edge glow on, pointer tag names the element (never typed text)', { skip }, () => {
  const s = step({ status: 'running', action: { kind: 'ui_type', args: { selector: '#title', text: 'TOP SECRET' } } })
  const { tree } = render({
    mode: 'drive',
    uiSnapshot: { elements: [{ id: 'e1', tag: 'input', selector: '#title', label: 'Session title' }], capturedAt: now() },
    runs: [run({ requestedMode: 'drive', steps: [s], targetHint: { x: 320, y: 240, selector: '#title' } })],
  })
  assert.equal(one(tree, 'sky-cmp-edge').props['data-active'], 'true')
  const tag = one(tree, 'sky-cmp-tag')
  assert.equal(text(tag), `${C('companion.pointer.type')} · Session title`)
  assert.equal(tag.props['data-busy'], undefined, 'a real target never shimmers')
  assert.equal(text(tree).includes('TOP SECRET'), false)

  const bg = render({ runs: [run({ steps: [step()] })] })
  assert.equal(one(bg.tree, 'sky-cmp-edge').props['data-active'], 'false')
})

// ---------------------------------------------------------------------------
// Confirm
// ---------------------------------------------------------------------------

function confirmRunState(over = {}) {
  const s = step({
    stepId: 'st-9',
    status: 'waiting_confirm',
    action: { kind: 'write_terminal', args: { data: 'rm -rf build' } },
    verdict: { decision: 'confirm', risk: 0.82, reason: 'Terminal write requires confirmation', source: 'policy' },
  })
  return {
    runs: [
      run({
        status: 'waiting_confirm',
        steps: [s],
        pendingConfirmStepId: 'st-9',
        activeStepSummary: 'Run in terminal: rm -rf build',
        confirmExpiresAt: now() + 18_000,
        confirmRemainingMs: 30_000,
      }),
    ],
    ...over,
  }
}

test('confirm (run step): drop-down card with risk, countdown and allow/deny', { skip }, () => {
  const { tree, spy } = render(confirmRunState({ popoverOpen: true }))
  assert.equal(tree.props['data-phase'], 'confirm')
  const panel = one(tree, 'sky-cmp-panel')
  assert.equal(panel.props['data-kind'], 'confirm')
  assert.ok('data-window-drag-exclude' in panel.props)
  const card = one(panel, 'sky-cmp-confirm')
  assert.equal(card.props.role, 'alertdialog')
  assert.equal(text(one(tree, 'sky-cmp-confirm-title')), C('companion.confirm.title'))
  assert.equal(one(tree, 'sky-cmp-risk').props['data-level'], 'high')
  assert.equal(text(one(tree, 'sky-cmp-confirm-summary')), 'Run in terminal: rm -rf build')
  // Why it asks is said in the user's language; the host's wording is the hover detail.
  const why = one(tree, 'sky-cmp-confirm-detail')
  assert.equal(text(why), C('companion.confirm.why.policy'))
  assert.equal(why.props.title, 'Terminal write requires confirmation')
  assert.equal(text(one(tree, 'sky-cmp-ring-num')), '18')
  const [deny, allow] = byClass(tree, 'sky-cmp-btn')
  allow.props.onClick()
  deny.props.onClick()
  assert.deepEqual(spy.named('confirmRunStep'), [
    ['confirmRunStep', 'run-1', 'st-9', true],
    ['confirmRunStep', 'run-1', 'st-9', false],
  ])
  assert.equal(spy.named('decideApproval').length, 0)
  // The pill stays a composer during a confirmation: stop is still there.
  assert.equal(byClass(tree, 'sky-cmp-input').length, 1)
  assert.equal(byClass(tree, 'sky-cmp-stop').length, 1)
})

test('confirm (tool approval): no fake countdown, decideApproval wired', { skip }, () => {
  const { tree, spy } = render({
    popoverOpen: true,
    pendingApprovals: [
      { id: 'ap-0', toolName: 'old', createdAt: now() - 1000, status: 'resolved' },
      { id: 'ap-1', toolName: 'bash', reason: 'npm test', createdAt: now(), status: 'pending', risk: 0.2 },
    ],
  })
  assert.equal(tree.props['data-phase'], 'confirm')
  assert.equal(byClass(tree, 'sky-cmp-ring-count').length, 0)
  assert.equal(text(one(tree, 'sky-cmp-confirm-title')), C('companion.confirm.approvalTitle'))
  assert.equal(one(tree, 'sky-cmp-risk').props['data-level'], 'low')
  assert.equal(text(one(tree, 'sky-cmp-confirm-summary')), tr('companion.confirm.approvalSummary', { tool: 'bash' }))
  assert.equal(text(one(tree, 'sky-cmp-confirm-detail')), 'npm test')
  const [deny, allow] = byClass(tree, 'sky-cmp-btn')
  allow.props.onClick()
  deny.props.onClick()
  assert.deepEqual(spy.named('decideApproval'), [
    ['decideApproval', 'ap-1', 'allowed-once'],
    ['decideApproval', 'ap-1', 'rejected'],
  ])
  assert.equal(spy.named('confirmRunStep').length, 0)
})

test('confirm: a run step outranks a pending tool approval', { skip }, () => {
  const { tree } = render(
    confirmRunState({ popoverOpen: true, pendingApprovals: [{ id: 'ap-1', toolName: 'bash', createdAt: now(), status: 'pending' }] }),
  )
  assert.equal(text(one(tree, 'sky-cmp-confirm-title')), C('companion.confirm.title'))
})

test('stateful: a confirm card decides once (buttons disable after the first click)', { skip }, () => {
  withCompanion(confirmRunState({ popoverOpen: true }), {}, (m) => {
    m.act(() => byClass(m.tree, 'sky-cmp-btn')[1].props.onClick())
    const [deny, allow] = byClass(m.tree, 'sky-cmp-btn')
    assert.equal(allow.props.disabled, true)
    assert.equal(deny.props.disabled, true)
    m.act(() => deny.props.onClick())
    assert.deepEqual(m.spy.named('confirmRunStep'), [['confirmRunStep', 'run-1', 'st-9', true]])
  })
})

test('stateful: a confirmation brings a hidden pill back (once per confirm)', { skip }, () => {
  withCompanion(confirmRunState({ popoverOpen: false, launcherMounted: true }), {}, (m) => {
    assert.deepEqual(m.spy.named('setPopoverOpen'), [['setPopoverOpen', true]])
    m.setState({ targetPulseAt: 1 })
    assert.equal(m.spy.named('setPopoverOpen').length, 1, 'same confirm, no repeat')
    m.setState({ popoverOpen: true })
    assert.equal(one(m.tree, 'sky-cmp-panel').props['data-kind'], 'confirm')
    // A new confirmation while the pill is already open does not re-open it.
    m.setState({ pendingApprovals: [], runs: [] })
    m.setState({ pendingApprovals: [{ id: 'ap-7', toolName: 'bash', createdAt: now(), status: 'pending' }] })
    assert.equal(m.spy.named('setPopoverOpen').length, 1)
    // ...but one arriving while it is hidden does.
    m.setState({ popoverOpen: false, pendingApprovals: [] })
    m.setState({ pendingApprovals: [{ id: 'ap-8', toolName: 'git', createdAt: now(), status: 'pending' }] })
    assert.deepEqual(m.spy.named('setPopoverOpen').at(-1), ['setPopoverOpen', true])
    assert.equal(m.spy.named('setPopoverOpen').length, 2)
  })
})

test('stateful: no confirmation, no auto-open', { skip }, () => {
  withCompanion({ runs: [run({ steps: [step()] })], launcherMounted: true }, {}, (m) => {
    assert.equal(m.spy.named('setPopoverOpen').length, 0)
  })
})

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

test('error from a run: message + retry with the run\'s session and mode; dismiss collapses it', { skip }, () => {
  const failed = run({ status: 'error', error: 'Planner offline', finishedAt: now(), sessionId: 'sess-2', requestedMode: 'drive' })
  withCompanion({ popoverOpen: true, runs: [failed] }, {}, (m) => {
    assert.equal(m.tree.props['data-phase'], 'error')
    const panel = one(m.tree, 'sky-cmp-panel')
    assert.equal(panel.props['data-kind'], 'error')
    assert.equal(one(panel, 'sky-cmp-row-error').props.role, 'alert')
    assert.equal(text(one(m.tree, 'sky-cmp-err-text')), 'Planner offline')
    m.act(() => one(m.tree, 'sky-cmp-text-btn').props.onClick())
    assert.deepEqual(m.spy.named('clearError').length, 1)
    assert.deepEqual(m.spy.named('startTask'), [['startTask', 'List models', { sessionId: 'sess-2', mode: 'drive' }]])
    assert.equal(byClass(m.tree, 'sky-cmp-panel').length, 0, 'retrying collapses the old error')
  })
  withCompanion({ popoverOpen: true, runs: [failed] }, {}, (m) => {
    m.act(() => one(m.tree, 'sky-cmp-icon-btn-sm').props.onClick())
    assert.equal(m.spy.named('clearError').length, 1)
    assert.equal(byClass(m.tree, 'sky-cmp-panel').length, 0)
    assert.equal(m.tree.props['data-phase'], 'compose')
  })
})

test('error from a run without error text falls back to its last narration, then the generic title', { skip }, () => {
  const narr = render({ popoverOpen: true, runs: [run({ status: 'error', finishedAt: now(), activeStepSummary: 'Opening sessions' })] })
  assert.equal(text(one(narr.tree, 'sky-cmp-err-text')), 'Opening sessions')
  const bare = render({ popoverOpen: true, runs: [run({ status: 'error', finishedAt: now() })] })
  assert.equal(text(one(bare.tree, 'sky-cmp-err-text')), C('companion.error.title'))
  const stale = render({ popoverOpen: true, runs: [run({ status: 'error', error: 'old', finishedAt: now() - 6 * 60_000 })] })
  assert.equal(byClass(stale.tree, 'sky-cmp-panel').length, 0, 'stale errors are not resurfaced')
})

test('client error: no retry without a previous task; retry re-sends the last submitted text', { skip }, () => {
  const plain = render({ popoverOpen: true, error: 'Request failed' })
  assert.equal(text(one(plain.tree, 'sky-cmp-err-text')), 'Request failed')
  assert.equal(byClass(plain.tree, 'sky-cmp-text-btn').length, 0, 'nothing to retry')
  one(plain.tree, 'sky-cmp-icon-btn-sm').props.onClick()
  assert.equal(plain.spy.named('clearError').length, 1)

  const hidden = render({ error: 'Request failed', launcherMounted: true })
  assert.equal(hidden.tree.props['data-phase'], 'idle', 'client errors only surface while the pill is open')

  withCompanion({ popoverOpen: true }, {}, (m) => {
    typeInto(m, 'deploy preview')
    pressInInput(m, {})
    m.setState({ error: 'network down' })
    assert.equal(text(one(m.tree, 'sky-cmp-err-text')), 'network down')
    m.act(() => one(m.tree, 'sky-cmp-text-btn').props.onClick())
    assert.deepEqual(m.spy.named('startTask'), [
      ['startTask', 'deploy preview'],
      ['startTask', 'deploy preview'],
    ])
  })
})

test('a failed start is shown even while a recent (unwatched) result is the latest run', {
  skip,
}, () => {
  const old = doneRun({ id: 'run-old', finishedAt: now() - 60_000 })
  const { tree } = render({ popoverOpen: true, runs: [old], error: 'Failed to start run: 502' })
  assert.equal(byClass(tree, 'sky-cmp-speech').length, 0)
  assert.equal(one(tree, 'sky-cmp-panel').props['data-kind'], 'error')
})

test('ErrorRow: empty message uses the localised title; retry only when allowed', { skip }, () => {
  const { Pill } = load()
  const calls = []
  const tree = renderTree(
    Pill.ErrorRow({ t: (k) => `T:${k}`, message: '', canRetry: true, onRetry: () => calls.push('retry'), onDismiss: () => calls.push('dismiss') }),
  )
  assert.equal(text(one(tree, 'sky-cmp-err-text')), 'T:companion.error.title')
  one(tree, 'sky-cmp-text-btn').props.onClick()
  one(tree, 'sky-cmp-icon-btn-sm').props.onClick()
  assert.deepEqual(calls, ['retry', 'dismiss'])
  const noRetry = renderTree(Pill.ErrorRow({ t: (k) => k, message: 'x', canRetry: false, onRetry() {}, onDismiss() {} }))
  assert.equal(byClass(noRetry, 'sky-cmp-text-btn').length, 0)
})

// ---------------------------------------------------------------------------
// Speech: say vs answer, watched runs only
// ---------------------------------------------------------------------------

test('say during a run: transient bubble (no close), tag keeps describing the action', { skip }, () => {
  const sayStep = step({ stepId: 's2', status: 'running', action: { kind: 'say', args: { text: 'Found 3 failing tests; fixing the import first.' } } })
  const { tree } = render({
    popoverOpen: true,
    runs: [
      run({
        steps: [step(), sayStep],
        activeStepSummary: 'Found 3 failing tests; fixing the import first.',
        sayText: 'Found 3 failing tests; fixing the import first.',
      }),
    ],
  })
  const bubble = one(tree, 'sky-cmp-speech')
  assert.equal(bubble.props['data-kind'], 'say')
  assert.ok('data-window-drag-exclude' in bubble.props)
  assert.equal(byClass(bubble, 'sky-cmp-speech-close').length, 0, 'say messages go away on their own')
  assert.equal(speechText(bubble), 'Found 3 failing tests; fixing the import first.')
  assert.equal(text(srStatus(tree)), `${C('companion.say.label')}: Found 3 failing tests; fixing the import first.`)
  assert.equal(text(one(tree, 'sky-cmp-tag')).includes('Found 3 failing'), false, 'no duplicate of the speech in the tag')
  // The say step does not count as progress.
  assert.match(text(one(tree, 'sky-cmp-chip')), copyRe('companion.chip.progress', { count: '1', time: ELAPSED_RE }))
})

test('stateful: while speaking, the tag keeps the last action narration of this run', { skip }, () => {
  const live = run({ steps: [step({ status: 'running', action: { kind: 'ui_click', args: {} } })], activeStepSummary: 'Open terminals' })
  withCompanion({ popoverOpen: true, runs: [live] }, {}, (m) => {
    assert.equal(text(one(m.tree, 'sky-cmp-tag')), 'Open terminals')
    const sayStep = step({ stepId: 's2', status: 'running', action: { kind: 'say', args: { text: 'Two found.' } } })
    m.setState({ runs: [{ ...live, steps: [...live.steps, sayStep], activeStepSummary: 'Two found.', sayText: 'Two found.' }] })
    assert.equal(text(one(m.tree, 'sky-cmp-tag')), 'Open terminals')
    assert.equal(one(m.tree, 'sky-cmp-speech').props['data-kind'], 'say')
  })
})

test('answer bubble: watched run finishes -> result speech with a close button; pill state untouched', { skip }, () => {
  const done = doneRun({ summary: 'Created session Weekly' })
  const { tree } = render({ runs: [done], watchedRunIds: ['run-1'], launcherMounted: true })
  assert.equal(tree.props['data-phase'], 'done')
  const [bubble] = speeches(tree, 'result')
  assert.ok(bubble, 'the answer is shown next to the pointer')
  assert.equal(speechText(bubble), 'Created session Weekly')
  assert.equal(byClass(bubble, 'sky-cmp-speech-close').length, 1)
  assert.equal(one(bubble, 'sky-cmp-speech-close').props['aria-label'], C('companion.dismiss'))
  assert.equal(one(tree, 'sky-cmp-pointer').props['data-visible'], 'true')
  assert.equal(one(tree, 'sky-cmp-pointer').props['data-active'], 'false', 'glyph fades, bubble stays')
  assert.equal(byClass(tree, 'sky-cmp-tag').length, 0)
  assert.equal(byClass(tree, 'sky-cmp-pill').length, 0)
  assert.equal(text(srStatus(tree)), `${C('companion.say.label')}: Created session Weekly`)

  const fallback = render({ runs: [doneRun({ summary: '  ' })], watchedRunIds: ['run-1'] })
  assert.equal(speechText(speeches(fallback.tree, 'result')[0]), C('companion.done.fallback'))
})

test('answer bubble: show the indicated control until it disappears or the answer is dismissed', { skip }, () => {
  const runs = [doneRun({ pointElementId: 'el-65', summary: 'Below Plugins' })]
  const rect = { x: 14, y: 180, width: 128, height: 32 }
  const uiSnapshot = { elements: [{ id: 'el-65', rect }] }
  const current = render({ runs, watchedRunIds: ['run-1'], uiSnapshot })
  assert.equal(one(current.tree, 'sky-cmp-pointer').props['data-active'], 'true')
  assert.equal(byClass(current.tree, 'sky-cmp-tag').length, 0)
  const gone = render({ runs, watchedRunIds: ['run-1'], uiSnapshot: { elements: [] } })
  assert.equal(one(gone.tree, 'sky-cmp-pointer').props['data-active'], 'false')
})

test('numbered guides follow live rectangles and dismiss independently; clear is local and preserves ordinal identity', { skip }, () => {
  const marks = [{ id: 'el-1', note: '插件' }, { id: 'el-2', note: '自动化任务' }]
  const state = {
    runs: [doneRun({ marks })], mode: 'drive', popoverOpen: true, watchedRunIds: ['run-1'],
    uiSnapshot: { elements: marks.map((m, i) => ({ id: m.id, rect: { x: 12, y: 80 + 46*i, width: 169, height: 30 } })) },
  }
  withCompanion(state, {}, m => {
    const badges = () => byClass(m.tree, 'sky-cmp-mark')
    assert.equal(badges().length, 2)
    assert.match(text(badges()[0]), /插件/)
    assert.equal(byClass(m.tree, 'sky-cmp-mark-ring')[1].props.style.top, 123)
    m.act(() => badges()[0].props.onClick())
    assert.equal(badges().length, 1)
    assert.equal(text(one(m.tree, 'sky-cmp-mark-index')), '2')
    typeInto(m, '点第一个')
    pressInInput(m, {})
    assert.equal(m.spy.named('startTask').length, 0, 'a dismissed number must not be sent to the planner')
    typeInto(m, '点第二个')
    pressInInput(m, {})
    assert.deepEqual(m.spy.named('startTask'), [['startTask', '点第二个', { pointedId: 'el-2' }]])
    typeInto(m, '清除标注')
    pressInInput(m, {})
    assert.equal(badges().length, 0)
    assert.equal(m.spy.named('startTask').length, 1)
  })
  withCompanion(state, {}, m => {
    m.setState({ uiSnapshot: { elements: [{ id: 'el-2', rect: { x: 20, y: 400, width: 50, height: 26 } }] } })
    assert.equal(one(m.tree, 'sky-cmp-mark-ring').props.style.top, 397)
    assert.equal(text(one(m.tree, 'sky-cmp-mark-index')), '2')
  })
})

test('answer bubble: never for unwatched, stale, stopped or superseded runs', { skip }, () => {
  const { model } = load()
  const unwatched = render({ runs: [doneRun()], watchedRunIds: ['other'] })
  assert.equal(unwatched.tree.props['data-phase'], 'done')
  assert.equal(speeches(unwatched.tree).length, 0, 'a result restored after reload stays quiet')
  assert.equal(one(unwatched.tree, 'sky-cmp-pointer').props['data-visible'], 'false')

  const stale = render({ runs: [doneRun({ finishedAt: now() - model.TERMINAL_FRESH_MS - 1000 })], watchedRunIds: ['run-1'] })
  assert.equal(speeches(stale.tree).length, 0)

  const stopped = render({ runs: [run({ status: 'stopped', finishedAt: now(), summary: 'x' })], watchedRunIds: ['run-1'] })
  assert.equal(speeches(stopped.tree).length, 0)

  const next = render({
    runs: [run({ id: 'run-2', startedAt: now() - 1000 }), doneRun({ startedAt: now() - 60_000 })],
    watchedRunIds: ['run-1', 'run-2'],
  })
  assert.equal(speeches(next.tree, 'result').length, 0, 'the next run replaces the old answer')

  const starting = render({ busyAction: 'run', runs: [doneRun()], watchedRunIds: ['run-1'] })
  assert.equal(speeches(starting.tree, 'result').length, 0, 'gone as soon as a new task is being started')
})

test('answer bubble: unverified runs carry a quiet qualifier with the verification note', { skip }, () => {
  const done = doneRun({ summary: 'Opened settings', verification: 'unverified', verificationNote: 'SystemOne step_done p=0.41 < 0.8' })
  const { tree } = render({ runs: [done], watchedRunIds: ['run-1'] }, { reduce: true })
  const [bubble] = speeches(tree, 'result')
  assert.equal(bubble.props['data-typing'], undefined)
  const q = one(bubble, 'sky-cmp-speech-qualifier')
  assert.equal(text(q), C('companion.done.unverified'))
  assert.equal(q.props.title, done.verificationNote)
  assert.equal(speechText(bubble), 'Opened settings')

  const noNote = render({ runs: [{ ...done, verificationNote: ' ' }], watchedRunIds: ['run-1'] }, { reduce: true })
  assert.equal(one(noNote.tree, 'sky-cmp-speech-qualifier').props.title, C('companion.done.unverifiedHint'))

  const verified = render({ runs: [{ ...done, verification: 'verified' }], watchedRunIds: ['run-1'] }, { reduce: true })
  assert.equal(byClass(verified.tree, 'sky-cmp-speech-qualifier').length, 0)

  // While the text is still typing, the qualifier waits.
  const typing = render({ runs: [done], watchedRunIds: ['run-1'] })
  assert.equal(speeches(typing.tree, 'result')[0].props['data-typing'], 'true')
  assert.equal(byClass(typing.tree, 'sky-cmp-speech-qualifier').length, 0)
})

test('stateful: the answer stays until dismissed; dismiss and hide both collapse it', { skip }, () => {
  const state = { runs: [doneRun()], watchedRunIds: ['run-1'], popoverOpen: true }
  withCompanion(state, {}, (m) => {
    m.setState({ targetPulseAt: 5 })
    assert.equal(speeches(m.tree, 'result').length, 1, 'still there after unrelated updates')
    m.act(() => one(m.tree, 'sky-cmp-speech-close').props.onClick())
    assert.equal(speeches(m.tree).length, 0)
    assert.equal(m.tree.props['data-phase'], 'compose')
  })
  withCompanion(state, {}, (m) => {
    m.act(() => one(m.tree, 'sky-cmp-close').props.onClick())
    assert.deepEqual(m.spy.named('setPopoverOpen'), [['setPopoverOpen', false]])
    m.setState({ popoverOpen: false })
    assert.equal(speeches(m.tree).length, 0, 'hiding with × also puts the answer away')
  })
})

test('stateful: a say that turns into the final answer becomes the dismissable result', { skip }, () => {
  const sayStep = step({ stepId: 's2', status: 'running', action: { kind: 'say', args: { text: 'You have 12 models.' } } })
  const live = run({ steps: [step(), sayStep], sayText: 'You have 12 models.' })
  withCompanion({ runs: [live], watchedRunIds: ['run-1'] }, {}, (m) => {
    assert.equal(one(m.tree, 'sky-cmp-speech').props['data-kind'], 'say')
    m.setState({ runs: [{ ...live, status: 'done', finishedAt: now(), summary: 'You have 12 models.' }] })
    const [bubble] = speeches(m.tree, 'result')
    assert.ok(bubble)
    assert.equal(speechText(bubble), 'You have 12 models.')
    assert.equal(byClass(bubble, 'sky-cmp-speech-close').length, 1)
  })
})

test('typewriter progress is clamped and long lines finish in ~0.9s', { skip }, () => {
  const { Say } = load()
  assert.equal(Say.typewriterReveal('hello', 10_000, 0), 0, 'future start never goes negative')
  assert.equal(Say.typewriterReveal('hello', 0, 22 * 2), 2)
  const long = 'x'.repeat(300)
  assert.equal(Say.typewriterReveal(long, 0, 900), 300)
  assert.equal(Say.typewriterReveal('', 0, 50), 0)
  assert.ok(Say.sayVisibleMs('short') >= 4500 && Say.sayVisibleMs(long) <= 10_000)
})

test('SpeechBubble: close button only with onDismiss; reduced motion shows everything at once', { skip }, () => {
  const { Say } = load()
  const speech = { key: 'k', text: 'Hello there', startAt: Date.now(), kind: 'result', qualifier: 'Q', qualifierHint: 'hint' }
  let dismissed = 0
  const withClose = renderTree(Say.SpeechBubble({ speech, reduceMotion: true, dismissLabel: 'Dismiss', onDismiss: () => dismissed++ }))
  one(withClose, 'sky-cmp-speech-close').props.onClick()
  assert.equal(dismissed, 1)
  assert.equal(text(one(withClose, 'sky-cmp-speech-rest')), '')
  assert.equal(byClass(withClose, 'sky-cmp-speech-caret').length, 0)
  const noClose = renderTree(Say.SpeechBubble({ speech, reduceMotion: false }))
  assert.equal(byClass(noClose, 'sky-cmp-speech-close').length, 0)
  assert.equal(byClass(noClose, 'sky-cmp-speech-caret').length, 1, 'still typing at t=0')
})

// ---------------------------------------------------------------------------
// The menu: settings + recent runs, run detail
// ---------------------------------------------------------------------------

test('settings sheet: run mode + auto-confirm', { skip }, () => {
  const { Pill } = load()
  const picked = []
  const toggled = []
  const tree = renderTree(
    Pill.SettingsSheet({ t: (k) => k, mode: 'drive', autoConfirm: false, onMode: (m) => picked.push(m), onAutoConfirm: (v) => toggled.push(v) }),
  )
  const seg = byClass(tree, 'sky-cmp-seg-btn')
  assert.deepEqual(seg.map((b) => b.props['aria-checked']), [false, true, false])
  seg[2].props.onClick()
  assert.deepEqual(picked, ['dry-run'])
  assert.equal(text(byClass(tree, 'sky-cmp-settings-hint')[0]), 'companion.settings.mode.driveHint')
  const sw = one(tree, 'sky-cmp-switch-row')
  assert.equal(sw.props['aria-checked'], false)
  sw.props.onClick()
  assert.deepEqual(toggled, [true])
})

test('stateful: menu drops down with settings + recent finished runs (live ones excluded, max 5)', { skip }, () => {
  const finished = [
    run({ id: 'live', text: 'Still going', status: 'running' }),
    run({ id: 'r1', text: 'List models', status: 'done', finishedAt: now() - 600_000 }),
    run({ id: 'r2', text: 'Check approvals', status: 'error', error: 'x', finishedAt: now() - 7_200_000 }),
    ...[3, 4, 5, 6, 7].map((i) => run({ id: `r${i}`, text: `Task ${i}`, status: 'stopped', finishedAt: now() - i * 86_400_000 })),
  ]
  withCompanion({ popoverOpen: true, runs: finished, mode: 'live' }, {}, (m) => {
    assert.equal(byClass(m.tree, 'sky-cmp-recent').length, 0, 'history is folded into the menu')
    m.act(() => one(m.tree, 'sky-cmp-menu-btn').props.onClick())
    const panel = one(m.tree, 'sky-cmp-panel')
    assert.equal(panel.props['data-kind'], 'menu')
    assert.equal(byClass(panel, 'sky-cmp-settings').length, 1)
    assert.deepEqual(byClass(panel, 'sky-cmp-seg-btn').map((b) => b.props['aria-checked']), [false, true, false], "legacy 'live' shows as drive")
    const items = byClass(panel, 'sky-cmp-recent-item')
    assert.equal(items.length, 5)
    assert.deepEqual(byClass(panel, 'sky-cmp-recent-dot').map((d) => d.props['data-status']), ['done', 'error', 'stopped', 'stopped', 'stopped'])
    assert.deepEqual(byClass(panel, 'sky-cmp-recent-text').map(text), ['List models', 'Check approvals', 'Task 3', 'Task 4', 'Task 5'])
    assert.equal(byClass(panel, 'sky-cmp-sheet').length, 0, 'details stay folded until an item is opened')
    m.act(() => byClass(m.tree, 'sky-cmp-recent-btn')[1].props.onClick())
    assert.equal(byClass(m.tree, 'sky-cmp-sheet').length, 1)
    assert.deepEqual(byClass(m.tree, 'sky-cmp-recent-item').map((i) => i.props['data-open']).slice(0, 2), [undefined, 'true'])
    m.act(() => byClass(m.tree, 'sky-cmp-recent-btn')[1].props.onClick())
    assert.equal(byClass(m.tree, 'sky-cmp-sheet').length, 0, 'second click folds it again')
    m.act(() => byClass(m.tree, 'sky-cmp-seg-btn')[2].props.onClick())
    m.act(() => one(m.tree, 'sky-cmp-switch-row').props.onClick())
    assert.deepEqual(m.spy.named('setMode'), [['setMode', 'dry-run']])
    assert.deepEqual(m.spy.named('setAutoConfirm'), [['setAutoConfirm', true]])
  })
})

test('menu yields to a confirmation or an error in the drop-down slot', { skip }, () => {
  withCompanion({ popoverOpen: true }, {}, (m) => {
    m.act(() => one(m.tree, 'sky-cmp-menu-btn').props.onClick())
    assert.equal(one(m.tree, 'sky-cmp-panel').props['data-kind'], 'menu')
    m.setState({ pendingApprovals: [{ id: 'ap-1', toolName: 'bash', createdAt: now(), status: 'pending' }] })
    assert.equal(one(m.tree, 'sky-cmp-panel').props['data-kind'], 'confirm')
    m.setState({ pendingApprovals: [], error: 'boom' })
    assert.equal(one(m.tree, 'sky-cmp-panel').props['data-kind'], 'error')
  })
})

test('RecentList: relative times and empty list renders nothing', { skip }, () => {
  const { Pill } = load()
  const t = (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k)
  const at = now()
  const runs = [
    run({ id: 'a', status: 'done', finishedAt: at - 5_000 }),
    run({ id: 'b', status: 'done', finishedAt: at - 125_000 }),
    run({ id: 'c', status: 'done', finishedAt: at - 3 * 3_600_000 }),
    run({ id: 'd', status: 'done', finishedAt: at - 2 * 86_400_000 }),
  ]
  const tree = renderTree(Pill.RecentList({ t, runs, openRunId: null, now: at, onToggle() {} }))
  const metas = byClass(tree, 'sky-cmp-recent-btn').map((b) => text(one(b, 'sky-cmp-meta')))
  assert.deepEqual(metas, [
    'companion.recent.justNow',
    'companion.recent.minutes:{"n":2}',
    'companion.recent.hours:{"n":3}',
    'companion.recent.days:{"n":2}',
  ])
  assert.equal(Pill.RecentList({ t, runs: [], openRunId: null, now: at, onToggle() {} }), null)
})

test('RunSheet: steps (done folded), decider stats, notes and result', { skip }, () => {
  const { Pill } = load()
  const t = (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k)
  const done = run({
    status: 'done',
    summary: 'Listed 12 models',
    finishedAt: now(),
    verification: 'unverified',
    verificationNote: 'p=0.41',
    deciderBackend: 'systemone:demo-decider',
    deciderStats: { calls: 3, cacheHits: 1, breakerSkips: 0, errors: 0, avgMs: 141.6 },
    steps: [
      step({ stepId: 'a', result: { ok: true, kind: 'list_models', summary: 'Listed 12 models' } }),
      step({ stepId: 'b', status: 'denied', action: { kind: 'write_terminal', args: {} } }),
      step({ stepId: 'c', result: { ok: false, kind: 'x', summary: 'boom' } }),
      step({ stepId: 'd', action: { kind: 'say', args: { text: ' Hello ' } } }),
      step({ stepId: 'e', action: { kind: 'done', args: {} } }),
    ],
  })
  const tree = renderTree(Pill.RunSheet({ t, run: done }))
  const steps = byClass(tree, 'sky-cmp-step')
  assert.equal(steps.length, 4, "the 'done' bookkeeping step is folded into the summary")
  assert.deepEqual(steps.map((s) => s.props['data-status']), ['executed', 'denied', 'error', 'executed'])
  // Steps are described from their action (localised); the host's record is the hover detail.
  const stepTexts = byClass(tree, 'sky-cmp-step-text')
  assert.deepEqual(stepTexts.map(text), [
    'companion.act.list_models',
    'companion.act.write_terminal',
    'companion.act.list_models',
    'Hello',
  ])
  assert.deepEqual(stepTexts.map((n) => n.props.title), ['Listed 12 models', 'write terminal', 'boom', 'Hello'])
  assert.equal(text(one(tree, 'sky-cmp-sheet-note')), 'companion.done.unverifiedHint')
  assert.equal(text(one(tree, 'sky-cmp-sheet-result')), 'Listed 12 models')
  const metas = byClass(tree, 'sky-cmp-meta')
  assert.equal(metas.length, 2)
  assert.match(text(metas[0]), /^companion\.done\.meta:\{"count":5,"time":"0:1\d"\}$/)
  assert.equal(text(metas[1]), 'companion.done.decider:{"count":3,"ms":142} · systemone:demo-decider')
  assert.equal(metas[1].props.title, 'systemone:demo-decider')
  assert.equal(byClass(tree, 'sky-cmp-link').length, 0, 'no link out: there is no SkyDrive page')

  const { state, Companion } = load()
  const english = renderTree(Pill.RunSheet({ t: state.makeTranslate(undefined, Companion.COMPANION_COPY), run: done }))
  assert.equal(text(byClass(english, 'sky-cmp-meta')[1]), tr('companion.done.decider', { count: 3, ms: 142 }) + ' · systemone:demo-decider')
  const planned = renderTree(Pill.RunSheet({ t, run: { ...done, plannerModel: 'demo-planner' } }))
  assert.equal(text(byClass(planned, 'sky-cmp-meta')[0]), 'demo-planner')

  for (const stats of [undefined, { calls: 0, cacheHits: 4, breakerSkips: 0, errors: 0, avgMs: 0 }]) {
    const noDecider = renderTree(Pill.RunSheet({ t, run: { ...done, deciderStats: stats } }))
    assert.equal(byClass(noDecider, 'sky-cmp-meta').length, 1, 'no decider line without real decider calls')
  }

  const failed = renderTree(Pill.RunSheet({ t, run: run({ status: 'error', error: 'Planner offline', finishedAt: now(), summary: 'partial' }) }))
  const note = one(failed, 'sky-cmp-sheet-note')
  assert.equal(note.props['data-tone'], 'error')
  assert.equal(text(note), 'Planner offline')
  assert.equal(byClass(failed, 'sky-cmp-sheet-result').length, 0, 'summary is only shown for done runs')
  assert.equal(text(one(failed, 'sky-cmp-faint')), 'companion.done.noSteps')
})

// ---------------------------------------------------------------------------
// Launcher (sidebar.footer.action)
// ---------------------------------------------------------------------------

function renderLauncher(patch = {}) {
  const { Launcher } = load()
  const spy = spyActions()
  const state = { ...BASE, ...patch }
  const tree = renderTree(Launcher.SkyDriveLauncher({ useState: (sel) => sel(state), actions: spy.actions }))
  return { tree, spy }
}

test('launcher: round button inside sky-overlay-root, toggles the pill', { skip }, () => {
  const { tree, spy } = renderLauncher()
  assert.equal(tree.props.className, 'sky-overlay-root sky-launcher-wrap', 'the DOM bridge never clicks it')
  const btn = one(tree, 'sky-launcher')
  assert.equal(btn.type, 'button')
  assert.equal(btn.props['aria-pressed'], false)
  assert.equal(btn.props['data-open'], undefined)
  assert.equal(btn.props['aria-label'], C('companion.launcher.show'))
  assert.equal(btn.props.title.startsWith(`${C('companion.launcher.show')} · `), true)
  assert.match(btn.props.title, new RegExp(`· ${HOTKEY_RE}$`))
  btn.props.onClick()
  btn.props.onClick()
  assert.deepEqual(spy.named('togglePopover'), [['togglePopover'], ['togglePopover']], 'no event leaks in as a sessionId')
  assert.equal(spy.named('setPopoverOpen').length, 0)

  const open = one(renderLauncher({ popoverOpen: true }).tree, 'sky-launcher')
  assert.equal(open.props['aria-pressed'], true)
  assert.equal(open.props['data-open'], 'true')
  assert.equal(open.props['aria-label'], C('companion.launcher.hide'))
})

test('launcher: busy arc while a run is live or starting; waiting dot replaces it', { skip }, () => {
  const state = (patch) => {
    const { tree } = renderLauncher(patch)
    const btn = one(tree, 'sky-launcher')
    return {
      busy: btn.props['data-busy'] ?? null,
      orbBusy: one(tree, 'sky-brand-orb').props['data-busy'] ?? null,
      dot: byClass(tree, 'sky-launcher-dot').length,
    }
  }
  assert.deepEqual(state({}), { busy: null, orbBusy: null, dot: 0 })
  assert.deepEqual(state({ busyAction: 'run' }), { busy: 'true', orbBusy: 'true', dot: 0 })
  assert.deepEqual(state({ busyAction: 'ui_click' }), { busy: null, orbBusy: null, dot: 0 }, 'only starting a run counts')
  assert.deepEqual(state({ runs: [run()] }), { busy: 'true', orbBusy: 'true', dot: 0 })
  assert.deepEqual(state({ runs: [doneRun()] }), { busy: null, orbBusy: null, dot: 0 })
  assert.deepEqual(state({ runs: [run({ status: 'waiting_confirm' })] }), { busy: 'true', orbBusy: null, dot: 1 })
  assert.deepEqual(
    state({ pendingApprovals: [{ id: 'a', toolName: 'bash', createdAt: 0, status: 'pending' }] }),
    { busy: null, orbBusy: null, dot: 1 },
  )
  assert.deepEqual(state({ pendingApprovals: [{ id: 'a', toolName: 'bash', createdAt: 0, status: 'resolved' }] }), {
    busy: null,
    orbBusy: null,
    dot: 0,
  })
})

test('launcher: announces itself on mount and withdraws on unmount', { skip }, () => {
  const { Launcher } = load()
  const spy = spyActions()
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  try {
    const h = mountComponent(Launcher.SkyDriveLauncher, () => ({ useState: (sel) => sel(BASE), actions: spy.actions }))
    assert.deepEqual(spy.named('setLauncherMounted'), [['setLauncherMounted', true]])
    h.rerender()
    assert.equal(spy.named('setLauncherMounted').length, 1, 'stable action, no re-announce')
    h.unmount()
    assert.deepEqual(spy.named('setLauncherMounted'), [
      ['setLauncherMounted', true],
      ['setLauncherMounted', false],
    ])
  } finally {
    mock.timers.reset()
  }
})

test('launcher without injected actions falls back to no-ops', { skip }, () => {
  const { Launcher } = load()
  const tree = renderTree(Launcher.SkyDriveLauncher({}))
  assert.doesNotThrow(() => one(tree, 'sky-launcher').props.onClick())
})

// ---------------------------------------------------------------------------
// Logic: phase machine, width clamp, watched runs
// ---------------------------------------------------------------------------

test('phase machine priorities and time boxes', { skip }, () => {
  const { model } = load()
  const base = { runs: [], pendingApprovals: [], voiceListening: false, popoverOpen: false, busyAction: null, error: null, collapsedRunId: null, now: now() }
  const phase = (p) => model.deriveCompanionView({ ...base, ...p }).phase
  assert.equal(phase({}), 'idle')
  assert.equal(phase({ popoverOpen: true }), 'compose')
  assert.equal(phase({ busyAction: 'run' }), 'thinking')
  assert.equal(phase({ busyAction: 'ui_click' }), 'idle')
  assert.equal(phase({ voiceListening: true, runs: [run()] }), 'listening')
  assert.equal(phase({ runs: [run()] }), 'thinking')
  assert.equal(phase({ runs: [run({ steps: [step()] })] }), 'working')
  assert.equal(phase({ pendingApprovals: [{ id: 'a', toolName: 'x', createdAt: 0, status: 'pending' }], runs: [run()] }), 'confirm')
  assert.equal(phase({ pendingApprovals: [{ id: 'a', toolName: 'x', createdAt: 0, status: 'resolved' }] }), 'idle')

  const done = run({ status: 'done', finishedAt: base.now })
  assert.equal(phase({ runs: [done] }), 'done')
  assert.equal(phase({ runs: [{ ...done, finishedAt: base.now - model.TERMINAL_FRESH_MS + 1000 }] }), 'done', 'answers stay for minutes')
  assert.equal(phase({ runs: [{ ...done, finishedAt: base.now - model.TERMINAL_FRESH_MS - 1 }] }), 'idle')
  assert.equal(phase({ runs: [done], collapsedRunId: 'run-1' }), 'idle')
  assert.equal(phase({ runs: [done], collapsedRunId: 'run-1', popoverOpen: true }), 'compose')

  const stopped = run({ status: 'stopped', finishedAt: base.now })
  assert.equal(phase({ runs: [stopped] }), 'stopped')
  assert.equal(phase({ runs: [{ ...stopped, finishedAt: base.now - model.STOPPED_VISIBLE_MS - 1 }] }), 'idle')

  const failed = run({ status: 'error', error: 'x', finishedAt: base.now })
  const v = model.deriveCompanionView({ ...base, runs: [failed] })
  assert.deepEqual([v.phase, v.errorText, v.errorFromRun], ['error', 'x', true])
  assert.equal(phase({ runs: [{ ...failed, finishedAt: base.now - model.ERROR_FRESH_MS - 1 }] }), 'idle')

  const client = model.deriveCompanionView({ ...base, error: 'boom', popoverOpen: true })
  assert.deepEqual([client.phase, client.errorText, client.errorFromRun], ['error', 'boom', false])
  assert.equal(phase({ error: 'boom' }), 'idle', 'client errors only surface while summoned')
  // Newest run wins regardless of array order.
  const older = run({ id: 'old', status: 'done', startedAt: base.now - 60_000, finishedAt: base.now })
  const newer = run({ id: 'new', status: 'error', startedAt: base.now - 1000, finishedAt: base.now })
  assert.equal(model.deriveCompanionView({ ...base, runs: [older, newer] }).latestRun.id, 'new')
})

test('countActionSteps: only executed / simulated / running real actions count', { skip }, () => {
  const { model } = load()
  assert.equal(model.countActionSteps(null), 0)
  assert.equal(model.countActionSteps({ steps: undefined }), 0)
  const steps = [
    step(),
    step({ status: 'simulated' }),
    step({ status: 'running' }),
    step({ status: 'planned' }),
    step({ status: 'waiting_confirm' }),
    step({ status: 'denied' }),
    step({ status: 'error' }),
    step({ action: { kind: 'say', args: {} } }),
    step({ action: { kind: 'note', args: {} } }),
    step({ action: { kind: 'done', args: {} } }),
  ]
  assert.equal(model.countActionSteps(run({ steps })), 3)
})

test('pillWidthFor clamps between PILL_MIN_W and PILL_MAX_W and makes room for stop', { skip }, () => {
  const { Companion } = load()
  const { pillWidthFor, PILL_MIN_W, PILL_MAX_W } = Companion
  assert.equal(PILL_MIN_W, 248)
  assert.equal(PILL_MAX_W, 440)
  assert.equal(pillWidthFor(0, false), PILL_MIN_W)
  assert.equal(pillWidthFor(-500, false), PILL_MIN_W, 'negative widths never shrink the pill')
  assert.equal(pillWidthFor(100, false), PILL_MIN_W)
  assert.equal(pillWidthFor(200, false), 310)
  assert.equal(pillWidthFor(200.2, false), 311, 'rounded up so text never clips')
  assert.equal(pillWidthFor(200, true), 370, 'pause and stop add their own widths')
  assert.equal(pillWidthFor(356, false), PILL_MAX_W)
  assert.equal(pillWidthFor(357, false), PILL_MAX_W)
  assert.equal(pillWidthFor(10_000, true), PILL_MAX_W)
  let prev = 0
  for (let w = 0; w <= 600; w += 7) {
    const cur = pillWidthFor(w, false)
    assert.ok(cur >= prev && cur >= PILL_MIN_W && cur <= PILL_MAX_W)
    assert.ok(pillWidthFor(w, true) >= cur)
    prev = cur
  }
})

test('watchLiveRuns: adds live runs once, keeps identity when unchanged, bounded to the newest 24', { skip }, () => {
  const { state } = load()
  const r = (id, status) => ({ id, status })
  const empty = []
  assert.equal(state.watchLiveRuns(empty, []), empty)
  const watched = ['a']
  assert.equal(state.watchLiveRuns(watched, [r('a', 'running'), r('z', 'done')]), watched, 'same reference: no store churn')
  const next = state.watchLiveRuns(watched, [r('b', 'running'), r('c', 'waiting_confirm'), r('d', 'done'), r('e', 'error'), r('b', 'running')])
  assert.deepEqual(next, ['a', 'b', 'c'])
  assert.deepEqual(watched, ['a'], 'input is not mutated')

  const full = Array.from({ length: 24 }, (_, i) => `w${i}`)
  const bounded = state.watchLiveRuns(full, [r('x', 'running'), r('y', 'running')])
  assert.equal(bounded.length, 24)
  assert.deepEqual(bounded.slice(-2), ['x', 'y'], 'newest last')
  assert.equal(bounded[0], 'w2', 'oldest dropped first')
  assert.equal(state.watchLiveRuns(full, [r('w0', 'running')]), full)
  assert.deepEqual(state.INITIAL_CLIENT_STATE.watchedRunIds, [])
  assert.equal(state.INITIAL_CLIENT_STATE.launcherMounted, false)
  assert.equal(typeof state.NOOP_ACTIONS.setLauncherMounted, 'function')
})

test('risk levels, status chip and narration helpers', { skip }, () => {
  const { model } = load()
  assert.equal(model.riskLevel(undefined), null)
  assert.equal(model.riskLevel(Number.NaN), null)
  assert.equal(model.riskLevel(0.1), 'low')
  assert.equal(model.riskLevel(0.5), 'medium')
  assert.equal(model.riskLevel(0.9), 'high')
  assert.equal(model.riskLevel(7), 'high', 'clamped')
  assert.equal(model.deriveStatusChip(null, true), null)
  assert.equal(model.deriveStatusChip({ planner: { reachable: false } }, true), 'plannerOffline')
  assert.equal(model.deriveStatusChip({ planner: { missingKey: true, reachable: false } }, false), 'noKey')
  const t = (k) => k
  assert.equal(model.humanizeNarration('Turn 4/8: Send prompt: hi', t), 'Send prompt: hi')
  assert.equal(model.humanizeNarration('Turn 4/8: thinking (planner)…', t), 'companion.narr.planning')
  assert.equal(model.humanizeNarration('  ', t), '')
  assert.deepEqual(model.stepCounter(run({ turn: 0, maxTurns: 6 })), { current: 1, total: 6 })
})

test('pointer target: hint first, bridge rect borrowed only when it matches', { skip }, () => {
  const { model } = load()
  const rect = { x: 100, y: 100, width: 40, height: 20 }
  assert.deepEqual(model.resolvePointerTarget({ x: 120, y: 110 }, rect), { x: 120, y: 110, rect })
  assert.deepEqual(model.resolvePointerTarget({ x: 600, y: 400 }, rect), { x: 600, y: 400, rect: null })
  assert.deepEqual(model.resolvePointerTarget(null, rect), { x: 120, y: 110, rect })
  assert.equal(model.resolvePointerTarget({ panel: 'sessions' }, null), null)
  assert.equal(model.resolvePointerTarget(null, { x: 0, y: 0, width: 0, height: 10 }), null, 'empty rects are ignored')
})

test('glide: starts/ends exactly, bows upward, calm duration, upright at rest', { skip }, () => {
  const { motion } = load()
  const g = motion.planGlide({ x: 100, y: 300 }, { x: 700, y: 300 }, 0)
  assert.ok(g.durationMs >= 320 && g.durationMs <= 880)
  const s0 = motion.sampleGlide(g, 0)
  assert.deepEqual(s0.point, { x: 100, y: 300 })
  assert.equal(s0.done, false)
  const mid = motion.sampleGlide(g, g.durationMs / 2)
  assert.ok(mid.point.y < 300, 'arc must bow toward the top of the screen')
  assert.ok(mid.tilt > 0, 'leans into rightward motion')
  const end = motion.sampleGlide(g, g.durationMs + 5)
  assert.deepEqual(end.point, { x: 700, y: 300 })
  assert.equal(end.done, true)
  assert.ok(Math.abs(end.tilt) < 1e-9)
  let prev = -1
  for (let i = 0; i <= 20; i++) {
    const e = motion.glideEase(i / 20)
    assert.ok(e >= prev)
    prev = e
  }
  assert.equal(motion.glideEase(0), 0)
  assert.equal(motion.glideEase(1), 1)
  assert.ok(motion.trailPath(g, g.durationMs / 2).d.startsWith('M'))
  assert.equal(motion.trailPath(g, g.durationMs + 1), null)
})

// ---------------------------------------------------------------------------
// Voice controller
// ---------------------------------------------------------------------------

function voiceHarness(judgeResult, judgeCalls = []) {
  const { voice } = load()
  const events = []
  let lastRec = null
  class FakeRec {
    constructor() {
      lastRec = this
    }
    start() {
      events.push('start')
    }
    stop() {
      events.push('stop')
    }
  }
  const voiceState = []
  const started = []
  const drafts = []
  const deps = {
    actions: {
      setVoiceState: (p) => voiceState.push(p),
      stopActiveRun: async () => { events.push('stop-run') },
      captureDrivePage: () => null,
      startTask: async (text) => {
        started.push(text)
      },
      judgeVoice: async (...args) => {
        judgeCalls.push(args)
        return typeof judgeResult === 'function' ? judgeResult(args) : judgeResult
      },
    },
    t: (k) => k,
    onDraft: (d) => drafts.push(d),
    ctor: FakeRec,
  }
  const ctl = voice.createVoiceController(() => deps)
  const say = (transcript, isFinal) =>
    lastRec.onresult({ results: [{ isFinal, 0: { transcript } }] })
  return { ctl, events, voiceState, started, drafts, say, deps, rec: () => lastRec }
}

test('voice: final transcript starts the task', { skip }, () => {
  const h = voiceHarness(null)
  h.ctl.start()
  assert.deepEqual(h.voiceState[0], { voiceListening: true, voiceTranscript: '', voiceNotice: null })
  h.say('open', false)
  h.say('open terminals', true)
  assert.deepEqual(h.drafts, ['open', 'open terminals'])
  assert.deepEqual(h.started, ['open terminals'])
  assert.ok(h.events.includes('stop'))
})

test('voice: System-1 early act on a partial transcript', { skip }, async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const h = voiceHarness({ shouldStart: true, addressed: 0.9, intentReady: 0.9, backend: 's1', latencyMs: 90 })
    h.ctl.start()
    h.say('list all models', false)
    assert.deepEqual(h.started, [])
    mock.timers.tick(700)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(h.started, ['list all models'])
    assert.ok(h.voiceState.some((p) => p.voiceNotice === 'companion.voice.earlyAct'))
  } finally {
    mock.timers.reset()
  }
})

test('voice: utterance id + seq on partials, one final:true at the end', { skip }, async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const calls = []
    const h = voiceHarness({ shouldStart: false }, calls)
    h.ctl.start()
    h.say('open the', false)
    mock.timers.tick(700)
    h.say('open the terminal', false)
    mock.timers.tick(700)
    h.say('open the terminal', true)
    await new Promise((r) => setImmediate(r))
    assert.equal(calls.length, 3)
    const utts = calls.map((c) => c[2])
    assert.ok(utts.every((u) => u && u.utteranceId === utts[0].utteranceId && /^utt-/.test(u.utteranceId)))
    assert.deepEqual(utts.map((u) => [u.seq, u.final]), [[1, false], [2, false], [3, true]])
    assert.deepEqual(h.started, ['open the terminal'])
    // A new listening session gets a fresh utterance id.
    h.ctl.start()
    h.say('hello there', true)
    assert.notEqual(calls.at(-1)[2].utteranceId, utts[0].utteranceId)
  } finally {
    mock.timers.reset()
  }
})

test('voice: stale or superseded judgments never start a run', { skip }, async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const staleH = voiceHarness({ shouldStart: true, stale: true })
    staleH.ctl.start()
    staleH.say('list all models', false)
    mock.timers.tick(700)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(staleH.started, [])

    // First judgment resolves only after a newer partial was judged.
    let release
    const gate = new Promise((r) => (release = r))
    const h = voiceHarness(([text]) => (text === 'open the' ? gate : { shouldStart: false }))
    h.ctl.start()
    h.say('open the', false)
    mock.timers.tick(700)
    h.say('open the panel', false)
    mock.timers.tick(700)
    release({ shouldStart: true })
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(h.started, [], 'an answer for an older seq is ignored')
  } finally {
    mock.timers.reset()
  }
})

test('voice: a correction invalidates early act immediately, even before a new judgment', { skip }, async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const calls = []
    const gate = Promise.withResolvers()
    const h = voiceHarness(() => gate.promise, calls)
    h.ctl.start()
    h.say('打开插件页', false)
    mock.timers.tick(700)
    h.say('等下', false)
    gate.resolve({ shouldStart: true })
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(h.started, [])
    h.say('打开自动化任务', false)
    h.say('不', false)
    mock.timers.tick(700)
    assert.equal(calls.length, 1, 'shorter partial cancels the old timer')
    h.rec().onresult({ results: [
      { isFinal: true, 0: { transcript: '不发送' } },
      { isFinal: false, 0: { transcript: '只看' } },
    ] })
    assert.deepEqual(h.started, [])
    h.say('不发送只看草稿', true)
    assert.deepEqual(h.started, ['不发送只看草稿'])
    const interrupted = voiceHarness({ shouldStart: true })
    interrupted.ctl.start()
    interrupted.say('点击发送', false)
    mock.timers.tick(900)
    await new Promise((r) => setImmediate(r))
    interrupted.say('点击发送，等一下，先别点', true)
    assert.deepEqual(interrupted.started, [])
    assert.ok(interrupted.events.includes('stop-run'))
    const failed = voiceHarness({ shouldStart: true })
    failed.ctl.start()
    failed.say('点击插件', false)
    mock.timers.tick(700)
    failed.rec().onerror({ error: 'aborted' })
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(failed.started, [])
    assert.equal(failed.ctl.isActive(), false)
  } finally {
    mock.timers.reset()
  }
})

test('continuous voice: consume each cumulative final once, drop chatter and late intent, stop locally', { skip }, async () => {
  const calls = []
  const pending = Promise.withResolvers()
  const h = voiceHarness(([text]) => text === '打开旧页面' ? pending.promise : {
    backend: text === '本地猜测' ? 'local' : 'systemone:test',
    shouldStart: text !== '我跟同事说今天有会',
  }, calls)
  h.deps.continuous = true
  h.ctl.start()
  const r = h.rec()
  assert.equal(r.continuous, true)
  const cumulative = []
  const say = async (transcript) => {
    cumulative.push({ 0: { transcript }, isFinal: true })
    r.onresult({ results: cumulative })
    await new Promise((resolve) => setImmediate(resolve))
  }
  await say('我跟同事说今天有会')
  await say('本地猜测')
  assert.deepEqual(h.started, [])
  await say('打开插件页')
  r.onresult({ results: cumulative })
  await say('打开旧页面')
  await say('SkyDrive，改成只指出自动化任务')
  pending.resolve({ backend: 'systemone:test', shouldStart: true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(h.started, ['打开插件页', '改成只指出自动化任务'])
  assert.equal(h.ctl.isActive(), true)
  assert.equal(new Set(calls.map(c => c[2].utteranceId)).size, 4)
  await say('停止')
  assert.equal(h.ctl.isActive(), false)
  assert.ok(h.events.includes('stop-run'))
  assert.equal(calls.length, 4)
})

test('continuous voice: a deictic command uses the original hovered control, missing context still needs a judgment', { skip }, async () => {
  const calls = []
  const h = voiceHarness({ backend: 'systemone:test', shouldStart: false }, calls)
  const uiSnapshot = { hoveredId: 'btn', elements: [{ id: 'btn', tag: 'button', label: '插件', rect: { x: 30, y: 40, width: 20, height: 10 } }] }
  h.deps.continuous = true
  const sent = []
  h.deps.actions.startTask = (text, opts) => sent.push({ text, opts })
  h.deps.actions.captureDrivePage = () => uiSnapshot
  h.ctl.start()
  const segment = { isFinal: true, 0: { transcript: '点击这里' } }
  h.rec().onresult({ results: [segment] })
  assert.deepEqual(sent, [{ text: '点击这里', opts: { voice: 'continuous', uiSnapshot } }])
  assert.equal(calls.length, 0)
  h.deps.actions.captureDrivePage = () => ({ elements: [] })
  h.rec().onresult({ results: [segment, segment] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(sent.length, 1)
  h.ctl.stop()
})

test('continuous voice: the mic toggle never captures on its own and closed pills stop recognition', { skip }, () => {
  const doc = { addEventListener() {}, removeEventListener() {} }
  withCompanion({ popoverOpen: true, status: { settings: { voiceInput: true, audioTransport: 'browser' } } }, { speech: true, document: doc }, (h) => {
    h.act(() => one(h.tree, 'sky-cmp-menu-btn').props.onClick())
    const choose = byClass(h.tree, 'sky-cmp-switch-row').find(n => text(n).includes(C('companion.voice.continuous')))
    h.act(() => choose.props.onClick())
    assert.equal(h.spy.named('setVoiceState').length, 0)
    h.act(() => one(h.tree, 'sky-cmp-mic').props.onClick())
    h.setState({ voiceListening: true })
    assert.equal(one(h.tree, 'sky-cmp-input').props.placeholder, C('companion.voice.live'))
    h.setState({ popoverOpen: false })
    assert.equal(h.spy.named('setVoiceState').at(-1)[1].voiceListening, false)
  })
})

test('voice: unsupported environment and permission errors become notices', { skip }, () => {
  const h = voiceHarness(null)
  h.deps.ctor = null
  h.ctl.start()
  assert.deepEqual(h.voiceState.at(-1), { voiceListening: false, voiceNotice: 'companion.voice.unsupported' })
})

// ---------------------------------------------------------------------------
// Computer use outside DSH (computer_* actions, policy reasons, access chip)
// ---------------------------------------------------------------------------

const zhLocale = JSON.parse(readFileSync(join(pluginDir, 'locale/zh.json'), 'utf8')).ui
const enLocale = JSON.parse(readFileSync(join(pluginDir, 'locale/en.json'), 'utf8')).ui
/** What DSH's locale service would hand the companion in Chinese / English. */
const zhT = () => load().state.makeTranslate((k) => zhLocale[k] ?? k, load().Companion.COMPANION_COPY)
const enT = () => load().state.makeTranslate((k) => enLocale[k] ?? k, load().Companion.COMPANION_COPY)

const COMPUTER_KINDS = [
  'computer_screenshot',
  'computer_hover', 'computer_select_text', 'computer_drag',
  'computer_apps', 'computer_windows', 'computer_open_app', 'computer_look', 'computer_click', 'computer_type',
  'computer_key', 'computer_set_value', 'computer_scroll', 'computer_menu', 'computer_clipboard',
]
const SECRET = 'hunter2-Top$ecret'
const W = { pid: 123, window_id: 456 }

test('computer: every computer_* kind is described in both languages', { skip }, () => {
  const { model } = load()
  for (const t of [zhT(), enT(), tr]) {
    for (const kind of COMPUTER_KINDS) {
      const text = model.describeAction({ kind, args: {} }, t)
      assert.ok(text && !text.startsWith('companion.'), `${kind}: ${text}`)
    }
  }
  const zh = zhT()
  const d = (kind, args = {}) => model.describeAction({ kind, args }, zh)
  assert.equal(d('computer_open_app', { name: '计算器' }), '打开 计算器')
  assert.equal(d('computer_open_app', { bundle_id: 'com.apple.calculator' }), '打开 com.apple.calculator')
  assert.equal(d('computer_open_app'), '打开应用')
  assert.equal(d('computer_apps'), '查看正在运行的应用')
  assert.equal(d('computer_apps', { query: 'Safari' }), '查找应用「Safari」')
  assert.equal(d('computer_windows', { pid: 123 }), '查看窗口')
  assert.equal(d('computer_look', W), '读取窗口内容')
  assert.equal(d('computer_look', { ...W, query: '等于' }), '在窗口中查找「等于」')
  assert.equal(d('computer_click', { ...W, element: 12 }), '点击控件')
  assert.equal(d('computer_click', { ...W, element: 12, count: 2 }), '双击控件')
  assert.equal(d('computer_click', { ...W, element: 12, button: 'right' }), '右键点击控件')
  assert.equal(d('computer_type', { ...W, element: 3, text: SECRET }), '输入文字')
  assert.equal(d('computer_key', { ...W, keys: ['cmd', 's'] }), '按下 ⌘S')
  assert.equal(d('computer_key', { ...W, keys: [] }), '按键')
  assert.equal(d('computer_set_value', { ...W, element: 3, value: SECRET }), '设置数值')
  assert.equal(d('computer_scroll', { ...W, direction: 'down', amount: 3 }), '向下滚动')
  assert.equal(d('computer_scroll', { ...W, direction: 'sideways' }), '滚动')
  assert.equal(d('computer_menu', { ...W, path: ['文件', '另存为…'] }), '选择菜单 文件 › 另存为…')
  assert.equal(d('computer_menu', { ...W, path: [] }), '选择菜单')
  assert.equal(d('computer_clipboard', { text: SECRET }), '复制到剪贴板')

  const en = enT()
  assert.equal(model.describeAction({ kind: 'computer_open_app', args: { name: 'Calculator' } }, en), 'Open Calculator')
  assert.equal(model.describeAction({ kind: 'computer_key', args: { keys: ['cmd', 'shift', 's'] } }, en), 'Press ⇧⌘S')
  assert.equal(model.describeAction({ kind: 'computer_menu', args: { path: ['File', 'Save As…'] } }, en), 'Choose menu File › Save As…')
})

test('computer: typed text, set values and clipboard text are never echoed', { skip }, () => {
  const { model, Pill } = load()
  for (const t of [zhT(), enT()]) {
    for (const [kind, args] of [
      ['computer_type', { ...W, element: 3, text: SECRET }],
      ['computer_set_value', { ...W, element: 3, value: SECRET }],
      ['computer_clipboard', { text: SECRET }],
    ]) {
      assert.ok(!model.describeAction({ kind, args }, t).includes('hunter2'), kind)
    }
    // The host's set_value summary quotes the value; the localised line must not.
    const set = model.describeStepResult(
      step({ action: { kind: 'computer_set_value', args: { ...W, element: 3, value: SECRET } }, result: { ok: true, kind: 'computer_set_value', summary: `Set text field "Name" to "${SECRET}"` } }),
      t,
    )
    assert.ok(set && !set.includes('hunter2'), set)
    // Even when the value itself looks like `" to "`.
    const tricky = model.describeStepResult(
      step({ action: { kind: 'computer_set_value', args: {} }, result: { ok: true, kind: 'computer_set_value', summary: 'Set slider "Vol" to "a" to "hunter2"' } }),
      t,
    )
    assert.ok(!tricky.includes('hunter2'), tricky)
  }
  // A live computer_type step: neither the tag nor the run sheet shows the text.
  const live = run({
    activeStepSummary: `Turn 2/8: Typed ${SECRET.length} character(s)`,
    steps: [step({ status: 'running', action: { kind: 'computer_type', args: { ...W, element: 3, text: SECRET } } })],
  })
  const { tree } = render({ popoverOpen: true, runs: [live] })
  assert.ok(!rawText(tree).includes('hunter2'))
  const sheet = renderTree(Pill.RunSheet({ t: zhT(), run: { ...live, status: 'done', finishedAt: now() } }))
  assert.ok(!rawText(sheet).includes('hunter2'))
})

test('computer: key chords render compactly', { skip }, () => {
  const { model } = load()
  assert.equal(model.formatKeys(['cmd', 's']), '⌘S')
  assert.equal(model.formatKeys(['cmd', 'shift', 's']), '⇧⌘S')
  assert.equal(model.formatKeys(['shift', 'cmd', 'S']), '⇧⌘S', 'modifiers in macOS order whatever the input order')
  assert.equal(model.formatKeys(['ctrl', 'option', 'command', 'q']), '⌃⌥⌘Q')
  assert.equal(model.formatKeys(['alt', 'tab']), '⌥Tab')
  assert.equal(model.formatKeys(['return']), '↩')
  assert.equal(model.formatKeys(['Enter']), '↩')
  assert.equal(model.formatKeys(['escape']), 'Escape')
  assert.equal(model.formatKeys(['page_down']), 'Page Down')
  assert.equal(model.formatKeys('cmd+q'), '⌘Q', 'the "cmd+q" string form the host accepts')
  assert.equal(model.formatKeys('cmd shift z'), '⇧⌘Z')
  assert.equal(model.formatKeys([]), '')
  assert.equal(model.formatKeys(undefined), '')
  assert.equal(model.describeAction({ kind: 'computer_key', args: { key: 'return' } }, zhT()), '按下 ↩')
})

test('computer: finished steps are named after the control the host reports', { skip }, () => {
  const { model } = load()
  const zh = zhT()
  const res = (kind, summary, ok = true, args = {}) =>
    model.describeStepResult(step({ action: { kind, args }, result: { ok, kind, summary } }), zh)
  assert.equal(res('computer_click', 'Clicked button "7"'), '点击「7」')
  assert.equal(res('computer_click', 'Clicked button "保存"'), '点击「保存」')
  assert.equal(res('computer_click', 'Clicked button "Say "Hi""'), '点击「Say "Hi"」', 'quotes inside the label')
  assert.equal(res('computer_click', 'Clicked menu item "Open "Recent" › 1"'), '点击「Open "Recent" › 1」')
  assert.equal(res('computer_click', 'Double-clicked cell "报告.pdf"'), '双击「报告.pdf」')
  assert.equal(res('computer_click', 'Right-clicked row "a"'), '右键点击「a」')
  assert.equal(res('computer_click', 'Clicked button "OK" (it may have had no effect: check the Screen)'), '点击「OK」')
  assert.equal(res('computer_click', 'Clicked button "OK" (not confirmed by the app: check the Screen)'), '点击「OK」')
  assert.equal(
    res('computer_click', 'Clicked button "7": the app did not accept it (blocked). Retry with "foreground": true.', false),
    '点击「7」',
  )
  assert.equal(res('computer_click', 'Clicked the control'), '', 'no label: the generic description is used')
  assert.equal(res('computer_click', 'Clicked button'), '')
  assert.equal(res('computer_type', 'Typed 5 character(s) into text field "Search"'), '在「Search」中输入文字')
  assert.equal(res('computer_type', 'Typed 5 character(s)'), '')
  assert.equal(res('computer_set_value', 'Set slider "音量" to "50"'), '设置「音量」')
  assert.equal(res('computer_open_app', 'Opened Calculator (pid 123, window 456)'), '打开 Calculator')
  assert.equal(res('computer_open_app', 'Opened 计算器'), '打开 计算器')
  assert.equal(res('computer_open_app', 'Computer use is unavailable: x', false), '')
  assert.equal(res('computer_look', 'Read 34 of 34 controls in Calculator'), '读取 Calculator 的窗口内容')
  assert.equal(res('computer_look', 'Read 3 of 3 controls in the window'), '')
  assert.equal(res('computer_key', 'Pressed cmd+s'), '', 'describeAction already says it')
  assert.equal(res('list_models', 'Clicked button "7"'), '', 'only computer steps')
  assert.equal(model.describeStepResult(step({ action: { kind: 'computer_click', args: {} } }), zh), '', 'not run yet')
  // `$&` in a label stays literal through interpolation.
  assert.equal(res('computer_click', 'Clicked button "Pay $& go"'), '点击「Pay $& go」')
})

test('computer: RunSheet names finished controls, keeps host text on hover, shows fixable failures', { skip }, () => {
  const { Pill } = load()
  const zh = zhT()
  const perm =
    'DSH is not allowed to control this computer yet. Open System Settings › Privacy & Security › Accessibility (and Screen Recording), turn on DeepSeek Harness, then try again.'
  const sheetRun = run({
    status: 'done',
    finishedAt: now(),
    summary: 'Pressed 7',
    summarySource: 'planner',
    steps: [
      step({ stepId: 'a', action: { kind: 'computer_open_app', args: { name: 'Calculator' } }, result: { ok: true, kind: 'computer_open_app', summary: 'Opened Calculator (pid 1, window 2)' } }),
      step({ stepId: 'b', action: { kind: 'computer_click', args: { ...W, element: 7 } }, result: { ok: true, kind: 'computer_click', summary: 'Clicked button "7"' } }),
      step({ stepId: 'c', action: { kind: 'computer_click', args: { ...W, element: 8 } }, result: { ok: true, kind: 'computer_click', summary: 'Clicked the control' } }),
      step({ stepId: 'd', action: { kind: 'computer_look', args: W }, result: { ok: false, kind: 'computer_look', summary: perm, error: perm } }),
    ],
  })
  const tree = renderTree(Pill.RunSheet({ t: zh, run: sheetRun }))
  const texts = byClass(tree, 'sky-cmp-step-text')
  assert.deepEqual(texts.map(text), ['打开 Calculator', '点击「7」', '点击控件', '读取窗口内容'])
  assert.deepEqual(texts.map((n) => n.props.title), ['Opened Calculator (pid 1, window 2)', 'Clicked button "7"', 'Clicked the control', perm])
  const note = one(tree, 'sky-cmp-sheet-note')
  assert.equal(note.props['data-tone'], 'error')
  assert.equal(text(note), zhLocale['companion.computer.noPermission'])
  assert.equal(note.props.title, perm)

  // A run that failed outright with one of these messages reads the same way.
  for (const [error, k] of [
    [perm, 'companion.computer.noPermission'],
    ['Computer use is unavailable: computer use is turned off in the SkyDrive plugin settings', 'companion.computer.off'],
    ['Computer use is unavailable: DSH has no computer-use provider mounted (enable "自动电脑操作 / Computer use" in DSH Plugins)', 'companion.computer.noProvider'],
    ['Computer use is unavailable: DSH has no tool service', 'companion.computer.unavailable'],
  ]) {
    const failed = renderTree(Pill.RunSheet({ t: zh, run: run({ status: 'error', error, finishedAt: now() }) }))
    const n = one(failed, 'sky-cmp-sheet-note')
    assert.equal(text(n), zhLocale[k])
    assert.equal(n.props.title, error)
  }
  // Other errors stay as they are.
  const other = renderTree(Pill.RunSheet({ t: zh, run: run({ status: 'error', error: 'Planner offline', finishedAt: now() }) }))
  assert.equal(text(one(other, 'sky-cmp-sheet-note')), 'Planner offline')
  assert.equal(one(other, 'sky-cmp-sheet-note').props.title, undefined)
})

test('a recovered window lookup stays on its step and a gateway timeout explains what retry does', { skip }, () => {
  const { Pill } = load()
  const failedRead = step({ status: 'error', action: { kind: 'computer_look', args: { app: 'SkyDrivePad' } },
    result: { ok: false, kind: 'computer_look', error: 'No visible window for pid 77' } })
  const success = step({ action: { kind: 'computer_look', args: { app: 'SkyDrivePad', window_title: '交接记录' } },
    result: { ok: true, kind: 'computer_look', summary: 'Read SkyDrivePad' } })
  const sheet = renderTree(Pill.RunSheet({ t: zhT(), run: doneRun({ steps: [failedRead, success] }) }))
  assert.equal(text(one(sheet, 'sky-cmp-step-why')), zhLocale['companion.computer.noVisibleWindow'])
  assert.equal(byClass(sheet, 'sky-cmp-sheet-note').length, 0)
  const error = 'DSH model demo-provider/flash error: 504 <html>504 Gateway Time-out</html>'
  const timedOut = renderTree(Pill.RunSheet({ t: zhT(), run: run({ status: 'error', error }) }))
  assert.equal(text(one(timedOut, 'sky-cmp-sheet-note')), zhLocale['companion.error.gatewayTimeout'])
})

test('computer: a run that failed on computer access shows the fixable reason, raw text on hover', { skip }, () => {
  const perm =
    'DSH is not allowed to control this computer yet. Open System Settings › Privacy & Security › Accessibility (and Screen Recording), turn on DeepSeek Harness, then try again.'
  const failed = run({ status: 'error', error: perm, finishedAt: now() })
  const zh = render({ popoverOpen: true, runs: [failed] }, { t: (k) => zhLocale[k] ?? k })
  const err = one(zh.tree, 'sky-cmp-err-text')
  assert.equal(text(err), zhLocale['companion.computer.noPermission'])
  assert.equal(err.props.title, perm)
  const en = render({ popoverOpen: true, runs: [run({ status: 'error', error: 'Computer use is unavailable: DSH has no tool service', finishedAt: now() })] })
  assert.equal(text(one(en.tree, 'sky-cmp-err-text')), C('companion.computer.unavailable'))
  const plain = render({ popoverOpen: true, runs: [run({ status: 'error', error: 'Planner offline', finishedAt: now() })] })
  assert.equal(one(plain.tree, 'sky-cmp-err-text').props.title, 'Planner offline')
})

function computerConfirm(reason, { kind = 'computer_key', args = { ...W, keys: ['cmd', 'q'] }, source = 'policy' } = {}) {
  const s = step({
    stepId: 'st-c',
    status: 'waiting_confirm',
    action: { kind, args },
    verdict: { decision: 'confirm', risk: 0.7, reason, source },
  })
  return {
    popoverOpen: true,
    runs: [run({ status: 'waiting_confirm', steps: [s], pendingConfirmStepId: 'st-c', activeStepSummary: 'Turn 3/8: acting', confirmExpiresAt: now() + 10_000 })],
  }
}

test('computer: app consent names the target and scope, distinct from real mouse and keyboard consent', { skip }, () => {
  const zh = { t: (k) => zhLocale[k] ?? k }
  const input = computerConfirm('DSH Computer Use', { kind: 'computer_windows', args: { pid: 123 } })
  const verdict = input.runs[0].steps[0].verdict
  verdict.consent = { kind: 'app-access', app: '计算器' }
  assert.match(text(one(render(input, zh).tree, 'sky-cmp-confirm-detail')), /截取画面和控制「计算器」.*重新加载/)
  verdict.consent = { kind: 'system-input' }
  assert.match(text(one(render(input, zh).tree, 'sky-cmp-confirm-detail')), /本次会话.*系统鼠标和键盘.*打断/)
})

test('confirmations show exact automation timing and plugin source, and drag endpoints without selected text', { skip }, () => {
  const zh = { t: (k) => zhLocale[k] ?? k }
  const card = (kind, args, why = 'policy') => render(computerConfirm(why, { kind, args }), zh).tree
  const choice = card('ui_select', { label: '重复', expectedOption: '仅一次', option: '每天' })
  assert.match(text(choice), /重复/)
  assert.equal(text(one(choice, 'sky-cmp-confirm-detail')), '仅一次 → 每天')
  const reminder = card('create_schedule', {
    title: '日报', prompt: '汇总当日工作', target: { kind: 'new_once' },
    timing: { kind: 'weekly', weekly: { weekdays: [1,3], time: '18:00:00', time_zone: 'Asia/Shanghai' } },
  })
  const details = text(one(reminder, 'sky-cmp-confirm-detail'))
  for (const part of ['1,3', '18:00:00', 'Asia/Shanghai', '汇总当日工作', '新建并复用 DSH 会话']) assert.ok(details.includes(part), details)
  const install = card('install_plugin', { spec: '@skydrive/test-bundle@1.0.0' })
  assert.match(text(one(install, 'sky-cmp-confirm-detail')), /@skydrive\/test-bundle@1\.0\.0/)
  const move = card('computer_drag', { ...W, from: [200,300], to: [500,600] }, 'Dragging may move or replace content in Notes')
  assert.match(text(one(move, 'sky-cmp-confirm-summary')), /200, 300.*500, 600/)
  assert.match(text(one(move, 'sky-cmp-confirm-detail')), /Notes/)
  const selection = card('computer_select_text', { ...W, text: SECRET })
  assert.ok(!rawText(selection).includes(SECRET))
  const image = card('computer_screenshot', { ...W, app: 'Preview', model: 'test-vision' })
  assert.match(text(one(image, 'sky-cmp-confirm-summary')), /Preview.*456/)
  assert.match(text(one(image, 'sky-cmp-confirm-detail')), /DSH.*test-vision/)
})

test('computer: confirmation reasons from the host policy are localised; raw reason on hover', { skip }, () => {
  const zh = { t: (k) => zhLocale[k] ?? k }
  const cases = [
    ['Typing into Terminal runs commands on this computer', 'computer_type', { ...W, element: 2, text: SECRET }, '在 Terminal 里输入会在这台电脑上运行命令。'],
    ['Keychain Access holds credentials or system settings', 'computer_click', { ...W, element: 4 }, 'Keychain Access 保存着密码或系统设置。'],
    ['"Delete" may not be undoable', 'computer_click', { ...W, element: 4 }, '「Delete」可能无法撤销。'],
    ['"文件 › 删除 "旧" 版本" may not be undoable', 'computer_menu', { ...W, path: ['文件', '删除'] }, '「文件 › 删除 "旧" 版本」可能无法撤销。'],
    ['This shortcut quits the app (unsaved work may be lost)', 'computer_key', { ...W, keys: ['cmd', 'q'] }, zhLocale['companion.confirm.why.shortcutQuit']],
    ['This shortcut deletes the selection', 'computer_key', { ...W, keys: ['cmd', 'delete'] }, zhLocale['companion.confirm.why.shortcutDelete']],
    ['This shortcut opens Force Quit', 'computer_key', {}, zhLocale['companion.confirm.why.shortcutForceQuit']],
    ['This shortcut locks the screen', 'computer_key', {}, zhLocale['companion.confirm.why.shortcutLock']],
    ['This shortcut logs out', 'computer_key', {}, zhLocale['companion.confirm.why.shortcutLogout']],
    ['This shortcut does something new', 'computer_key', {}, zhLocale['companion.confirm.why.shortcut']],
    ['SkyDrive does not type into password fields. Enter the password yourself, then ask again.', 'computer_type', { ...W, element: 2, text: SECRET }, zhLocale['companion.confirm.why.computerPassword']],
  ]
  for (const [reason, kind, args, want] of cases) {
    const { tree } = render(computerConfirm(reason, { kind, args }), zh)
    const why = one(tree, 'sky-cmp-confirm-detail')
    assert.equal(text(why), want, reason)
    assert.equal(why.props.title, reason)
    assert.ok(!rawText(tree).includes('hunter2'), 'the card never shows typed text')
  }
  const { tree } = render(computerConfirm('Typing into Terminal runs commands on this computer'), zh)
  assert.equal(text(one(tree, 'sky-cmp-confirm-summary')), '按下 ⌘Q')
  // Unknown reasons (and the decider's) fall back to the generic lines.
  const unknown = render(computerConfirm('Something else entirely'), zh)
  assert.equal(text(one(unknown.tree, 'sky-cmp-confirm-detail')), zhLocale['companion.confirm.why.policy'])
  assert.equal(one(unknown.tree, 'sky-cmp-confirm-detail').props.title, 'Something else entirely')
  const decider = render(computerConfirm('p_risk=0.81', { source: 'decider' }), zh)
  assert.equal(text(one(decider.tree, 'sky-cmp-confirm-detail')), zhLocale['companion.confirm.why.decider'])
  // DSH steps keep their old wording even when a reason happens to look like a computer one.
  const dsh = render(computerConfirm('This shortcut quits the app', { kind: 'write_terminal', args: { data: 'ls' } }), zh)
  assert.equal(text(one(dsh.tree, 'sky-cmp-confirm-detail')), zhLocale['companion.confirm.why.policy'])
})

test('computer: localizeComputerReason / localizeComputerError helpers', { skip }, () => {
  const { model } = load()
  assert.equal(model.localizeComputerReason('', tr), '')
  assert.equal(model.localizeComputerReason(undefined, tr), '')
  assert.equal(model.localizeComputerReason('Terminal write requires confirmation', tr), '')
  assert.equal(model.localizeComputerReason('Typing into iTerm2 runs commands on this computer', tr), 'Typing into iTerm2 runs commands on this computer.')
  assert.equal(model.localizeComputerReason('"Send" may not be undoable', tr), '"Send" may not be undoable.')
  assert.equal(model.localizeComputerError('Planner offline', tr), '')
  assert.equal(model.localizeComputerError('HOVER_UNAVAILABLE: Window 887 is on another Space', tr), C('companion.computer.hoverSpace'))
  assert.equal(model.localizeComputerError('HOVER_UNAVAILABLE: No enabled element', tr), C('companion.computer.hoverUnavailable'))
  assert.equal(model.localizeComputerError('', tr), '')
  assert.equal(model.localizeComputerError('Computer use is unavailable: anything', tr), C('companion.computer.unavailable'))
})

test('computer: access chip ranks under planner/key issues and above run progress', { skip }, () => {
  const { model } = load()
  const noAccess = { computer: { available: true, provider: 'cua', accessibility: false, screenRecording: null } }
  const live = [run({ steps: [step()] })]
  const kind = (patch) => {
    const chips = byClass(render({ popoverOpen: true, ...patch }).tree, 'sky-cmp-chip')
    assert.ok(chips.length <= 1)
    return chips[0]?.props['data-kind'] ?? null
  }
  assert.equal(kind({ status: { ...noAccess, planner: { reachable: false, missingKey: true } }, runs: live }), 'noKey')
  assert.equal(kind({ status: { ...noAccess, planner: { reachable: false } }, runs: live }), 'plannerOffline')
  assert.equal(kind({ status: noAccess, runs: live }), 'computerAccess')
  assert.equal(kind({ status: noAccess, domBridgeEnabled: false }), 'computerAccess')
  assert.equal(kind({ status: { computer: { available: true, accessibility: null } }, runs: live }), 'progress', 'unchecked is not a refusal')
  assert.equal(kind({ status: { computer: { available: true, accessibility: true } } }), null)
  assert.equal(kind({ status: { computer: { available: false, reason: 'DSH has no computer-use provider mounted' } } }), null, 'no provider: no chip')
  assert.equal(kind({ status: { ...noAccess, settings: { computerUse: false } } }), null, 'feature off: no chip')
  assert.equal(model.deriveStatusChip(noAccess, true), 'computerAccess')

  const zh = render({ popoverOpen: true, status: noAccess }, { t: (k) => zhLocale[k] ?? k })
  const chip = one(zh.tree, 'sky-cmp-chip')
  assert.equal(text(chip).trim(), '需要在系统设置里允许 DSH 控制电脑')
  assert.equal(chip.props.title, zhLocale['companion.chip.computerAccessHint'])
  assert.equal(byClass(chip, 'sky-cmp-chip-dot').length, 1)
  assert.equal(text(one(render({ popoverOpen: true, status: noAccess }).tree, 'sky-cmp-chip')).trim(), C('companion.chip.computerAccess'))
})

test('a stuck run says it stopped, and each failed or refused step says why under it', { skip }, () => {
  const { Pill } = load()
  const why = 'No application matches TextEdit'
  const stuck = doneRun({
    incomplete: true,
    incompleteReason: 'stuck',
    verification: 'unverified',
    verificationNote: 'stopped after 4 turns without progress',
    summarySource: 'steps',
    summary: `Stopped: the last 4 turns made no progress (${why})`,
    steps: [
      step({ stepId: 'a', action: { kind: 'computer_open_app', args: { name: 'TextEdit' } }, result: { ok: false, kind: 'computer_open_app', summary: why, error: why } }),
      step({ stepId: 'b', status: 'denied', action: { kind: 'computer_type', args: { ...W, element: 3, text: 'x' } }, verdict: { decision: 'deny', reason: 'SkyDrive does not type into password fields' } }),
      step({ stepId: 'c', action: { kind: 'computer_click', args: { ...W, element: 7 } }, result: { ok: true, kind: 'computer_click', summary: 'Clicked button "7"' } }),
    ],
  })
  // The bubble: not "ran out of steps", and never "done".
  for (const [t, want] of [[undefined, C('companion.done.stuck')], [(k) => zhLocale[k] ?? k, zhLocale['companion.done.stuck']]]) {
    const { tree } = render({ runs: [stuck], watchedRunIds: ['run-1'] }, { reduce: true, ...(t ? { t } : {}) })
    assert.equal(speechText(speeches(tree, 'result')[0]), want)
  }
  assert.notEqual(zhLocale['companion.done.stuck'], zhLocale['companion.done.incomplete'])

  // The run detail: the reason sits under the step that failed, in the user's language where known.
  const sheet = renderTree(Pill.RunSheet({ t: zhT(), run: stuck }))
  assert.equal(text(byClass(sheet, 'sky-cmp-sheet-note')[0]), zhLocale['companion.done.stuck'])
  const whys = byClass(sheet, 'sky-cmp-step-why')
  assert.deepEqual(whys.map(text), [why, zhLocale['companion.confirm.why.computerPassword']])
  assert.equal(byClass(sheet, 'sky-cmp-step').length, 3, 'a step that worked has no reason line')

  // Long provider errors are clipped; nothing is added when there is no reason.
  const long = renderTree(Pill.RunSheet({ t: zhT(), run: { ...stuck, steps: [step({ action: { kind: 'computer_look', args: W }, result: { ok: false, kind: 'computer_look', summary: 'x', error: 'e'.repeat(500) } }), step({ stepId: 'n', action: { kind: 'computer_look', args: W }, result: { ok: false, kind: 'computer_look', summary: 'failed' } })] } }))
  const clipped = byClass(long, 'sky-cmp-step-why')
  assert.equal(clipped.length, 1)
  assert.equal(text(clipped[0]).length, 220)
})

test('answer bubble: a run that ran out of turns says the task is not finished', { skip }, () => {
  const out = doneRun({
    incomplete: true,
    verification: 'unverified',
    verificationNote: 'reached max turns (8) without the planner saying done',
    summarySource: 'steps',
    summary: 'Ran out of turns (8) before the task was finished',
  })
  for (const [t, want] of [[undefined, C('companion.done.incomplete')], [(k) => zhLocale[k] ?? k, '步数用完了，任务还没有完成。']]) {
    const { tree } = render({ runs: [out], watchedRunIds: ['run-1'] }, { reduce: true, ...(t ? { t } : {}) })
    const [bubble] = speeches(tree, 'result')
    assert.equal(speechText(bubble), want)
    assert.ok(!speechText(bubble).includes('已完成'))
    assert.equal(byClass(bubble, 'sky-cmp-speech-qualifier').length, 0, 'no "unverified" on top of "not finished"')
  }
  // Even when the planner said something on the way, it is not an answer.
  const spoken = render({ runs: [{ ...out, summarySource: 'spoken', summary: 'Opened Calculator' }], watchedRunIds: ['run-1'] }, { reduce: true })
  assert.equal(speechText(speeches(spoken.tree, 'result')[0]), C('companion.done.incomplete'))

  // In the run detail: the incomplete note replaces the unverified one, and the host's English log is not shown.
  const { Pill } = load()
  const sheet = renderTree(Pill.RunSheet({ t: zhT(), run: out }))
  const notes = byClass(sheet, 'sky-cmp-sheet-note')
  assert.deepEqual(notes.map(text), ['步数用完了，任务还没有完成。'])
  assert.equal(byClass(sheet, 'sky-cmp-sheet-result').length, 0)
  const spokenSheet = renderTree(Pill.RunSheet({ t: zhT(), run: { ...out, summarySource: 'spoken', summary: 'Opened Calculator' } }))
  assert.equal(text(one(spokenSheet, 'sky-cmp-sheet-result')), 'Opened Calculator')
  // The recent list marks it as not finished.
  const list = renderTree(Pill.RecentList({ t: zhT(), runs: [out], openRunId: null, now: now(), onToggle() {} }))
  assert.equal(one(list, 'sky-cmp-recent-dot').props['data-status'], 'incomplete')
})

test('makeTranslate keeps `$` patterns in values literal', { skip }, () => {
  const t = load().state.makeTranslate(undefined, { 'a.b': 'x {v} y' })
  assert.equal(t('a.b', { v: "$& $1 $' $$" }), "x $& $1 $' $$ y")
})

test('Recent shows confirmation separately from completion, including manual and automatic acceptance', { skip }, () => {
  const { Pill } = load()
  for (const confirmation of ['approved', 'declined', 'expired', 'automatic']) {
    const tree = renderTree(Pill.RunSheet({ t: k => k, run: doneRun({ steps: [
      step({ confirmation, action: { kind: 'create_schedule', args: { title: 'Fixture' } } }),
    ] }) }))
    assert.ok(text(tree).includes('companion.receipt.' + confirmation))
  }
})

test('RunSheet distinguishes matching field values from an unverified overall outcome', { skip }, () => {
  const { Pill } = load()
  const t = (key, vars) => vars ? key + '/' + vars.n : key
  for (const matches of [true, false]) {
    const update = step({ action: { kind: 'computer_set_value', args: { value: 'private text' } },
      result: { ok: true, summary: 'Set text field "Subject" to a 12-character value',
        readback: { state: matches ? 'changed' : 'mismatch', valueMatches: matches } } })
    const tree = renderTree(Pill.RunSheet({ t, run: run({
      status: 'done', verification: 'unverified', steps: [update],
    }) }))
    assert.equal(text(one(tree, 'sky-cmp-sheet-note')), matches ? 'companion.done.fieldsOnly/1' : 'companion.done.fieldMismatch')
    assert.equal(one(tree, 'sky-cmp-step').props['data-status'], matches ? 'executed' : 'error')
    assert.doesNotMatch(text(tree), /private text/)
  }
})

test('Clear marks stays local when no marks remain, including after an actual click', { skip }, () => {
  const state = { runs: [doneRun({ summary: 'Clicked Plugins' })], popoverOpen: true, watchedRunIds: ['run-1'] }
  withCompanion(state, {}, m => {
    for (const command of ['Clear marks', '清除标注']) {
      typeInto(m, command)
      pressInInput(m, {})
    }
    assert.deepEqual(m.spy.named('startTask'), [])
  })
})

test('Missing planner setup has a localised fix and leaves Options accessible', { skip }, () => {
  const failed = run({ status: 'error', error: 'DSH model demo error: no API key for provider route', finishedAt: now() })
  withCompanion({ popoverOpen: true, runs: [failed] }, {}, m => {
    assert.equal(text(one(m.tree, 'sky-cmp-err-text')), C('companion.error.modelSetup'))
    m.act(() => one(m.tree, 'sky-cmp-menu-btn').props.onClick())
    assert.equal(byClass(m.tree, 'sky-cmp-settings').length, 1)
  })
})
