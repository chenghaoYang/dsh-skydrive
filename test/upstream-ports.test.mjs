/**
 * Host ports of upstream Freefall community PRs (walidboulanouar/freefall):
 *  - #32  JSON split across SSE `data:` lines (+ UTF-8 safe chunk decoding) -> src/host/sse.ts,
 *         PlannerClient.stream
 *  - #7   a stream that ends before message_stop is an error, not a complete plan
 *  - #16  completion stays `unverified` when the final check returns no / a low verdict
 *  - #33  deny-list sees through shell obfuscation (`s\udo`, `${IFS}`), also for ui_type
 *  - #12  a stale partial voice transcript can never start a run
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { SseJsonDecoder, isIncompleteJsonPrefix } from '../src/host/sse.ts'
import { PlannerClient, PlannerError } from '../src/host/planner-client.ts'
import { DEFAULT_SETTINGS } from '../src/host/config.ts'
import { SafetyGate, normalizeForDeny } from '../src/host/safety.ts'
import { DshInternalBridge } from '../src/host/dsh-bridge.ts'
import { ApprovalHub } from '../src/host/approval-hub.ts'
import { UiBridge } from '../src/host/ui-bridge.ts'
import { SkyDriveRunner } from '../src/host/runner.ts'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function withHttpServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise((res) => server.listen(0, '127.0.0.1', res))
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    server.closeAllConnections?.()
    await new Promise((res) => server.close(res))
  }
}

function decodeAll(body, { byteAtATime = false } = {}) {
  const decoder = new SseJsonDecoder()
  const out = []
  const bytes = Buffer.from(body, 'utf8')
  if (byteAtATime) {
    for (let i = 0; i < bytes.length; i++) out.push(...decoder.push(bytes.subarray(i, i + 1)))
  } else {
    out.push(...decoder.push(bytes))
  }
  out.push(...decoder.end())
  return out
}

const texts = (events) => events.map((e) => e.choices?.[0]?.delta?.content ?? e.delta?.text)

// ---------------------------------------------------------------------------
// #32 SSE decoder
// ---------------------------------------------------------------------------

test('SseJsonDecoder: multi-line event with a comment, delivered one byte at a time (#32)', () => {
  const body =
    'event: message\r\n' +
    'data: {"choices": [\r\n' +
    ': keepalive\r\n' +
    'data: {"delta": {"content": "hello"}}\r\n' +
    'data:]}\r\n\r\n' +
    'data: [DONE]\r\n\r\n' +
    'data: {"choices": [{"delta": {"content": "ignored"}}]}\r\n\r\n'
  assert.deepEqual(texts(decodeAll(body, { byteAtATime: true })), ['hello'])
  assert.deepEqual(texts(decodeAll(body)), ['hello'])
})

test('SseJsonDecoder: blank line drops an incomplete event, EOF keeps the last one (#32)', () => {
  const body =
    'data: {"choices":\n\n' +
    'data: {"choices":\n' +
    'data: [{"delta": {"content": "last"}}]}'
  assert.deepEqual(texts(decodeAll(body)), ['last'])
})

test('SseJsonDecoder: single-line events without separators and a bad line (#32)', () => {
  const noSep =
    'data: {"choices": [{"delta": {"content": "one"}}]}\n' +
    'data: {"choices": [{"delta": {"content": "two"}}]}\n' +
    'data: [DONE]\n'
  assert.deepEqual(texts(decodeAll(noSep)), ['one', 'two'])
  const bad = 'data: not-json\ndata: {"choices": [{"delta": {"content": "ok"}}]}\n\n'
  assert.deepEqual(texts(decodeAll(bad)), ['ok'])
})

test('SseJsonDecoder: a multi-byte character split across chunks survives', () => {
  const body = `data: ${JSON.stringify({ delta: { text: '你好，世界' } })}\n\n`
  const events = decodeAll(body, { byteAtATime: true })
  assert.deepEqual(texts(events), ['你好，世界'])
  assert.ok(!JSON.stringify(events).includes('�'))
})

test('isIncompleteJsonPrefix', () => {
  assert.equal(isIncompleteJsonPrefix('{"a": ['), true)
  assert.equal(isIncompleteJsonPrefix('{"a": "unterminated'), true)
  assert.equal(isIncompleteJsonPrefix('{"a": 1}'), false)
  assert.equal(isIncompleteJsonPrefix('{"a" 1}'), false)
  assert.equal(isIncompleteJsonPrefix('not-json'), false)
  assert.equal(isIncompleteJsonPrefix('{"a": "}"'), true)
})

// ---------------------------------------------------------------------------
// #32 + #7 through PlannerClient
// ---------------------------------------------------------------------------

function writeChunks(res, parts) {
  return (async () => {
    for (const p of parts) {
      res.write(p)
      await sleep(5)
    }
    res.end()
  })()
}

test('PlannerClient: multi-line data and a UTF-8 char split across TCP chunks (#32)', async () => {
  const body = Buffer.from(
    'data: {"type":"message_start","message":{"model":"planner-test","usage":{"input_tokens":1}}}\n\n' +
      'data: {"type":"content_block_delta",\n' +
      'data:  "delta":{"type":"text_delta","text":"你好"}}\n\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
    'utf8',
  )
  const cut = body.indexOf(Buffer.from('你', 'utf8')) + 1 // inside the 3-byte character
  await withHttpServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      void writeChunks(res, [body.subarray(0, cut), body.subarray(cut)])
    },
    async (baseUrl) => {
      const planner = new PlannerClient({ transport: 'anthropic', model: 'demo-planner', url: baseUrl, apiKey: 'test-key', maxRetries: 0 })
      const result = await planner.complete([{ role: 'user', content: 'hi' }])
      assert.equal(result.text, '你好')
      assert.equal(result.stopReason, 'end_turn')
    },
  )
})

test('PlannerClient: a stream cut before message_stop is an error and is not retried (#7)', async () => {
  let requests = 0
  await withHttpServer(
    (_req, res) => {
      requests++
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(
        `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: '{"kind":"say","args":{"text":"half' } })}\n\n`,
      )
      res.end()
    },
    async (baseUrl) => {
      const planner = new PlannerClient({ transport: 'anthropic', model: 'demo-planner', url: baseUrl, apiKey: 'test-key', maxRetries: 2, retryBaseDelayMs: 0 })
      await assert.rejects(
        planner.complete([{ role: 'user', content: 'hi' }]),
        (err) => err instanceof PlannerError && /ended before message_stop/.test(err.message),
      )
      assert.equal(requests, 1)
    },
  )
})

test('PlannerClient: [DONE] or message_stop alone also count as a complete stream (#7)', async () => {
  for (const tail of ['data: [DONE]\n\n', `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`]) {
    await withHttpServer(
      (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } })}\n\n`)
        res.end(tail)
      },
      async (baseUrl) => {
        const planner = new PlannerClient({ transport: 'anthropic', model: 'demo-planner', url: baseUrl, apiKey: 'test-key', maxRetries: 0 })
        assert.equal((await planner.complete([{ role: 'user', content: 'hi' }])).text, 'ok')
      },
    )
  }
})

// ---------------------------------------------------------------------------
// #33 deny-list hardening
// ---------------------------------------------------------------------------

test('SafetyGate: deny-list sees through shell obfuscation and covers ui_type (#33)', async () => {
  assert.equal(normalizeForDeny('s\\udo ls'), 'sudo ls')
  assert.equal(normalizeForDeny('rm${IFS}-rf${IFS}/'), 'rm -rf /')
  const gate = new SafetyGate()
  const verdict = (action, opts = {}) => gate.evaluate(action, { mode: 'live', ...opts })

  const obfuscatedSudo = await verdict({ kind: 'send_prompt', args: { sessionId: 's', text: 'run s\\udo reboot' } })
  assert.equal(obfuscatedSudo.decision, 'deny')
  const ifsRm = await verdict({ kind: 'write_terminal', args: { sessionId: 's', id: 't', data: 'rm${IFS}-rf${IFS}/\n' } })
  assert.equal(ifsRm.decision, 'deny')
  // Even dry-run / autoConfirm never bypass hard deny.
  const uiTypeDeny = await verdict(
    { kind: 'ui_type', args: { selector: '#composer', text: 'sudo rm -rf ~' } },
    { mode: 'dry-run', autoConfirm: true },
  )
  assert.equal(uiTypeDeny.decision, 'deny')

  const plain = await verdict({ kind: 'ui_type', args: { selector: '#composer', text: 'hello there' } })
  assert.equal(plain.decision, 'allow')
  const submitRisky = await verdict({
    kind: 'ui_type',
    args: { selector: '#composer', text: 'deploy this to production', submit: true },
  })
  assert.equal(submitRisky.decision, 'confirm')
  const submitAuto = await verdict(
    { kind: 'ui_type', args: { selector: '#composer', text: 'deploy this to production', submit: true } },
    { autoConfirm: true },
  )
  assert.equal(submitAuto.decision, 'allow')
})

// ---------------------------------------------------------------------------
// #16 completion verification and #12 stale voice partials (SkyDriveRunner)
// ---------------------------------------------------------------------------

function writePlannerTurn(res, lines) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: lines.join('\n') + '\n' } })}\n\n`)
  res.end(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } })}\n\n`)
}

function makeRunner(baseUrl, systemOne) {
  const mockCtx = {
    get(name) {
      if (name === 'sessionController') {
        return {
          list: async () => [],
          create: async () => ({ sessionId: 's-port' }),
          rename: async ({ sessionId, title }) => ({ sessionId, title }),
        }
      }
      return undefined
    },
  }
  const settings = { ...DEFAULT_SETTINGS, plannerUrl: baseUrl, deciderBackend: 'systemone' }
  const planner = new PlannerClient({ transport: 'anthropic', model: 'demo-planner', url: baseUrl, apiKey: 'test-key', maxRetries: 0 })
  const safety = new SafetyGate({ deciderBackend: 'local' })
  const hub = new ApprovalHub({}, () => settings)
  const ui = new UiBridge()
  const bridge = new DshInternalBridge(mockCtx, { approvalHub: hub })
  const runner = new SkyDriveRunner(bridge, planner, safety, hub, ui, () => settings, systemOne)
  return {
    runner,
    async dispose() {
      await runner.dispose()
      hub.dispose()
      ui.dispose()
    },
  }
}

test('SkyDriveRunner: done with no / low / good SystemOne verdict (#16)', async () => {
  let plannerCalls = 0
  await withHttpServer(
    (_req, res) => {
      plannerCalls++
      // The action turn, then (having seen its result) the done turn.
      writePlannerTurn(
        res,
        plannerCalls % 2 === 1
          ? [JSON.stringify({ kind: 'create_session', args: { title: 'Port test' } })]
          : [JSON.stringify({ kind: 'done', args: { summary: 'Created the session' } })],
      )
    },
    async (baseUrl) => {
      const cases = [
        { name: 'no verdict', check: async () => { throw new Error('SystemOne offline') }, expect: 'unverified' },
        { name: 'low verdict', check: async () => ({ probability: 0.2, latencyMs: 1, backend: 'systemone:test' }), expect: 'unverified' },
        { name: 'good verdict', check: async () => ({ probability: 0.9, latencyMs: 1, backend: 'systemone:test' }), expect: 'verified' },
      ]
      for (const c of cases) {
        plannerCalls = 0
        const systemOne = {
          checkStepDone: c.check,
          assessRisk: async () => { throw new Error('not used') },
          checkVoiceIntent: async () => { throw new Error('not used') },
        }
        const h = makeRunner(baseUrl, systemOne)
        try {
          const finished = await h.runner.startRun({ text: 'Create a session', mode: 'background', autoConfirm: true, maxTurns: 3 }).done
          assert.equal(finished.status, 'done', c.name)
          assert.equal(finished.verification, c.expect, c.name)
          assert.equal(plannerCalls, 2, `${c.name}: after done the planner must not be asked to repeat a possibly applied action`)
          assert.equal(finished.turn, 2, c.name)
          assert.equal(finished.summary, 'Created the session', c.name)
          if (c.expect === 'unverified') {
            assert.match(finished.verificationNote, /step_done/, c.name)
            assert.match(finished.activeStepSummary, /\(unverified\)$/, c.name)
          }
        } finally {
          await h.dispose()
        }
      }

      // Without a SystemOne client the check does not apply: `skipped`, still done.
      plannerCalls = 0
      const h = makeRunner(baseUrl, undefined)
      try {
        const finished = await h.runner.startRun({ text: 'Create a session', mode: 'background', autoConfirm: true }).done
        assert.equal(finished.status, 'done')
        assert.equal(finished.verification, 'skipped')
      } finally {
        await h.dispose()
      }
    },
  )
})

test('SkyDriveRunner.judgeVoiceIntent: a superseded or post-final partial never starts a run (#12)', async () => {
  const pending = []
  const systemOne = {
    checkStepDone: async () => { throw new Error('not used') },
    assessRisk: async () => { throw new Error('not used') },
    checkVoiceIntent: (text, _ctx, signal) =>
      new Promise((resolve, reject) => {
        const entry = { text, release: () => resolve({ addressed: 0.99, intentReady: 0.99, backend: 'systemone:test', latencyMs: 1 }) }
        pending.push(entry)
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
      }),
  }
  await withHttpServer(
    (_req, res) => res.end(),
    async (baseUrl) => {
      const h = makeRunner(baseUrl, systemOne)
      try {
        const runner = h.runner
        // Partial #1 is still being judged when partial #2 arrives: #1 is aborted and stale.
        const first = runner.judgeVoiceIntent('SkyDrive create a', undefined, undefined, { utteranceId: 'u1', seq: 1 })
        await sleep(5)
        const second = runner.judgeVoiceIntent('SkyDrive create a new session', undefined, undefined, { utteranceId: 'u1', seq: 2 })
        await sleep(5)
        const r1 = await first
        assert.equal(r1.stale, true)
        assert.equal(r1.shouldStart, false)
        pending.at(-1).release()
        const r2 = await second
        assert.equal(r2.shouldStart, true)
        assert.ok(!r2.stale)

        // An older seq arriving late is stale without calling SystemOne.
        const before = pending.length
        const late = await runner.judgeVoiceIntent('SkyDrive create', undefined, undefined, { utteranceId: 'u1', seq: 1 })
        assert.equal(late.stale, true)
        assert.equal(late.shouldStart, false)
        assert.equal(pending.length, before)

        // After the final, later partials of that utterance are stale.
        const fin = runner.judgeVoiceIntent('SkyDrive create a new session', undefined, undefined, { utteranceId: 'u1', seq: 3, final: true })
        await sleep(5)
        pending.at(-1).release()
        assert.equal((await fin).shouldStart, true)
        const afterFinal = await runner.judgeVoiceIntent('SkyDrive create a new session please', undefined, undefined, { utteranceId: 'u1', seq: 4 })
        assert.equal(afterFinal.stale, true)
        assert.equal(afterFinal.shouldStart, false)

        // Legacy callers without an utterance id are unaffected.
        const legacy = runner.judgeVoiceIntent('SkyDrive create a new session')
        await sleep(5)
        pending.at(-1).release()
        const legacyResult = await legacy
        assert.equal(legacyResult.shouldStart, true)
        assert.equal(legacyResult.stale, undefined)
      } finally {
        await h.dispose()
      }
    },
  )
})

test('Token limit cannot flush a syntactically valid but unterminated final action (#722)', async () => {
  let requests = 0
  await withHttpServer((_req, res) => {
    requests++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const text = JSON.stringify({ kind: 'create_session', args: { title: 'never dispatch' } })
    for (const event of [
      { type: 'content_block_delta', delta: { type: 'text_delta', text } },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
      { type: 'message_stop' },
    ]) res.write('data: ' + JSON.stringify(event) + '\n\n')
    res.end()
  }, async baseUrl => {
    const h = makeRunner(baseUrl)
    try {
      const r = await h.runner.startRun({ text: 'cut off', mode: 'background', autoConfirm: true }).done
      assert.equal(requests, 1)
      assert.equal(r.status, 'error')
      assert.match(r.error, /max_tokens/)
      assert.deepEqual(r.steps, [])
    } finally { await h.dispose() }
  })
})
