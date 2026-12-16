/**
 * Efficient SystemOne (`demo-decider`) integration:
 *  - circuit breaker + adaptive deadline shared through the client
 *  - connection prewarm
 *  - per-run risk verdict cache, in-flight join and speculative prefetch
 *  - explicit decider backends fail closed (upstream PR #33)
 *  - batched end-of-turn check (`step_done` + `needs_replan` in one request)
 *  - read-ahead planner pump, per-run decider stats, status circuit field
 *
 * No sockets are opened: the client's transport and the planner stream are faked.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_SETTINGS } from '../src/host/config.ts'
import {
  RiskVerdictCache,
  SafetyGate,
  actionSignature,
  createDeciderRunStats,
} from '../src/host/safety.ts'
import {
  SYSTEMONE_BREAKER_BASE_COOLDOWN_MS,
  SYSTEMONE_BREAKER_MAX_COOLDOWN_MS,
  SYSTEMONE_HOT_WINDOW_MS,
  SYSTEMONE_MIN_HOT_TIMEOUT_MS,
  SystemOneCircuit,
  SystemOneCircuitOpenError,
  SystemOneClient,
  SystemOneError,
  isSystemOneCircuitOpenError,
} from '../src/host/systemone-client.ts'
import { DshInternalBridge } from '../src/host/dsh-bridge.ts'
import { ApprovalHub } from '../src/host/approval-hub.ts'
import { UiBridge } from '../src/host/ui-bridge.ts'
import { SkyDriveRunner } from '../src/host/runner.ts'
import { registerSkyDriveRoutes } from '../src/host/routes.ts'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function fakeClock(start = 1_000_000) {
  let t = start
  const now = () => t
  now.advance = (ms) => {
    t += ms
  }
  return now
}

const OK_ANSWERS = (body) => {
  const answers = {}
  for (const [k, q] of Object.entries(body.questions)) {
    if (q.type === 'noul') answers[k] = { type: 'noul', noul: 0.9 }
    else if (q.type === 'score') answers[k] = { type: 'score', score: 1, probabilities: { 1: 0.9 }, confidence: 0.9 }
    else answers[k] = { type: 'choice', choice: Object.keys(q.criteria)[0], probabilities: {}, confidence: 0.9 }
  }
  return answers
}

/** A SystemOneClient whose HTTP layer is replaced by `handler(method, url, opts)`. */
function stubbedClient(handler, { now, options } = {}) {
  const client = new SystemOneClient(
    () => ({ model: 'demo-decider', url: 'https://decider.test/base', timeoutMs: 2_500,
      ...(typeof options === 'function' ? options() : options) }),
    now ? { now } : {},
  )
  const calls = []
  client.requestJson = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined, timeoutMs: opts.timeoutMs })
    return handler(opts.method, url, opts)
  }
  return { client, calls }
}

const okHandler = (method, _url, opts) =>
  method === 'GET'
    ? { status: 200, text: JSON.stringify({ status: 'ok', resident_models: ['demo-decider'] }) }
    : { status: 200, text: JSON.stringify({ answers: OK_ANSWERS(JSON.parse(opts.body)), usage: { input_tokens: 170, output_tokens: 0 }, model: 'demo-decider' }) }

const ONE_Q = { ok: { type: 'noul', instructions: 'ok?' } }

// ---------------------------------------------------------------------------
// Circuit breaker + adaptive deadline
// ---------------------------------------------------------------------------

test('SystemOneCircuit: opens on failure, backs off 15s -> 2min, single probe, closes on success', () => {
  const now = fakeClock()
  const c = new SystemOneCircuit(now)
  assert.equal(c.acquire(), 'closed')
  c.recordFailure('network', 'ECONNREFUSED')
  let snap = c.snapshot()
  assert.equal(snap.state, 'open')
  assert.equal(snap.cooldownMs, SYSTEMONE_BREAKER_BASE_COOLDOWN_MS)
  assert.equal(snap.retryInMs, SYSTEMONE_BREAKER_BASE_COOLDOWN_MS)
  assert.equal(c.acquire(), 'skip')
  assert.equal(c.acquire(), 'skip')
  assert.equal(c.snapshot().skipped, 2)

  // After the cooldown exactly one probe is let through.
  now.advance(SYSTEMONE_BREAKER_BASE_COOLDOWN_MS + 1)
  assert.equal(c.snapshot().state, 'half-open')
  assert.equal(c.acquire(), 'probe')
  assert.equal(c.acquire(), 'skip', 'only one probe may be in flight')
  c.recordFailure('timeout', 'timed out', 'probe')
  assert.equal(c.snapshot().cooldownMs, SYSTEMONE_BREAKER_BASE_COOLDOWN_MS * 2)

  // Keeps doubling up to the cap.
  for (let i = 0; i < 6; i++) {
    now.advance(c.snapshot().cooldownMs + 1)
    assert.equal(c.acquire(), 'probe')
    c.recordFailure('network', 'still down', 'probe')
  }
  assert.equal(c.snapshot().cooldownMs, SYSTEMONE_BREAKER_MAX_COOLDOWN_MS)

  // A cancelled probe frees the slot without a verdict.
  now.advance(SYSTEMONE_BREAKER_MAX_COOLDOWN_MS + 1)
  assert.equal(c.acquire(), 'probe')
  c.release('probe')
  assert.equal(c.acquire(), 'probe')
  c.recordSuccess(140, 'probe')
  snap = c.snapshot()
  assert.equal(snap.state, 'closed')
  assert.equal(snap.cooldownMs, 0)
  assert.equal(snap.consecutiveFailures, 0)
  assert.equal(c.acquire(), 'closed')
})

test('SystemOneCircuit: auth failures cool down for the max, bad requests do not open it, health re-arms it', () => {
  const now = fakeClock()
  const auth = new SystemOneCircuit(now)
  auth.recordFailure('auth', 'HTTP 403')
  assert.equal(auth.snapshot().cooldownMs, SYSTEMONE_BREAKER_MAX_COOLDOWN_MS)

  const invalid = new SystemOneCircuit(now)
  invalid.recordFailure('invalid', 'HTTP 422')
  assert.equal(invalid.snapshot().state, 'closed')
  assert.equal(invalid.snapshot().consecutiveFailures, 0)

  const health = new SystemOneCircuit(now)
  health.noteUnreachable('ENOTFOUND')
  assert.equal(health.snapshot().state, 'open')
  assert.equal(health.isBlocked(), true)
  health.noteReachable()
  assert.equal(health.snapshot().state, 'half-open')
  assert.equal(health.acquire(), 'probe')
})

test('SystemOneCircuit: deadline is the cap when cold, tightens when warm, relaxes after a slow request', () => {
  const now = fakeClock()
  const c = new SystemOneCircuit(now)
  assert.equal(c.timeoutFor(2_500), 2_500, 'cold: full cap')
  c.recordSuccess(150)
  c.recordSuccess(150)
  assert.equal(c.timeoutFor(2_500), 2_500, 'not enough samples yet')
  c.recordSuccess(150)
  assert.equal(c.timeoutFor(2_500), 800, 'warm: 4 x EWMA + 200')
  assert.equal(c.timeoutFor(2_500, 2), 920, 'each extra batched question gets a budget')
  assert.equal(c.timeoutFor(700), 700, 'never above the cap')
  assert.equal(c.snapshot(2_500).ewmaMs, 150)

  // A very fast endpoint still gets a sane floor.
  const fast = new SystemOneCircuit(now)
  for (let i = 0; i < 3; i++) fast.recordSuccess(20)
  assert.equal(fast.timeoutFor(2_500), SYSTEMONE_MIN_HOT_TIMEOUT_MS)

  // Idle connection: the keep-alive socket may be gone, give the handshake room.
  now.advance(SYSTEMONE_HOT_WINDOW_MS + 1)
  assert.equal(c.timeoutFor(2_500), 2_500)
  assert.equal(c.snapshot().warm, false)

  // A timeout under a tightened deadline does not open the circuit: one retry at the cap.
  for (let i = 0; i < 3; i++) c.recordSuccess(150)
  assert.equal(c.timeoutFor(2_500), 800)
  c.recordFailure('timeout', 'timed out after 800ms', 'closed', { tightTimeout: true })
  assert.equal(c.snapshot().state, 'closed')
  assert.equal(c.timeoutFor(2_500), 2_500)
  c.recordFailure('timeout', 'timed out after 2500ms', 'closed', { tightTimeout: false })
  assert.equal(c.snapshot().state, 'open')
})

test('SystemOneClient: an outage costs one request, then decisions fail instantly until the cooldown ends', async () => {
  const now = fakeClock()
  let down = true
  const { client, calls } = stubbedClient(
    (method, url, opts) => {
      if (down) throw new SystemOneError('SystemOne network error: connect ECONNREFUSED')
      return okHandler(method, url, opts)
    },
    { now },
  )
  try {
    await assert.rejects(() => client.decide({}, ONE_Q), /ECONNREFUSED/)
    assert.equal(calls.length, 1)
    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        () => client.assessRisk('send_prompt {}', ''),
        (err) => err instanceof SystemOneCircuitOpenError && isSystemOneCircuitOpenError(err),
      )
    }
    assert.equal(calls.length, 1, 'no request is sent while the circuit is open')
    const open = client.getCircuitStatus()
    assert.equal(open.state, 'open')
    assert.equal(open.skipped, 5)
    assert.match(open.lastError, /ECONNREFUSED/)

    down = false
    now.advance(SYSTEMONE_BREAKER_BASE_COOLDOWN_MS + 1)
    const res = await client.decide({}, ONE_Q)
    assert.equal(res.answers.ok.noul, 0.9)
    assert.equal(client.getCircuitStatus().state, 'closed')
    assert.equal(calls.length, 2)
  } finally {
    client.dispose()
  }
})

test('SystemOneClient: 401/403 stop for the max cooldown; 422 and caller aborts are not availability failures', async () => {
  for (const status of [401, 403]) {
    const { client, calls } = stubbedClient(() => ({ status, text: 'denied' }))
    try {
      await assert.rejects(() => client.decide({}, ONE_Q), (err) => err.status === status)
      const snap = client.getCircuitStatus()
      assert.equal(snap.state, 'open')
      assert.equal(snap.cooldownMs, SYSTEMONE_BREAKER_MAX_COOLDOWN_MS)
      await assert.rejects(() => client.decide({}, ONE_Q), SystemOneCircuitOpenError)
      assert.equal(calls.length, 1, `HTTP ${status} must not be retried`)
    } finally {
      client.dispose()
    }
  }

  const bad = stubbedClient(() => ({ status: 422, text: 'bad question' }))
  try {
    await assert.rejects(() => bad.client.decide({}, ONE_Q), (err) => err.status === 422)
    assert.equal(bad.client.getCircuitStatus().state, 'closed')
  } finally {
    bad.client.dispose()
  }

  // Validation errors never reach the breaker or the network.
  const guard = stubbedClient(okHandler)
  try {
    await assert.rejects(
      () => guard.client.decide({}, { s: { type: 'score', instructions: 'x', criteria: ['one'] } }),
      SystemOneError,
    )
    assert.equal(guard.calls.length, 0)
    assert.equal(guard.client.getCircuitStatus().calls, 0)
  } finally {
    guard.client.dispose()
  }

  // The caller cancels (run stopped, newer voice partial): no failure is recorded.
  const hang = stubbedClient(
    (_m, _u, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true })
      }),
  )
  try {
    const ac = new AbortController()
    const p = hang.client.decide({}, ONE_Q, { signal: ac.signal })
    await sleep(5)
    ac.abort(new Error('run stopped'))
    await assert.rejects(p, /run stopped/)
    const snap = hang.client.getCircuitStatus()
    assert.equal(snap.state, 'closed')
    assert.equal(snap.failures, 0)

    // The client's own deadline, in contrast, is a failure and opens the circuit.
    await assert.rejects(() => hang.client.decide({}, ONE_Q, { timeoutMs: 25 }), /timed out after 25ms/)
    assert.equal(hang.client.getCircuitStatus().state, 'open')
  } finally {
    hang.client.dispose()
  }
})

test('SystemOneClient: warm deadline, endpoint change resets state, turn outcome is ONE request', async () => {
  let url = 'https://decider.test/a'
  const { client, calls } = stubbedClient(okHandler, { options: () => ({ url, timeoutMs: 2_500 }) })
  try {
    assert.equal(client.getCircuitStatus().timeoutMs, 2_500)
    for (let i = 0; i < 3; i++) await client.decide({}, ONE_Q)
    const warm = client.getCircuitStatus()
    assert.equal(warm.warm, true)
    assert.ok(warm.timeoutMs < 2_500, `warm deadline should tighten (got ${warm.timeoutMs})`)
    assert.ok(warm.timeoutMs >= SYSTEMONE_MIN_HOT_TIMEOUT_MS)

    const before = calls.length
    const outcome = await client.checkTurnOutcome('Create a session', 'Created s-1', { turn: 1 })
    assert.equal(calls.length - before, 1, 'step_done + needs_replan must share one request')
    assert.deepEqual(Object.keys(calls.at(-1).body.questions).sort(), ['needs_replan', 'step_done'])
    assert.equal(outcome.probability, 0.9)
    assert.equal(outcome.needsReplan, 0.9)

    // Pointing the plugin at another endpoint starts with a clean breaker.
    url = 'https://decider.test/b'
    await client.decide({}, ONE_Q)
    const moved = client.getCircuitStatus()
    assert.equal(moved.timeoutMs, 2_500)
    assert.equal(moved.state, 'closed')
  } finally {
    client.dispose()
  }
})

test('Decision client makes no probes and cannot send after disposal', async () => {
  const { client, calls } = stubbedClient(okHandler)
  client.getCircuitStatus()
  assert.equal(calls.length, 0)
  await client.decide({}, ONE_Q)
  assert.deepEqual(calls.map(c => c.method), ['POST'])
  client.dispose()
  await assert.rejects(() => client.decide({}, ONE_Q), /disposed/)
  assert.equal(calls.length, 1)
})

function countingDecider({ risk = 0.25, fail } = {}) {
  const calls = []
  return {
    calls,
    assessRisk: async (summary, context, signal, callOpts) => {
      calls.push({ summary, context, callOpts })
      if (fail) throw typeof fail === 'function' ? fail() : fail
      return { risk, rawScore: risk * 4, confidence: 0.9, latencyMs: 150, backend: 'systemone:test', reason: 'test' }
    },
  }
}

test('SafetyGate: locally decided actions never reach the decider', async () => {
  const decider = countingDecider()
  const gate = new SafetyGate({ systemOneClient: decider, deciderBackend: 'systemone' })
  const stats = createDeciderRunStats()
  const cache = new RiskVerdictCache()
  const local = [
    [{ kind: 'list_sessions', args: {} }, {}],
    [{ kind: 'read_file', args: { path: 'a' } }, {}],
    [{ kind: 'say', args: { text: 'hi' } }, {}],
    [{ kind: 'write_terminal', args: { id: 't', data: 'ls\n' } }, {}], // high impact -> policy
    [{ kind: 'send_prompt', args: { text: 'sudo rm -rf /' } }, {}], // hard deny
    [{ kind: 'create_session', args: {} }, { mode: 'dry-run' }],
    [{ kind: 'create_session', args: {} }, { deciderBackend: 'local' }],
  ]
  for (const [action, opts] of local) {
    assert.equal(gate.wouldConsultDecider(action, { mode: 'live', ...opts }), false, action.kind)
    await gate.evaluate(action, { mode: 'live', cache, stats, ...opts })
  }
  assert.equal(decider.calls.length, 0)
  assert.equal(cache.size, 0)
  assert.deepEqual(stats, createDeciderRunStats())
  assert.equal(gate.wouldConsultDecider({ kind: 'create_session', args: {} }, { mode: 'live' }), true)
})

test('SafetyGate: per-run verdict cache keyed by action signature; SystemOne deadline is capped by the gate', async () => {
  assert.equal(
    actionSignature({ kind: 'rename_session', args: { sessionId: 's', title: 'A' } }),
    actionSignature({ kind: 'rename_session', args: { title: 'A', sessionId: 's' } }),
  )
  const decider = countingDecider({ risk: 0.75 })
  const gate = new SafetyGate({ systemOneClient: decider, deciderBackend: 'systemone', riskThreshold: 0.6 })
  const stats = createDeciderRunStats()
  const cache = new RiskVerdictCache()
  const opts = { mode: 'live', cache, stats }

  const first = await gate.evaluate({ kind: 'rename_session', args: { sessionId: 's', title: 'A' } }, opts)
  const second = await gate.evaluate({ kind: 'rename_session', args: { title: 'A', sessionId: 's' } }, opts)
  assert.equal(decider.calls.length, 1)
  assert.equal(decider.calls[0].callOpts.timeoutMs, 2_500)
  assert.equal(first.source, 'decider')
  assert.equal(first.cached, undefined)
  assert.equal(second.cached, true)
  assert.equal(second.latencyMs, 0)
  // The verdict is cached, never a confirmation: a risky action still asks every time.
  assert.equal(first.decision, 'confirm')
  assert.equal(second.decision, 'confirm')

  await gate.evaluate({ kind: 'rename_session', args: { sessionId: 's', title: 'B' } }, opts)
  assert.equal(decider.calls.length, 2, 'different args are a different signature')
  assert.deepEqual(
    { calls: stats.calls, cacheHits: stats.cacheHits, errors: stats.errors, avgMs: stats.avgMs },
    { calls: 2, cacheHits: 1, errors: 0, avgMs: 150 },
  )

  // Expired entries are evaluated again.
  const now = fakeClock()
  const shortCache = new RiskVerdictCache({ ttlMs: 1_000, now })
  await gate.evaluate({ kind: 'create_session', args: {} }, { mode: 'live', cache: shortCache })
  now.advance(1_001)
  await gate.evaluate({ kind: 'create_session', args: {} }, { mode: 'live', cache: shortCache })
  assert.equal(decider.calls.length, 4)

  // Without a cache every evaluation asks (direct actions).
  await gate.evaluate({ kind: 'create_session', args: {} }, { mode: 'live' })
  await gate.evaluate({ kind: 'create_session', args: {} }, { mode: 'live' })
  assert.equal(decider.calls.length, 6)
})

test('SafetyGate: an open circuit requires confirmation immediately and is not cached', async () => {
  let open = true
  const calls = []
  const decider = {
    assessRisk: async () => {
      calls.push(1)
      if (open) throw new SystemOneCircuitOpenError(Date.now() + 15_000, 'ECONNREFUSED')
      return { risk: 0.1, rawScore: 0.4, confidence: 0.9, latencyMs: 140, backend: 'systemone:test', reason: 'ok' }
    },
  }
  const gate = new SafetyGate({ systemOneClient: decider, deciderBackend: 'systemone' })
  const stats = createDeciderRunStats()
  const cache = new RiskVerdictCache()
  const action = { kind: 'create_session', args: { title: 'x' } }

  const t0 = Date.now()
  const fallback = await gate.evaluate(action, { mode: 'live', cache, stats })
  assert.ok(Date.now() - t0 < 200, 'no waiting on an open circuit')
  assert.equal(fallback.source, 'policy')
  assert.equal(fallback.decision, 'confirm')
  assert.match(fallback.reason, /circuit open/)
  assert.equal(stats.breakerSkips, 1)
  assert.equal(stats.calls, 0)
  assert.equal(stats.errors, 0)

  // Recovery is picked up immediately because the fallback verdict was not cached.
  open = false
  const recovered = await gate.evaluate(action, { mode: 'live', cache, stats })
  assert.equal(recovered.source, 'decider')
  assert.equal(recovered.cached, undefined)
  assert.equal(calls.length, 2)
})

test('SafetyGate: an explicitly selected decider fails closed (#33) for both protocols', async () => {
  const down = () => countingDecider({ fail: new SystemOneError('SystemOne request timed out after 2500ms') })
  const mutating = { kind: 'send_prompt', args: { sessionId: 's', text: 'summarize the readme' } }

  // deciderBackend=systemone + decider error -> confirmation, not the heuristic's "allow".
  const s1Gate = new SafetyGate({ systemOneClient: down(), deciderBackend: 'systemone', riskThreshold: 0.6 })
  const closed = await s1Gate.evaluate(mutating, { mode: 'live' })
  assert.equal(closed.decision, 'confirm')
  assert.equal(closed.failClosed, true)
  assert.equal(closed.source, 'policy')
  assert.ok(closed.risk >= 0.6)
  assert.match(closed.reason, /SystemOne decider unavailable.*confirmation required/)

  // The same through a per-call backend, and with the circuit already open.
  const perCall = new SafetyGate({
    systemOneClient: countingDecider({ fail: () => new SystemOneCircuitOpenError(Date.now() + 15_000) }),
  })
  const viaOpts = await perCall.evaluate(mutating, { mode: 'live', deciderBackend: 'systemone' })
  assert.equal(viaOpts.decision, 'confirm')
  assert.equal(viaOpts.failClosed, true)

  // autoConfirm keeps its meaning; read-only, hard deny and dry-run are untouched.
  const auto = await s1Gate.evaluate(mutating, { mode: 'live', autoConfirm: true })
  assert.equal(auto.decision, 'allow')
  assert.equal(auto.failClosed, true)
  assert.equal((await s1Gate.evaluate({ kind: 'list_sessions', args: {} }, { mode: 'live' })).decision, 'allow')
  assert.equal(
    (await s1Gate.evaluate({ kind: 'send_prompt', args: { text: 'sudo reboot' } }, { mode: 'live', autoConfirm: true })).decision,
    'deny',
  )
  assert.equal((await s1Gate.evaluate(mutating, { mode: 'dry-run' })).simulated, true)

  // Fail-closed verdicts are never cached.
  const cache = new RiskVerdictCache()
  await s1Gate.evaluate(mutating, { mode: 'live', cache })
  await sleep(0)
  assert.equal(cache.size, 0)

  const chat = new SafetyGate({ systemOneClient: down(), deciderBackend: 'openai' })
  const failed = await chat.evaluate(mutating, { mode: 'live' })
  assert.equal(failed.decision, 'confirm')
  assert.equal(failed.failClosed, true)
  const notConfigured = new SafetyGate({ deciderBackend: 'openai' })
  assert.equal((await notConfigured.evaluate(mutating)).decision, 'confirm')
  assert.equal((await chat.evaluate(mutating, { deciderBackend: 'local' })).source, 'heuristic')
})

test('SafetyGate: a prefetched verdict is joined in flight, adopted once, or dropped', async () => {
  let release
  const calls = []
  const decider = {
    assessRisk: (summary) =>
      new Promise((resolve) => {
        calls.push(summary)
        release = () => resolve({ risk: 0.2, rawScore: 0.8, confidence: 0.9, latencyMs: 160, backend: 'systemone:test', reason: 'ok' })
      }),
  }
  const gate = new SafetyGate({ systemOneClient: decider, deciderBackend: 'systemone' })
  const cache = new RiskVerdictCache()
  const stats = createDeciderRunStats()
  const action = { kind: 'rename_session', args: { sessionId: 's', title: 'Next' } }
  const opts = { mode: 'live', cache, stats }

  // Speculative evaluation still in flight when the action is reached: one request.
  const speculative = gate.evaluate(action, { ...opts, speculative: true })
  await sleep(0)
  const real = gate.evaluate(action, opts)
  await sleep(0)
  assert.equal(calls.length, 1)
  release()
  assert.equal((await speculative).cached, undefined)
  const adopted = await real
  assert.equal(adopted.cached, true)
  assert.equal(adopted.source, 'decider')
  assert.equal(stats.cacheHits, 1)
  assert.equal(stats.calls, 1)
  // Once adopted it is a normal cache entry.
  assert.equal(cache.dropSpeculative(), 0)

  // The action before it failed: the unconsumed prefetch is dropped and re-evaluated.
  const other = { kind: 'rename_session', args: { sessionId: 's', title: 'Other' } }
  const spec2 = gate.evaluate(other, { ...opts, speculative: true })
  await sleep(0)
  release()
  await spec2
  assert.equal(cache.dropSpeculative(), 1)
  const fresh = gate.evaluate(other, opts)
  await sleep(0)
  assert.equal(calls.length, 3)
  release()
  assert.equal((await fresh).cached, undefined)
})

// ---------------------------------------------------------------------------
// SkyDriveRunner: read-ahead, prefetch, stats, breaker, batched turn check
// ---------------------------------------------------------------------------

function makeRunner({ turns, systemOne, settings: settingsPatch = {}, renameDelayMs = 0, renameFails = () => false }) {
  const events = []
  const prompts = []
  const streamAborts = []
  let turnIndex = 0
  const planner = {
    getModel: () => 'fake-planner',
    hasApiKey: () => false,
    stream(messages, opts) {
      const script = turns[Math.min(turnIndex, turns.length - 1)]
      turnIndex++
      const content = messages[0]?.content
      prompts.push(typeof content === 'string' ? content : JSON.stringify(content))
      return (async function* () {
        for (const part of script) {
          if (opts.signal?.aborted) return
          if (typeof part === 'number') await sleep(part)
          else if (part === 'HANG') {
            await new Promise((_resolve, reject) => {
              const onAbort = () => {
                streamAborts.push(String(opts.signal.reason?.message ?? opts.signal.reason))
                reject(opts.signal.reason ?? new Error('aborted'))
              }
              if (opts.signal.aborted) onAbort()
              else opts.signal.addEventListener('abort', onAbort, { once: true })
            })
          } else yield part
        }
      })()
    },
  }
  const mockCtx = {
    get(name) {
      if (name !== 'sessionController') return undefined
      return {
        list: async () => [],
        create: async () => ({ sessionId: 's-new' }),
        rename: async ({ sessionId, title }) => {
          events.push(`exec:start:${title}`)
          if (renameDelayMs) await sleep(renameDelayMs)
          if (renameFails(title)) {
            events.push(`exec:fail:${title}`)
            throw new Error(`rename failed for ${title}`)
          }
          events.push(`exec:end:${title}`)
          return { sessionId, title }
        },
      }
    },
  }
  const settings = { ...DEFAULT_SETTINGS, deciderBackend: 'systemone', ...settingsPatch }
  const safety = new SafetyGate({ systemOneClient: systemOne })
  const hub = new ApprovalHub({}, () => settings)
  const ui = new UiBridge()
  const bridge = new DshInternalBridge(mockCtx, { approvalHub: hub })
  const runner = new SkyDriveRunner(bridge, planner, safety, hub, ui, () => settings, systemOne)
  return {
    runner,
    events,
    prompts,
    streamAborts,
    async dispose() {
      await runner.dispose()
      hub.dispose()
      ui.dispose()
    },
  }
}

const line = (kind, args) => `${JSON.stringify({ kind, args })}\n`
const rename = (title) => line('rename_session', { sessionId: 's-1', title })
const done = (summary = 'All done') => line('done', { summary })

function recordingDecider(events, { stepDoneP = 0.9, outcome } = {}) {
  const d = {
    riskCalls: [],
    verifyCalls: [],
    prewarms: 0,
    prewarm: async () => {
      d.prewarms++
      return true
    },
    assessRisk: async (summary) => {
      d.riskCalls.push(summary)
      events?.push(`risk:${/"title":"([^"]+)"/.exec(summary)?.[1] ?? summary}`)
      await sleep(5)
      return { risk: 0.25, rawScore: 1, confidence: 0.9, latencyMs: 150, backend: 'systemone:test', reason: 'low' }
    },
    checkStepDone: async () => {
      d.verifyCalls.push('step_done')
      return { probability: stepDoneP, latencyMs: 150, backend: 'systemone:test' }
    },
    checkTurnOutcome: async () => {
      d.verifyCalls.push('turn_outcome')
      return { probability: 0.1, needsReplan: 0.1, latencyMs: 210, backend: 'systemone:test', ...(outcome?.() ?? {}) }
    },
    checkVoiceIntent: async () => {
      throw new Error('not used')
    },
  }
  return d
}

test('SkyDriveRunner: reads ahead and starts the next risk check while the current action runs', async () => {
  const events = []
  const systemOne = recordingDecider(events)
  // The second action line only arrives while the first action is still executing.
  // `done` comes in a turn of its own (written next to the renames it would be held).
  const h = makeRunner({
    turns: [[rename('A'), 10, rename('B'), 10], [done()]],
    systemOne,
    renameDelayMs: 60,
  })
  h.events.push = (...xs) => Array.prototype.push.apply(events, xs)
  try {
    const finished = await h.runner.startRun({ text: 'Rename twice', mode: 'background', autoConfirm: true, maxTurns: 2 }).done
    assert.equal(finished.status, 'done')
    assert.equal(finished.verification, 'verified')
    assert.equal(systemOne.prewarms, 0, 'no implicit health probes')
    assert.deepEqual(
      finished.steps.map((s) => [s.turn, s.action.kind, s.status]),
      [[1, 'rename_session', 'executed'], [1, 'rename_session', 'executed'], [2, 'done', 'executed']],
    )

    assert.equal(systemOne.riskCalls.length, 2, 'one risk request per distinct action')
    assert.ok(
      events.indexOf('risk:B') < events.indexOf('exec:end:A'),
      `risk check for B must start before A finishes: ${events.join(' > ')}`,
    )
    assert.ok(
      events.indexOf('risk:B') > events.indexOf('exec:start:A'),
      'the speculative check never competes with the current action\'s own check',
    )
    assert.ok(events.indexOf('exec:start:B') > events.indexOf('exec:end:A'), 'actions still execute in order')
    assert.equal(finished.steps[1].verdict.cached, true)
    assert.equal(finished.steps[1].verdict.source, 'decider')

    assert.deepEqual(finished.deciderStats, {
      calls: 4, // 2 risk + 1 batched turn check + 1 step_done
      cacheHits: 1,
      breakerSkips: 0,
      errors: 0,
      prefetched: 1,
      totalMs: 660,
      avgMs: 165,
    })
    assert.deepEqual(
      systemOne.verifyCalls,
      ['turn_outcome', 'step_done'],
      'the renaming turn gets the batched check; the explicit done asks only step_done',
    )
  } finally {
    await h.dispose()
  }
})

test('SkyDriveRunner: a prefetched verdict is discarded when the action before it fails', async () => {
  const events = []
  const systemOne = recordingDecider(events)
  // After A fails the rest of turn 1 is skipped; the planner sends B again in turn 2.
  const h = makeRunner({
    turns: [[rename('A') + rename('B') + done()], [rename('B') + done()]],
    systemOne,
    renameDelayMs: 30,
    renameFails: (title) => title === 'A',
  })
  try {
    const finished = await h.runner.startRun({ text: 'Rename twice', mode: 'background', autoConfirm: true, maxTurns: 2 }).done
    assert.deepEqual(finished.steps.map((s) => [s.turn, s.status]), [[1, 'error'], [2, 'executed'], [2, 'executed']])
    // A, B (prefetched, dropped), B again (fresh after A failed).
    assert.deepEqual(events.filter((e) => e.startsWith('risk:')), ['risk:A', 'risk:B', 'risk:B'])
    assert.equal(finished.steps[1].verdict.cached, undefined)
    assert.equal(finished.deciderStats.prefetched, 1)
    assert.equal(finished.deciderStats.cacheHits, 0)
  } finally {
    await h.dispose()
  }
})

test('SkyDriveRunner: repeated action is served from the run cache; low step_done + high replan becomes one planner hint', async () => {
  let outcomeCalls = 0
  const systemOne = recordingDecider(null, {
    outcome: () => (++outcomeCalls === 1 ? { probability: 0.12, needsReplan: 0.93 } : { probability: 0.4, needsReplan: 0.2 }),
  })
  const h = makeRunner({
    turns: [[rename('Same')], [rename('Same')], [done('Renamed')]],
    systemOne,
  })
  try {
    const finished = await h.runner.startRun({ text: 'Rename it', mode: 'background', autoConfirm: true, maxTurns: 4 }).done
    assert.equal(finished.status, 'done')
    assert.equal(finished.turn, 3)
    assert.equal(systemOne.riskCalls.length, 1, 'the identical action in turn 2 reuses the verdict')
    assert.equal(finished.deciderStats.cacheHits, 1)
    // Turns without `done` use the batched check; the explicit done asks step_done only.
    assert.deepEqual(systemOne.verifyCalls, ['turn_outcome', 'turn_outcome', 'step_done'])
    assert.equal(finished.deciderStats.calls, 4)

    assert.doesNotMatch(h.prompts[0], /System-1 check/)
    assert.match(h.prompts[1], /System-1 check: the last steps may not have achieved the goal \(p_done=0\.12, p_replan=0\.93\)/)
    assert.match(h.prompts[1], /do not repeat an action that already succeeded/)
    assert.doesNotMatch(h.prompts[2], /System-1 check/, 'weak signals stay silent')
  } finally {
    await h.dispose()
  }
})

test('SkyDriveRunner: with the circuit open a run neither waits nor counts requests', async () => {
  const open = () => {
    throw new SystemOneCircuitOpenError(Date.now() + 15_000, 'ENOTFOUND')
  }
  const systemOne = {
    prewarm: async () => false,
    assessRisk: async () => open(),
    checkStepDone: async () => open(),
    checkTurnOutcome: async () => open(),
    checkVoiceIntent: async () => open(),
  }
  const h = makeRunner({ turns: [[rename('A') + rename('B')], [done('Renamed both')]], systemOne })
  try {
    const t0 = Date.now()
    const finished = await h.runner.startRun({ text: 'Rename twice', mode: 'background', autoConfirm: true, maxTurns: 2 }).done
    assert.ok(Date.now() - t0 < 1_000, 'no per-action decider timeout')
    assert.equal(finished.status, 'done')
    assert.deepEqual(finished.steps.map((s) => s.verdict.source), ['policy', 'policy', 'readonly'])
    assert.equal(finished.verification, 'unverified')
    assert.match(finished.verificationNote, /step_done/)
    assert.equal(finished.deciderStats.calls, 0)
    assert.equal(finished.deciderStats.errors, 0)
    assert.equal(finished.summary, 'Renamed both')
    assert.ok(finished.deciderStats.breakerSkips >= 4, `risk x2 + turn check + verify (got ${finished.deciderStats.breakerSkips})`)

    // Voice judgment falls back to the local heuristic at once, too.
    const voice = await h.runner.judgeVoiceIntent('SkyDrive create a new session')
    assert.equal(voice.backend, 'local')
  } finally {
    await h.dispose()
  }
})

test('SkyDriveRunner: explicit systemone backend + decider down asks for confirmation (fail-closed)', async () => {
  const systemOne = recordingDecider(null)
  systemOne.assessRisk = async () => {
    throw new SystemOneError('SystemOne request timed out after 2500ms')
  }
  const h = makeRunner({
    turns: [[rename('A') + done()]],
    systemOne,
    settings: { deciderBackend: 'systemone' },
  })
  try {
    const { run, done: finishedP } = h.runner.startRun({ text: 'Rename', mode: 'background', autoConfirm: false, maxTurns: 1 })
    let waiting
    for (let i = 0; i < 50 && !waiting; i++) {
      await sleep(10)
      const cur = h.runner.getRun(run.id)
      if (cur.status === 'waiting_confirm') waiting = cur
    }
    assert.ok(waiting, 'the mutating action must wait for confirmation')
    const step = waiting.steps.find((s) => s.stepId === waiting.pendingConfirmStepId)
    assert.equal(step.verdict.failClosed, true)
    assert.equal(h.events.length, 0, 'nothing executed before the user confirmed')
    h.runner.confirmStep(run.id, step.stepId, true)
    const finished = await finishedP
    assert.equal(finished.status, 'done')
    assert.deepEqual(h.events, ['exec:start:A', 'exec:end:A'])
    assert.equal(finished.deciderStats.errors, 1)
  } finally {
    await h.dispose()
  }
})

test('SkyDriveRunner: the planner stream is aborted when a turn ends early or the run is stopped', async () => {
  // `done` arrives while the model is still streaming: the turn ends, the stream is cancelled.
  const systemOne = recordingDecider(null)
  const early = makeRunner({ turns: [[rename('A')], [done('Renamed'), 'HANG']], systemOne })
  try {
    const finished = await early.runner.startRun({ text: 'Rename', mode: 'background', autoConfirm: true, maxTurns: 2 }).done
    assert.equal(finished.status, 'done')
    assert.equal(finished.summary, 'Renamed')
    assert.deepEqual(early.streamAborts, ['Planner turn finished'])
  } finally {
    await early.dispose()
  }

  // A done held after a rename also ends the turn and cancels the stream.
  const held = makeRunner({ turns: [[rename('A') + done('Renamed'), 'HANG']], systemOne: recordingDecider(null) })
  try {
    const finished = await held.runner.startRun({ text: 'Rename', mode: 'background', autoConfirm: true, maxTurns: 1 }).done
    assert.deepEqual(held.streamAborts, ['Planner turn finished'])
    assert.match(finished.steps[1].result.summary, /^Held:/)
    assert.equal(finished.incomplete, true)
  } finally {
    await held.dispose()
  }

  // Stopping a run that waits on the planner unblocks immediately.
  const stuck = makeRunner({ turns: [[rename('A'), 'HANG']], systemOne: recordingDecider(null) })
  try {
    const { run, done: finishedP } = stuck.runner.startRun({ text: 'Rename', mode: 'background', autoConfirm: true, maxTurns: 1 })
    for (let i = 0; i < 50 && stuck.events.length < 2; i++) await sleep(5)
    assert.deepEqual(stuck.events, ['exec:start:A', 'exec:end:A'])
    assert.equal(stuck.runner.stopRun(run.id).stopped, true)
    const finished = await finishedP
    assert.equal(finished.status, 'stopped')
    assert.equal(stuck.streamAborts.length, 1)
  } finally {
    await stuck.dispose()
  }

  // A planner stream error after some actions still fails the run (as before).
  const broken = makeRunner({
    turns: [[rename('A')]],
    systemOne: recordingDecider(null),
  })
  broken.runner.plannerClient.stream = () =>
    (async function* () {
      yield rename('A')
      throw new Error('planner stream ended before message_stop')
    })()
  try {
    const finished = await broken.runner.startRun({ text: 'Rename', mode: 'background', autoConfirm: true, maxTurns: 1 }).done
    assert.equal(finished.status, 'error')
    assert.match(finished.error, /before message_stop/)
    assert.deepEqual(finished.steps.map((s) => s.status), ['executed'], 'the complete line before the error still ran')
  } finally {
    await broken.dispose()
  }
})

// ---------------------------------------------------------------------------
// Status route exposes the circuit
// ---------------------------------------------------------------------------

test('GET /api/skydrive/status: systemOne carries live circuit state', async () => {
  const now = fakeClock()
  let down = false
  const { client, calls } = stubbedClient(
    (method, url, opts) => {
      if (down) throw new SystemOneError('SystemOne network error: connect ETIMEDOUT')
      return okHandler(method, url, opts)
    },
    { now },
  )
  const routes = new Map()
  const subCtx = {
    effect: (fn) => fn(),
    connection: { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } },
  }
  let settings = { ...DEFAULT_SETTINGS, deciderBackend: 'systemone', deciderModel: 'demo-decider' }
  registerSkyDriveRoutes(subCtx, {
    dshBridge: { getCapabilities: () => ({}) },
    plannerClient: {
      checkHealth: async () => ({ reachable: true, detail: 'ok' }),
      getApiKeyInfo: () => ({ hasApiKey: true, source: 'test' }),
      resolveTransport: () => ({ kind: 'planner' }),
      getModel: () => 'm',
      getEffectiveUrl: () => 'http://planner.test',
    },
    systemOneClient: client,
    approvalHub: { listPending: () => [] },
    uiBridge: { getStatus: () => ({ connected: false, lastSnapshotAt: null, elementCount: 0, pendingCommands: 0, recentCommands: [] }) },
    runner: { getBuddySummary: () => ({ buddyState: 'idle' }), activeRunCount: () => 0, totalRunCount: () => 0 },
    getSettings: () => settings,
  })
  const status = async (query = '') =>
    (await (await routes.get('/api/skydrive/status').fetch(new Request(`http://localhost/api/skydrive/status${query}`))).json()).status
  try {
    const healthy = await status()
    assert.equal(healthy.decision.backend, 'systemone')
    assert.equal(healthy.decision.circuit.state, 'closed')
    assert.equal(healthy.decision.circuit.warm, false)
    assert.equal(healthy.decision.circuit.timeoutMs, 2_500)
    assert.equal(calls.length, 0)
    down = true
    await assert.rejects(() => client.decide({}, ONE_Q))
    const tripped = await status()
    assert.equal(tripped.decision.circuit.state, 'open')
    assert.equal(tripped.decision.circuit.cooldownMs, SYSTEMONE_BREAKER_BASE_COOLDOWN_MS)
    assert.equal(tripped.decision.circuit.failures, 1)
    assert.match(tripped.decision.circuit.lastError, /ETIMEDOUT/)
    assert.equal(typeof tripped.decision.circuit.retryAt, 'number')

    const refreshed = await status('?refresh=1')
    assert.equal(refreshed.decision.circuit.state, 'open')
    assert.equal(calls.length, 1)
    settings = { ...settings, deciderBackend: 'local' }
    assert.deepEqual((await status()).decision, { backend: 'local' })
  } finally {
    client.dispose()
  }
})
