/**
 * Tier 2 Client Bundle, SkyDrive companion UI & Hybrid-C DOM Bridge Suite
 * for `dsh-skydrive`.
 *
 * Verifies:
 *  1. 100% `locale/en.json` & `locale/zh.json` key parity, every `companion.*`
 *     key used anywhere in `src/client` (static and templated) is translated,
 *     docs detail paths, and the blue brand tokens.
 *  2. Loading compiled `lib/client.js` via `window.__ModuleLoader__` against real
 *     DSH Desktop React 19.3.1 (when present in DSH_NODE_MODULES) and fallback harness.
 *  3. HMR-tagged `<style data-plugin="dsh-skydrive">` injection
 *     (mounted inside `factory`, deduplicated on repeated calls).
 *  4. Exactly two slots: the pill in `shell.overlay` (`skydrive-companion`)
 *     and the launcher in `sidebar.footer.action` (`skydrive-launcher`), sharing
 *     one injected store, zero raw `ctx` props, Cordis `ReflectService` safety
 *     when `layout` is absent, and 0 leaks on dispose.
 *  5. `Ctrl+Space` toggle persisted in `skydrive.prefs.v1`; a single `Esc` hides
 *     the pill only when focus is inside `.sky-cmp-dock`; Double-`Esc` stops the
 *     live run; listener cleanup. Launcher <-> fallback entry hand-off through
 *     the real bundle. Detailed pill states live in test/companion.test.mjs.
 *  6. Hybrid-C Client DOM Bridge password masking, secret `ui_type` block, and dispose.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pluginDir = resolve(__dirname, '..')
const PKG_NAME = 'dsh-skydrive'

function flattenKeys(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenKeys(v, key, out)
    else out.push(key)
  }
  return out.sort()
}

function listSourceFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) listSourceFiles(p, out)
    else if (/\.(ts|tsx)$/.test(ent.name)) out.push(p)
  }
  return out
}

function createFakeHeadDocument() {
  const headChildren = []
  const listeners = new Map()
  return {
    title: 'DeepSeek Harness',
    head: {
      children: headChildren,
      appendChild(node) {
        headChildren.push(node)
        return node
      },
    },
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        dataset: {},
        textContent: '',
        attributes: {},
        getAttribute(k) {
          return this.attributes[k] ?? null
        },
        setAttribute(k, v) {
          this.attributes[k] = String(v)
        },
      }
    },
    querySelector(selector) {
      const m = selector.match(/^style\[data-plugin-css="([^"]+)"\]$/)
      if (m) {
        return headChildren.find((n) => n.tagName === 'STYLE' && n.dataset.pluginCss === m[1]) ?? null
      }
      return null
    },
    querySelectorAll() {
      return []
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    _listeners: listeners,
  }
}

function fakeLocalStorage(initial = {}) {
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

/** The client persists prefs through the global `localStorage`; swap in a fake. */
function installLocalStorage(storage) {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true })
  return () => {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev)
    else delete globalThis.localStorage
  }
}

function loadDesktopRealReact() {
  const candidates = [
    process.env.DSH_NODE_MODULES
      ? join(process.env.DSH_NODE_MODULES, '@deepseek-ai/dsh-client-ui-react/lib')
      : '',
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-react/lib',
  ].filter(Boolean)

  for (const reactDir of candidates) {
    if (!existsSync(join(reactDir, 'client.react.js'))) continue
    const chunks = {}
    const prevWin = globalThis.window
    const prevLoader = globalThis.__ModuleLoader__
    try {
      globalThis.window = globalThis
      globalThis.__ModuleLoader__ = {
        load(entry) {
          chunks[entry.chunk || entry.id] = entry
        },
      }
      for (const f of ['client.rolldown-runtime.js', 'client.react.js', 'client.react-jsx-runtime.js']) {
        new Function(readFileSync(join(reactDir, f), 'utf8'))()
      }
      const cache = {}
      const loadChunk = (name) => {
        const key = name.replace(/^\.\//, '')
        if (!cache[key]) cache[key] = chunks[key].factory((dep) => loadChunk(dep))
        return cache[key]
      }
      const reactMod = loadChunk('client.react.js')
      const jsxMod = loadChunk('client.react-jsx-runtime.js')
      return { React: reactMod, JsxRuntime: jsxMod, source: 'DSH Desktop React ' + reactMod.version }
    } finally {
      globalThis.window = prevWin
      globalThis.__ModuleLoader__ = prevLoader
    }
  }
  return null
}

/**
 * Lightweight, zero-dependency React-compatible virtual tree runtime with
 * synchronous hook stubs (`useState`, `useMemo`, `useRef`, `useId`, `useEffect`)
 * so compiled `lib/client.js` components can be rendered and tree-queried cleanly
 * inside pure Node / Electron without jsdom or external npm packages.
 */
function createVirtualReactRuntime() {
  const Fragment = Symbol('Fragment')
  let idCounter = 0

  function createElement(type, props, ...children) {
    const flatChildren = children.length === 1 ? children[0] : children.length > 1 ? children : props?.children
    return {
      $$typeof: Symbol.for('react.transitional.element'),
      type,
      props: { ...(props || {}), ...(flatChildren !== undefined ? { children: flatChildren } : {}) },
    }
  }

  function jsx(type, props, key) {
    return {
      $$typeof: Symbol.for('react.transitional.element'),
      type,
      key,
      props: props || {},
    }
  }

  const React = {
    version: '19.3.1-test',
    Fragment,
    createElement,
    useId: () => `sky-uid-${++idCounter}`,
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useMemo: (fn) => fn(),
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
  }
  const JsxRuntime = { Fragment, jsx, jsxs: jsx }
  return { React, JsxRuntime }
}

function renderTree(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderTree).filter((x) => x !== null)
  if (typeof node === 'object' && 'type' in node) {
    if (typeof node.type === 'function') {
      return renderTree(node.type(node.props || {}))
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

function findAll(tree, predicate, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) {
    for (const item of tree) findAll(item, predicate, out)
    return out
  }
  if (predicate(tree)) out.push(tree)
  if (Array.isArray(tree.children)) {
    for (const child of tree.children) findAll(child, predicate, out)
  }
  return out
}

function textContentOf(tree) {
  if (tree === null || tree === undefined) return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textContentOf).join(' ')
  if (typeof tree === 'object' && Array.isArray(tree.children)) {
    return tree.children.map(textContentOf).join(' ')
  }
  return ''
}

function loadClientBundleWith({ React, JsxRuntime, doc }) {
  const clientCode = readFileSync(join(pluginDir, 'lib/client.js'), 'utf8')
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  let loadedEntry = null

  const winListeners = new Map()
  const mockWin = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: 'http://127.0.0.1:7080/' },
    __ModuleLoader__: {
      load(entry) {
        loadedEntry = entry
      },
    },
    addEventListener(type, fn, capture) {
      if (capture) type += ':capture'
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn, capture) {
      if (capture) type += ':capture'
      winListeners.get(type)?.delete(fn)
    },
    dispatchKey(event, consumedByForm = false) {
      let stopped = false
      event.stopPropagation = () => { stopped = true }
      for (const fn of [...(winListeners.get('keydown:capture') || [])]) fn(event)
      if (stopped || consumedByForm) return
      for (const fn of [...(winListeners.get('keydown') || [])]) fn(event)
    },
    _listeners: winListeners,
  }

  globalThis.window = mockWin
  globalThis.document = doc

  try {
    new Function(clientCode)()
    assert.ok(loadedEntry, 'lib/client.js must call window.__ModuleLoader__.load')
    assert.equal(loadedEntry.id, PKG_NAME)
    assert.equal(
      doc.head.children.length,
      0,
      '<style> must NOT be injected at script eval time before factory(require) executes',
    )

    const requireFn = (id) => {
      if (id === 'react') return React
      if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return JsxRuntime
      throw new Error(`Unexpected external client require: ${id}`)
    }
    const exportsObj = loadedEntry.factory(requireFn)
    return {
      exportsObj,
      mockWin,
      invokeFactoryAgain: () => loadedEntry.factory(requireFn),
      restoreGlobals: () => {
        globalThis.window = prevWin
        globalThis.document = prevDoc
      },
    }
  } catch (err) {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    throw err
  }
}

// ============================================================================
// 1. Locale Parity & Bundle Purity
// ============================================================================

test('Locale en/zh 100% key parity & lib/client.js purity checks', () => {
  const en = JSON.parse(readFileSync(join(pluginDir, 'locale/en.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(join(pluginDir, 'locale/zh.json'), 'utf8'))

  const enKeys = flattenKeys(en)
  const zhKeys = flattenKeys(zh)
  assert.deepEqual(enKeys, zhKeys, 'en.json and zh.json must have 100% identical keys')
  const missing = []
  const expectKey = (k, where) => {
    if (typeof en.ui[k] !== 'string' || !en.ui[k].trim()) missing.push(`en.json: ${k} (${where})`)
    if (typeof zh.ui[k] !== 'string' || !zh.ui[k].trim()) missing.push(`zh.json: ${k} (${where})`)
  }
  // Every key the client uses has a translation (no English fallbacks leak into zh):
  // the fallback copy table AND every literal / templated key anywhere in src/client.
  const sources = listSourceFiles(join(pluginDir, 'src/client'))
  assert.ok(sources.some((f) => f.endsWith('companion/Launcher.tsx')), 'scan covers the launcher')
  const copySrc = readFileSync(join(pluginDir, 'src/client/companion/copy.ts'), 'utf8')
  const copyKeys = [...copySrc.matchAll(/'(companion\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1])
  assert.ok(copyKeys.length > 40)
  for (const k of copyKeys) expectKey(k, 'copy.ts')
  // Templated keys (`companion.chip.${issue}`) expand over their known value sets;
  // a new template prefix fails here until it is listed.
  const TEMPLATED = {
    'companion.step.${}': ['executed', 'simulated', 'denied', 'error', 'pending'],
    'companion.settings.mode.${}': ['background', 'drive', 'dryRun'],
    'companion.settings.mode.${}Hint': ['background', 'drive', 'dryRun'],
    'companion.panel.${}': ['sessions', 'models', 'conversation', 'terminals', 'files', 'approvals'],
    'companion.risk.${}': ['low', 'medium', 'high'],
    'companion.chip.${}': ['noKey', 'plannerOffline', 'computerAccess', 'bridgePaused'],
    // describeAction: one plain key per action kind (decide_approval only has .allow / .reject).
    'companion.act.${}': [
      'list_workspaces', 'list_sessions', 'create_session', 'rename_session', 'fork_session', 'list_models',
      'list_schedules', 'get_schedule', 'create_schedule', 'update_schedule', 'delete_schedule',
      'list_plugins', 'install_plugin', 'set_plugin_enabled',
      'list_skills', 'get_skill',
      'select_model', 'send_prompt', 'get_session_state', 'get_session_events', 'get_latest_result',
      'wait_session_idle', 'cancel_session', 'list_files', 'read_file', 'search_files', 'stat_file',
      'list_terminals', 'create_terminal', 'read_terminal', 'write_terminal', 'close_terminal',
      'list_pending_approvals', 'set_approval_policy', 'ui_refresh_dom', 'ui_scroll', 'ui_read', 'ui_select',
      // Computer use outside DSH.
      'computer_apps', 'computer_windows', 'computer_open_app', 'computer_look', 'computer_click', 'computer_type',
      'computer_hover', 'computer_select_text', 'computer_drag',
      'computer_screenshot',
      'computer_key', 'computer_set_value', 'computer_scroll', 'computer_menu', 'computer_clipboard',
    ],
  }
  // Every computer_* action kind the host can plan has its own description.
  const hostTypes = readFileSync(join(pluginDir, 'src/host/types.ts'), 'utf8')
  const computerKinds = [...new Set([...hostTypes.matchAll(/'(computer_[a-z_]+)'/g)].map((m) => m[1]))]
  assert.ok(computerKinds.length >= 11, 'found the host computer_* kinds')
  for (const k of computerKinds) {
    assert.ok(TEMPLATED['companion.act.${}'].includes(k), `describeAction table lacks host kind ${k}`)
  }
  // Variants built from a key held in a variable (`${key}.with`) are invisible to the scan below.
  for (const k of ['create_session', 'rename_session', 'select_model', 'send_prompt', 'list_files', 'read_file',
    'search_files', 'stat_file', 'write_terminal', 'set_approval_policy',
    'computer_apps', 'computer_open_app', 'computer_look', 'computer_key', 'computer_menu']) {
    expectKey(`companion.act.${k}.with`, 'model.ts describeAction')
  }
  expectKey('companion.act.decide_approval.allow', 'model.ts describeAction')
  expectKey('companion.act.decide_approval.reject', 'model.ts describeAction')
  // Computer use: variants, summary-derived lines, policy reasons, fixable failures.
  for (const k of [
    'companion.act.computer_click.double', 'companion.act.computer_click.right',
    'companion.act.computer_click.on', 'companion.act.computer_click.double.on', 'companion.act.computer_click.right.on',
    'companion.act.computer_type.into', 'companion.act.computer_set_value.on', 'companion.act.computer_look.in',
    'companion.act.computer_scroll.up', 'companion.act.computer_scroll.down', 'companion.act.computer_scroll.left',
    'companion.act.computer_scroll.right',
    'companion.confirm.why.computerTerminal', 'companion.confirm.why.computerSensitive',
    'companion.confirm.why.computerCommit', 'companion.confirm.why.computerPassword', 'companion.confirm.why.shortcut',
    'companion.confirm.why.shortcutQuit', 'companion.confirm.why.shortcutDelete', 'companion.confirm.why.shortcutForceQuit',
    'companion.confirm.why.shortcutLock', 'companion.confirm.why.shortcutLogout',
    'companion.done.incomplete', 'companion.done.stuck', 'companion.chip.computerAccess', 'companion.chip.computerAccessHint',
    'companion.computer.noPermission', 'companion.computer.off', 'companion.computer.noProvider',
    'companion.computer.unavailable',
  ]) {
    expectKey(k, 'computer use')
  }
  let literalCount = 0
  for (const file of sources) {
    const src = readFileSync(file, 'utf8')
    const rel = file.slice(pluginDir.length + 1)
    for (const m of src.matchAll(/(['"`])(companion\.[A-Za-z0-9_.]*[A-Za-z0-9_])\1/g)) {
      literalCount++
      expectKey(m[2], rel)
    }
    for (const m of src.matchAll(/`(companion\.[A-Za-z0-9_.]*)\$\{[^}]+\}([A-Za-z0-9_.]*)`/g)) {
      const shape = `${m[1]}\${}${m[2]}`
      assert.ok(shape in TEMPLATED, `${rel}: unknown templated locale key ${shape}; add its values to TEMPLATED`)
      for (const v of TEMPLATED[shape]) expectKey(`${m[1]}${v}${m[2]}`, rel)
    }
  }
  assert.ok(literalCount > 40, 'the scan found the client\'s locale keys')
  assert.deepEqual(missing, [], 'every companion.* key used in src/client is translated')
  for (const k of ['companion.launcher.show', 'companion.launcher.hide', 'companion.hide', 'companion.chip.progress', 'companion.chip.thinking', 'companion.done.decider']) {
    expectKey(k, 'redesign')
  }
  assert.deepEqual(missing, [])
  // Placeholders survive translation (e.g. {count} / {time} in the progress chip).
  const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
  for (const k of enKeys.filter((k) => k.startsWith('ui.companion.'))) {
    const key = k.slice(3)
    assert.deepEqual(placeholders(zh.ui[key]), placeholders(en.ui[key]), `placeholder mismatch in zh.json ${key}`)
  }
  assert.equal(en.meta.detail, 'docs/DETAIL.md')
  assert.equal(zh.meta.detail, 'docs/DETAIL.zh.md')
  assert.equal(existsSync(join(pluginDir, en.meta.detail)), true)
  assert.equal(existsSync(join(pluginDir, zh.meta.detail)), true)

  const clientCode = readFileSync(join(pluginDir, 'lib/client.js'), 'utf8')
  assert.equal(clientCode.includes('SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED'), false)
  assert.equal(/['"`]\/api\/[A-Za-z0-9._-]+/.test(clientCode), false, 'client must use document-relative api/... paths')
})

function hexHueSat(hex) {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  if (d === 0) return { hue: null, sat: 0 }
  let hue
  if (max === r) hue = ((g - b) / d) % 6
  else if (max === g) hue = (b - r) / d + 2
  else hue = (r - g) / d + 4
  hue = (hue * 60 + 360) % 360
  const l = (max + min) / 2
  return { hue, sat: d / (1 - Math.abs(2 * l - 1)) }
}

test('Brand is blue: sky/accent tokens ship in lib/client.js and no purple remains', () => {
  const clientCode = readFileSync(join(pluginDir, 'lib/client.js'), 'utf8')
  const tokens = {}
  for (const m of clientCode.matchAll(/--(sky-ink-[123]|sky-accent):\s*(#[0-9a-fA-F]{3,6})\b/g)) tokens[m[1]] = m[2]
  assert.deepEqual(Object.keys(tokens).sort(), ['sky-accent', 'sky-ink-1', 'sky-ink-2', 'sky-ink-3'])
  for (const [name, hex] of Object.entries(tokens)) {
    const { hue, sat } = hexHueSat(hex)
    assert.ok(hue !== null && hue >= 190 && hue <= 235 && sat > 0.5, `--${name} ${hex} must be a saturated blue (hue ${hue})`)
  }
  assert.equal(/purple|violet|magenta/i.test(readFileSync(join(pluginDir, 'src/client/brand/tokens.css'), 'utf8')), false)
  // Every coloured (non-grey) hex in the plugin icon sits in the blue range too.
  const icon = readFileSync(join(pluginDir, 'icon.svg'), 'utf8')
  const coloured = [...icon.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((m) => m[0]).filter((hex) => hexHueSat(hex).sat > 0.15)
  assert.ok(coloured.length > 0)
  for (const hex of coloured) {
    const { hue } = hexHueSat(hex)
    assert.ok(hue >= 190 && hue <= 235, `icon.svg colour ${hex} is not blue (hue ${hue.toFixed(0)})`)
  }
})

// ============================================================================
// 2. Real DSH React ModuleLoader + HMR <style> + 4 Slots + Double-Esc Killswitch
// ============================================================================

test('lib/client.js loads via window.__ModuleLoader__ against real DSH React, registers the bubble slot, handles Double-Esc & disposes cleanly', async () => {
  const realReact = loadDesktopRealReact()
  const runtime = realReact ?? createVirtualReactRuntime()
  const doc = createFakeHeadDocument()

  const { exportsObj: clientPlugin, mockWin, invokeFactoryAgain, restoreGlobals } = loadClientBundleWith({
    React: runtime.React,
    JsxRuntime: runtime.JsxRuntime,
    doc,
  })

  const storage = fakeLocalStorage()
  const restoreStorage = installLocalStorage(storage)
  const prevFetch = globalThis.fetch
  const fetchCalls = []
  let activeRunsForPoll = [
    {
      id: 'run-live-1',
      text: 'Test live run',
      mode: 'background',
      requestedMode: 'background',
      autoConfirm: false,
      maxTurns: 4,
      status: 'running',
      buddyState: 'working',
      turn: 1,
      startedAt: Date.now(),
      steps: [],
    },
  ]

  globalThis.fetch = async (url, init = {}) => {
    const path = String(url)
    assert.equal(path.startsWith('/api/'), false, `client fetch must be document-relative, got: ${path}`)
    fetchCalls.push({ path, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined })
    if (path.startsWith('api/skydrive/status')) {
      return Response.json({ ok: true, status: { pluginName: PKG_NAME, buddyState: 'working', settings: { defaultMode: 'live', runStyle: 'drive' }, planner: { reachable: true, hasApiKey: true, model: 'demo-planner' } } })
    }
    if (path.startsWith('api/skydrive/snapshot')) {
      return Response.json({ ok: true, snapshot: { capturedAt: Date.now(), workspaces: [], sessions: [], models: { routableProviders: [], groups: [], failures: [] }, terminals: [], pendingApprovals: [], capabilities: {} }, uiSnapshot: null, pendingApprovals: [], approvalHistory: [] })
    }
    if (path === 'api/skydrive/runs/pause') {
      const { runId, reason } = JSON.parse(init.body)
      return Response.json({ ok: true, run: { id: runId, requestedMode: 'drive', status: 'running',
        paused: reason === 'resume' ? undefined : reason, steps: [], startedAt: Date.now() } })
    }
    if (path.startsWith('api/skydrive/runs/stop')) {
      activeRunsForPoll = activeRunsForPoll.map((r) => ({ ...r, status: 'stopped', buddyState: 'paused' }))
      return Response.json({ ok: true, stopped: true, run: activeRunsForPoll[0] })
    }
    if (path.startsWith('api/skydrive/runs')) {
      return Response.json({ ok: true, runs: activeRunsForPoll })
    }
    if (path.startsWith('api/skydrive/voice/judge')) {
      return Response.json({
        ok: true,
        result: {
          addressed: 0.92,
          intentReady: 0.91,
          shouldStart: true,
          backend: 'systemone:demo-decider',
          latencyMs: 110,
        },
      })
    }
    if (path.startsWith('api/skydrive/ui-bridge/snapshot')) {
      return Response.json({ ok: true, receivedAt: Date.now(), elementCount: 0 })
    }
    if (path.startsWith('api/skydrive/ui-bridge/poll')) {
      return Response.json({ ok: true, commands: [], serverTime: Date.now() })
    }
    return Response.json({ ok: true })
  }

  try {
    // Verify HMR-tagged <style>
    assert.equal(doc.head.children.length, 1)
    assert.equal(doc.head.children[0].dataset.plugin, PKG_NAME)
    assert.equal(doc.head.children[0].dataset.pluginCss, `${PKG_NAME}/client.css`)
    const css = doc.head.children[0].textContent
    for (const needle of ['.sky-cmp-dock', '.sky-cmp-pill', '.sky-launcher', '.sky-cmp-entry', '--sky-ink-1', '--sky-accent']) {
      assert.ok(css.includes(needle), `bundled CSS must contain ${needle}`)
    }

    // Deduplication check on second factory invocation
    invokeFactoryAgain()
    assert.equal(doc.head.children.length, 1, 'style tag must not duplicate across factory invocations')

    // Cordis client export shape
    assert.equal('default' in clientPlugin, false)
    assert.equal(clientPlugin.name, 'skydrive-client')
    assert.deepEqual(clientPlugin.inject, ['slots', 'locale'])
    assert.equal(typeof clientPlugin.apply, 'function')

    // Mount into REAL Cordis Context WITHOUT `layout` to confirm ReflectService safety
    const ctx = new Context()
    const registeredSlots = new Map()
    const registeredLocales = new Map()
    const selectedPanels = []

    class MockSlotsService extends Service {
      constructor(c) {
        super(c, 'slots', true)
      }
      inject(_name, factory) {
        return factory()
      }
      register(options, component) {
        const key = `${options.name}:${options.id || options.key || 'default'}`
        registeredSlots.set(key, { options, component })
        return () => {
          registeredSlots.delete(key)
        }
      }
    }

    class MockLocaleService extends Service {
      constructor(c) {
        super(c, 'locale', true)
      }
      register(ns, dicts) {
        registeredLocales.set(ns, dicts)
        return () => {
          registeredLocales.delete(ns)
        }
      }
      bind(ns) {
        return (key) => registeredLocales.get(ns)?.en?.[key] ?? key
      }
    }

    ctx.plugin(MockSlotsService)
    ctx.plugin(MockLocaleService)
    await new Promise((r) => setTimeout(r, 15))

    const fiber = ctx.plugin(clientPlugin)
    await new Promise((r) => setTimeout(r, 25))

    // Two seats: the pill floating over the window, and the launcher in the sidebar footer.
    assert.deepEqual([...registeredSlots.keys()].sort(), [
      'shell.overlay:skydrive-companion',
      'sidebar.footer.action:skydrive-launcher',
    ])
    assert.ok(registeredLocales.has('skydrive'))

    const overlayEntry = registeredSlots.get('shell.overlay:skydrive-companion')
    const launcherEntry = registeredSlots.get('sidebar.footer.action:skydrive-launcher')
    for (const entry of [overlayEntry, launcherEntry]) {
      assert.equal(entry.options.locale, 'skydrive')
      assert.equal(typeof entry.options.order, 'number')
      assert.equal(typeof entry.component, 'function')
    }
    assert.equal(overlayEntry.component.name, 'SkyDriveCompanion')
    assert.equal(launcherEntry.component.name, 'SkyDriveLauncher')
    // Real React element creation check when real DSH React is loaded
    if (realReact) {
      // Hook-using components must be instantiated via createElement, never called directly.
      for (const entry of [overlayEntry, launcherEntry]) {
        const el = runtime.React.createElement(entry.component, {})
        assert.equal(el.$$typeof, Symbol.for('react.transitional.element'))
      }
    }

    // Zero raw ctx props in the slot inject(); both seats share one store + action surface.
    const overlayInjected = overlayEntry.options.inject()
    assert.equal('ctx' in overlayInjected, false)
    assert.equal('openWorkbench' in overlayInjected.actions, false)
    const launcherInjected = launcherEntry.options.inject()
    assert.equal('ctx' in launcherInjected, false)
    assert.equal(launcherInjected.hooks.state, overlayInjected.hooks.state)
    assert.equal(launcherInjected.actions, overlayInjected.actions)
    for (const name of ['togglePopover', 'setPopoverOpen', 'setLauncherMounted', 'startTask', 'stopActiveRun']) {
      assert.equal(typeof overlayInjected.actions[name], 'function', `actions.${name}`)
    }

    // actions.judgeVoice calls document-relative POST api/skydrive/voice/judge
    const voiceJudgment = await overlayInjected.actions.judgeVoice('SkyDrive list all models', 'sess-99')
    assert.equal(voiceJudgment.shouldStart, true)
    assert.equal(voiceJudgment.backend, 'systemone:demo-decider')
    assert.ok(fetchCalls.some((c) => c.path === 'api/skydrive/voice/judge' && c.method === 'POST'))

    // Ctrl+Space toggles the pill and persists it; Cmd+Space belongs to the OS.
    const store = overlayInjected.hooks.state
    assert.equal(store.getSnapshot().mode, 'drive', 'the menu reflects the configured drive mode on first use')
    assert.equal(store.getSnapshot().popoverOpen, false)
    assert.equal(store.getSnapshot().launcherMounted, false)
    assert.equal(store.getSnapshot().watchedRunIds.includes('run-live-1'), true, 'live runs seen by a poll are watched')
    mockWin.dispatchKey({ code: 'Space', ctrlKey: false, altKey: false, metaKey: true, preventDefault() {} })
    assert.equal(store.getSnapshot().popoverOpen, false)
    let prevented = false
    mockWin.dispatchKey({ code: 'Space', ctrlKey: true, altKey: false, metaKey: false, preventDefault: () => (prevented = true) })
    assert.equal(store.getSnapshot().popoverOpen, true)
    assert.equal(prevented, true)
    assert.equal(JSON.parse(storage.getItem('skydrive.prefs.v1')).popoverOpen, true)

    // setLauncherMounted is idempotent (no store churn on repeated announcements).
    let notifications = 0
    const unsub = store.subscribe(() => notifications++)
    overlayInjected.actions.setLauncherMounted(true)
    overlayInjected.actions.setLauncherMounted(true)
    assert.equal(store.getSnapshot().launcherMounted, true)
    assert.equal(notifications, 1)
    unsub()

    const realNow = Date.now
    let clock = realNow()
    Date.now = () => clock
    try {
      // A single Esc pressed elsewhere in DSH belongs to DSH: the pill stays.
      doc.activeElement = { closest: () => null }
      mockWin.dispatchKey({ key: 'Escape', preventDefault() {} })
      assert.equal(store.getSnapshot().popoverOpen, true)
      doc.activeElement = null
      clock += 1500
      mockWin.dispatchKey({ key: 'Escape', preventDefault() {} })
      assert.equal(store.getSnapshot().popoverOpen, true, 'no focused element: still not ours')

      // With focus inside the dock, a single Esc hides the pill (and persists it).
      doc.activeElement = { closest: (sel) => (sel === '.sky-cmp-dock' ? {} : null) }
      clock += 1500
      mockWin.dispatchKey({ key: 'Escape', preventDefault() {} })
      assert.equal(store.getSnapshot().popoverOpen, false)
      assert.equal(JSON.parse(storage.getItem('skydrive.prefs.v1')).popoverOpen, false)
      assert.equal(fetchCalls.some((c) => c.path === 'api/skydrive/runs/stop'), false, 'single Esc never stops a run')

      // An IME cancellation or holding Esc is not a second keypress.
      clock += 400
      mockWin.dispatchKey({ key: 'Escape', isComposing: true, preventDefault() {} })
      mockWin.dispatchKey({ key: 'Escape', repeat: true, preventDefault() {} })
      assert.equal(fetchCalls.some((c) => c.path === 'api/skydrive/runs/stop'), false)
      // The form handles the first press itself and stops propagation.
      clock += 1500
      mockWin.dispatchKey({ key: 'Escape', preventDefault() {} }, true)
      clock += 400
      mockWin.dispatchKey({ key: 'Escape', preventDefault() {} }, true)
    } finally {
      Date.now = realNow
    }
    await new Promise((r) => setTimeout(r, 20))
    const stopCall = fetchCalls.find((c) => c.path === 'api/skydrive/runs/stop')
    assert.ok(stopCall, 'Double-Esc within 1s must invoke POST api/skydrive/runs/stop')
    assert.equal(stopCall.body.runId, 'run-live-1')

    const takeOver = (isTrusted, insidePill) => {
      const event = { type: 'pointerdown', isTrusted, target: { closest: () => insidePill ? {} : null } }
      for (const fn of mockWin._listeners.get('pointerdown:capture')) fn(event)
    }
    const stops = () => fetchCalls.filter((c) => c.path === 'api/skydrive/runs/stop')
    const putRun = (mode) => store.update((s) => ({
      ...s, runs: [{ ...s.runs[0], id: 'run-input', status: 'running', requestedMode: mode }],
    }))
    putRun('background')
    takeOver(true, false)
    putRun('drive')
    takeOver(true, true)
    takeOver(false, false)
    assert.equal(stops().length, 1, 'background, pill input and synthetic clicks leave the run alone')
    const move = () => {
      for (const fn of mockWin._listeners.get('pointermove:capture')) {
        fn({ type: 'pointermove', isTrusted: true, target: { closest: () => null } })
      }
    }
    move()
    move()
    await new Promise((r) => setImmediate(r))
    assert.equal(store.getSnapshot().runs[0].paused, 'pointer')
    assert.equal(fetchCalls.filter(c => c.path === 'api/skydrive/runs/pause').length, 1)
    await overlayInjected.actions.startTask('暂停一下')
    assert.equal(store.getSnapshot().runs[0].paused, 'manual')
    takeOver(true, false)
    assert.equal(stops().length, 1, 'manual pause lets the user operate the page')
    await overlayInjected.actions.startTask('继续')
    assert.equal(store.getSnapshot().runs[0].paused, undefined)
    await overlayInjected.actions.startTask('继续')
    store.update(s => ({ ...s, runs: [{ ...s.runs[0], status: 'waiting_confirm' }] }))
    await overlayInjected.actions.startTask('暂停一下')
    await overlayInjected.actions.startTask('继续')
    assert.equal(stops().length, 1, 'repeat resume or a pending confirmation must not replace a run')
    putRun('drive')
    assert.equal(fetchCalls.some(c => c.path === 'api/skydrive/run'), false)
    takeOver(true, false)
    assert.equal(stops().at(-1).body.runId, 'run-input')
    await new Promise((r) => setImmediate(r))

    // A stop or replacement may arrive before POST /run returns its id.
    const old = Promise.withResolvers()
    const baseFetch = globalThis.fetch
    const modes = []
    const sent = []
    overlayInjected.actions.setActionSpeed('balanced')
    assert.equal(JSON.parse(storage.getItem('skydrive.prefs.v1')).actionSpeed, 'balanced')
    globalThis.fetch = async (path, init) => {
      if (path !== 'api/skydrive/run') return baseFetch(path, init)
      modes.push(JSON.parse(init.body).mode)
      sent.push(JSON.parse(init.body))
      const id = JSON.parse(init.body).text
      if (id === 'old') await old.promise
      return Response.json({ run: { id, text: id, status: 'running', steps: [], startedAt: Date.now() } })
    }
    store.update((s) => ({ ...s, runs: [] }))
    const first = overlayInjected.actions.startTask('old')
    overlayInjected.actions.setMode('background')
    await overlayInjected.actions.refreshAll()
    assert.equal(store.getSnapshot().mode, 'background', 'the user choice survives a status refresh')
    store.update((s) => ({ ...s, runs: [] }))
    await overlayInjected.actions.startTask('replacement')
    assert.deepEqual(modes, ['drive', 'background'])
    assert.equal(sent[0].actionSpeed, 'balanced')
    old.resolve()
    await first
    assert.equal(store.getSnapshot().runs[0].id, 'replacement')
    assert.equal(stops().at(-1).body.runId, 'old', 'the superseded run is stopped on acknowledgement')
    store.update((s) => ({ ...s, runs: [] }))
    const starting = overlayInjected.actions.startTask('takeover', { mode: 'drive' })
    takeOver(true, false)
    await starting
    assert.equal(stops().at(-1).body.runId, 'takeover', 'user input stops a drive even before the run id arrives')
    assert.equal(store.getSnapshot().busyAction, null)
    overlayInjected.actions.setAutoConfirm(true)
    await overlayInjected.actions.startTask('continuous', { voice: 'continuous' })
    assert.equal(sent.at(-1).origin, 'voice')
    assert.equal(sent.at(-1).autoConfirm, false)
    assert.equal(store.getSnapshot().autoConfirm, true, 'continuous input leaves the user preference alone')

    // Dispose cleans both slots, the locale, and the window keydown listener
    await fiber.dispose()
    assert.equal(registeredSlots.size, 0, 'both slots must unregister on dispose')
    assert.equal(registeredLocales.size, 0, 'locale must unregister on dispose')
    assert.equal(mockWin._listeners.get('keydown')?.size ?? 0, 0, 'keydown listener must detach on dispose')
    assert.equal(mockWin._listeners.get('keydown:capture')?.size ?? 0, 0)
    assert.equal(mockWin._listeners.get('pointerdown:capture')?.size ?? 0, 0)
    assert.equal(mockWin._listeners.get('wheel:capture')?.size ?? 0, 0)
    assert.equal(selectedPanels.length, 0)
  } finally {
    globalThis.fetch = prevFetch
    restoreStorage()
    restoreGlobals()
  }
})

// ============================================================================
// 3. The bubble renders through the real bundle
//    Detailed state coverage lives in test/companion.test.mjs.
// ============================================================================

test('Bundle renders both seats: fallback entry until the launcher mounts, launcher toggles the pill, prefs restore', async () => {
  const runtime = createVirtualReactRuntime()
  const doc = createFakeHeadDocument()
  // Persisted prefs from an earlier page: drive mode; junk values are ignored.
  const storage = fakeLocalStorage({
    'skydrive.prefs.v1': JSON.stringify({ popoverOpen: false, mode: 'drive', autoConfirm: 'yes' }),
  })
  const restoreStorage = installLocalStorage(storage)
  const { exportsObj: clientPlugin, restoreGlobals } = loadClientBundleWith({
    React: runtime.React,
    JsxRuntime: runtime.JsxRuntime,
    doc,
  })

  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({ ok: true, runs: [], commands: [] })
  let fiber = null
  const cls = (n) => String(n.props?.className ?? '')
  const byCls = (tree, c) => findAll(tree, (n) => cls(n).split(/\s+/).includes(c))

  try {
    const slots = new Map()
    const ctx = new Context()
    class SvcSlots extends Service {
      constructor(c) { super(c, 'slots', true) }
      inject(_n, fn) { return fn() }
      register(opts, comp) {
        slots.set(opts.name, { opts, comp })
        return () => slots.delete(opts.name)
      }
    }
    class SvcLocale extends Service {
      constructor(c) { super(c, 'locale', true) }
      register() { return () => {} }
      bind() { return (k) => k }
    }
    ctx.plugin(SvcSlots)
    ctx.plugin(SvcLocale)
    await new Promise((r) => setTimeout(r, 10))
    fiber = ctx.plugin(clientPlugin)
    await new Promise((r) => setTimeout(r, 10))

    assert.deepEqual([...slots.keys()].sort(), ['shell.overlay', 'sidebar.footer.action'])
    const overlay = slots.get('shell.overlay')
    const launcher = slots.get('sidebar.footer.action')
    const { hooks, actions } = overlay.opts.inject()
    const store = hooks.state
    const snap = () => store.getSnapshot()
    assert.equal(snap().mode, 'drive', 'persisted run mode is restored')
    assert.equal(snap().autoConfirm, false, 'non-boolean autoConfirm is ignored')
    assert.equal(snap().popoverOpen, false)

    const renderOverlay = () => renderTree(overlay.comp({ useState: (sel) => sel(snap()), actions }))
    const renderLauncher = () => renderTree(launcher.comp({ useState: (sel) => sel(snap()), actions }))

    // No launcher yet (sidebar hidden / older DSH): the overlay offers its own small entry.
    let tOverlay = renderOverlay()
    assert.equal(findAll(tOverlay, (n) => cls(n).includes('sky-overlay-root')).length, 1)
    assert.equal(byCls(tOverlay, 'sky-cmp-entry').length, 1)
    assert.equal(byCls(tOverlay, 'sky-cmp-pill').length, 0)

    // The launcher announces itself (its mount effect) -> the fallback entry goes away.
    actions.setLauncherMounted(true)
    tOverlay = renderOverlay()
    assert.equal(byCls(tOverlay, 'sky-cmp-entry').length, 0)
    assert.equal(byCls(tOverlay, 'sky-cmp-pill').length, 0)

    let tLauncher = renderLauncher()
    assert.equal(cls(tLauncher), 'sky-overlay-root sky-launcher-wrap')
    const btn = byCls(tLauncher, 'sky-launcher')[0]
    assert.equal(btn.props['aria-pressed'], false)
    btn.props.onClick()
    assert.equal(snap().popoverOpen, true)
    assert.equal(JSON.parse(storage.getItem('skydrive.prefs.v1')).popoverOpen, true)
    assert.equal(JSON.parse(storage.getItem('skydrive.prefs.v1')).mode, 'drive', 'other prefs are kept')
    tLauncher = renderLauncher()
    assert.equal(byCls(tLauncher, 'sky-launcher')[0].props['aria-pressed'], true)

    // Pill open: one composer pill, no entry. (No window.localStorage -> onboarding is skipped.)
    tOverlay = renderOverlay()
    assert.equal(byCls(tOverlay, 'sky-cmp-pill').length, 1)
    assert.equal(byCls(tOverlay, 'sky-cmp-input').length, 1)
    assert.equal(byCls(tOverlay, 'sky-cmp-entry').length, 0)

    // Launcher toggles it closed again; launcher unmount brings the fallback back.
    byCls(renderLauncher(), 'sky-launcher')[0].props.onClick()
    assert.equal(snap().popoverOpen, false)
    actions.setLauncherMounted(false)
    assert.equal(byCls(renderOverlay(), 'sky-cmp-entry').length, 1)

    // The fallback entry opens the pill too.
    byCls(renderOverlay(), 'sky-cmp-entry')[0].props.onClick()
    assert.equal(snap().popoverOpen, true)
  } finally {
    if (fiber) await fiber.dispose()
    globalThis.fetch = prevFetch
    restoreStorage()
    restoreGlobals()
  }
})

test('Persisted open pill comes back after a reload', async () => {
  const runtime = createVirtualReactRuntime()
  const storage = fakeLocalStorage({ 'skydrive.prefs.v1': JSON.stringify({ popoverOpen: true, mode: 'warp' }) })
  const restoreStorage = installLocalStorage(storage)
  const { exportsObj: clientPlugin, restoreGlobals } = loadClientBundleWith({
    React: runtime.React,
    JsxRuntime: runtime.JsxRuntime,
    doc: createFakeHeadDocument(),
  })
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json({ ok: true, runs: [], commands: [] })
  let fiber = null
  try {
    let injected = null
    const ctx = new Context()
    class SvcSlots extends Service {
      constructor(c) { super(c, 'slots', true) }
      inject(_n, fn) { return fn() }
      register(opts) {
        if (opts.name === 'shell.overlay') injected = opts.inject()
        return () => {}
      }
    }
    class SvcLocale extends Service {
      constructor(c) { super(c, 'locale', true) }
      register() { return () => {} }
      bind() { return (k) => k }
    }
    ctx.plugin(SvcSlots)
    ctx.plugin(SvcLocale)
    await new Promise((r) => setTimeout(r, 10))
    fiber = ctx.plugin(clientPlugin)
    await new Promise((r) => setTimeout(r, 10))
    const snap = injected.hooks.state.getSnapshot()
    assert.equal(snap.popoverOpen, true)
    assert.equal(snap.mode, 'drive', 'unknown modes fall back to the default')
  } finally {
    if (fiber) await fiber.dispose()
    globalThis.fetch = prevFetch
    restoreStorage()
    restoreGlobals()
  }
})

// ============================================================================
// 4. Hybrid-C DOM Bridge Password Masking & Dispose Cleanup
// ============================================================================

test('Hybrid-C DOM Bridge: redacts passwords/secrets, blocks ui_type on passwords, executes ui_click/ui_type & cleans timers on dispose', async () => {
  const { createClientDomBridge, executeUiBridgeCommand, scanDomSnapshot } = await import(
    '../src/client/dom-bridge.ts'
  )

  // Minimal DOM element classes for Node without jsdom
  class FakeElement {
    constructor(tag, opts = {}) {
      this.tagName = tag.toUpperCase()
      this.id = opts.id || ''
      this.type = opts.type || ''
      this.name = opts.name || ''
      this.autocomplete = opts.autocomplete || ''
      this.value = opts.value || ''
      this.textContent = opts.text || ''
      this.attrs = opts.attrs || {}
      this.dataset = opts.dataset || {}
      this.inOverlay = Boolean(opts.inOverlay)
      this.isConnected = true
      this.clicked = false
      this.focused = false
      this.events = []
      this._rect = opts.rect || { left: 20, top: 30, width: 120, height: 32, right: 140, bottom: 62 }
    }
    getAttribute(k) {
      return this.attrs[k] ?? null
    }
    closest(sel) {
      return sel === '.sky-overlay-root' && this.inOverlay ? this : null
    }
    getBoundingClientRect() {
      return this._rect
    }
    focus() {
      this.focused = true
    }
    click() {
      this.clicked = true
    }
    dispatchEvent(ev) {
      this.events.push(ev.type)
      return true
    }
  }
  class FakeInputElement extends FakeElement {
    constructor(opts) {
      super('input', opts)
    }
  }
  class FakeTextAreaElement extends FakeElement {}
  class FakeSelectElement extends FakeElement {}

  const pwInput = new FakeInputElement({ id: 'pw', type: 'password', value: 'TOP-SECRET-PASS' })
  const apiKeyInput = new FakeInputElement({ id: 'key', type: 'text', name: 'api_key', value: 'sk-secret-123' })
  const normalInput = new FakeInputElement({ id: 'search', type: 'text', value: 'hello world', attrs: { placeholder: 'Search' } })
  const overlayBtn = new FakeElement('button', { id: 'sky-btn', text: 'Overlay', inOverlay: true })
  const actionBtn = new FakeElement('button', { id: 'send-btn', text: 'Send' })
  actionBtn.matches = (selector) => selector === ':hover'
  actionBtn.attrs['aria-expanded'] = 'false'
  actionBtn.attrs['aria-pressed'] = 'true'

  const allNodes = [pwInput, apiKeyInput, normalInput, overlayBtn, actionBtn]

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    HTMLElement: globalThis.HTMLElement,
    fetch: globalThis.fetch,
  }

  globalThis.HTMLInputElement = FakeInputElement
  globalThis.HTMLTextAreaElement = FakeTextAreaElement
  globalThis.HTMLSelectElement = FakeSelectElement
  globalThis.HTMLElement = FakeElement
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: 'http://127.0.0.1:7080/' },
    HTMLInputElement: FakeInputElement,
    HTMLTextAreaElement: FakeTextAreaElement,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  }
  globalThis.document = {
    title: 'DSH Web',
    body: {},
    documentElement: {},
    querySelectorAll: () => allNodes,
    querySelector: (sel) => allNodes.find((n) => `#${n.id}` === sel) ?? null,
  }
  globalThis.fetch = async () => Response.json({ ok: true, receivedAt: Date.now(), elementCount: 0, commands: [] })

  try {
    const { snapshot, elementMap } = scanDomSnapshot({ activePanel: 'skydrive' })
    // Overlay button excluded; 4 visible non-overlay controls remain
    assert.equal(snapshot.elements.length, 4)
    assert.equal(snapshot.elements.some((e) => e.selector === '#sky-btn'), false, '.sky-overlay-root must be excluded')

    const pwEl = snapshot.elements.find((e) => e.selector === '#pw')
    const keyEl = snapshot.elements.find((e) => e.selector === '#key')
    const searchEl = snapshot.elements.find((e) => e.selector === '#search')
    assert.equal(pwEl.valuePreview, undefined, 'password input valuePreview MUST be redacted')
    assert.equal(keyEl.valuePreview, undefined, 'api_key input valuePreview MUST be redacted')
    assert.equal(searchEl.valuePreview, 'hello world')

    // Refuse ui_type on password input
    const pwTypeRes = executeUiBridgeCommand(
      { id: 'c1', kind: 'ui_type', args: { selector: '#pw', text: 'hack' }, createdAt: Date.now() },
      elementMap,
      {},
    )
    assert.equal(pwTypeRes.ok, false)
    assert.match(pwTypeRes.summary, /Refused to type into sensitive password field/)

    // Allow ui_type on normal input
    const okTypeRes = await executeUiBridgeCommand(
      { id: 'c2', kind: 'ui_type', args: { selector: '#search', text: 'updated' }, createdAt: Date.now() },
      elementMap,
      {},
    )
    assert.equal(okTypeRes.ok, true)
    assert.equal(okTypeRes.data.valueMatches, true)
    assert.equal(normalInput.value, 'updated')
    assert.deepEqual(normalInput.events, ['input', 'change'])

    // Click button + target rect notification
    let gotRect = null
    const clickRes = executeUiBridgeCommand(
      { id: 'c3', kind: 'ui_click', args: { selector: '#send-btn' }, createdAt: Date.now() },
      elementMap,
      { onTargetRect: (r) => { gotRect = r } },
    )
    assert.equal(clickRes.ok, true)
    assert.equal(actionBtn.clicked, true)
    assert.deepEqual(gotRect, { x: 20, y: 30, width: 120, height: 32 })

    const sendId = snapshot.elements.find((e) => e.selector === '#send-btn').id
    assert.equal(snapshot.hoveredId, sendId)
    const pointed = snapshot.elements.find(el => el.id === sendId)
    assert.equal(pointed.expanded, false)
    assert.equal(pointed.checked, true)
    actionBtn.attrs['aria-pressed'] = 'false'
    actionBtn.clicked = false
    const switched = executeUiBridgeCommand(
      { id: 'changed-state', kind: 'ui_click', args: { id: sendId, expectedChecked: true }, createdAt: Date.now() },
      elementMap, {},
    )
    assert.equal(switched.ok, false)
    assert.equal(actionBtn.clicked, false)
    const other = new FakeElement('button', { id: 'create', text: 'Create' })
    allNodes.splice(allNodes.indexOf(actionBtn), 0, other)
    normalInput.labels = [{ textContent: '搜索任务' }]
    const next = scanDomSnapshot()
    assert.equal(next.elementMap.get(sendId), actionBtn, 'a new row cannot inherit a visible control id')
    assert.equal(next.snapshot.elements.find((el) => el.selector === '#search').label, '搜索任务')
    actionBtn.clicked = false
    actionBtn.textContent = 'Delete'
    const changed = executeUiBridgeCommand(
      { id: 'changed', kind: 'ui_click', args: { id: sendId, label: 'Send' }, createdAt: Date.now() },
      scanDomSnapshot().elementMap, {},
    )
    assert.equal(changed.ok, false)
    assert.equal(actionBtn.clicked, false, 'a pending decision cannot click a renamed button')
    allNodes.pop()
    const stale = executeUiBridgeCommand(
      { id: 'c4', kind: 'ui_click', args: { id: sendId, selector: '#create' }, createdAt: Date.now() },
      scanDomSnapshot().elementMap, {},
    )
    assert.equal(stale.ok, false)
    assert.equal(other.clicked, false)

    // Enable and dispose bridge cleanly (0 active intervals)
    const bridge = createClientDomBridge()
    bridge.setEnabled(true)
    assert.equal(bridge.isEnabled(), true)
    bridge.dispose()
    assert.equal(bridge.isEnabled(), false)
  } finally {
    globalThis.window = prev.window
    globalThis.document = prev.document
    globalThis.HTMLInputElement = prev.HTMLInputElement
    globalThis.HTMLTextAreaElement = prev.HTMLTextAreaElement
    globalThis.HTMLSelectElement = prev.HTMLSelectElement
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.fetch = prev.fetch
  }
})
