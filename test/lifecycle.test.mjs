/**
 * Tier 2 Lifecycle & Quiescence Suite for `dsh-skydrive`.
 *
 * Runs against the compiled `lib/index.js` AND real `@deepseek-ai/cordis`
 * (`4.2.0` on Desktop `0.3.0-rc.1`, `4.1.0` on CLI `0.2.2-rc.5`),
 * `@deepseek-ai/schemastery`, and `@deepseek-ai/dsh-tools` (`ToolsService`).
 *
 * Verifies:
 *  1. Cordis Loader `unwrapExports` invariants (no `default` export, named `apply`/`inject`/`Config`).
 *  2. Cordis `ReflectService` safety when optional DSH services are absent.
 *  3. Two consecutive mount -> active workload -> dispose quiescence cycles with
 *     active runs (pending confirm timer), pending approvals, and pending UI
 *     bridge commands at dispose time -> 0 leaked routes, tools, commands,
 *     listeners, or dangling timers.
 *  4. HTTP JSON route error envelopes, content-type validation, and volatile config updates.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import SpeechToText from '@deepseek-ai/dsh-experimental-speech-to-text'
import { validateWave } from '@deepseek-ai/dsh-experimental-speech-to-text/wave'
import { encodeSpeech, segmentSpeech } from '../src/client/companion/recording.ts'
import * as plugin from '../lib/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pluginDir = resolve(__dirname, '..')

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function listRegisteredToolNames(tools) {
  // Desktop 0.3.0-rc.1 ToolsService exposes `names() -> { restrictable, known }`
  if (typeof tools.names === 'function') {
    const res = tools.names()
    if (res && res.known instanceof Set) return [...res.known].sort()
  }
  // CLI 0.2.2-rc.5 ToolsService exposes `definitions() -> ToolDefinition[]`
  if (typeof tools.definitions === 'function') {
    return tools.definitions().map((t) => t.name).sort()
  }
  return []
}

function createMockPlannerServer() {
  let requests = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
      return
    }
    requests++
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      // Emit a high-impact action (`write_terminal`) so the run pauses on 30s confirm
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      const ndjson =
        JSON.stringify({ kind: 'say', args: { text: 'Preparing terminal command' } }) +
        '\n' +
        JSON.stringify({
          kind: 'write_terminal',
          args: { sessionId: 'sess-life', id: 'term-1', data: 'echo hi\n' },
        }) +
        '\n'
      res.write(
        `data: ${JSON.stringify({
          type: 'message_start',
          message: { model: 'demo-planner-test', usage: { input_tokens: 42 } },
        })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: ndjson },
        })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 24 },
        })}\n\n`,
      )
      res.end()
    })
  })
  return {
    server,
    getRequestCount: () => requests,
    async listen() {
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const addr = server.address()
      return `http://127.0.0.1:${addr.port}/gateway/v1/messages`
    },
    async close() {
      await new Promise((resolveClose) => server.close(resolveClose))
    },
  }
}

class StubSystemPromptService extends Service {
  constructor(ctx) {
    super(ctx, 'systemPrompt', true)
  }
  tools() {
    return () => {}
  }
  section() {
    return () => {}
  }
  context() {
    return () => {}
  }
}

function createHarnessContext() {
  const ctx = new Context()
  const routes = new Map()
  const commands = new Map()

  class MockConnectionService extends Service {
    constructor(c) {
      super(c, 'connection', true)
      this.fetch = {
        register(route) {
          assert.ok(route && typeof route.path === 'string', 'route must have string path')
          assert.ok(Array.isArray(route.methods) && route.methods.length > 0, 'route must declare methods')
          assert.equal(routes.has(route.path), false, `duplicate route registration: ${route.path}`)
          routes.set(route.path, route)
          return () => {
            routes.delete(route.path)
          }
        },
      }
    }
  }

  class MockCommandsService extends Service {
    constructor(c) {
      super(c, 'commands', true)
    }
    register(def) {
      assert.ok(def && typeof def.name === 'string', 'command must have name')
      assert.equal(commands.has(def.name), false, `duplicate command registration: ${def.name}`)
      commands.set(def.name, def)
      return () => {
        commands.delete(def.name)
      }
    }
  }

  ctx.plugin(StubSystemPromptService)
  ctx.plugin(ToolsService)
  ctx.plugin(MockConnectionService)
  ctx.plugin(MockCommandsService)

  const callRoute = async (method, pathWithQuery, body, headers = {}) => {
    const url = new URL(pathWithQuery, 'http://localhost')
    const route = routes.get(url.pathname)
    assert.ok(route, `route not registered: ${url.pathname}`)
    assert.ok(route.methods.includes(method), `method ${method} not allowed on ${url.pathname}`)
    const init = {
      method,
      headers: { ...headers },
    }
    if (body !== undefined) {
      if (typeof body === 'string' || body instanceof ArrayBuffer) {
        init.body = body
      } else {
        if (!('content-type' in init.headers) && !('Content-Type' in init.headers)) {
          init.headers['content-type'] = 'application/json'
        }
        init.body = JSON.stringify(body)
      }
    }
    const req = new Request(url.toString(), init)
    return route.fetch(req)
  }

  return { ctx, routes, commands, callRoute }
}

test('Cordis v4 Loader unwrapExports & manifest G4 contract', () => {
  assert.equal('default' in plugin, false, 'Cordis function plugins must NEVER export default')
  assert.equal(plugin.name, 'skydrive')
  assert.ok(Array.isArray(plugin.inject), 'inject must be an array')
  assert.equal(plugin.inject.length, 0, 'optional services should be wired via ctx.inject')
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof plugin.Config, 'function', 'Config must be a Schemastery schema')

  const defaults = plugin.Config({})
  const unwrapVal = (v) => (v && typeof v === 'object' && typeof v.get === 'function' ? v.get() : v)
  assert.equal(typeof defaults.plannerModel?.get, 'function', 'volatile Config fields must materialize as Volatile handles')
  assert.equal(unwrapVal(defaults.plannerModel), '')
  assert.equal(unwrapVal(defaults.maxTokens), 2048)
  assert.equal(unwrapVal(defaults.defaultMode), 'live')
  assert.equal(unwrapVal(defaults.approvalMode), 'manual')

  // Verify every live-tunable field is declared .volatile() in Schemastery
  const dict = plugin.Config.dict || {}
  const keys = Object.keys(dict)
  assert.ok(keys.length >= 16, `expected 16 Config fields (including SystemOne), got ${keys.length}`)
  assert.equal(unwrapVal(defaults.deciderModel), '')
  assert.equal(unwrapVal(defaults.deciderBackend), 'local')
  for (const key of keys) {
    assert.equal(
      typeof defaults[key]?.get,
      'function',
      `Config field "${key}" must materialize a .volatile() handle for zero-restart settings`,
    )
  }

  // Manifest G4 & dependency isolation checks
  const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  const patch = readFileSync(join(pluginDir, 'cordis.patch.yml'), 'utf8')
  assert.equal(pkg.name, 'dsh-skydrive')
  assert.deepEqual(pkg.dependencies ?? {}, {}, 'dependencies must remain empty (no @deepseek-ai/* shadowing)')
  assert.ok(patch.includes(`'${pkg.name}'`) || patch.includes(`"${pkg.name}"`), 'cordis.patch.yml must include bare package name (G4)')
})

test('ReflectService safety: status & snapshot succeed cleanly when optional DSH services are absent', async () => {
  const { ctx, routes, callRoute } = createHarnessContext()
  await sleep(15)

  const fiber = ctx.plugin(plugin, {
    plannerUrl: 'http://127.0.0.1:9/gateway/v1/messages',
    deciderUrl: 'http://127.0.0.1:9/gateway/v1/systemone',
  })
  await sleep(15)

  assert.equal(routes.size, 15, 'all HTTP routes should mount via connection.fetch.register')
  assert.equal((await callRoute('POST', '/api/skydrive/voice/transcribe')).status, 409)

  const statusRes = await callRoute('GET', '/api/skydrive/status')
  assert.equal(statusRes.status, 200)
  assert.equal(statusRes.headers.get('cache-control'), 'no-store')
  const statusJson = await statusRes.json()
  assert.equal(statusJson.ok, true)
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  assert.equal(statusJson.status.pluginName, manifest.name)
  assert.equal(statusJson.status.pluginVersion, manifest.version, 'rebuild lib/index.js after changing the release version')
  assert.deepEqual(statusJson.status.decision, { backend: 'local' })
  assert.equal(statusJson.status.settings.runStyle, 'drive')
  assert.equal(statusJson.status.settings.plannerTransport, 'dsh')
  assert.equal(statusJson.status.capabilities.sessionController, false)
  assert.equal(statusJson.status.capabilities.connection, true)
  assert.equal(statusJson.status.capabilities.tools, true)
  assert.equal(statusJson.status.capabilities.commands, true)
  // The tool service is there but no computer-use provider is mounted on it:
  // status says so without calling any driver.
  assert.equal(statusJson.status.computer.available, false)
  assert.match(statusJson.status.computer.reason, /disabled|turned off/i)
  assert.equal('accessibility' in statusJson.status.computer, false)
  assert.equal(statusJson.status.settings.computerUse, false)
  assert.equal(statusJson.status.settings.plannerThinking, 'auto')
  assert.equal(statusJson.status.settings.voiceInput, false)
  assert.equal(statusJson.status.settings.maxTurns, 12)

  // POST /api/skydrive/voice/judge must gracefully fall back to local heuristic when SystemOne is offline
  const voiceRes = await callRoute('POST', '/api/skydrive/voice/judge', {
    transcript: 'SkyDrive create a new session in this workspace',
  })
  assert.equal(voiceRes.status, 200)
  const voiceJson = await voiceRes.json()
  assert.equal(voiceJson.ok, true)
  assert.equal(voiceJson.result.backend, 'local')
  assert.equal(typeof voiceJson.result.shouldStart, 'boolean')

  const snapRes = await callRoute('GET', '/api/skydrive/snapshot')
  assert.equal(snapRes.status, 200)
  const snapJson = await snapRes.json()
  assert.equal(snapJson.ok, true)
  assert.deepEqual(snapJson.snapshot.workspaces, [])
  assert.deepEqual(snapJson.snapshot.sessions, [])

  await fiber.dispose()
  assert.equal(routes.size, 0)
  await ctx.registry.delete(ToolsService)
})

test('voice detector excludes silence and clicks, retains the onset and never submits an unfinished long sentence', () => {
  const wavs = []
  let overflow = 0
  const frame = segmentSpeech((wav) => wavs.push(wav), () => { overflow++ })
  const audio = (count, level) => {
    for (let i = 0; i < count; i++) frame(new Float32Array(512).fill(level))
  }
  audio(20, 0.0001)
  audio(1, 0.4)
  audio(22, 0.0001)
  assert.equal(wavs.length, 0)
  audio(10, 0)
  audio(8, 0.1)
  audio(19, 0)
  assert.equal(wavs.length, 0)
  audio(1, 0)
  assert.equal(validateWave(new Uint8Array(wavs[0]), 30), (8 + 8 + 20) * 512 / 16000)
  audio(938, 0.4)
  assert.equal(overflow, 1)
  assert.equal(wavs.length, 1)
})

test('native speech route: real DSH provider selection, canonical audio, no fallback, cancel on plugin unload', async () => {
  const { ctx, callRoute } = createHarnessContext()
  const voice = ctx.plugin(SpeechToText, { defaultProvider: 'fixture' })
  const fiber = ctx.plugin(plugin, { voiceInput: true, deciderBackend: 'local', plannerTransport: 'dsh' })
  await sleep(20)
  const speech = ctx.get('speechToText')
  assert.ok(speech)
  const started = Promise.withResolvers()
  let calls = 0
  let cancel
  const off = speech.register({
    info: { id: 'fixture', name: 'Demo', location: 'local', languages: ['auto'] },
    async transcribe({ audio, language }, signal) {
      assert.equal(language, 'auto')
      assert.equal(validateWave(audio, 30), 0.5)
      if (++calls === 1) return { text: ' 点击插件 ', inferenceSeconds: 0, audioSeconds: 0.5 }
      cancel = signal
      started.resolve()
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  const wave = encodeSpeech([new Float32Array(8000).fill(0.1)])
  const transcribe = (id, audio = wave) => callRoute('POST', '/api/skydrive/voice/transcribe?provider=' + id, audio, { 'content-type': 'audio/wav' })
  try {
    const result = await (await callRoute('GET', '/api/skydrive/status')).json()
    assert.deepEqual(result.status.speech, { id: 'fixture', name: 'Demo', ready: true, cloud: false })
    assert.equal((await transcribe('other')).status, 503)
    assert.equal((await transcribe('fixture', new ArrayBuffer(44))).status, 400)
    assert.equal(calls, 0)
    assert.deepEqual(await (await transcribe('fixture')).json(), { ok: true, text: '点击插件' })
    const pending = transcribe('fixture')
    await started.promise
    await fiber.dispose()
    assert.ok(cancel.aborted)
    assert.equal((await pending).status, 503)
    assert.equal(calls, 2)
  } finally {
    await off()
    await voice.dispose()
    await ctx.registry.delete(ToolsService)
  }
})

test('Two consecutive mount -> active workload -> dispose quiescence cycles (0 leaks)', async () => {
  const mockPlanner = createMockPlannerServer()
  const plannerUrl = await mockPlanner.listen()
  const prevKey = process.env.TEST_SKYDRIVE_LIFECYCLE_KEY
  process.env.TEST_SKYDRIVE_LIFECYCLE_KEY = 'sky-test-placeholder-token'

  const { ctx, routes, commands, callRoute } = createHarnessContext()
  await sleep(15)
  const tools = ctx.get('tools')
  assert.ok(tools, 'real @deepseek-ai/dsh-tools ToolsService must be mounted')

  const expectedRoutes = [
    '/api/skydrive/status',
    '/api/skydrive/models',
    '/api/skydrive/snapshot',
    '/api/skydrive/runs',
    '/api/skydrive/run',
    '/api/skydrive/runs/stop',
    '/api/skydrive/runs/pause',
    '/api/skydrive/action',
    '/api/skydrive/approvals/decide',
    '/api/skydrive/confirm',
    '/api/skydrive/voice/judge',
    '/api/skydrive/voice/transcribe',
    '/api/skydrive/ui-bridge/snapshot',
    '/api/skydrive/ui-bridge/poll',
    '/api/skydrive/ui-bridge/result',
  ].sort()

  const countListeners = (eventName) => {
    const hooks = ctx.events?._hooks?.[eventName]
    return Array.isArray(hooks) ? hooks.length : 0
  }

  try {
    for (const cycle of [1, 2]) {
      const baseApprovalListeners = countListeners('approval/request')
      const baseVolatileListeners = countListeners('loader/volatile-update')

      const fiber = ctx.plugin(plugin, {
        plannerUrl, plannerTransport: 'anthropic', plannerModel: 'demo-planner',
        plannerApiKeyEnv: 'TEST_SKYDRIVE_LIFECYCLE_KEY',
        deciderUrl: 'http://127.0.0.1:9/gateway/v1/systemone',
        defaultMode: 'live',
        approvalMode: 'manual',
      })
      await sleep(20)

      // Verify the routes, 2 real ToolsService tools, 1 slash command, and event listeners
      assert.deepEqual([...routes.keys()].sort(), expectedRoutes, `cycle ${cycle}: route mismatch`)
      assert.deepEqual(
        listRegisteredToolNames(tools),
        ['skydrive_dsh_run', 'skydrive_dsh_snapshot'],
        `cycle ${cycle}: expected 2 cold tools in real ToolsService`,
      )
      assert.ok(commands.has('skydrive'), `cycle ${cycle}: /skydrive command must register`)
      assert.equal(countListeners('approval/request'), baseApprovalListeners + 1)
      assert.equal(countListeners('loader/volatile-update'), baseVolatileListeners + 1)

      // 2. Verify live volatile config update without restarting fiber
      const writeSym = Symbol.for('cosmokit.volatile.write')
      const resolvedDefaultMode = fiber._effectiveConfig?.defaultMode
      assert.equal(
        typeof resolvedDefaultMode?.[writeSym],
        'function',
        'Cordis effective config volatile field must expose cosmokit.volatile.write',
      )
      resolvedDefaultMode[writeSym]('dry-run')
      ctx.emit('loader/volatile-update')
      const statusAfterVolatile = await (await callRoute('GET', '/api/skydrive/status')).json()
      assert.equal(statusAfterVolatile.status.settings.defaultMode, 'dry-run')
      assert.equal(statusAfterVolatile.status.planner.reachable, true)
      assert.equal(statusAfterVolatile.status.planner.transport, 'anthropic')

      // 3. Verify HTTP validation envelopes on cycle 1
      if (cycle === 1) {
        const badCt = await callRoute('POST', '/api/skydrive/run', '{"text":"hi"}', {
          'content-type': 'text/plain',
        })
        assert.equal(badCt.status, 415)
        const badJson = await callRoute('POST', '/api/skydrive/run', '{broken', {
          'content-type': 'application/json',
        })
        assert.equal(badJson.status, 400)
        const badKind = await callRoute('POST', '/api/skydrive/action', { kind: 'not_a_real_action' })
        assert.equal(badKind.status, 400)
        const notFoundRun = await callRoute('GET', '/api/skydrive/runs?id=does-not-exist')
        assert.equal(notFoundRun.status, 404)

        // Slash command status check
        const cmdRes = await commands.get('skydrive').handler({ rawInput: 'status' })
        assert.equal(cmdRes.kind, 'success')
        assert.ok(cmdRes.text.includes('DSH SkyDrive'))
      }

      // 4. Create LIVE in-flight workloads right before dispose:
      //    (a) active run paused on 30s Safety Gate confirmation timer
      const startRes = await callRoute('POST', '/api/skydrive/run', {
        text: `Cycle ${cycle} active confirm run`,
        mode: 'live',
        autoConfirm: false,
        confirmTimeoutMs: 30_000,
      })
      assert.equal(startRes.status, 202)
      const { run } = await startRes.json()

      // Wait until the run reaches waiting_confirm
      let waitingRun = null
      for (let i = 0; i < 40; i++) {
        const pollRes = await (await callRoute('GET', `/api/skydrive/runs?id=${run.id}`)).json()
        if (pollRes.run?.status === 'waiting_confirm') {
          waitingRun = pollRes.run
          break
        }
        await sleep(15)
      }
      assert.ok(waitingRun, `cycle ${cycle}: run should reach waiting_confirm before dispose`)
      assert.ok(waitingRun.confirmRemainingMs > 0, 'confirmRemainingMs should be positive')

      //    (b) pending DSH approval/request waterfall waiting for manual decision
      const approvalHooks = ctx.events._hooks['approval/request']
      const hookEntry = approvalHooks[approvalHooks.length - 1]
      const approvalHandler =
        typeof hookEntry === 'function' ? hookEntry : hookEntry?.callback
      const approvalPromise = approvalHandler(
        {
          toolName: 'bash',
          callId: `call-${cycle}`,
          reason: 'run build script',
          agent: { id: 'agent-1', session: { id: 'sess-life' } },
        },
        async () => 'unavailable',
      )
      await sleep(10)
      const snapWithPending = await (await callRoute('GET', '/api/skydrive/snapshot')).json()
      assert.equal(snapWithPending.pendingApprovals.length, 1)

      //    (c) pending UI Bridge command with active 10s timer
      const uiCmdPromise = callRoute('POST', '/api/skydrive/action', {
        kind: 'ui_click',
        args: { selector: '#send-btn' },
        mode: 'drive',
      })
      await sleep(10)

      // 5. DISPOSE fiber while all 3 live workloads & timers are active!
      await fiber.dispose()

      // Verify all pending promises settle immediately with zero hangs
      const approvalOutcome = await approvalPromise
      assert.equal(approvalOutcome, 'cancelled', `cycle ${cycle}: pending approval must settle to cancelled on dispose`)

      const uiCmdRes = await uiCmdPromise
      const uiCmdJson = await uiCmdRes.json()
      assert.equal(uiCmdJson.ok, true)
      assert.equal(uiCmdJson.result.ok, false, `cycle ${cycle}: pending UI command must abort on dispose`)

      // Verify ZERO leaked registrations or listeners
      assert.equal(routes.size, 0, `cycle ${cycle}: 0 leaked routes after dispose`)
      assert.deepEqual(listRegisteredToolNames(tools), [], `cycle ${cycle}: 0 leaked tools after dispose`)
      assert.equal(commands.size, 0, `cycle ${cycle}: 0 leaked commands after dispose`)
      assert.equal(
        countListeners('approval/request'),
        baseApprovalListeners,
        `cycle ${cycle}: 0 leaked approval/request listeners after dispose`,
      )
      assert.equal(
        countListeners('loader/volatile-update'),
        baseVolatileListeners,
        `cycle ${cycle}: 0 leaked volatile-update listeners after dispose`,
      )
    }
  } finally {
    if (prevKey === undefined) delete process.env.TEST_SKYDRIVE_LIFECYCLE_KEY
    else process.env.TEST_SKYDRIVE_LIFECYCLE_KEY = prevKey
    await mockPlanner.close()
  }
})

test('The built plugin isolates three custom models and never probes on status or resends a stale recording', async () => {
  const received = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const row = { path: req.url, auth: req.headers.authorization, type: req.headers['content-type'] }
    received.push(row)
    if (req.url === '/speech/v1/audio/transcriptions') {
      const form = await new Response(body, { headers: { 'content-type': row.type } }).formData()
      row.model = form.get('model')
      row.file = form.get('file')
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ text: ' 显示可用模型 ' }))
    }
    const data = JSON.parse(body.toString())
    row.model = data.model
    row.messages = data.messages
    row.stream = data.stream
    if (req.url === '/review/v1/chat/completions') {
      const { questions } = JSON.parse(data.messages[1].content)
      const answers = Object.fromEntries(Object.keys(questions).map(id => [id, { type: 'noul', noul: 0.97 }]))
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answers }) } }] }))
    }
    res.setHeader('content-type', 'text/event-stream')
    const content = JSON.stringify({ kind: 'done', args: { summary: 'fixture complete' } }) + '\n'
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
    res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const root = 'http://127.0.0.1:' + server.address().port
  const keys = ['SKY_TEST_MAIN','SKY_TEST_FAST','SKY_TEST_ASR']
  const prev = keys.map(k => process.env[k])
  keys.forEach((key,i) => { process.env[key] = 'fixture-value-' + i })
  const { ctx, callRoute } = createHarnessContext()
  const fiber = ctx.plugin(plugin, {
    plannerTransport: 'openai', plannerUrl: root + '/main/v1', plannerModel: 'planner-a', plannerApiKeyEnv: keys[0],
    deciderBackend: 'openai', deciderUrl: root + '/review/v1/chat/completions', deciderModel: 'decision-b', deciderApiKeyEnv: keys[1],
    voiceInput: true, audioTransport: 'openai', audioUrl: root + '/speech/v1', audioModel: 'speech-c', audioApiKeyEnv: keys[2],
  })
  const getStatus = async () => (await (await callRoute('GET', '/api/skydrive/status')).json()).status
  try {
    await sleep(40)
    const status = await getStatus()
    assert.equal(status.planner.model, 'planner-a')
    assert.equal(status.decision.model, 'decision-b')
    assert.equal(status.speech.name, 'speech-c')
    assert.equal(status.speech.ready, true)
    assert.equal(received.length, 0)
    assert.equal(JSON.stringify(status).includes(root), false)
    assert.doesNotMatch(JSON.stringify(status), /SKY_TEST_|fixture-value/)
    const wave = encodeSpeech([new Float32Array(8000).fill(0.1)])
    const upload = () => callRoute('POST', '/api/skydrive/voice/transcribe?provider=' + status.speech.id, wave, { 'content-type': 'audio/wav' })
    assert.deepEqual(await (await upload()).json(), { ok: true, text: '显示可用模型' })
    assert.deepEqual(await received[0].file.arrayBuffer(), wave)
    assert.equal(received[0].file.type, 'audio/wav')
    const judgment = await (await callRoute('POST', '/api/skydrive/voice/judge', {
      transcript: 'SkyDrive show my available models',
    })).json()
    assert.equal(judgment.result.backend, 'openai:decision-b')
    assert.equal(judgment.result.shouldStart, true)
    const response = await callRoute('POST', '/api/skydrive/run', {
      text: 'Describe this demo', mode: 'dry-run', wait: true, maxTurns: 1,
    })
    const { run } = await response.json()
    assert.equal(run.status, 'done', run.error)
    assert.equal(run.summary, 'fixture complete')
    assert.deepEqual(received.map(r => [r.path, r.model, r.auth]), [
      ['/speech/v1/audio/transcriptions','speech-c','Bearer fixture-value-2'],
      ['/review/v1/chat/completions','decision-b','Bearer fixture-value-1'],
      ['/main/v1/chat/completions','planner-a','Bearer fixture-value-0'],
    ])
    assert.equal(received[1].stream, false)
    assert.equal(received[2].stream, true)
    assert.equal(received[2].messages[0].role, 'system')
    const write = Symbol.for('cosmokit.volatile.write')
    fiber._effectiveConfig.audioModel[write]('speech-d')
    ctx.emit('loader/volatile-update')
    assert.notEqual((await getStatus()).speech.id, status.speech.id)
    assert.equal((await upload()).status, 503)
    assert.equal(received.length, 3)
  } finally {
    await fiber.dispose()
    await ctx.registry.delete(ToolsService)
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    keys.forEach((key,i) => { if (prev[i] === undefined) delete process.env[key]; else process.env[key] = prev[i] })
  }
})
