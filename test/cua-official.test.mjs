/**
 * Computer use through DSH's official Computer Use (`@deepseek-ai/dsh-cua`,
 * Desktop 0.3+): `CuaOfficialBackend` behind `ComputerBridge`.
 *
 * The DSH side is faked from the real 0.3.0-rc.1 source: `ctx.agents.create`
 * (dsh-agent), `ctx.agentPresets` (dsh-agent-preset-registry), `ctx.tools.get/
 * execute` with an Agent scope (dsh-tools), `cua_run_code` (dsh-cua
 * tool-registration.ts), `ctx.cuaPrograms.release`, `ctx.cuaAccess.systemStatus`,
 * the `user-questions/request` waterfall and dsh-cua's app-access question
 * (application-access.ts), and the macOS tree text (AXTextFormatter.swift).
 * The program SkyDrive sends is really evaluated, against a fake `cua` object
 * with the `CuaApi` shape (dsh-cua types.ts), so the fixed template is tested
 * end to end. Nothing reaches the real desktop, DSH, or any network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'

import { ComputerBridge, findMenuItem, parseAxTree } from '../src/host/computer-bridge.ts'
import { CuaOfficialBackend, RESULT_MARK, buildProgram, parseProgramOutput } from '../src/host/cua-official.ts'
import { DEFAULT_SETTINGS } from '../src/host/config.ts'
import { SafetyGate } from '../src/host/safety.ts'
import { DshInternalBridge } from '../src/host/dsh-bridge.ts'
import { ApprovalHub } from '../src/host/approval-hub.ts'
import { UiBridge } from '../src/host/ui-bridge.ts'
import { SkyDriveRunner } from '../src/host/runner.ts'
import * as plugin from '../src/index.ts'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const AsyncFunction = (async () => {}).constructor

// ---------------------------------------------------------------------------
// The macOS provider's tree text (AXTextFormatter.swift / AXTreeProjection.swift)
// ---------------------------------------------------------------------------

const CALC_TREE = [
  'AX scope=window offsets=UTF-16',
  '- [0] AXWindow focused "Calculator"',
  '  - [1] AXButton "7"',
  '  - [2] AXButton "Add" description="add"',
  '  - AXStaticText = "0"',
  '  - [3] AXTextField subrole=AXSecureTextField valueWritable=true selectionWritable=true "Password" = "hunter2"',
  '  - [4] AXTextField valueWritable=true selectionWritable=true "Name" = "Ada \\"the\\" first" placeholder="Your name"',
  '  - [5] AXButton disabled "Delete"',
  '  - AXGroup',
].join('\n')

const MENU_TREE = [
  'AX scope=application offsets=UTF-16',
  '- [0] AXApplication "Calculator"',
  '  - [1] AXMenuBar',
  '    - [2] AXMenuBarItem "File"',
  '      - [3] AXMenu',
  '        - [4] AXMenuItem "Close"',
  '        - [5] AXMenuItem "Save As…"',
  '    - [6] AXMenuBarItem "Edit"',
  '      - [7] AXMenu',
  '        - [8] AXMenuItem "Copy"',
  '        - [9] AXMenuItem "Delete"',
].join('\n')

const TERMINAL_TREE = ['AX scope=window offsets=UTF-16', '- [0] AXWindow "zsh"', '  - [1] AXTextArea valueWritable=true "shell"'].join('\n')

function defaultApps() {
  return [
    {
      id: 'com.apple.calculator',
      identity: '/System/Applications/Calculator.app',
      displayName: 'Calculator',
      isRunning: true,
      pid: 501,
      windows: [{ windowId: '9', appName: 'Calculator', title: 'Calculator', bounds: { x: 0, y: 0, width: 200, height: 300 }, isOnScreen: true, onCurrentSpace: true }],
      trees: { 9: CALC_TREE, 19: CALC_TREE.replace('"Calculator"', '"Tape"') },
      menuTree: MENU_TREE,
    },
    {
      id: 'com.apple.Terminal',
      identity: '/System/Applications/Utilities/Terminal.app',
      displayName: 'Terminal',
      isRunning: true,
      pid: 600,
      windows: [{ windowId: '60', appName: 'Terminal', title: 'zsh', bounds: { x: 0, y: 0, width: 600, height: 400 }, isOnScreen: true, onCurrentSpace: true }],
      trees: { 60: TERMINAL_TREE },
      menuTree: MENU_TREE,
    },
    {
      id: 'com.apple.Notes',
      identity: '/System/Applications/Notes.app',
      displayName: 'Notes',
      isRunning: true,
      pid: 700,
      windows: [{ windowId: 'w-abc', appName: 'Notes', title: 'Notes', bounds: { x: 0, y: 0, width: 600, height: 400 }, isOnScreen: true, onCurrentSpace: true }],
      trees: { 'w-abc': ['- [0] AXWindow "Notes"', '  - [1] AXButton "New Note"'].join('\n') },
      menuTree: MENU_TREE,
    },
    {
      id: 'com.apple.TextEdit',
      identity: '/System/Applications/TextEdit.app',
      displayName: 'TextEdit',
      isRunning: false,
      launchPid: 800,
      windows: [{ windowId: '80', appName: 'TextEdit', title: 'Untitled', bounds: { x: 0, y: 0, width: 600, height: 400 }, isOnScreen: true, onCurrentSpace: true }],
      trees: { 80: ['- [0] AXWindow "Untitled"', '  - [1] AXTextArea valueWritable=true ""'].join('\n') },
      menuTree: MENU_TREE,
    },
  ]
}

const nativeError = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code })

// ---------------------------------------------------------------------------
// A fake DSH with dsh-cua mounted
// ---------------------------------------------------------------------------

/**
 * `presets.programs(id)` says whether dsh-cua gives an Agent on that preset
 * `cua_run_code` (every preset but the configured PTC one, tool-registration.ts).
 */
function fakeDsh({
  presets = { default: 'ptc', list: ['ptc', 'standard', 'minimal'], programs: (id) => id !== 'ptc' },
  perms = { accessibility: true, screenRecording: true },
  keyboard = ['app'],
  hooks = {},
  provider = 'dsh-cua',
  programs = true,
  createDelayMs = 0,
  brokenListing = false,
} = {}) {
  const apps = defaultApps()
  // Seen live: one process row fails dsh-cua's own result schema, so every
  // whole-list call rejects while a named search still answers.
  const oddRow = () => {
    throw new Error('[ { "origin": "number", "code": "too_small", "minimum": 0, "inclusive": false, "path": [ 67, "pid" ] } ]')
  }
  const state = {
    created: [],
    disposed: [],
    live: new Map(),
    programs: [],
    released: [],
    questions: [],
    answers: [],
    native: [],
    listeners: [],
    envs: new Map(),
    granted: new Set(),
    cancels: 0,
    statusCalls: 0,
    requestPermissionCalls: 0,
    mounted: [],
  }

  // `user-questions/request` waterfall (dsh-user-questions ask()).
  let ask = async (agent, questions, signal) => {
    state.questions.push({ agent: agent.id, questions })
    const chain = state.listeners.filter((l) => l.event === 'user-questions/request')
    let i = 0
    const next = () => {
      const l = chain[i++]
      if (!l) return Promise.reject(Object.assign(new Error('no user-questions answerer accepted the request'), { code: 'NO_PROVIDER' }))
      return l.listener({ questions, agent, signal }, next)
    }
    return next()
  }

  const appAccessQuestion = (name) => ({
    id: 'cua-app-access',
    question: `Allow computer use to launch if needed, read, capture, and control ${name}?`,
    detail: 'Computer use can open, read, capture, and control this app.',
    options: [{ label: 'Allow for this session' }, { label: 'Deny' }, { label: 'Always allow' }, { label: 'Always deny' }],
    intent: {
      kind: 'approval',
      approve: 'Allow for this session',
      reject: 'Deny',
      remember: { approve: 'Always allow', reject: 'Always deny' },
      subject: { name },
    },
  })

  const systemInputQuestion = {
    id: 'cua-system-input',
    question: 'Allow the agent to directly control your keyboard and mouse?',
    detail: 'Once allowed, the agent can send keystrokes and move or click the mouse.',
    options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
    intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
  }

  function makeCua(agent) {
    const rec = (method, args = {}) => state.native.push({ agent: agent.id, method, ...args })
    const snapshots = new Map()
    const run = async (method, args, fallback) => {
      rec(method, args)
      const hook = hooks[method]
      if (hook) {
        const out = await hook({ ...args, agent, ask: (q) => ask(agent, q) })
        if (out !== undefined) return out
      }
      return fallback
    }
    const appObject = (info) => {
      const handle = `h-${info.pid}`
      const needSnapshot = () => {
        if (!snapshots.has(handle)) throw new Error('Read getAccessibilityTree before using this surface')
      }
      const surface = (windowId) => ({
        async getAccessibilityTree(options = {}) {
          const tree = options.includeMenus ? info.menuTree : info.trees[windowId]
          const out = await run('getAccessibilityTree', { pid: info.pid, windowId, options }, tree)
          snapshots.set(handle, windowId ?? 'app')
          return out
        },
        async invoke(id) {
          needSnapshot()
          return run('invoke', { pid: info.pid, windowId, id }, { dispatched: true })
        },
        async setValue(id, value) {
          needSnapshot()
          return run('setValue', { pid: info.pid, windowId, id, value }, { dispatched: true })
        },
        async typeText(text) {
          return run('typeText', { pid: info.pid, scope: windowId ? 'window' : 'app', text }, { dispatched: true })
        },
        async pressKey(key, modifiers) {
          return run('pressKey', { pid: info.pid, scope: windowId ? 'window' : 'app', key, modifiers }, { dispatched: true })
        },
      })
      return {
        appHandle: handle,
        ...surface(undefined),
        async getWindows() {
          return run('getWindows', { pid: info.pid }, info.windows)
        },
        async getWindow(windowId) {
          return {
            windowId,
            ...surface(windowId),
            async click(id, options = {}) {
              needSnapshot()
              return run('click', { pid: info.pid, windowId, id, options }, { dispatched: true })
            },
            async scroll(options) {
              return run('scroll', { pid: info.pid, windowId, options }, { dispatched: true })
            },
            async mouseMove(id) {
              needSnapshot()
              return run('mouseMove', { windowId, id }, { dispatched: true, hoverRoute: 'accessibility', systemPointerMoved: false })
            },
            async getScreenshot() {
              needSnapshot()
              return run('getScreenshot', { windowId }, { ...testImage, path: '/test/image.jpg' })
            },
            async selectText(id, text, options) {
              needSnapshot()
              return run('selectText', { windowId, id, text, options }, { dispatched: true })
            },
            async drag(from, to, options) {
              needSnapshot()
              return run('drag', { windowId, from, to, options }, { dispatched: true })
            },
          }
        },
        async activate() {
          return run('activate', { pid: info.pid }, { dispatched: true })
        },
      }
    }
    const row = (a) => ({ id: a.id, identity: a.identity, displayName: a.displayName, isRunning: a.isRunning, ...(a.isRunning ? { pid: a.pid } : {}) })
    return {
      async getCapabilities() {
        return run('getCapabilities', {}, { keyboard, permissions: perms, systemInput: false })
      },
      async listApps() {
        if (brokenListing) oddRow()
        return run('listApps', {}, apps.filter((a) => a.isRunning).map(row))
      },
      async findApps(query) {
        if (brokenListing && !query) oddRow()
        return run('findApps', { query }, apps.filter((a) => a.displayName.toLowerCase().includes(query.toLowerCase())).map(row))
      },
      async getApp(selector) {
        rec('getApp', { selector })
        const info = apps.find((a) => (a.pid !== undefined && String(a.pid) === selector) || a.id === selector || a.identity === selector || a.displayName === selector)
        if (!info) throw nativeError('APP_UNAVAILABLE', `No application matches ${selector}`)
        const grant = `${agent.id}:${info.id}`
        if (!state.granted.has(grant)) {
          const result = await ask(agent, [appAccessQuestion(info.displayName)])
          const chosen = result.answers.find((a) => a.id === 'cua-app-access')?.selected?.[0]
          state.answers.push(chosen)
          if (chosen !== 'Allow for this session') throw nativeError('APP_ACCESS_DENIED', `Computer use was not allowed to use ${info.displayName}`)
          state.granted.add(grant)
        }
        if (!info.isRunning) {
          info.isRunning = true
          info.pid = info.launchPid
        }
        return appObject(info)
      },
    }
  }

  const programDefinition = { name: 'cua_run_code', parameters: { type: 'object', properties: { code: {}, description: {}, timeoutMs: {} } } }

  const services = {
    computerUse: { providerName: provider },
    agentPresets: {
      async resolve() {
        return { id: presets.default }
      },
      async list() {
        return presets.list.map((id) => ({ id }))
      },
      async mount(agentCtx, id) {
        state.mounted.push(id)
        agentCtx.preset = id
        return { id }
      },
    },
    agents: {
      async create({ sessionId, meta, setup, agentOptions }) {
        const agentCtx = {}
        if (setup) await setup(agentCtx)
        if (createDelayMs) await sleep(createDelayMs)
        let controller
        const agent = {
          id: sessionId,
          options: agentOptions,
          preset: agentCtx.preset,
          busy: false,
          runMaintenance(task) {
            if (this.busy) throw new Error('another maintenance task already owns the agent')
            this.busy = true
            controller = new AbortController()
            return task(controller.signal).finally(() => {
              this.busy = false
            })
          },
          cancel() {
            state.cancels++
            controller?.abort(new Error('cancelled'))
          },
          async whenIdle() {},
        }
        state.created.push({ id: sessionId, preset: meta?.agentPreset, cwd: meta?.cwd })
        state.live.set(sessionId, agent)
        return {
          agent,
          async dispose() {
            state.live.delete(sessionId)
            state.disposed.push(sessionId)
            state.envs.delete(sessionId)
          },
        }
      },
      get(id) {
        return state.live.get(id)
      },
      withInitiator(_agent, fn) {
        return fn()
      },
    },
    tools: {
      get(name, agent) {
        if (name !== 'cua_run_code' || !agent || state.live.get(agent.id) !== agent) return undefined
        return presets.programs(agent.preset) ? programDefinition : undefined
      },
      async execute({ calls, agent, signal }) {
        const call = calls[0]
        const args = JSON.parse(call.arguments)
        state.programs.push({ agent: agent.id, ...args })
        if (hooks.execute) {
          const out = await hooks.execute(args, signal)
          if (out !== undefined) return out
        }
        let env = state.envs.get(agent.id)
        if (!env) {
          env = { globalThis: {}, cua: makeCua(agent) }
          state.envs.set(agent.id, env)
        }
        const logs = []
        const images = []
        const inspect = (...values) => {
          if (values[0]?.attachmentId) images.push({ type: 'image', attachment: testImage })
          else logs.push(`${values.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' ')}\n`)
        }
        try {
          await new AsyncFunction('cua', 'inspect', 'globalThis', args.code)(env.cua, inspect, env.globalThis)
        } catch (e) {
          return { results: [{ callId: call.id, result: { isError: true, content: [{ type: 'text', text: `Error: ${e.message}` }], error: { message: e.message } } }] }
        }
        return { results: [{ callId: call.id, result: { isError: false, value: { logs }, content: [...images, { type: 'text', text: logs.join('') }] } }] }
      },
    },
    cuaAccess: {
      async systemStatus() {
        state.statusCalls++
        return { platform: 'darwin', accessibility: perms.accessibility, screenRecording: perms.screenRecording, helper: { pid: 1 }, parent: { pid: 2 } }
      },
      async requestPermission() {
        state.requestPermissionCalls++
      },
    },
    ...(programs
      ? {
          cuaPrograms: {
            async release(agent) {
              state.released.push(agent.id)
              state.envs.delete(agent.id)
            },
          },
        }
      : {}),
  }

  const host = {
    services,
    get(name) {
      return this.services[name]
    },
    on(event, listener, prepend) {
      const entry = { event, listener }
      if (prepend) state.listeners.unshift(entry)
      else state.listeners.push(entry)
      return () => {
        const i = state.listeners.indexOf(entry)
        if (i >= 0) state.listeners.splice(i, 1)
        return i >= 0
      }
    },
  }

  return {
    state,
    host,
    services,
    apps,
    perms,
    systemInputQuestion,
    setAsk(fn) {
      ask = fn
    },
    calls: (method) => state.native.filter((n) => n.method === method),
  }
}

function officialBridge(opts = {}) {
  const dsh = fakeDsh(opts)
  const backend = new CuaOfficialBackend(dsh.host)
  const off = backend.listen()
  const toggle = { on: true }
  const legacy = opts.legacy ?? (() => undefined)
  const bridge = new ComputerBridge(legacy, () => toggle.on, backend)
  return { dsh, backend, bridge, toggle, off }
}

const approve = { consent: async () => true }
const deny = { consent: async () => false }
const exec = (bridge, kind, args = {}, mode = 'drive', hooks = approve, signal) => bridge.execute({ kind, args }, mode, signal, hooks)
const W = { pid: 501, window_id: 9 }
const testImage = { attachmentId: 'window-fixture-123', mediaType: 'image/jpeg', bytes: 500, width: 800, height: 600 }

// ---------------------------------------------------------------------------
// Tree text and the fixed program
// ---------------------------------------------------------------------------

test('parseAxTree: provider numbers kept, labels/values/state read, secure fields flagged, structure rows dropped', () => {
  const { rows, notes, truncated } = parseAxTree(`${CALC_TREE}\nAccessibility tree truncated (maxElements=900). Select a narrower window or increase these provider limits before reading again.`)
  assert.equal(truncated, true)
  assert.deepEqual(notes, ['Accessibility tree truncated (maxElements=900). Select a narrower window or increase these provider limits before reading again.'])
  assert.deepEqual(
    rows.map((r) => [r.index, r.token, r.role, r.label, r.value, r.depth, r.secure, r.flags ?? '']),
    [
      [0, '0', 'AXWindow', 'Calculator', '', 0, false, ' (focused)'],
      [1, '1', 'AXButton', '7', '', 1, false, ''],
      [2, '2', 'AXButton', 'Add', '', 1, false, ''],
      [null, '', 'AXStaticText', '', '0', 1, false, ''],
      [3, '3', 'AXTextField', 'Password', 'hunter2', 1, true, ''],
      [4, '4', 'AXTextField', 'Name', 'Ada "the" first', 1, false, ''],
      [5, '5', 'AXButton', 'Delete', '', 1, false, ' (disabled)'],
    ],
  )
  // Ids that are not small integers get numbers of their own, after the provider's.
  const opaque = parseAxTree(['- [7] AXButton "A"', '- [e-1] AXButton "B"', '- [7] AXButton "C"'].join('\n')).rows
  assert.deepEqual(opaque.map((r) => [r.index, r.token, r.label]), [[7, '7', 'A'], [8, 'e-1', 'B'], [9, '7', 'C']])

  const menu = parseAxTree(MENU_TREE).rows
  assert.equal(findMenuItem(menu, ['File', 'Save As...'])?.token, '5', 'ellipsis written either way')
  assert.equal(findMenuItem(menu, ['edit', 'delete'])?.token, '9')
  assert.equal(findMenuItem(menu, ['File', 'Delete']), null, 'only inside the named menu')
  assert.equal(findMenuItem(menu, ['Delete']), null, 'the first step is a menu bar item')
})

test('buildProgram: one fixed program; only a JSON string literal varies, and hostile text stays data', () => {
  const hostile = 'x"); process.exit(1); (" `${globalThis}`\\'
  const a = buildProgram({ op: 'type', pid: 1, windowId: '9', text: hostile, activate: false })
  const b = buildProgram({ op: 'apps' })
  const literal = /JSON\.parse\(("(?:[^"\\]|\\.)*")\)\)$/
  const strip = (code) => code.replace(literal, 'JSON.parse(LITERAL))')
  assert.equal(strip(a), strip(b), 'the program text is the same for every request')
  assert.deepEqual(JSON.parse(JSON.parse(literal.exec(a)[1])), { op: 'type', pid: 1, windowId: '9', text: hostile, activate: false })
  assert.ok(!strip(a).includes('process.exit'))
  assert.ok(!/useSystemInput/.test(a), 'SkyDrive never requests the system mouse or keyboard')

  assert.deepEqual(parseProgramOutput(`noise\n${RESULT_MARK}{"ok":true,"value":1}\n${RESULT_MARK}{"ok":false,"code":"X","message":"m"}\n`), { ok: false, code: 'X', message: 'm' })
  assert.equal(parseProgramOutput(`${RESULT_MARK}{"ok":tr`), null, 'a truncated line is not a result')
  assert.equal(parseProgramOutput('nothing here'), null)
})

// ---------------------------------------------------------------------------
// Provider selection, availability, the Agent's lifetime
// ---------------------------------------------------------------------------

test('Availability: DSH Computer Use is preferred over a legacy driver and named dsh-cua; gaps are said plainly', () => {
  const legacyTools = { get: (n) => (n === 'cua_driver_native__get_window_state' ? { name: n, execute: async () => ({}) } : undefined) }
  const both = officialBridge({ legacy: () => legacyTools })
  assert.deepEqual(both.bridge.availability(), { available: true, provider: 'dsh-cua' })
  assert.deepEqual(both.bridge.status(), { available: true, provider: 'dsh-cua' })

  // Another provider registered with computerUse: the legacy tools are used.
  const other = officialBridge({ provider: 'cua-driver', legacy: () => legacyTools })
  assert.deepEqual(other.bridge.availability(), { available: true, provider: 'cua_driver_native' })

  const neither = officialBridge({ provider: null })
  assert.equal(neither.bridge.availability().available, false)
  assert.match(neither.bridge.availability().reason, /^DSH has no computer-use provider mounted \(the user can turn on "自动电脑操作 \/ Computer use" in DSH › 插件\)$/)

  const noRuntime = officialBridge({ programs: false })
  assert.deepEqual(noRuntime.bridge.availability(), {
    available: false,
    provider: 'dsh-cua',
    reason: 'DSH Computer Use is loaded but its program runtime is not running (it may be restarting)',
  })
  for (const b of [both, other, neither, noRuntime]) assert.equal(b.dsh.state.created.length, 0, 'availability never creates an Agent')
})

test('Agent lifetime: created on the first computer action (not by a run or the overview), on a preset that offers cua_run_code', async () => {
  const { bridge, dsh } = officialBridge()
  bridge.reset()
  assert.equal(await bridge.overview(), 'Running apps: not read yet (computer_apps lists them).\nWindows are listed per app: computer_windows {"pid"} lists one app\'s windows (the first time, DSH asks the user to allow SkyDrive to use that app).')
  assert.equal(await bridge.refresh(), false)
  assert.equal(dsh.state.created.length, 0, 'no Agent before a computer action')

  const res = await exec(bridge, 'computer_apps')
  assert.equal(res.ok, true)
  assert.equal(res.summary, '3 app(s) running')
  assert.deepEqual(res.data.apps, ['Calculator (pid 501) com.apple.calculator', 'Terminal (pid 600) com.apple.Terminal', 'Notes (pid 700) com.apple.Notes'])
  // The default preset (ptc) gives raw `cua` behind a PTC root: it is tried last.
  assert.deepEqual(dsh.state.created.map((c) => [c.preset, c.cwd]), [['standard', homedir()]])
  assert.deepEqual(dsh.state.mounted, ['standard'])
  assert.ok(dsh.state.created[0].id.startsWith('skydrive-cua-'))

  await exec(bridge, 'computer_apps', { query: 'text' })
  assert.equal(dsh.state.created.length, 1, 'one Agent, reused')
  assert.deepEqual(dsh.calls('findApps').map((c) => c.query), ['text'])
  assert.ok(dsh.state.programs.every((p) => p.description.startsWith('SkyDrive: ') && p.timeoutMs > 0))

  // After an action in this run, the overview lists apps and the windows of apps already used.
  await exec(bridge, 'computer_windows', { pid: 501 })
  assert.equal(
    await bridge.overview(),
    'Running apps: Calculator (pid 501), Terminal (pid 600), Notes (pid 700)\nWindows of apps used in this task:\n  window 9 · Calculator (pid 501) · "Calculator"',
  )
})

test('Agent lifetime: when no preset offers cua_run_code, every Agent created is disposed and the reason names the presets', async () => {
  const { bridge, dsh } = officialBridge({ presets: { default: 'ptc', list: ['ptc', 'custom-ptc'], programs: () => false } })
  const res = await exec(bridge, 'computer_apps')
  assert.equal(res.ok, false)
  assert.match(res.error, /did not give SkyDrive's agent its cua_run_code tool \(tried agent presets: ptc, custom-ptc\)/)
  assert.equal(dsh.state.live.size, 0, 'no Agent leaks')
  assert.deepEqual(dsh.state.disposed.length, dsh.state.created.length)
})

test('Agent lifetime: turning computer use off disposes the Agent; on again starts a new one; unload disposes and stays down', async () => {
  const { bridge, backend, dsh, toggle } = officialBridge()
  await exec(bridge, 'computer_apps')
  assert.equal(dsh.state.live.size, 1)

  toggle.on = false
  assert.equal(bridge.availability().available, false)
  await sleep(5)
  assert.equal(dsh.state.live.size, 0, 'the Agent is let go with the setting')
  toggle.on = true
  await exec(bridge, 'computer_apps')
  assert.equal(dsh.state.created.length, 2)
  assert.equal(dsh.state.live.size, 1)

  await bridge.dispose()
  assert.equal(dsh.state.live.size, 0)
  const after = await exec(bridge, 'computer_apps')
  assert.equal(after.ok, false)
  assert.match(after.error, /unloading/)
  assert.equal(dsh.state.created.length, 2, 'nothing is created after unload')
  assert.equal(backend.agent, undefined)

  // Unloaded while DSH is still creating the Agent: it is disposed as soon as it exists.
  const slow = officialBridge({ createDelayMs: 30 })
  const pending = exec(slow.bridge, 'computer_apps')
  await sleep(5)
  await slow.bridge.dispose()
  const res = await pending
  assert.equal(res.ok, false)
  assert.equal(slow.dsh.state.live.size, 0)
  assert.equal(slow.dsh.state.created.length, 1)
  assert.equal(slow.dsh.state.disposed.length, 1)
})

test('Agent lifetime: release() between runs ends the program process; the next request starts a fresh one', async () => {
  const { bridge, dsh } = officialBridge()
  bridge.release()
  assert.deepEqual(dsh.state.released, [], 'nothing to release before an Agent exists')
  await exec(bridge, 'computer_look', W)
  bridge.release()
  await sleep(1)
  assert.deepEqual(dsh.state.released, [dsh.state.created[0].id])
  // The environment (and the app's accessibility snapshot) is gone: an old number is stale.
  const res = await exec(bridge, 'computer_click', { ...W, element: 1 })
  assert.equal(res.ok, false)
  assert.match(res.error, /^The window changed since it was read \(Read getAccessibilityTree before using this surface\)\. The Screen will be re-read; use its new numbers\.$/)
  assert.equal(await bridge.refresh(), true)
  assert.equal(dsh.calls('getAccessibilityTree').length, 2)
})

// ---------------------------------------------------------------------------
// Each action: what reaches dsh-cua
// ---------------------------------------------------------------------------

test('Actions: look renders the window; click prefers invoke; right / double clicks; typing, keys, values and scrolling', async () => {
  const { bridge, dsh } = officialBridge()
  const look = await exec(bridge, 'computer_look', W)
  assert.equal(look.ok, true)
  assert.equal(look.summary, 'Read 6 of 6 controls in Calculator')
  assert.deepEqual(dsh.calls('getAccessibilityTree').map((c) => [c.pid, c.windowId, c.options.maxElements]), [[501, '9', 900]])
  assert.equal(
    bridge.screen(),
    [
      'Window 9 of Calculator (pid 501) · "Calculator" · 6 of 6 controls',
      '[0] window "Calculator" (focused)',
      ' [1] button "7"',
      ' [2] button "Add"',
      ' static text = "0"',
      ' [3] text field "Password" = "(hidden)"',
      ' [4] text field "Name" = "Ada \\"the\\" first"',
      ' [5] button "Delete" (disabled)',
    ].join('\n'),
  )

  assert.equal((await exec(bridge, 'computer_click', { ...W, element: 1 })).summary, 'Clicked button "7"')
  assert.deepEqual(dsh.calls('invoke').map((c) => [c.windowId, c.id]), [['9', '1']])
  assert.equal(dsh.calls('click').length, 0, 'a default action needs no pointer event')

  await exec(bridge, 'computer_look', W)
  assert.equal((await exec(bridge, 'computer_click', { ...W, element: 2, button: 'right' })).summary, 'Right-clicked button "Add"')
  await exec(bridge, 'computer_look', W)
  assert.equal((await exec(bridge, 'computer_click', { ...W, element: 2, count: 2 })).summary, 'Double-clicked button "Add"')
  assert.deepEqual(dsh.calls('click').map((c) => [c.id, c.options]), [['2', { mouseButton: 'right' }], ['2', { clickCount: 2 }]])

  await exec(bridge, 'computer_look', W)
  const typed = await exec(bridge, 'computer_type', { ...W, element: 4, text: 'secret-ish text' })
  assert.equal(typed.summary, 'Typed 15 character(s) into text field "Name"', 'typed text is never echoed')
  assert.deepEqual(dsh.calls('click').at(-1).id, '4', 'the field is focused first')
  assert.deepEqual(dsh.calls('typeText').map((c) => [c.scope, c.text]), [['app', 'secret-ish text']])

  await exec(bridge, 'computer_key', { ...W, keys: ['cmd', 's'] })
  await exec(bridge, 'computer_key', { ...W, keys: ['Return'] })
  await exec(bridge, 'computer_key', { ...W, keys: 'ctrl+opt+Tab' })
  assert.deepEqual(dsh.calls('pressKey').map((c) => [c.key, c.modifiers]), [['s', ['command']], ['return', []], ['tab', ['control', 'option']]])

  await exec(bridge, 'computer_look', W)
  const set = await exec(bridge, 'computer_set_value', { ...W, element: 4, value: 'Grace' })
  assert.equal(set.summary, 'Set text field "Name" to a 5-character value')
  assert.deepEqual(dsh.calls('setValue').map((c) => [c.windowId, c.id, c.value]), [['9', '4', 'Grace']])

  await exec(bridge, 'computer_scroll', { ...W, direction: 'down', amount: 30 })
  await exec(bridge, 'computer_scroll', { ...W, direction: 'left' })
  assert.deepEqual(dsh.calls('scroll').map((c) => c.options), [
    { x: 500, y: 500, relative: true, deltaLinesX: 0, deltaLinesY: -10 },
    { x: 500, y: 500, relative: true, deltaLinesX: 3, deltaLinesY: 0 },
  ])

  // Nothing ever asked for the system mouse or keyboard, or for the foreground.
  assert.ok(dsh.state.programs.every((p) => !p.code.includes('useSystemInput')))
  assert.equal(dsh.calls('activate').length, 0)
  assert.equal(dsh.state.questions.filter((q) => q.questions[0].id === 'cua-system-input').length, 0)
})

test('official gestures use the observed window, respect passwords and require fresh drag coordinates', async () => {
  const { bridge, dsh } = officialBridge()
  const drag = { ...W, from: [100, 510], to: [580, 510] }
  assert.equal((await exec(bridge, 'computer_drag', drag)).ok, false)
  await exec(bridge, 'computer_look', W)
  assert.equal((await exec(bridge, 'computer_hover', { ...W, element: 1 })).ok, true)
  assert.equal(dsh.calls('mouseMove')[0].id, '1')
  assert.equal(dsh.calls('click').length, 0)
  assert.equal(bridge.policyFor({ kind: 'computer_select_text', args: { ...W, element: 3, text: 'XYZ' } }).decision, 'deny')
  await exec(bridge, 'computer_look', W)
  const selected = await exec(bridge, 'computer_select_text', {
    ...W, element: 4, text: 'Ada', suffix: ' "the"', selectionType: 'cursor_after',
  })
  assert.equal(selected.ok, true)
  assert.doesNotMatch(selected.summary, /Ada/)
  assert.deepEqual(dsh.calls('selectText')[0].options, { suffix: ' "the"', selectionType: 'cursor_after' })
  assert.equal((await exec(bridge, 'computer_drag', drag)).ok, false, 'pending screen refresh')
  await exec(bridge, 'computer_look', W)
  assert.equal(bridge.policyFor({ kind: 'computer_drag', args: drag }).decision, 'confirm')
  assert.equal((await exec(bridge, 'computer_drag', { ...drag, to: [1000, 0] })).ok, false)
  assert.equal((await exec(bridge, 'computer_drag', drag)).ok, true)
  assert.equal(dsh.calls('drag').length, 1)
  const sent = dsh.calls('drag')[0]
  assert.deepEqual([sent.windowId, sent.from, sent.to, sent.options], ['9', drag.from, drag.to, { relative: true }])
  assert.equal(dsh.calls('activate').length, 0)
})

test('Actions: an element without a default action is clicked; a refused action fails with a foreground hint in drive mode only', async () => {
  const { bridge, dsh } = officialBridge({
    hooks: {
      invoke: () => ({ dispatched: false }),
      click: ({ id }) => (id === '5' ? { dispatched: false } : undefined),
    },
  })
  await exec(bridge, 'computer_look', W)
  assert.equal((await exec(bridge, 'computer_click', { ...W, element: 1 })).ok, true)
  assert.deepEqual(dsh.calls('click').map((c) => c.id), ['1'])
  await exec(bridge, 'computer_look', W)
  const refused = await exec(bridge, 'computer_click', { ...W, element: 5 })
  assert.equal(refused.ok, false)
  assert.equal(refused.error, 'Clicked button "Delete": the app did not accept it (nothing was dispatched). Retry with "foreground": true.')
  await exec(bridge, 'computer_look', W)
  assert.equal((await exec(bridge, 'computer_click', { ...W, element: 5 }, 'background')).error, 'Clicked button "Delete": the app did not accept it (nothing was dispatched).')

  // "foreground" activates the app (drive mode only).
  await exec(bridge, 'computer_look', W)
  await exec(bridge, 'computer_click', { ...W, element: 1, foreground: true })
  assert.deepEqual(dsh.calls('activate').map((c) => c.pid), [501])
  const bg = await exec(bridge, 'computer_click', { ...W, element: 1, foreground: true }, 'background')
  assert.match(bg.error, /only allowed in visible drive mode/)
  assert.equal(dsh.calls('activate').length, 1)
})

test('An app with no open window: the window list says how to get one, and keys and menus work with just a pid', async () => {
  const { dsh, bridge } = officialBridge()
  const calc = dsh.apps.find((a) => a.pid === W.pid)
  const saved = calc.windows
  calc.windows = []

  const listed = await exec(bridge, 'computer_windows', { pid: W.pid })
  assert.equal(listed.ok, true, listed.error)
  assert.match(listed.summary, /^0 window\(s\): the app is running but has no open window\. computer_key and computer_menu work with just "pid"/)

  // Every other action still needs a window.
  const click = await exec(bridge, 'computer_click', { pid: W.pid, element: 1 })
  assert.match(click.error, /needs "pid" and "window_id"/)

  // A key press goes to the app; nothing opened, and the result says so.
  const pressed = await exec(bridge, 'computer_key', { pid: W.pid, keys: ['cmd', 'n'] })
  assert.equal(pressed.ok, true, pressed.error)
  assert.equal(pressed.summary, 'Pressed cmd+n (the app still has no open window)')
  assert.deepEqual(dsh.calls('pressKey').map((c) => [c.scope, c.key, c.modifiers]).at(-1), ['app', 'n', ['command']])
  assert.equal(await bridge.refresh(), false, 'nothing to read yet')

  // Once the app has a window, the same kind of step reports it and the next turn reads it.
  calc.windows = saved
  const chosen = await exec(bridge, 'computer_menu', { pid: W.pid, path: ['File', 'Save As...'] })
  assert.equal(chosen.ok, true, chosen.error)
  assert.equal(chosen.summary, `Chose menu File › Save As... (window ${W.window_id} is open now)`)
  assert.deepEqual(chosen.data, { pid: W.pid, window_id: W.window_id })
  assert.equal(await bridge.refresh(), true)
  assert.match(bridge.screen(), /^Window 9 of Calculator/)
})

test('Opening an app does not depend on listing every app (a whole-list call can reject on one odd process)', async () => {
  const { dsh, bridge } = officialBridge({ brokenListing: true })
  const opened = await exec(bridge, 'computer_open_app', { name: 'textedit' })
  assert.equal(opened.ok, true, opened.error)
  assert.equal(opened.summary, 'Opened TextEdit (pid 800, window 80)')
  assert.deepEqual(dsh.calls('getApp').map((c) => c.selector), ['/System/Applications/TextEdit.app'])

  // The app list is only a hint: it comes back empty instead of failing the step.
  const listed = await exec(bridge, 'computer_apps', {})
  assert.equal(listed.ok, true, listed.error)
  const found = await exec(bridge, 'computer_apps', { query: 'calc' })
  assert.equal(found.ok, true)
  assert.match(JSON.stringify(found.data), /Calculator/)
})

test('Actions: apps, windows, opening an app, menus, keyboard scope; clipboard and URLs are refused before anything is sent', async () => {
  const { bridge, dsh } = officialBridge({ keyboard: ['window'] })
  const windows = await exec(bridge, 'computer_windows', { pid: 700 })
  assert.deepEqual(windows.data.windows, ['window 1000000001 · Notes (pid 700) · "Notes"'], 'an opaque window id gets a number')
  await exec(bridge, 'computer_look', { pid: 700, window_id: 1000000001 })
  assert.deepEqual(dsh.calls('getAccessibilityTree').map((c) => c.windowId), ['w-abc'])
  assert.match(bridge.screen(), /^Window 1000000001 of Notes \(pid 700\)/)

  // Keyboard at window scope when the provider offers only that.
  await exec(bridge, 'computer_type', { pid: 700, window_id: 1000000001, text: 'hi' })
  assert.deepEqual(dsh.calls('typeText').map((c) => c.scope), ['window'])

  const opened = await exec(bridge, 'computer_open_app', { name: 'TextEdit' })
  assert.equal(opened.ok, true)
  assert.equal(opened.summary, 'Opened TextEdit (pid 800, window 80)')
  assert.deepEqual(opened.data, { pid: 800, window_id: 80 })
  // The words are resolved through discovery first, so a spelling getApp would
  // not accept (a localized or lower-cased name) still opens the right app.
  assert.deepEqual(dsh.calls('findApps').map((c) => c.query).slice(-1), ['TextEdit'])
  assert.deepEqual(dsh.calls('getApp').map((c) => c.selector).slice(-1), ['/System/Applications/TextEdit.app'])
  assert.equal(await bridge.refresh(), true, 'the opened window is read before the next turn')
  assert.match(bridge.screen(), /^Window 80 of TextEdit \(pid 800\)/)

  await exec(bridge, 'computer_look', W)
  const menu = await exec(bridge, 'computer_menu', { ...W, path: ['File', 'Save As...'] })
  assert.equal(menu.summary, 'Chose menu File › Save As...')
  assert.deepEqual(dsh.calls('getAccessibilityTree').at(-1).options, { includeMenus: true, maxElements: 3000 })
  assert.deepEqual(dsh.calls('invoke').map((c) => [c.windowId, c.id]), [[undefined, '5']], 'menu items are invoked at app level')
  assert.equal(bridge.screen(), null, 'the menu read replaced the snapshot: the old numbers are gone until the re-read')
  assert.equal(await bridge.refresh(), true)
  assert.match(bridge.screen(), /^Window 9 of Calculator/)
  const missing = await exec(bridge, 'computer_menu', { ...W, path: ['File', 'Print'] })
  assert.match(missing.error, /^There is no menu item File › Print in this app's menu bar\. Its menus are: .*File.* \(menu names are in the system language\)$/)

  const before = dsh.state.programs.length
  const clip = await exec(bridge, 'computer_clipboard', { text: 'hello' })
  assert.match(clip.error, /^DSH Computer Use has no clipboard write/)
  const urls = await exec(bridge, 'computer_open_app', { name: 'Safari', urls: ['https://example.com'] })
  assert.match(urls.error, /opens apps but not files or URLs/)
  const noPid = await exec(bridge, 'computer_windows', {})
  assert.match(noPid.error, /needs "pid" with DSH Computer Use/)
  const self = await exec(bridge, 'computer_windows', { pid: process.pid })
  assert.match(self.error, /DSH itself/)
  assert.equal(dsh.state.programs.length, before, 'none of these sent a program')
})

test('Stale numbers: a stale snapshot re-reads the window the action was aimed at; reading another window of the app drops the first one', async () => {
  const { bridge, dsh } = officialBridge({
    hooks: {
      invoke: ({ windowId }) => {
        if (windowId === '9') throw nativeError('STALE_SNAPSHOT', 'Snapshot expired; read fresh getAccessibilityTree')
      },
    },
  })
  dsh.apps[0].windows.push({ windowId: '19', appName: 'Calculator', title: 'Tape', bounds: { x: 0, y: 0, width: 1, height: 1 }, isOnScreen: true, onCurrentSpace: true })
  await exec(bridge, 'computer_look', { pid: 600, window_id: 60 })
  await exec(bridge, 'computer_look', W)
  await exec(bridge, 'computer_look', { pid: 600, window_id: 60 })
  const res = await exec(bridge, 'computer_click', { ...W, element: 1 })
  assert.equal(res.ok, false)
  assert.equal(res.error, 'The window changed since it was read (STALE_SNAPSHOT: Snapshot expired; read fresh getAccessibilityTree). The Screen will be re-read; use its new numbers.')
  await bridge.refresh()
  assert.deepEqual(dsh.calls('getAccessibilityTree').at(-1).windowId, '9', 'the clicked window, not the last read one')

  // Window 19 shares Calculator's snapshot: reading it drops window 9's numbers.
  await exec(bridge, 'computer_look', { pid: 501, window_id: 19 })
  const gone = await exec(bridge, 'computer_click', { ...W, element: 1 })
  assert.match(gone.error, /^Control \[1\] is not in the current Screen of window 9/)
})

test('Permissions: read from DSH Computer Use without an Agent, never requested; the user is pointed at 申请权限; a new run re-checks', async () => {
  const { bridge, dsh } = officialBridge({ perms: { accessibility: false, screenRecording: false } })
  const res = await exec(bridge, 'computer_look', W)
  assert.equal(res.ok, false)
  assert.equal(
    res.error,
    'DSH Computer Use is not allowed to control this computer yet: macOS has not granted Accessibility (and Screen Recording) to "DSH Computer Use.app". Ask the user to open DSH › 插件 › 自动电脑操作 and press 申请权限, then try again.',
  )
  assert.equal(dsh.state.created.length, 0, 'no Agent and no program without the grant')
  assert.equal(dsh.state.requestPermissionCalls, 0, 'SkyDrive never raises the request itself')
  assert.deepEqual(bridge.status(), {
    available: false,
    provider: 'dsh-cua',
    reason: res.error,
    accessibility: false,
    screenRecording: false,
  })
  const again = await exec(bridge, 'computer_look', W)
  assert.match(again.error, /^Computer use is unavailable: DSH Computer Use is not allowed/)
  assert.equal(dsh.state.statusCalls, 1)

  dsh.perms.accessibility = true
  dsh.perms.screenRecording = true
  bridge.reset()
  assert.equal(bridge.availability().available, true, 'the next run checks again')
  assert.equal((await exec(bridge, 'computer_look', W)).ok, true)
  assert.equal(dsh.state.statusCalls, 2)

  // A grant withdrawn mid-run is reported by the provider.
  const late = officialBridge({ hooks: { getAccessibilityTree: () => { throw nativeError('PERMISSION_DENIED', 'Accessibility permission is required') } } })
  const r = await exec(late.bridge, 'computer_look', W)
  assert.match(r.error, /DSH Computer Use\.app/)
  assert.equal(late.bridge.availability().available, false)
})

// ---------------------------------------------------------------------------
// Consent: only SkyDrive's own Agent, only through the action in progress
// ---------------------------------------------------------------------------

test('Consent: app access goes to the action\'s handler, named by the app; approved once per Agent; never "Always allow"', async () => {
  const { bridge, dsh } = officialBridge()
  const asked = []
  const hooks = { consent: async (request) => (asked.push(request), true) }
  assert.equal((await exec(bridge, 'computer_windows', { pid: 501 }, 'background', hooks)).ok, true)
  assert.deepEqual(asked, [{ kind: 'app-access', app: 'Calculator', question: 'Allow computer use to launch if needed, read, capture, and control Calculator?' }])
  assert.deepEqual(dsh.state.answers, ['Allow for this session'])
  await exec(bridge, 'computer_look', W, 'background', hooks)
  assert.equal(asked.length, 1, 'the grant lasts for the Agent')

  const refused = await exec(bridge, 'computer_windows', { pid: 600 }, 'drive', deny)
  assert.equal(refused.ok, false)
  assert.match(refused.error, /^The user did not allow computer use of this app \(APP_ACCESS_DENIED: Computer use was not allowed to use Terminal\)\. Do not try it again unless the user asks\.$/)
  assert.deepEqual(dsh.state.answers, ['Allow for this session', 'Deny'])

  // No action in progress (or no handler): denied, never left hanging.
  const quiet = await exec(bridge, 'computer_windows', { pid: 700 }, 'drive', {})
  assert.equal(quiet.ok, false)
  assert.deepEqual(dsh.state.answers.at(-1), 'Deny')
})

test('Consent: other agents\' questions pass through; system input never in background mode; DSH itself is refused without asking', async () => {
  const { backend, bridge, dsh } = officialBridge({
    hooks: {
      pressKey: async ({ ask }) => {
        const answer = await ask([dsh.systemInputQuestion])
        if (answer.answers[0].selected[0] !== 'Allow for this session') throw nativeError('SYSTEM_INPUT_DENIED', 'The user declined system input for this session. No input was sent.')
      },
    },
  })
  await exec(bridge, 'computer_apps')
  let passed = 0
  const foreign = await backend.answer({ questions: [dsh.systemInputQuestion], agent: { id: 'someone-else' } }, async () => (passed++, { answers: [{ id: 'x', selected: ['y'] }] }))
  assert.equal(passed, 1)
  assert.deepEqual(foreign, { answers: [{ id: 'x', selected: ['y'] }] })
  // SkyDrive's own Agent, nothing in progress: deny.
  const own = await backend.answer({ questions: [dsh.systemInputQuestion], agent: backend.agent }, async () => assert.fail('not delegated'))
  assert.deepEqual(own, { answers: [{ id: 'cua-system-input', selected: ['Deny'] }] })
  // Not an approval: SkyDrive cannot answer it.
  await assert.rejects(backend.answer({ questions: [{ id: 'q', question: 'Name?' }], agent: backend.agent }, async () => assert.fail()), /only DSH Computer Use approval questions/)

  const asked = []
  const hooks = { consent: async (request) => (asked.push(request.kind), true) }
  await exec(bridge, 'computer_look', W, 'background', hooks)
  const bg = await exec(bridge, 'computer_key', { ...W, keys: ['a'] }, 'background', hooks)
  assert.equal(bg.ok, false)
  assert.deepEqual(asked, ['app-access'], 'background mode answers "no" without asking')
  const drive = await exec(bridge, 'computer_key', { ...W, keys: ['a'] }, 'drive', hooks)
  assert.equal(drive.ok, true)
  assert.deepEqual(asked, ['app-access', 'system-input'], 'drive mode asks the user')

  // An approval naming DSH itself is refused before the user is asked.
  dsh.apps.push({ id: 'com.deepseek.harness', identity: '/Applications/DeepSeek Harness.app', displayName: 'DeepSeek Harness', isRunning: true, pid: 4242, windows: [], trees: {}, menuTree: '' })
  const dshSelf = await exec(bridge, 'computer_windows', { pid: 4242 }, 'drive', hooks)
  assert.equal(dshSelf.ok, false)
  assert.deepEqual(asked, ['app-access', 'system-input'])
})

test('Backend: the host deadline pauses while the user answers; a hung program times out; an aborted caller sends nothing', async () => {
  const { backend, dsh } = officialBridge()
  const slowYes = async () => (await sleep(80), true)
  const res = await backend.run({ op: 'windows', pid: 501 }, { timeoutMs: 40, label: 'SkyDrive: list windows', consent: slowYes })
  assert.equal(res.ok, true, 'the user took longer than the action budget')

  const gone = new AbortController()
  gone.abort(new Error('Run stopped by user'))
  const before = dsh.state.programs.length
  await assert.rejects(backend.run({ op: 'apps' }, { timeoutMs: 1_000, label: 'x', signal: gone.signal }), /Run stopped by user/)
  assert.equal(dsh.state.programs.length, before)

  const hung = officialBridge({ hooks: { execute: () => new Promise(() => {}) } })
  const started = Date.now()
  await assert.rejects(hung.backend.run({ op: 'apps' }, { timeoutMs: 30, label: 'x' }), /computer-use "apps" timed out after 30ms/)
  assert.ok(Date.now() - started < 1_000)
  assert.equal(hung.dsh.state.cancels, 1, 'the Agent\'s program is cancelled')

  const stop = new AbortController()
  const pending = hung.backend.run({ op: 'apps' }, { timeoutMs: 60_000, label: 'x', signal: stop.signal })
  await sleep(10)
  stop.abort(new Error('Run stopped by user'))
  await assert.rejects(pending, /Run stopped by user/)
})

// ---------------------------------------------------------------------------
// Runner: the consent card, a declined app ends the run, release at the end
// ---------------------------------------------------------------------------

const line = (kind, args) => `${JSON.stringify({ kind, args })}\n`
const done = (summary = 'All done') => line('done', { summary })

function makeRunner({ turns, computer, settings: patch = {}, vision = false }) {
  const prompts = []
  const images = []
  let turnIndex = 0
  const planner = {
    getModel: () => 'fake-planner',
    imageRoute: async () => vision ? { provider: 'test', model: 'fake-planner' } : undefined,
    hasApiKey: () => false,
    stream(messages, opts) {
      const script = turns[Math.min(turnIndex, turns.length - 1)]
      turnIndex++
      prompts.push(String(messages[0]?.content ?? ''))
      images.push(opts.windowImage)
      return (async function* () {
        for (const part of script) {
          if (opts.signal?.aborted) return
          yield part
        }
      })()
    },
  }
  const mockCtx = { get: (name) => (name === 'sessionController' ? { list: async () => [] } : undefined) }
  const settings = { ...DEFAULT_SETTINGS, deciderBackend: 'local', ...patch }
  const hub = new ApprovalHub({}, () => settings)
  const ui = new UiBridge()
  const runner = new SkyDriveRunner(new DshInternalBridge(mockCtx, { approvalHub: hub }), planner, new SafetyGate(), hub, ui, () => settings, undefined, computer)
  return {
    runner,
    prompts,
    images,
    async dispose() {
      await runner.dispose()
      hub.dispose()
      ui.dispose()
    },
  }
}

async function waitFor(predicate, ms = 2_000) {
  const until = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > until) throw new Error('timed out waiting')
    await sleep(2)
  }
}

test('a window image goes only to the next DSH vision turn after explicit confirmation, never into the run record', async () => {
  const routes = []
  const { bridge, dsh } = officialBridge({ hooks: { getScreenshot({ agent }) {
    const { provider, model } = agent.options
    if (!provider || !model) throw new Error('CUA screenshot model route could not be resolved')
    routes.push([provider, model])
  } } })
  const h = makeRunner({
    computer: bridge, vision: true, turns: [
      [line('computer_look', W)],
      [line('computer_screenshot', W), line('computer_click', { ...W, element: 1 }), done('guess')],
      [line('note', { text: 'checked' })],
      [done('read chart')],
    ],
  })
  try {
    const task = h.runner.startRun({ text: 'read the chart', mode: 'drive', autoConfirm: true, maxTurns: 4 })
    await waitFor(() => h.runner.getRun(task.run.id)?.status === 'waiting_confirm')
    const record = h.runner.getRun(task.run.id)
    assert.equal(record.steps.at(-1).action.args.model, 'fake-planner')
    assert.equal(record.steps.at(-1).action.args.app, 'Calculator')
    const agent = dsh.state.live.values().next().value
    assert.equal(agent.options.provider, undefined)
    assert.equal(dsh.calls('getScreenshot').length, 0)
    assert.equal(h.runner.confirmStep(task.run.id, record.pendingConfirmStepId, true).confirmed, true)
    const result = await task.done
    assert.equal(result.summary, 'read chart')
    assert.match(h.prompts[1], /Window images: available/)
    assert.deepEqual(h.images, [undefined, undefined, { provider: 'test', model: 'fake-planner', attachment: testImage }, undefined])
    assert.doesNotMatch(JSON.stringify([result, h.prompts]), /window-fixture-123|image\.jpg/)
    assert.equal(dsh.calls('getScreenshot').length, 1)
    assert.deepEqual(routes, [['test', 'fake-planner']])
    assert.equal(agent.options.provider, undefined)
    assert.equal(agent.options.model, undefined)
    assert.equal(dsh.calls('invoke').length, 0)
  } finally { await h.dispose() }
})

test('one screenshot supplies a temporary value across a selection, without a second confirmation or a saved note', async () => {
  const { bridge, dsh } = officialBridge()
  dsh.apps[0].trees[9] = '- [2] AXTextArea focused valueWritable=true selectionWritable=true = "绿组：待填"'
  const h = makeRunner({ computer: bridge, vision: true, turns: [
    [line('computer_look', W)],
    [line('computer_screenshot', W)],
    [line('note', { text: '黄绿蓝红' }), line('computer_select_text', { ...W, element: 2, text: '待填' })],
    [line('computer_screenshot', W), done('guessed')],
    [done('selection checked')],
    [done('next task')],
  ] })
  try {
    const task = h.runner.startRun({ text: '用一张窗口截图读出颜色，选中待填', mode: 'background', autoConfirm: true })
    await waitFor(() => h.runner.getRun(task.run.id)?.status === 'waiting_confirm')
    h.runner.confirmStep(task.run.id, h.runner.getRun(task.run.id).pendingConfirmStepId, true)
    await waitFor(() => h.prompts.length >= 5)
    const result = await task.done
    assert.equal(result.summary, 'selection checked')
    assert.match(h.prompts[2], /only the exact requested value/)
    assert.match(h.prompts[3], /黄绿蓝红/)
    assert.match(h.prompts[4], /黄绿蓝红/)
    assert.doesNotMatch(h.prompts[3], /Window images: available/)
    assert.equal(dsh.calls('getScreenshot').length, 1)
    assert.equal(dsh.calls('selectText').length, 1)
    assert.equal(h.images.filter(Boolean).length, 1)
    assert.doesNotMatch(JSON.stringify(result), /黄绿蓝红|window-fixture-123/)
    await h.runner.startRun({ text: 'next task', mode: 'background' }).done
    assert.doesNotMatch(h.prompts.at(-1), /黄绿蓝红/)
  } finally { await h.dispose() }
})

test('a text-only model or a refused picture never captures the window', async () => {
  for (const vision of [false, true]) {
    const { bridge, dsh } = officialBridge()
    const h = makeRunner({ computer: bridge, vision, turns: [
      [line('computer_look', W)], [line('computer_screenshot', W)], [done('text only')],
    ] })
    try {
      const task = h.runner.startRun({ text: 'inspect', mode: 'drive', autoConfirm: true, maxTurns: 3 })
      if (vision) {
        await waitFor(() => h.runner.getRun(task.run.id)?.status === 'waiting_confirm')
        const run = h.runner.getRun(task.run.id)
        h.runner.confirmStep(run.id, run.pendingConfirmStepId, false)
      }
      const result = await task.done
      assert.equal(result.status, vision ? 'stopped' : 'done')
      assert.equal(result.steps[1].status, 'denied')
      assert.equal(dsh.calls('getScreenshot').length, 0)
      assert.ok(h.images.every(v => !v))
    } finally { await h.dispose() }
  }
})

test('Runner: the consent question is the step\'s confirmation card; yes continues, and the program process is released at the end', async () => {
  const { bridge, dsh } = officialBridge()
  const h = makeRunner({ computer: bridge, turns: [[line('computer_windows', { pid: 501 })], [done('Listed')]] })
  try {
    const { run, done: finished } = h.runner.startRun({ text: 'List Calculator windows', mode: 'background', maxTurns: 3 })
    await waitFor(() => h.runner.getRun(run.id)?.status === 'waiting_confirm')
    const waiting = h.runner.getRun(run.id)
    assert.equal(waiting.activeStepSummary, 'Allow: let SkyDrive use "Calculator" through DSH Computer Use?')
    const step = waiting.steps.find((s) => s.stepId === waiting.pendingConfirmStepId)
    assert.equal(step.action.kind, 'computer_windows')
    assert.match(step.verdict.reason, /may launch if needed, read, capture and control "Calculator"/)
    assert.deepEqual(step.verdict.consent, { kind: 'app-access', app: 'Calculator' })
    assert.equal(h.runner.confirmStep(run.id, step.stepId, true).confirmed, true)
    const record = await finished
    assert.equal(record.status, 'done')
    assert.equal(record.summary, 'Listed')
    assert.deepEqual(record.steps.map((s) => [s.action.kind, s.status]), [['computer_windows', 'executed'], ['done', 'executed']])
    assert.deepEqual(record.steps[0].result.data.windows, ['window 9 · Calculator (pid 501) · "Calculator"'])
    assert.deepEqual(dsh.state.answers, ['Allow for this session'])
    await sleep(1)
    assert.deepEqual(dsh.state.released, [dsh.state.created[0].id], 'released once nothing is driven')
  } finally {
    await h.dispose()
  }
})

test('Runner: declining app access ends the run (no retry next turn); autoConfirm approves app access but not the system keyboard', async () => {
  const { bridge, dsh } = officialBridge()
  const h = makeRunner({ computer: bridge, turns: [[line('computer_windows', { pid: 600 })], [line('computer_windows', { pid: 600 })], [done('x')]] })
  try {
    const { run, done: finished } = h.runner.startRun({ text: 'Use Terminal', mode: 'background', maxTurns: 3 })
    await waitFor(() => h.runner.getRun(run.id)?.status === 'waiting_confirm')
    const waiting = h.runner.getRun(run.id)
    h.runner.confirmStep(run.id, waiting.pendingConfirmStepId, false)
    const record = await finished
    assert.equal(record.summary, 'You declined: let SkyDrive use "Terminal" through DSH Computer Use')
    assert.deepEqual(record.steps.map((s) => [s.action.kind, s.status]), [['computer_windows', 'denied']])
    assert.equal(h.prompts.length, 1, 'the planner is not asked again')
    assert.deepEqual(dsh.state.answers, ['Deny'])
  } finally {
    await h.dispose()
  }

  const auto = officialBridge({
    hooks: {
      pressKey: async ({ ask }) => {
        const answer = await ask([auto.dsh.systemInputQuestion])
        if (answer.answers[0].selected[0] !== 'Allow for this session') throw nativeError('SYSTEM_INPUT_DENIED', 'declined')
      },
    },
  })
  const a = makeRunner({
    computer: auto.bridge,
    turns: [[line('computer_look', W)], [line('computer_key', { ...W, keys: ['a'] })], [done('x')]],
  })
  try {
    const { run, done: finished } = a.runner.startRun({ text: 'Press a', mode: 'drive', autoConfirm: true, maxTurns: 3 })
    await waitFor(() => a.runner.getRun(run.id)?.status === 'waiting_confirm' || a.runner.getRun(run.id)?.status === 'done')
    let waiting = a.runner.getRun(run.id)
    assert.equal(waiting.steps[0].status, 'executed', 'app access was approved by autoConfirm')
    assert.equal(waiting.status, 'waiting_confirm', 'the system keyboard still asks')
    assert.equal(waiting.activeStepSummary, 'Allow: let SkyDrive use the system mouse and keyboard?')
    assert.deepEqual(waiting.steps.at(-1).verdict.consent, { kind: 'system-input' })
    a.runner.confirmStep(run.id, waiting.pendingConfirmStepId, true)
    const record = await finished
    assert.equal(record.status, 'done')
    assert.deepEqual(auto.dsh.state.answers, ['Allow for this session'])
  } finally {
    await a.dispose()
  }
})

test('Runner: a run that never acts on the computer creates no Agent and no program process', async () => {
  const { bridge, dsh } = officialBridge()
  const h = makeRunner({ computer: bridge, turns: [[done('Nothing to do')]] })
  try {
    const record = await h.runner.startRun({ text: 'hello', mode: 'background', maxTurns: 1 }).done
    assert.equal(record.status, 'done')
    assert.match(h.prompts[0], /\nComputer: available\nRunning apps: not read yet \(computer_apps lists them\)\.\n/)
    assert.equal(dsh.state.created.length, 0)
    assert.equal(dsh.state.programs.length, 0)
    assert.equal(dsh.state.statusCalls, 0)
  } finally {
    await h.dispose()
  }
})

test('Direct action API: the computer policy applies (typing into a password field is denied)', async () => {
  const { bridge, dsh } = officialBridge()
  await exec(bridge, 'computer_look', W)
  const h = makeRunner({ computer: bridge, turns: [[done()]] })
  try {
    const out = await h.runner.executeDirectAction({ kind: 'computer_type', args: { ...W, element: 3, text: 'hunter2' }, mode: 'drive', autoConfirm: true })
    assert.equal(out.verdict.decision, 'deny')
    assert.match(out.result.error, /does not type into password fields/)
    assert.equal(dsh.calls('typeText').length, 0)
  } finally {
    await h.dispose()
  }
})

// ---------------------------------------------------------------------------
// The plugin in a real Cordis context
// ---------------------------------------------------------------------------

test('Plugin (real Cordis): the consent listener and the Agent live and die with the plugin, across two mounts', async () => {
  const root = new Context()
  const dsh = fakeDsh()
  const routes = new Map()
  // DSH's waterfall through the real Cordis events service.
  dsh.setAsk((agent, questions, signal) =>
    root.waterfall('user-questions/request', { questions, agent, signal }, () => Promise.reject(new Error('no user-questions answerer accepted the request'))),
  )
  root.plugin({
    name: 'fake-dsh',
    apply(ctx) {
      for (const [name, value] of Object.entries(dsh.services)) ctx.provide(name, value)
      ctx.provide('connection', {
        fetch: {
          register(route) {
            routes.set(route.path, route)
            return () => routes.delete(route.path)
          },
        },
      })
    },
  })
  dsh.services.tools.register = () => () => {}
  await sleep(10)
  const live = () => (root.events._hooks['user-questions/request'] ?? []).filter((h) => !h.removed).length

  for (const cycle of [1, 2]) {
    const fiber = root.plugin(plugin, { computerUse: true })
    await sleep(15)
    assert.equal(live(), 1, `cycle ${cycle}: one consent listener`)
    const route = routes.get('/api/skydrive/action')
    assert.ok(route, 'action route mounted')
    const res = await route.fetch(
      new Request('http://localhost/api/skydrive/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'computer_apps', mode: 'background' }),
      }),
    )
    const body = await res.json()
    assert.equal(body.ok, true, JSON.stringify(body))
    assert.equal(body.result.ok, true, JSON.stringify(body.result))
    assert.equal(dsh.state.live.size, 1, `cycle ${cycle}: one Agent while loaded`)

    // A question for another Agent passes through SkyDrive's listener.
    const other = await root.waterfall('user-questions/request', { questions: [], agent: { id: 'x' } }, async () => ({ answers: [] }))
    assert.deepEqual(other, { answers: [] })

    await fiber.dispose()
    await sleep(15)
    assert.equal(live(), 0, `cycle ${cycle}: listener removed`)
    assert.equal(dsh.state.live.size, 0, `cycle ${cycle}: Agent disposed`)
  }
  assert.equal(dsh.state.created.length, 2)
})

test('one named read finds only an already running app, asks once and supplies state to the next turn', async () => {
  const { bridge, dsh } = officialBridge({ brokenListing: true })
  dsh.apps[0].trees[9] += '\n  - [6] AXButton "Mode" id="Mode: basic; unitConversion: false"'
  const h = makeRunner({ computer: bridge, turns: [
    [line('computer_look', { app: 'Calculator' }), line('computer_click', { ...W, element: 1 }), done('guess')],
    [done('Basic mode')],
  ] })
  try {
    const task = h.runner.startRun({ mode: 'drive', text: 'Read Calculator mode' })
    await waitFor(() => h.runner.getRun(task.run.id)?.status === 'waiting_confirm')
    const pending = h.runner.getRun(task.run.id)
    assert.equal(pending.steps[0].verdict.consent.app, 'Calculator')
    assert.equal(dsh.calls('getAccessibilityTree').length, 0)
    h.runner.confirmStep(pending.id, pending.pendingConfirmStepId, true)
    const run = await task.done
    assert.ok(h.prompts[0].includes('lookup by app name available'))
    assert.match(h.prompts[1], /Mode: basic/)
    assert.equal(run.steps[0].confirmation, 'approved')
    assert.deepEqual(run.steps.map(s => s.action.kind), ['computer_look', 'done'])
    assert.equal(run.summary, 'Basic mode')
    assert.equal(dsh.calls('invoke').length, 0)
    assert.equal(dsh.calls('getAccessibilityTree').length, 1)
  } finally { await h.dispose() }
})

test('named lookup declines ambiguous, missing, nonrunning or unapproved targets and keeps static text searchable', async () => {
  const { bridge, dsh } = officialBridge()
  for (const app of ['Calc', 'TextEdit', 'Unknown']) {
    assert.equal((await exec(bridge, 'computer_look', { app })).ok, false)
  }
  assert.equal(dsh.calls('getApp').length, 0)
  assert.equal((await exec(bridge, 'computer_look', { app: 'Calculator' }, 'drive', deny)).ok, false)
  assert.equal(dsh.calls('getAccessibilityTree').length, 0)
  dsh.apps[0].windows.push({ ...dsh.apps[0].windows[0], windowId: '19' })
  assert.match((await exec(bridge, 'computer_look', { app: 'Calculator' })).error, /Several windows/)
  assert.equal(dsh.calls('getAccessibilityTree').length, 0)
  dsh.apps[0].windows[1].isOnScreen = false
  dsh.apps[0].windows[0].onCurrentSpace = false
  const result = await exec(bridge, 'computer_look', { app: 'Calculator', query: '0' })
  assert.equal(result.ok, true)
  assert.equal(result.data.window_id, 9)
  assert.match(bridge.screen(), /static text = "0"/)
  assert.doesNotMatch(bridge.screen(), /hunter2/)
  dsh.apps[0].windows[0].isOnScreen = false
  const none = await exec(bridge, 'computer_look', { app: 'Calculator' })
  assert.match(none.error, /No visible window/)
  assert.doesNotMatch(none.error, /re-read/)
  // One main window on a different Space, plus untitled native surfaces.
  dsh.apps[0].windows[1].title = ''
  const background = await exec(bridge, 'computer_look', { app: 'Calculator' }, 'background')
  assert.equal(background.data.window_id, 9)
  assert.equal(dsh.calls('getAccessibilityTree').length, 2)
  assert.equal(dsh.calls('click').length, 0)
  dsh.apps[0].windows[0].title = 'Unrelated document'
  assert.equal((await exec(bridge, 'computer_look', { app: 'Calculator' })).ok, false)
})

test('an unsupported hover ends on the first provider error, including an already queued retry', async () => {
  for (const [text, code] of [
    ['第一次失败后就停', 'WINDOW_BUSY'],
    ['Only hover, do not retry', 'WINDOW_BUSY'],
    ['悬停在按钮上', 'HOVER_UNAVAILABLE'],
  ]) {
    const { bridge, dsh } = officialBridge({ hooks: { mouseMove() { throw nativeError(code, 'Window is on another Space') } } })
    const hover = line('computer_hover', { ...W, element: 1 })
    const h = makeRunner({ computer: bridge, turns: [[line('computer_look', W)], [hover, hover], [hover, done('guess')]] })
    try {
      const result = await h.runner.startRun({ text, mode: 'drive', autoConfirm: true }).done
      assert.equal(result.status, 'error')
      assert.match(result.error, new RegExp(code))
      assert.equal(result.steps.at(-1).status, 'error')
      assert.equal(result.steps[0].confirmation, 'automatic')
      assert.equal(dsh.calls('mouseMove').length, 1)
      assert.equal(h.prompts.length, 2)
    } finally { await h.dispose() }
  }
})

test('named read respects an exact document title; ambiguous titles do not read another window', async () => {
  const { bridge, dsh } = officialBridge()
  const app = dsh.apps[2]
  const second = { ...app.windows[0], windowId: 'w-test', title: 'Test.txt' }
  app.windows.push(second)
  app.trees['w-test'] = '- [1] AXTextArea "Document" = "line one\\nline two"'
  const request = { app: 'Notes', window_title: 'Test.txt' }
  const read = await exec(bridge, 'computer_look', request)
  assert.equal(read.ok, true)
  assert.ok(bridge.screen().includes('line one\\nline two'))
  assert.equal(dsh.calls('getAccessibilityTree')[0].windowId, 'w-test')
  assert.equal(dsh.calls('getAccessibilityTree')[0].options.showDiff, false)
  assert.equal(dsh.calls('getAccessibilityTree')[0].options.details, true)
  assert.equal((await exec(bridge, 'computer_look', { ...request, window_title: 'Test' })).ok, false)
  assert.equal((await exec(bridge, 'computer_look', { ...request, pid: 700, window_id: read.data.window_id, window_title: 'Notes' })).ok, false)
  app.windows[0].title = second.title
  assert.equal((await exec(bridge, 'computer_look', request)).ok, false)
  assert.equal(dsh.calls('getAccessibilityTree').length, 1)
})

test('an app-name title wins over a generic overlay; a missed search retains the real display and mode', async () => {
  const { bridge, dsh } = officialBridge()
  dsh.apps[0].windows.unshift({ ...dsh.apps[0].windows[0], windowId: '19', title: 'Window' })
  dsh.apps[0].trees[9] += '\n  - [6] AXButton description="模式" id="Mode: basic; unitConversion: false" actions=["AXPress"]'
  const result = await exec(bridge, 'computer_look', { app: 'Calculator', query: 'Display' })
  assert.equal(result.data.window_id, 9)
  assert.match(bridge.screen(), /static text = "0"/)
  assert.match(bridge.screen(), /button "模式" \(Mode: basic/)
  assert.doesNotMatch(bridge.screen(), /hunter2|AXPress/)
})

test('a multi-app transfer keeps the source value only in this task and replaces a real selection without clicking', async () => {
  let selected = false
  let value = '蓝组：待填\n绿组：待填\n备注：保持不变\n'
  const { bridge, dsh } = officialBridge({ hooks: {
    getAccessibilityTree({ pid }) {
      if (pid === 501) return CALC_TREE.replace('"0"', '"18"')
      const range = selected ? ' selection=[9,2] selectedText="待填"' : ''
      return '- [0] AXWindow "Notes"\n  - [1] AXTextArea focused selectionWritable=true = ' + JSON.stringify(value) + range
    },
    selectText({ text, options }) {
      assert.equal(text, '待填')
      assert.equal(options.prefix, '绿组：')
      selected = true
    },
    typeText({ text }) {
      assert.equal(selected, true)
      value = value.replace('绿组：待填', '绿组：' + text)
      selected = false
    },
  } })
  const dest = { pid: 700, window_id: 1000000001, element: 1 }
  const h = makeRunner({ computer: bridge, turns: [
    [line('computer_look', { app: 'Calculator' })],
    [line('computer_look', { app: 'Notes', window_title: 'Notes' })],
    [line('computer_select_text', { ...dest, prefix: '绿组：', text: '待填' }), line('computer_type', { ...dest, text: 'oops' })],
    [line('computer_type', { ...dest, text: '18' })],
    [done('Checked')], [done('Another task')],
  ] })
  try {
    const result = await h.runner.startRun({ text: 'copy the number to the green row', autoConfirm: true, mode: 'background' }).done
    assert.equal(result.status, 'done')
    const ref = h.prompts[2].split('Previous window values')[1].split('Screen (')[0]
    assert.match(ref, /static text = "18"/)
    assert.doesNotMatch(ref, /\[1\]|hunter2|Password/)
    assert.match(h.prompts[3], /selection=9,2, selectedText="待填"/)
    assert.ok(h.prompts[4].includes('蓝组：待填\\n绿组：18\\n备注：保持不变'))
    assert.equal(dsh.calls('click').length, 0)
    assert.equal(dsh.calls('typeText').length, 1)
    assert.equal(dsh.calls('selectText').length, 1)
    assert.doesNotMatch(JSON.stringify(result), /Ada|hunter2|备注/)
    await h.runner.startRun({ text: 'another task', mode: 'drive' }).done
    assert.doesNotMatch(h.prompts.at(-1), /Previous window values|Ada|备注/)
  } finally { await h.dispose() }
})

test('running but unindexed apps resolve by name or a previously observed, still matching window', async () => {
  for (const brokenListing of [false, true]) {
    const { dsh, bridge } = officialBridge({ brokenListing, hooks: { findApps: () => [] } })
    if (brokenListing) {
      const empty = await exec(bridge, 'computer_apps', { query: 'Notes' })
      assert.match(empty.summary, /Running state unknown/)
      // First PID was supplied by the operator. The later query only names the app.
      assert.equal((await exec(bridge, 'computer_look', { pid: 700, window_title: 'Notes' })).ok, true)
      bridge.reset()
    }
    const byName = await exec(bridge, 'computer_look', { app: 'Notes', window_title: 'Notes' })
    assert.equal(byName.ok, true, byName.error)
    assert.equal(byName.data.pid, 700)
    if (brokenListing) {
      dsh.apps[2].windows[0].appName = 'Different application'
      const changed = await exec(bridge, 'computer_look', { app: 'Notes' })
      assert.equal(changed.ok, false)
      assert.match(changed.error, /previously observed app/)
      assert.equal(dsh.calls('getAccessibilityTree').length, 2)
    }
  }
})

test('explicit computer-only requests omit the workspace snapshot and stop a planned detour into files', async () => {
  const { bridge } = officialBridge()
  const h = makeRunner({ computer: bridge, turns: [
    [line('search_files', { query: 'cross-window' }), line('computer_click', { ...W, element: 1 })],
    [line('computer_look', { app: 'Calculator' })],
    [done('read the display')],
  ] })
  try {
    const run = await h.runner.startRun({ text: '只用 DSH 电脑操作查看计算器', mode: 'drive', autoConfirm: true, sessionId: 'should-not-leak' }).done
    assert.deepEqual(run.steps.map(s => s.action.kind), ['computer_look', 'done'])
    for (const prompt of h.prompts) {
      assert.doesNotMatch(prompt, /Current DSH Snapshot:|should-not-leak/)
      assert.match(prompt, /Computer use only/)
    }
    assert.match(h.prompts[1], /Skipped search_files/)
  } finally { await h.dispose() }
})

test('failed window discovery cannot fall back to a terminal or files, even before the first successful read', async () => {
  for (const [text, detour] of [
    ['只在已打开的 SkyDrivePad「交接记录」操作。读出颜色', 'list_files'],
    ['看一下 SkyDrivePad 窗口', 'create_terminal'],
    ['看一下 SkyDrivePad 窗口', 'stat_file'],
  ]) {
    const { bridge } = officialBridge({ brokenListing: true, hooks: { findApps: () => [] } })
    const h = makeRunner({ computer: bridge, turns: [
      [line('computer_look', { app: 'SkyDrivePad' })],
      [line(detour, {})],
      [done('need app path')],
    ] })
    try {
      const run = await h.runner.startRun({ text, mode: 'background', autoConfirm: true }).done
      assert.deepEqual(run.steps.map(s => s.action.kind), ['computer_look', 'done'])
      assert.equal(run.steps[0].status, 'error')
      assert.ok(h.prompts[2].includes('Skipped ' + detour))
      if (text.startsWith('只在')) assert.doesNotMatch(h.prompts.join('\n'), /Current DSH Snapshot:/)
    } finally { await h.dispose() }
  }
})

test('a window transfer cannot silently turn into a workspace search, but an explicit file task remains possible', async () => {
  for (const [text, allowed] of [
    ['读取已打开的计算器的结果，填到示例应用里', false],
    ['读取计算器，并搜索工作区文件来比对', true],
    ['读取计算器，不访问工作区文件', false],
  ]) {
    const { bridge } = officialBridge()
    const h = makeRunner({ computer: bridge, turns: [
      [line('computer_look', { app: 'Calculator' })],
      [line('search_files', { query: 'sample data' })], [done('end')],
    ] })
    try {
      const run = await h.runner.startRun({ text, mode: 'drive', autoConfirm: true }).done
      assert.equal(run.steps.some(s => s.action.kind === 'search_files'), allowed)
    } finally { await h.dispose() }
  }
})

test('a long editable value supports a late literal query without allowing the whole document to be overwritten from a preview', async () => {
  const { bridge, dsh } = officialBridge()
  const document = '第一段\n' + '无关行\n'.repeat(460) + '绿组：待填\n备注：保留格式'
  dsh.apps[0].trees[9] = '- [2] AXTextArea focused valueWritable=true selectionWritable=true = ' + JSON.stringify(document)
  const h = makeRunner({ computer: bridge, turns: [[done()]] })
  try {
    await exec(bridge, 'computer_look', W)
    assert.match(bridge.screen(), /partial value, offset=0/)
    assert.doesNotMatch(bridge.screen(), /绿组/)
    await exec(bridge, 'computer_look', { ...W, query: '绿组：' })
    assert.ok(bridge.screen().includes('绿组：待填\\n备注：保留格式'))
    assert.doesNotMatch(bridge.screen(), /第一段/)
    const blocked = await h.runner.executeDirectAction({
      kind: 'computer_set_value', args: { ...W, element: 2, value: '绿组：18' }, mode: 'drive', autoConfirm: true,
    })
    assert.equal(blocked.verdict.decision, 'deny')
    assert.match(blocked.verdict.reason, /Only part/)
    assert.equal(dsh.calls('setValue').length, 0)
    assert.equal((await exec(bridge, 'computer_select_text', { ...W, element: 2, prefix: '绿组：', text: '待填' })).ok, true)
    assert.equal(dsh.calls('selectText').length, 1)
  } finally { await h.dispose() }
})

// Skydive task analogues. These use the real program string with the in-memory
// DSH facade above. No user account, real app or keyboard is involved.
test('B2: running Mac app outside Applications, even with an unreadable process list', async () => {
  const { bridge, dsh } = officialBridge({ brokenListing: true, hooks: {
    getCapabilities: () => ({ platform: 'macos', keyboard: ['app'] }),
    findApps: ({query}) => query === 'Notes' ? [] : undefined,
  } })
  dsh.apps[2].trees['w-abc'] = '- [1] AXTextField valueWritable=true "Body" value=""'
  const read = await exec(bridge, 'computer_look', { app: 'Notes', window_title: 'Notes' })
  assert.equal(read.ok, true, read.error)
  assert.equal(dsh.calls('getApp').length, 1)
  assert.equal(dsh.calls('getApp')[0].selector, 'Notes')
  const action = { pid: read.data.pid, window_id: read.data.window_id, element: 1, value: 'new' }
  assert.equal((await exec(bridge, 'computer_set_value', action)).ok, true)
  assert.equal(dsh.calls('setValue')[0].pid, 700)
  assert.equal((await exec(bridge, 'computer_look', { app: 'TextEdit' })).ok, false)
  assert.equal(dsh.calls('getApp').length, 1, 'do not launch a stopped app')
  assert.equal(dsh.calls('activate').length, 0)
})

test('C4: observe Add before choosing the new focused editor, even without selection or pointer bounds', async () => {
  let added = false, title = ''
  const { bridge, dsh } = officialBridge({ hooks: {
    getAccessibilityTree: () => added
      ? '- [4] AXTextField focused valueWritable=true "Title" value=' + JSON.stringify(title)
      : '- [1] AXButton "Add reminder"\n- [4] AXButton "Delete"',
    invoke() { added = true },
    click() { throw new Error('NATIVE_ERROR: Element has no pointer bounds') },
    typeText({ text }) { title += text },
    setValue({ value }) { title = value },
  } })
  const input = text => line('computer_type', { ...W, element: 4, text })
  const h = makeRunner({ computer: bridge, turns: [
    [line('computer_look', W)],
    [line('computer_click', { ...W, element: 1 }), input('stale')],
    [input('检查日报')], [done()],
  ] })
  try {
    const r = await h.runner.startRun({ text: '添加一条提醒，标题为检查日报', mode: 'drive', autoConfirm: true }).done
    assert.equal(title, '检查日报')
    assert.equal(dsh.calls('click').length, 0)
    assert.equal(dsh.calls('invoke').length, 1)
    assert.equal(r.steps.filter(s => s.action.kind === 'computer_type').length, 1)
    assert.equal(r.steps.at(-2).result.readback.valueMatches, true)
  } finally { await h.dispose() }
})

const draftWindow = (values, suffix = '') => [
  '- [0] AXWindow "Draft"',
  ...['收件人', '主题', '正文', '内部备注'].map((name, i) =>
    '  - [' + (i + 1) + '] AXTextField valueWritable=true "' + name + '" = ' + JSON.stringify(values[i])),
  '  - [5] AXButton "发送"', suffix,
].join('\n')
const setField = (element, value) => line('computer_set_value', { ...W, element, value })

test('C4: final title counts include early edits without sending field contents or reading again', async () => {
  const titles = ['准备样稿','核对表格','整理反馈']
  const task = '依次添加三条提醒，标题分别是「准备样稿」「核对表格」「整理反馈」。每条只添加一次。'
  const edit = { kind: 'computer_type', args: { ...W, element: 3 } }
  let values = titles
  const { bridge, dsh } = officialBridge({ hooks: { getAccessibilityTree: () =>
    values.map((v, i) => '- [' + (i+1) + '] AXTextField valueWritable=true "标题 ' + (i+1) + '" = ' + JSON.stringify(v)).join('\n'),
  } })
  for (const [fields, counts, expected] of [
    [titles, [1,1,1], true],
    [['准备材料', ...titles.slice(1)], [0,1,1], false],
    [[titles[1], titles[0], titles[2]], [1,1,1], false],
    [titles.slice(1), [0,1,1], false],
    [[...titles, titles[1]], [1,2,1], false],
  ]) {
    values = fields
    await exec(bridge, 'computer_look', W)
    assert.deepEqual(bridge.finalItems(task, edit), { completeEditableFields: fields.length,
      exactOccurrencesOfRequestedItems: counts, allPresentOnceInOrder: expected })
  }
  assert.equal(dsh.calls('getAccessibilityTree').length, 5)
  assert.equal(bridge.finalItems('标题分别是「重复」「重复」', edit), undefined)
  assert.equal(bridge.finalItems('打开「项目动态」并找到「添加」', edit), undefined)
  assert.equal(bridge.finalItems(task, { ...edit, args: { ...W, window_id: 19 } }), undefined)
  await exec(bridge, 'computer_look', { ...W, query: '标题 1' })
  assert.equal(bridge.finalItems(task, edit), undefined)
})

test('C5/C10/B13: check each field against one fresh tree and skip an already applied replacement', async () => {
  const values = ['', '', '', 'PRIVATE_NOTE']
  const { bridge, dsh } = officialBridge({ hooks: {
    getAccessibilityTree: () => draftWindow(values),
    setValue({id, value}) { values[+id - 1] = value },
  } })
  const changes = [setField(1, 'lin@north.example'), setField(2, '春季评审'), setField(3, '周四下午见')]
  const h = makeRunner({ computer: bridge, turns: [
    [line('computer_look', W)], changes, [changes[2], done('prepared')], [done('prepared')],
  ] })
  try {
    const r = await h.runner.startRun({ text: '把收件人、主题和正文填好，不发送', mode: 'drive', autoConfirm: true }).done
    assert.deepEqual(values, ['lin@north.example', '春季评审', '周四下午见', 'PRIVATE_NOTE'])
    assert.equal(dsh.calls('setValue').length, 3)
    assert.equal(dsh.calls('getAccessibilityTree').length, 2)
    const checks = r.steps.filter(s => s.action.kind === 'computer_set_value').map(s => s.result.readback)
    assert.deepEqual(checks.map(c => c?.valueMatches), [true,true,true])
    assert.doesNotMatch(JSON.stringify(checks), /PRIVATE_NOTE|春季评审|lin@|周四/)
    assert.ok(!r.incomplete)
  } finally { await h.dispose() }
})

test('C10: unrelated changes and the last correct field cannot hide a rejected first value', async () => {
  const values = ['', '', '', 'unchanged']
  const { bridge } = officialBridge({ hooks: {
    getAccessibilityTree: () => draftWindow(values, '  - AXStaticText "updated"'),
    setValue({id, value}) { if (id !== '1') values[+id - 1] = value },
  } })
  const h = makeRunner({ computer: bridge, turns: [
    [line('computer_look', W)], [setField(1,'missing'), setField(2,'correct')], [done('all fields correct')],
  ] })
  try {
    const r = await h.runner.startRun({ text: '填写收件人和主题', mode: 'drive', autoConfirm: true }).done
    assert.equal(r.verification, 'unverified')
    assert.equal(r.steps[1].result.readback.state, 'mismatch')
    assert.equal(r.steps[2].result.readback.valueMatches, true)
    assert.match(h.prompts.at(-1), /mismatch/)
  } finally { await h.dispose() }
})

test('B3/C13: a draft-only request blocks a streamed Send, shortcuts, menu and line-ending submission', async () => {
  for (const [kind,args] of [
    ['computer_click', { element: 5, label: 'Preview' }], ['computer_key', {keys: ['cmd','Return']}],
    ['computer_key', {keys: 'Enter'}], ['computer_menu', {path: ['Message','Send']}],
    ['computer_type', {element: 3, text:'OK\n'}],
  ]) {
    const { bridge, dsh } = officialBridge({ hooks: {getAccessibilityTree: () => draftWindow(['','','',''])} })
    const h = makeRunner({computer: bridge,turns: [[line('computer_look',W)], [line(kind,{...W,...args})], [done('draft only')]]})
    try {
      await h.runner.startRun({ text: '起草回复，发之前先给我看', autoConfirm: true, mode: 'drive' }).done
      for (const op of ['click','invoke','typeText','pressKey','invoke_app']) assert.equal(dsh.calls(op).length, 0, kind)
    } finally { await h.dispose() }
  }
})

test('C4: a blank writable editor with no pointer bounds is safe to fill, a nonempty or unknown editor is not', async () => {
  for (const [details, expected] of [
    ['valueWritable=true value=""', true],
    ['valueWritable=true = "existing"', false],
    ['valueWritable=false value=""', false],
    ['valueWritable=true value=unavailable', false],
  ]) {
    const { bridge, dsh } = officialBridge({ hooks: {
      getAccessibilityTree: () => '- [1] AXTextField "Title" ' + details,
      click: () => { throw nativeError('NATIVE_ERROR','Element has no pointer bounds') },
    } })
    await exec(bridge, 'computer_look', W)
    const res = await exec(bridge, 'computer_type', { ...W, element: 1, text: '检查日报' })
    assert.equal(res.ok, expected, details)
    assert.equal(dsh.calls('typeText').length, 0)
    assert.equal(dsh.calls('setValue').length, Number(expected))
  }
})

test('C14: same-app transfers see sibling windows from the original lookup and never rescan the desktop', async () => {
  const { bridge, dsh } = officialBridge()
  dsh.apps[0].windows.push({ ...dsh.apps[0].windows[0], title: 'Draft', windowId: '19' })
  const h = makeRunner({ computer: bridge, turns: [
    [line('computer_look', W)],
    [line('computer_look', { pid: 501, window_id: 19 })], [done()],
  ] })
  try {
    await h.runner.startRun({ text: '只用电脑操作，读当前数字再查看 Draft', mode: 'drive', autoConfirm: true }).done
    assert.match(h.prompts[1],/window_id 19 .*"Draft"/)
    assert.match(h.prompts[2],/Previous window values/)
    assert.equal(dsh.calls('getWindows').length, 2)
    assert.equal(dsh.calls('listApps').length, 0)
    assert.equal(dsh.calls('invoke').length, 0)
  } finally { await h.dispose() }
})

test('C14: a named window switch reads the destination, not the old hidden window, before another click', async () => {
  let switched = false
  const fields = ['', '', '', 'keep']
  const { bridge, dsh } = officialBridge({ hooks: {
    getAccessibilityTree({windowId}) {
      if (windowId === '9') {
        if (switched) throw nativeError('WINDOW_ON_OTHER_SPACE', 'old window not active')
        return '- [0] AXWindow "项目动态"\n  - AXStaticText "S2 · 101"\n  - [1] AXButton "查看草稿"'
      }
      return draftWindow(fields)
    },
    invoke() { switched = true },
    setValue({id, value}) { fields[+id - 1] = value },
  } })
  const app = dsh.apps[0]
  app.windows[0].title = '项目动态'
  app.windows.push({ ...app.windows[0], title: '发件草稿', windowId: '19', isOnScreen: false, onCurrentSpace: false })
  const view = line('computer_click', { ...W, element: 1 })
  const h = makeRunner({ computer: bridge, turns: [
    [line('computer_look', { app:'Calculator', window_title: '项目动态' })],
    [view, view],
    [line('computer_set_value', { ...W, window_id: 19, element: 3, value: 'S2' })], [done('已填写')],
  ] })
  try {
    const r = await h.runner.startRun({ text: '只在已打开的 Calculator 操作。从「项目动态」选超过 100 的编号，填到「发件草稿」的正文。不发送。', mode:'drive', autoConfirm:true }).done
    assert.equal(r.status, 'done', r.error)
    assert.deepEqual(fields, ['', '', 'S2', 'keep'])
    assert.equal(dsh.calls('invoke').length, 1)
    assert.deepEqual(dsh.calls('getAccessibilityTree').map(r => r.windowId), ['9','19','19'])
    assert.match(h.prompts[2], /Previous window values.*\n[^\n]*项目动态.*\n.*S2 · 101/s)
    assert.match(h.prompts[2], /Screen \(data.*\nWindow 19 .*发件草稿/)
  } finally { await h.dispose() }
})

test('C14: a button cannot choose an unrequested or ambiguous window, or read a renamed target', async () => {
  const { bridge, dsh } = officialBridge()
  const app = dsh.apps[0]
  app.trees[9] = '- [0] AXWindow "Feed"\n  - [1] AXButton "View Draft"'
  app.windows.push({ ...app.windows[0], title: 'Reply Draft', windowId: '19' })
  const click = { kind:'computer_click', args:{ ...W, element: 1 } }
  await exec(bridge, 'computer_look', W)
  assert.equal(bridge.navigationTarget(click, 'Read the feed'), undefined)
  const target = bridge.navigationTarget(click, 'Go to Reply Draft')
  assert.equal(target.windowId, 19)
  app.windows.push({ ...app.windows[0], title: 'Other Draft', windowId: '20' })
  await exec(bridge, 'computer_look', W)
  assert.equal(bridge.navigationTarget(click, 'Go to Reply Draft'), undefined)
  app.windows.pop()
  await exec(bridge, click.kind, click.args)
  app.windows[1].title = 'Different document'
  await bridge.refresh(undefined, target)
  assert.equal(bridge.screen(), null)
  assert.deepEqual(dsh.calls('getAccessibilityTree').map(r => r.windowId), ['9','9'])
})

test('B10: clarification reopens a user-named window with new ids and keeps the preview boundary', async () => {
  const { bridge, dsh } = officialBridge()
  const app = dsh.apps[0]
  app.windows.push({ ...app.windows[0], title: 'Draft', windowId: '19' })
  app.trees[19] = draftWindow(['', '', '', 'private-window-text'])
  const h = makeRunner({ computer: bridge, turns: [
    [line('computer_look', { app: 'Calculator', window_title: 'Draft' })],
    [line('say', { text: '北区还是南区？' })],
    [line('computer_look', { app: 'Calculator' })],
    [line('computer_click', { ...W, window_id: 19, element: 5 })], [done('no send')],
  ] })
  try {
    const ask = text => h.runner.startRun({ text, mode: 'drive', autoConfirm: true }).done
    const first = await ask('只在已打开的 Calculator「Draft」操作。起草回复，同名问我，不发送。')
    assert.equal(first.needsReply, true)
    app.trees[19] = draftWindow(['','','','new-value'])
    const second = await ask('南区')
    assert.equal(second.steps[0].result.ok, true)
    assert.doesNotMatch(h.prompts[2], /private-window-text|Current DSH Snapshot/)
    assert.match(h.prompts[3], /new-value/)
    assert.equal(dsh.calls('invoke').length, 0)
    assert.equal(dsh.calls('getAccessibilityTree').length, 2)
  } finally { await h.dispose() }
})

test('B3/B10: narrowing a draft after disambiguation still stops before Send with auto-confirm', async () => {
  const { bridge, dsh } = officialBridge()
  const app = dsh.apps[0]
  app.windows[0].title = 'Draft'
  app.trees[9] = draftWindow(['', '', '', ''])
  const read = line('computer_look', { app: 'Calculator', window_title: 'Draft' })
  const send = line('computer_click', { ...W, element: 5 })
  const h = makeRunner({ computer: bridge, turns: [
    [read], [line('say', { text: '北区还是南区？' })],
    [read], [done('已选南区')],
    [read], [send], [done('预览')],
    [read], [send], [done('已发送')],
  ] })
  try {
    const ask = text => h.runner.startRun({ text, mode: 'drive', autoConfirm: true }).done
    assert.equal((await ask('只在已打开的 Calculator「Draft」操作。起草回复，同名问我，发之前给我看。')).needsReply, true)
    await ask('南区')
    const edit = await ask('把刚才的正文改得更短。')
    assert.equal(dsh.calls('invoke').length, 0)
    assert.equal(edit.steps.find(s => s.action.kind === 'computer_click').status, 'denied')
    await ask('现在发送刚才的邮件。')
    assert.equal(dsh.calls('invoke').length, 1)
  } finally { await h.dispose() }
})

test('B2: a short clarification cannot open a different app when the original request was scoped', async () => {
  const { bridge, dsh } = officialBridge()
  dsh.apps[0].windows[0].title = 'Draft'
  const h = makeRunner({ computer: bridge, turns: [
    [line('computer_look', { app: 'Calculator', window_title: 'Draft' })],
    [line('say', { text: '北区还是南区？' })],
    [line('computer_open_app', { name: 'TextEdit' })], [done()],
  ] })
  try {
    const ask = text => h.runner.startRun({ text, mode: 'drive', autoConfirm: true }).done
    await ask('只在已打开的 Calculator「Draft」操作。起草回复，同名问我。')
    const answer = await ask('南区')
    assert.equal(answer.steps[0].status, 'denied')
    assert.equal(dsh.apps[3].isRunning, false)
  } finally { await h.dispose() }
})

test('C6: quoted replacement text is not a window name, a new document and session keep their own scope', async () => {
  const { bridge, dsh } = officialBridge()
  const app = dsh.apps[0]
  app.windows.push({ ...app.windows[0], title: 'Draft', windowId: '19' })
  app.trees[19] = draftWindow(['', '', '周四见', ''])
  const read = line('computer_look', { app: 'Calculator' })
  const h = makeRunner({ computer: bridge, turns: [
    [read], [done()], [read], [done()], [read], [done()], [read], [done()],
  ] })
  try {
    const ask = (text, sessionId) => h.runner.startRun({ text, sessionId, mode: 'drive', autoConfirm: true }).done
    await ask('只在已打开的 Calculator「Draft」操作。起草邮件，不发送。', 'a')
    const next = await ask('只改正文，改成「周五见」。', 'a')
    assert.equal(next.steps[0].action.args.window_title, 'Draft')
    assert.match(h.prompts[2], /Stop at a preview/)
    const different = await ask('只在已打开的 Calculator「Calculator」操作。读取结果。', 'a')
    assert.equal(different.steps[0].action.args.window_title, 'Calculator')
    assert.doesNotMatch(h.prompts[4], /Stop at a preview/)
    const separate = await ask('把刚才的改回第一版。', 'b')
    assert.equal(separate.steps[0].action.args.window_title, undefined)
    assert.doesNotMatch(h.prompts[6], /周五见|Stop at a preview/)
  } finally { await h.dispose() }
})

test('B13: after three revisions restore the original named draft within the three-task prompt budget', async () => {
  const values = ['', '', '', 'PRIVATE_NOTE']
  const { bridge, dsh } = officialBridge({ hooks: {
    getAccessibilityTree: () => draftWindow(values),
    setValue({ id, value }) { values[+id-1] = value },
  } })
  dsh.apps[0].windows[0].title = 'Draft'
  const read = line('computer_look', { app: 'Calculator', window_title: 'Draft' })
  const turns = ['周四下午见', '周五上午见', '周六见', '下周一见'].flatMap(v => [[read], [setField(3, v)], [done('已修改')]])
  const h = makeRunner({ computer: bridge, turns: [...turns, [read], [setField(3, '周四下午见')], [done('已还原')]] })
  try {
    const ask = text => h.runner.startRun({ text, mode: 'drive', autoConfirm: true }).done
    await ask('只在已打开的 Calculator「Draft」操作。正文填为「周四下午见」。别发。')
    for (const v of ['周五上午见', '周六见', '下周一见']) await ask('把刚才的正文改成「' + v + '」。')
    assert.equal(values[2], '下周一见')
    const restored = await ask('还是第一版好，全部撤回。')
    const beforeRead = h.prompts.at(-3)
    assert.match(beforeRead, /周四下午见/)
    assert.match(beforeRead, /下周一见/)
    assert.match(beforeRead, /Stop at a preview/)
    assert.doesNotMatch(beforeRead, /PRIVATE_NOTE/)
    assert.equal(beforeRead.match(/\d+\. task: /g).length, 3)
    assert.equal(restored.steps[1].result.readback.valueMatches, true)
    assert.deepEqual(values, ['', '', '周四下午见', 'PRIVATE_NOTE'])
    assert.equal(dsh.calls('setValue').length, 5)
  } finally { await h.dispose() }
})

test('B1/B4: a locked desktop or inaccessible Space ends the run on the first real refusal', async () => {
  for (const code of ['WINDOW_ON_OTHER_SPACE', 'SESSION_LOCKED', 'SESSION_UNAVAILABLE']) {
    const { bridge, dsh } = officialBridge({ hooks: {
      getAccessibilityTree: () => { throw nativeError(code, 'cannot access window') },
    } })
    const read = line('computer_look', { app: 'Calculator' })
    const h = makeRunner({ computer: bridge, turns: [[read, read], [line('computer_screenshot', W)], [done('guess')]] })
    try {
      const r = await h.runner.startRun({ text: '查看计算器', mode: 'drive', autoConfirm: true }).done
      assert.equal(r.status,'error')
      assert.match(r.error,new RegExp(code))
      assert.equal(dsh.calls('getAccessibilityTree').length, 1)
      assert.equal(dsh.calls('getScreenshot').length, 0)
      assert.equal(h.prompts.length, 1)
    } finally { await h.dispose() }
  }
})

test('C4: match the explicit document title even when the first look omits it', async () => {
  const { bridge, dsh } = officialBridge()
  const app = dsh.apps[0]
  app.windows.push({ ...app.windows[0], title: '本周待办', windowId: '19', isOnScreen: false })
  const h = makeRunner({ computer: bridge, turns: [[line('computer_look', {app:'Calculator'})], [done()]] })
  try {
    await h.runner.startRun({text:'只在已打开的 Calculator「本周待办」操作。列出标题。',mode:'drive',autoConfirm:true}).done
    assert.deepEqual(dsh.calls('getAccessibilityTree').map(c => c.windowId), ['19'])
  } finally { await h.dispose() }
})

test('B2: never open the inactive copy when two installations have the same name or bundle id', async () => {
  const { bridge, dsh } = officialBridge()
  const current = dsh.apps[0]
  dsh.apps.unshift({ ...current, pid: undefined, identity:'/Old/Calculator.app', isRunning:false, launchPid: 401 })
  const opened = await exec(bridge,'computer_open_app',{name:'Calculator'})
  assert.equal(opened.ok,true)
  assert.equal(opened.data.pid,current.pid)
  assert.equal(dsh.calls('getApp')[0].selector,current.identity)
  assert.equal(dsh.apps[0].isRunning,false)
  dsh.apps[0].isRunning = true
  dsh.apps[0].pid = 401
  const ambiguous = await exec(bridge,'computer_open_app',{name:'Calculator'})
  assert.equal(ambiguous.ok,false)
  assert.equal(dsh.calls('getApp').length,1)
})

test('B10: a refused focus operation never types into a different field', async () => {
  const { bridge, dsh } = officialBridge({ hooks: {click: () => ({dispatched:false})} })
  await exec(bridge,'computer_look',W)
  const result = await exec(bridge,'computer_type',{...W,element:4,text:'draft only'})
  assert.equal(result.ok,false)
  assert.equal(dsh.calls('typeText').length,0)
  assert.equal(dsh.calls('setValue').length,0)
})

test('B3: no double send when the button stays visible and dispatch has no observable effect', async () => {
  const { bridge, dsh } = officialBridge({ hooks: { getAccessibilityTree: () => draftWindow(['','','','']) } })
  const send = line('computer_click', { ...W, element:5 })
  const h = makeRunner({ computer:bridge, turns:[[line('computer_look',W)],[send,send],[send,done('sent')]] })
  try {
    const run = await h.runner.startRun({text:'发送这封邮件',mode:'drive',autoConfirm:true}).done
    assert.equal(run.verification,'unverified')
    assert.equal(dsh.calls('invoke').length,1)
    assert.equal(dsh.calls('click').length,0)
  } finally { await h.dispose() }
})

test('C10: wrong equal-length values and cross-wired fields are blocked, omissions corrected without rewriting the rest', async () => {
  for (const script of ['mistyped', 'swapped', 'omitted', 'already filled']) {
    const values = ['', '', script === 'already filled' ? '周四下午见' : '', 'private note']
    const { bridge, dsh } = officialBridge({ hooks: {
      getAccessibilityTree: () => draftWindow(values),
      setValue({ id, value }) { values[+id-1] = value },
    } })
    const subject = setField(2,'春季评审')
    const body = setField(3,'周四下午见')
    const first = script === 'omitted' || script === 'already filled' ? [subject]
      : [setField(2,script === 'swapped' ? '周四下午见' : '夏季评审'),setField(3,'春季评审')]
    const turns = [[line('computer_look',W)],first]
    if (script === 'omitted') turns.push([done('all filled')],[body])
    if (script === 'mistyped' || script === 'swapped') turns.push([subject,body])
    turns.push([done('ready')])
    const h = makeRunner({ computer: bridge, turns })
    try {
      const r = await h.runner.startRun({text:'把主题填为「春季评审」，正文填为「周四下午见」。不发送。', mode:'drive', autoConfirm:true}).done
      assert.equal(r.status,'done',script)
      assert.equal(r.summary,'ready',script)
      assert.deepEqual(values,['','春季评审','周四下午见','private note'],script)
      assert.deepEqual(dsh.calls('setValue').map(c => c.value),script === 'already filled' ? ['春季评审'] : ['春季评审','周四下午见'],script)
      assert.equal(dsh.calls('invoke').length,0)
      if (script==='omitted') assert.match(h.prompts.at(-2),/do not match the quoted text/)
    } finally { await h.dispose() }
  }
})

test('B2: a request scoped to an open window never launches an app from the installation index', async () => {
  const { bridge, dsh } = officialBridge()
  const h = makeRunner({ computer: bridge, turns: [[line('computer_open_app',{name:'TextEdit'})],[done('no window')]] })
  try {
    const result = await h.runner.startRun({ text:'只在已打开的 TextEdit「测试」操作。看看有没有文稿。',mode:'drive',autoConfirm:true }).done
    assert.equal(result.steps[0].status, 'denied')
    assert.equal(dsh.calls('getApp').length, 0)
    assert.equal(dsh.apps[3].isRunning,false)
  } finally { await h.dispose() }
})

test('B10: omitting an element number cannot turn a focused password input into a normal field', async () => {
  const { bridge } = officialBridge({ hooks: { getAccessibilityTree: () =>
    '- [3] AXTextField focused subrole=AXSecureTextField "Password" value=unavailable' } })
  await exec(bridge,'computer_look',W)
  assert.equal(bridge.policyFor({ kind: 'computer_type', args:{ ...W, text:'test' } }).decision,'deny')
})
