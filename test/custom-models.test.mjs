// Exercise direct providers against a disposable loopback server. No live model,
// user credentials, desktop input, real microphone or external network access.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { PlannerClient } from '../src/host/planner-client.ts'
import { SystemOneClient } from '../src/host/systemone-client.ts'
import { SafetyGate } from '../src/host/safety.ts'
import { DEFAULT_SETTINGS } from '../src/host/config.ts'
import { registerSkyDriveRoutes } from '../src/host/routes.ts'

async function loopback(t, handler) {
  const calls = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    calls.push({ payload: JSON.parse(Buffer.concat(chunks)), auth: req.headers.authorization, url: req.url })
    handler(res, calls.at(-1))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return { url: 'http://127.0.0.1:' + server.address().port, calls }
}

const messages = [{ role: 'user', content: 'demo' }]

test('OpenAI planner accepts only a clean finish and never retries partial actions', async t => {
  let finish = 'stop'
  const { url, calls } = await loopback(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'hidden' } }] }) + '\n\n')
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '点击' } }] }) + '\n\n')
    if (finish) res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] }) + '\n\n')
    res.end('data: [DONE]\n\n')
  })
  const planner = new PlannerClient({ transport: 'openai', url, model: 'demo' })
  assert.equal((await planner.complete(messages)).text, '点击')
  assert.equal(calls[0].url, '/v1/chat/completions')
  assert.equal(calls[0].auth, undefined)
  for (finish of ['length', 'content_filter', null]) {
    await assert.rejects(planner.complete(messages), /interrupted|finish_reason/)
  }
  assert.equal(calls.length, 4)
})

test('Missing selected key, withheld window image and denied API each stop on that route', async t => {
  const { url, calls } = await loopback(t, res => {
    res.writeHead(403); res.end('should never appear in an error')
  })
  const planner = new PlannerClient({ transport: 'openai', model: 'demo', url, env: {}, apiKeyEnv: 'UNSET' })
  assert.equal((await planner.checkHealth()).missingKey, true)
  await assert.rejects(planner.complete(messages), /key variable/)
  planner.updateOptions({ apiKeyEnv: '' })
  await assert.rejects(planner.complete(messages, { windowImage: { provider: 'dsh', model: 'demo' } }), /withheld/)
  assert.equal(calls.length, 0)
  await assert.rejects(planner.complete(messages), err => err.status === 403 && !err.message.includes('never appear'))
  assert.equal(calls.length, 1)
})

test('Bad, incomplete and out-of-range chat decisions cannot approve a mutation', async t => {
  let result
  const { url, calls } = await loopback(t, res => res.end(JSON.stringify({ choices: [result] })))
  for (const [finish_reason, content] of [
    ['stop','{}'], ['stop','not json'], ['length','{"answers":{"risk":{"type":"score","score":0}}}'],
    ['stop','{"answers":{"risk":{"type":"score","score":-1}}}'],
    ['stop','{"answers":{"risk":{"type":"noul","noul":0.1}}}'],
  ]) {
    result = { finish_reason, message: { content } }
    const client = new SystemOneClient({ backend: 'openai', url, model: 'check' })
    const gate = new SafetyGate({ systemOneClient: client, deciderBackend: 'openai' })
    const verdict = await gate.evaluate({ kind: 'rename_session', args: { title: 'demo' } })
    assert.equal(verdict.decision, 'confirm')
    assert.equal(verdict.failClosed, true)
    client.dispose()
  }
  assert.equal(calls.length, 5)
})

test('The model form can change only the selected providers and computer access, with a live readback', async () => {
  const routes = new Map()
  let state = DEFAULT_SETTINGS
  let active = 0
  const writes = []
  registerSkyDriveRoutes({
    effect: fn => fn(),
    connection: { fetch: { register: route => { routes.set(route.path, route); return () => {} } } },
  }, {
    runner: { activeRunCount: () => active },
    getSettings: () => state,
    updateModels: async patch => { writes.push(patch); state = { ...state, ...patch } },
  })
  const route = routes.get('/api/skydrive/models')
  const send = body => route.fetch(new Request('http://localhost/api/skydrive/models', body ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  } : {}))
  const original = (await (await send()).json()).models
  assert.equal('autoApproveSafe' in original, false)
  for (const patch of [
    { autoApproveSafe: true }, { deciderBackend: 'unknown' }, { plannerModel: {} },
    { plannerTransport: 'openai' }, { dshProvider: 'partial' },
    { audioUrl: 'https://example.invalid/path?profile=demo' }, { deciderApiKeyEnv: 'not a name' },
  ]) assert.equal((await send(patch)).status, 400)
  const patch = { audioTransport: 'openai', audioUrl: 'http://localhost:8080/v1', voiceInput: true, audioModel: 'demo' }
  active = 1
  assert.equal((await send(patch)).status, 409)
  active = 0
  assert.equal((await send({ ...original, ...patch })).status, 200)
  assert.deepEqual(writes, [patch])
  assert.deepEqual((await (await send()).json()).models, { ...original, ...patch })
})
