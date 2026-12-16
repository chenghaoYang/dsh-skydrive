// DSH model selection and explicit endpoint routing.
import test from 'node:test'
import assert from 'node:assert/strict'

import { PlannerClient, PlannerError } from '../src/host/planner-client.ts'
import {
  describeDshModel,
  pickEffort,
  resolveDshLlmRoute,
  streamViaDshLlm,
  toDshRequestMessages,
} from '../src/host/dsh-llm-transport.ts'

const NO_KEY_ENV = { PATH: process.env.PATH ?? '' }

function fakeLlm(chunks, calls = []) {
  return {
    calls,
    listProviders: () => [{ id: 'demo-provider' }],
    async *stream(opts) {
      calls.push(opts)
      for (const c of chunks) yield c
    },
  }
}

const defaults = { currentSelection: () => ({ provider: 'demo-provider', model: 'demo-planner' }) }

test('resolveDshLlmRoute uses the deployment default model and honours overrides', () => {
  const llm = fakeLlm([])
  assert.deepEqual(
    { ...resolveDshLlmRoute(llm, defaults), llm: undefined },
    { llm: undefined, provider: 'demo-provider', model: 'demo-planner' },
  )
  assert.equal(resolveDshLlmRoute(undefined, defaults), null)
  assert.equal(resolveDshLlmRoute(llm, { currentSelection: () => ({ provider: '', model: 'x' }) }), null)
  assert.equal(resolveDshLlmRoute(llm, defaults, { provider: 'p', model: 'm' }).model, 'm')
})

test('toDshRequestMessages folds history into one request-only user input', () => {
  const out = toDshRequestMessages([
    { role: 'user', content: 'plan this' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ])
  assert.equal(out.length, 1)
  assert.equal(out[0].role, 'user')
  assert.match(out[0].content[0].text, /plan this[\s\S]*\[Your previous reply\]\nok[\s\S]*next/)
})

test('streamViaDshLlm yields text deltas, reports usage, and throws on error finish', async () => {
  const route = { llm: fakeLlm([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Hel' },
    { type: 'reasoning-delta', index: 0, text: 'hidden' },
    { type: 'text-delta', index: 0, text: 'lo' },
    { type: 'usage', usage: { inputTokens: 12, outputTokens: 3 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]), provider: 'demo-provider', model: 'm' }
  let usage
  const parts = []
  for await (const t of streamViaDshLlm(route, [{ role: 'user', content: 'hi' }], { system: 'sys', maxTokens: 100, onUsage: (u) => { usage = u } })) parts.push(t)
  assert.equal(parts.join(''), 'Hello')
  assert.deepEqual(usage, { inputTokens: 12, outputTokens: 3 })
  assert.equal(route.llm.calls[0].system, 'sys')
  assert.equal(route.llm.calls[0].maxTokens, 100)

  const bad = { llm: fakeLlm([{ type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }]), provider: 'p', model: 'm' }
  await assert.rejects(async () => { for await (const _ of streamViaDshLlm(bad, [{ role: 'user', content: 'x' }])) { /* drain */ } }, /boom/)

  const truncated = { llm: fakeLlm([{ type: 'text-delta', index: 0, text: 'x' }]), provider: 'p', model: 'm' }
  await assert.rejects(async () => { for await (const _ of streamViaDshLlm(truncated, [{ role: 'user', content: 'x' }])) { /* drain */ } }, /without a finish/)
})

test('PlannerClient uses DSH by default without resolving a separate credential', async () => {
  const calls = []
  const llm = fakeLlm([
    { type: 'text-delta', index: 0, text: '{"risk":0.2,"reason":"read only"}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ], calls)
  const client = new PlannerClient({
    env: NO_KEY_ENV,
    apiKeyEnv: 'SKYDRIVE_TEST_NO_SUCH_KEY',
    dshRoute: () => resolveDshLlmRoute(llm, defaults),
  })
  assert.equal(client.resolveTransport().kind, 'dsh')
  assert.equal(client.getModel(), 'demo-planner')
  const health = await client.checkHealth()
  assert.equal(health.reachable, true)

  assert.equal('decideRisk' in client, false, 'planner has no approval path')
  assert.equal(calls.length, 0)
  const parts = []
  for await (const t of client.stream([{ role: 'user', content: 'plan' }])) parts.push(t)
  assert.equal(parts.join(''), '{"risk":0.2,"reason":"read only"}')
  assert.equal(calls[0].provider, 'demo-provider')
  assert.equal(calls[0].model, 'demo-planner')
})

test('PlannerClient: explicit Messages transport ignores DSH; dsh transport without route fails clearly', async () => {
  const llm = fakeLlm([{ type: 'finish', reason: { kind: 'stop' } }])
  const direct = new PlannerClient({
    env: NO_KEY_ENV,
    apiKeyEnv: 'SKYDRIVE_TEST_NO_SUCH_KEY',
    transport: 'anthropic',
    dshRoute: () => resolveDshLlmRoute(llm, defaults),
  })
  assert.equal(direct.resolveTransport().kind, 'anthropic')
  assert.equal((await direct.checkHealth()).reachable, false)

  const dshMissing = new PlannerClient({ env: NO_KEY_ENV, transport: 'dsh', dshRoute: () => null })
  assert.equal(dshMissing.resolveTransport().kind, 'none')
  await assert.rejects(
    async () => { for await (const _ of dshMissing.stream([{ role: 'user', content: 'x' }])) { /* drain */ } },
    (err) => err instanceof PlannerError && /unavailable/.test(err.message),
  )
})

// ---------------------------------------------------------------------------
// Effort tiers: model profile, ladder mapping, per-call override
// ---------------------------------------------------------------------------

function profiledLlm(info, calls = [], streamCalls = []) {
  return {
    infoCalls: calls,
    calls: streamCalls,
    listProviders: () => [{ id: 'demo-provider' }],
    resolveModelInfo: async (provider, model, signal) => {
      calls.push({ provider, model, signal })
      if (info instanceof Error) throw info
      return typeof info === 'function' ? info(provider, model) : info
    },
    async *stream(opts) {
      streamCalls.push(opts)
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

test('pickEffort maps fast / think / deep onto ladders of 0, 1, 2, 3 and 5 levels', () => {
  const tiers = ['fast', 'think', 'deep']
  const pick = (efforts) => tiers.map((t) => pickEffort(efforts, t))
  assert.deepEqual(pick([]), [undefined, undefined, undefined])
  assert.deepEqual(pick(['only']), ['only', 'only', 'only'])
  assert.deepEqual(pick(['off', 'on']), ['off', 'on', 'on'])
  assert.deepEqual(pick(['low', 'medium', 'high']), ['low', 'medium', 'high'])
  assert.deepEqual(pick(['minimal', 'low', 'medium', 'high', 'max']), ['minimal', 'low', 'medium'])
})

test('describeDshModel: cached per model service and route, tolerant of errors, reports image input', async () => {
  const info = {
    inputModalities: ['text', 'image'],
    reasoning: { efforts: [{ id: 'low' }, { id: '' }, { id: 7 }, null, { id: 'high' }], defaultEffort: 'low' },
    context: { contextWindow: 128_000 },
  }
  const llm = profiledLlm(info)
  const route = { llm, provider: 'demo-provider', model: 'm1' }
  const ac = new AbortController()
  const a = describeDshModel(route, ac.signal)
  const b = describeDshModel({ ...route })
  assert.equal(a, b, 'the same lookup is shared')
  assert.deepEqual(await a, { efforts: ['low', 'high'], acceptsImages: true, contextWindow: 128_000 })
  assert.equal(llm.infoCalls.length, 1)
  assert.equal(llm.infoCalls[0].signal, ac.signal)
  await describeDshModel({ ...route, model: 'm2' })
  assert.equal(llm.infoCalls.length, 2, 'another model is looked up on its own')
  const other = profiledLlm(info)
  await describeDshModel({ ...route, llm: other })
  assert.equal(other.infoCalls.length, 1, 'another model service has its own cache')

  // Text-only and unknown modality.
  assert.equal((await describeDshModel({ llm: profiledLlm({ inputModalities: ['text'] }), provider: 'p', model: 'm' })).acceptsImages, false)
  const unknown = await describeDshModel({ llm: profiledLlm({ reasoning: { efforts: [{ id: 'x' }] } }), provider: 'p', model: 'm' })
  assert.deepEqual(unknown, { efforts: ['x'] })

  // Older DSH without resolveModelInfo, and a failing lookup: no efforts, never throws.
  assert.deepEqual(await describeDshModel({ llm: fakeLlm([]), provider: 'p', model: 'm' }), { efforts: [] })
  const failing = profiledLlm(new Error('model registry offline'))
  const failRoute = { llm: failing, provider: 'p', model: 'm' }
  assert.deepEqual(await describeDshModel(failRoute), { efforts: [] })
  await describeDshModel(failRoute)
  assert.equal(failing.infoCalls.length, 2, 'a failed lookup is not cached')
})

test('describeDshModel: the cache expires after five minutes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const llm = profiledLlm({ reasoning: { efforts: [{ id: 'low' }] } })
  const route = { llm, provider: 'p', model: 'm' }
  await describeDshModel(route)
  t.mock.timers.tick(5 * 60_000 - 1)
  await describeDshModel(route)
  assert.equal(llm.infoCalls.length, 1)
  t.mock.timers.tick(1)
  await describeDshModel(route)
  assert.equal(llm.infoCalls.length, 2)
})

test('streamViaDshLlm: effortTier picks from the model ladder and overrides the route effort', async () => {
  const drain = async (route, opts) => {
    for await (const _ of streamViaDshLlm(route, [{ role: 'user', content: 'x' }], opts)) { /* drain */ }
    return route.llm.calls[route.llm.calls.length - 1]
  }
  const ladder = { reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } }
  const route = { llm: profiledLlm(ladder), provider: 'p', model: 'm', reasoningEffort: 'medium' }
  assert.equal((await drain(route, { effortTier: 'fast' })).reasoningEffort, 'low')
  assert.equal((await drain(route, { effortTier: 'deep' })).reasoningEffort, 'high')
  assert.equal((await drain(route, {})).reasoningEffort, 'medium', 'no tier: the route effort')

  // No ladder: the route effort stays; nothing at all when neither exists.
  const flat = { llm: profiledLlm({}), provider: 'p', model: 'm', reasoningEffort: 'medium' }
  assert.equal((await drain(flat, { effortTier: 'deep' })).reasoningEffort, 'medium')
  const bare = { llm: profiledLlm(new Error('offline')), provider: 'p', model: 'm' }
  assert.equal('reasoningEffort' in (await drain(bare, { effortTier: 'think' })), false)
})

test('PlannerClient: effortTier reaches the DSH model; plannerProfile only on the DSH transport', async () => {
  const llm = profiledLlm({ inputModalities: ['text'], reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } })
  const routeDefaults = { currentSelection: () => ({ provider: 'demo-provider', model: 'flash', reasoningEffort: 'high' }) }
  const client = new PlannerClient({ env: NO_KEY_ENV, transport: 'dsh', dshRoute: () => resolveDshLlmRoute(llm, routeDefaults) })
  for await (const _ of client.stream([{ role: 'user', content: 'plan' }], { effortTier: 'fast' })) { /* drain */ }
  for await (const _ of client.stream([{ role: 'user', content: 'plan' }])) { /* drain */ }
  assert.deepEqual(llm.calls.map((c) => c.reasoningEffort), ['low', 'high'])
  assert.deepEqual(await client.plannerProfile(), { efforts: ['low', 'high'], acceptsImages: false })

  const direct = new PlannerClient({ env: NO_KEY_ENV, transport: 'anthropic', dshRoute: () => resolveDshLlmRoute(llm, routeDefaults) })
  assert.equal(await direct.plannerProfile(), null)
})

test('a real DSH LLM runtime delivers the image reference to the selected visual adapter and never forwards it after a route change', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { LlmAdapter, LlmRuntime, contentHasImage } = await import('@deepseek-ai/dsh-llm')
  const calls = []
  class VisualAdapter extends LlmAdapter {
    providerInfo(id) { return { id, name: 'Test' } }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: id === 'vision' ? ['text', 'image'] : ['text'] }
    }
    async *stream({ messages }) {
      calls.push(messages[0].content)
      yield { type: 'text-delta', index: 0, text: 'received' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const ctx = new Context()
  const fiber = ctx.plugin(LlmRuntime)
  await new Promise((resolve) => setTimeout(resolve, 15))
  try {
    const llm = ctx.get('llm')
    assert.ok(llm)
    llm.registerAdapter(['demo'], new VisualAdapter())
    let model = 'vision'
    const client = new PlannerClient({ env: NO_KEY_ENV, transport: 'dsh', dshRoute: () => ({ provider: 'demo', model, llm }) })
    const route = await client.imageRoute(new AbortController().signal)
    assert.deepEqual(route, { provider: 'demo', model })
    const attachment = { attachmentId: 'fixture', mediaType: 'image/png', width: 800, height: 600, bytes: 8192 }
    const windowImage = { ...route, attachment }
    const request = [{ role: 'user', content: 'Which shape is highlighted?' }]
    const output = await client.complete(request, { windowImage })
    assert.equal(output.text, 'received')
    assert.ok(contentHasImage(calls[0]))
    assert.deepEqual(calls[0][1], { type: 'image', attachment })
    model = 'text'
    assert.equal(await client.imageRoute(new AbortController().signal), undefined)
    await assert.rejects(client.complete(request, { windowImage }), /image withheld/)
    assert.equal(calls.length, 1)
    await client.complete(request)
    assert.equal(contentHasImage(calls[1]), false)
  } finally {
    await fiber.dispose()
  }
})

test('DSH max-tokens finish reports an interrupted turn after streaming its prefix', async () => {
  const route = { llm: fakeLlm([
    { type: 'text-delta', index: 0, text: '{"kind":"done"}' },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]), provider: 'demo-provider', model: 'flash' }
  const parts = []
  await assert.rejects(async () => {
    for await (const text of streamViaDshLlm(route, [{ role: 'user', content: 'check' }])) parts.push(text)
  }, /max-tokens/)
  assert.deepEqual(parts, ['{"kind":"done"}'])
})
