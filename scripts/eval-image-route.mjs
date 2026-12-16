// Desktop SDK only. Use the real cua_run_code, attachment store and LLM
// runtime. Only the native window and the remote model are fixtures.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { installCua, CuaConfig } from '@deepseek-ai/dsh-cua'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { PlannerClient } from '../src/host/planner-client.ts'
import { CuaOfficialBackend } from '../src/host/cua-official.ts'

const home = await mkdtemp(join(tmpdir(), 'skydrive-vision-'))
process.env.DSH_HOME = process.env.HOME = home
const ctx = new Context()
const backend = new CuaOfficialBackend(ctx)
const fibers = []
const authorization = { id: 'a'.repeat(64), name: 'Window fixture' }
const windowId = '7'
const capabilities = {
  platform: 'macos', methods: ['getApp', 'getState', 'screenshot', 'listWindows'],
  systemInput: false, appLevelAccessibility: true, keyboard: ['app'], browser: false,
  coordinateSpace: 'screenshot-pixels',
}
const captures = []
const prepared = []
const delivered = []

// Respond to the Desktop CUA native protocol in memory. No real helper starts.
function createChannel() {
  const bounds = { x: 0, y: 0, width: 1, height: 1 }
  const windows = [{ windowId, appName: authorization.name, title: 'Example', bounds, isOnScreen: true, onCurrentSpace: true }]
  const replies = {
    getCapabilities: { ...capabilities, permissions: { accessibility: true, screenRecording: true }, sessionLocked: false },
    getApp: { appHandle: 'fixture', name: authorization.name, running: true, authorization },
    listWindows: windows,
    getState: { appHandle: 'fixture', windowId, windows, snapshotId: 's', tree: '- [1] AXButton "Blank"', truncated: false },
    screenshot: {
      windowId, bounds, coordinateSpace: 'window-points', pixelWidth: 1, pixelHeight: 1, mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    },
  }
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const { promise: done, resolve } = Promise.withResolvers()
  stdin.on('data', chunk => {
    const { id, method, params } = JSON.parse(chunk.toString())
    assert.ok(Object.hasOwn(replies, method), method)
    if (method === 'screenshot') captures.push(params.windowId)
    if (method === 'getState') assert.equal(backend.agent.options.model, undefined)
    stdout.write(JSON.stringify({ id, result: replies[method] }) + '\n')
  })
  return { stdin, stdout, done, close() { stdout.end(); resolve() }, waitForClose: () => done }
}

class VisualAdapter extends LlmAdapter {
  providerInfo(id) { return { id, name: 'Fixture' } }
  async resolveModel(provider, id) {
    return { provider, id, name: id, inputModalities: id === 'text' ? ['text'] : ['text', 'image'] }
  }
  imageRequestTarget(provider, model, image) {
    prepared.push([provider, model])
    return super.imageRequestTarget(provider, model, image)
  }
  async *stream({ provider, model, messages, signal }) {
    const image = messages[0].content[1]
    assert.equal(image.type, 'image')
    const target = super.imageRequestTarget(provider, model, image.attachment)
    const request = await ctx.get('attachments').readImageRequest(image.attachment, target, signal)
    assert.deepEqual(request.attachment, image.attachment)
    assert.ok(request.bytes > 0 && request.data.byteLength === request.bytes)
    assert.deepEqual([request.width, request.height], [1, 1])
    delivered.push([provider, model])
    console.log('Received', model, request.mediaType, request.bytes, 'bytes')
    yield { type: 'text-delta', index: 0, text: 'received' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

try {
  const configs = {
    'fs-local': { cwd: home }, 'working-directory': { defaultDirectory: home },
    'sandbox-policy': { workspaceRoot: home }, 'attachment-local': { dshHome: home },
  }
  for (const name of [
    'session-data-persisted', 'session-projection', 'session-store', 'system-prompt', 'tools',
    'tool-registry-native', 'llm', 'agent', 'agent-loop', 'fs-local', 'subprocess-local',
    'working-directory', 'sandbox-policy', 'sandbox-local', 'attachment-local', 'computer-use',
  ]) {
    const plugin = await import('@deepseek-ai/dsh-' + name)
    fibers.push(ctx.plugin(plugin.default ?? plugin, configs[name]))
  }
  await new Promise(resolve => setImmediate(resolve))
  const llm = ctx.get('llm')
  llm.registerAdapter(['example'], new VisualAdapter())
  fibers.push(ctx.plugin({
    name: 'fixture-cua', inject: ['computerUse', 'tools', 'systemPrompt', 'subprocess', 'agents'], Config: CuaConfig,
    apply(scope, config) {
      installCua(scope, config, {
        helperPath: 'fixture', createChannel, capabilities, acceptsPidSelector: true,
        getGuidance: () => '', permissionParameters: () => ({}),
      })
    },
  }, { allowedApps: [authorization] }))
  await new Promise(resolve => setImmediate(resolve))

  let model = 'first'
  const client = new PlannerClient({ env: {}, transport: 'dsh', dshRoute: () => ({ provider: 'example', model, llm }) })
  const opts = { timeoutMs: 8000, label: 'Fixture' }
  const look = { op: 'look', pid: 111, windowId, maxElements: 100, maxChars: 1000 }
  const screenshot = { op: 'screenshot', pid: 111, windowId }
  const prompt = [{ role: 'user', content: 'Read this window' }]
  assert.match((await backend.run(look, opts)).value.tree, /Blank/)
  const agent = backend.agent
  await assert.rejects(backend.run(screenshot, opts), /model route could not be resolved/)
  for (const id of ['first', 'second']) {
    model = id
    const imageRoute = await client.imageRoute(new AbortController().signal)
    const { value: attachment } = await backend.run(screenshot, { ...opts, imageRoute })
    assert.equal(backend.agent, agent)
    assert.equal(agent.options.provider, undefined)
    assert.equal(agent.options.model, undefined)
    const windowImage = { ...imageRoute, attachment }
    assert.equal((await client.complete(prompt, { windowImage })).text, 'received')
    model = 'different-vision-model'
    await assert.rejects(client.complete(prompt, { windowImage }), /image withheld/)
  }
  await assert.rejects(backend.run(screenshot, { ...opts, imageRoute: { provider: 'example', model: 'text' } }), /declare image input/)
  await backend.run(look, { ...opts, imageRoute: { provider: 'example', model: 'second' } })
  assert.deepEqual(captures, [windowId, windowId])
  assert.deepEqual(prepared, [['example', 'first'], ['example', 'second']])
  assert.deepEqual(delivered, prepared)
  console.log('PASS one DSH Agent, two image routes, no capture without a visual route, no delivery after a model change')
} finally {
  await backend.dispose()
  for (const fiber of fibers.reverse()) await fiber.dispose()
  await rm(home, { force: true, recursive: true })
}
