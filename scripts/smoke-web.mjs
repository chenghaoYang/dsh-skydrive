// Run a keyless DSH Web profile with a loopback-only decision fixture.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const root = resolve(import.meta.dirname, '..')
const home = mkdtempSync(join(tmpdir(), 'skydrive-web-'))
const plugin = join(home, 'plugin')
const cwd = join(home, 'workspace')
let riskCalls = 0
const fixtureServer = createServer(async (req, res) => {
  if (req.url === '/v1/systemone' && req.method === 'POST') {
    let body = ''
    for await (const part of req) body += part
    const { questions } = JSON.parse(body)
    if (questions.risk) riskCalls++
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ model: 'fixture', answers: { risk: { type: 'score', score: 1, confidence: 0.95 } } }))
    return
  }
  res.writeHead(404)
  res.end('{}')
})
let child
try {
  mkdirSync(cwd)
  mkdirSync(plugin)
  const skillDir = join(home, 'skills', 'sky-demo')
  mkdirSync(skillDir, { recursive: true })
  const writeSkill = (revision) => writeFileSync(join(skillDir, 'SKILL.md'),
    `---\nname: sky-demo\ndescription: Test ${revision}\n---\nRevision ${revision}\n`)
  writeSkill('one')
  for (const file of ['package.json', 'cordis.patch.yml', 'icon.svg', 'lib', 'docs', 'locale']) {
    cpSync(join(root, file), join(plugin, file), { recursive: true })
  }
  fixtureServer.listen(0, '127.0.0.1')
  await once(fixtureServer, 'listening')
  const env = {
    PATH: process.env.PATH, HOME: home, DSH_HOME: home,
  }
  execFileSync('dsh', ['plugin', '--profile', 'web', 'add', 'link:' + plugin, '--offline'], { cwd, env })
  const patch = join(home, 'smoke.patch.yml')
  writeFileSync(patch, JSON.stringify([
    // Only override the unrelated services. DSH rejects settings writes when
    // a command-line overlay owns that same plugin's configuration.
    ...['ui-sidebar-terminal', 'ui-sidebar-files', 'ui-deliverables', 'terminal-controller', 'workspace-files']
      .map(id => ({ id, disabled: true })),
  ]))
  child = spawn('dsh', ['--profile', 'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { cwd, env, timeout: 45000 })
  const ready = Promise.withResolvers()
  child.once('error', ready.reject)
  child.once('exit', (code) => ready.reject(new Error('DSH exited before startup (' + code + ')')))
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input }).on('line', (line) => {
      if (line.includes('did not activate')) ready.reject(new Error(line))
      const url = line.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)
      if (url) ready.resolve(new URL(url[0]))
    })
  }
  const url = await ready.promise
  const login = await fetch(url, { redirect: 'manual' })
  assert.ok(login.status >= 300 && login.status < 400, 'expected local DSH session redirect')
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  async function request(route, body) {
    const res = await fetch(url.origin + '/api/skydrive/' + route, {
      headers: { cookie, origin: url.origin, 'content-type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    })
    assert.equal(res.status, route === 'run' && !body?.wait ? 202 : 200, route + ' HTTP ' + res.status)
    return res.json()
  }
  const initialStatus = (await request('status')).status
  assert.equal(initialStatus.settings.deciderBackend, 'local')
  assert.equal(initialStatus.settings.voiceInput, false)
  assert.equal(initialStatus.settings.runStyle, 'drive')
  assert.equal(initialStatus.settings.computerUse, false)
  const selected = await request('models', {
    deciderBackend: 'systemone', deciderModel: 'fixture',
    deciderUrl: 'http://127.0.0.1:' + fixtureServer.address().port + '/v1/systemone',
  })
  assert.equal(selected.saved, true)
  const { status } = await request('status')
  assert.equal(status.planner.transport, 'dsh')
  assert.equal(status.settings.deciderBackend, 'systemone')
  assert.equal(status.computer.available, false)
  assert.equal(status.capabilities.terminalController, false)
  assert.equal(status.capabilities.workspaceFiles, false)
  const { models } = await request('models')
  assert.equal(models.deciderBackend, 'systemone')
  assert.equal(models.audioModel, '')
  assert.equal((await request('models', { audioModel: 'transcription-fixture' })).saved, true)
  assert.equal((await request('models')).models.audioModel, 'transcription-fixture')
  assert.equal((await request('models')).models.voiceInput, false)
  assert.equal(riskCalls, 0)
  console.log('PASS DSH profile settings: save one model, read it back, keep voice off')
  const { run } = await request('run', {
    text: '指出「插件」', mode: 'drive', wait: true,
    uiSnapshot: { capturedAt: Date.now(), elements: [
      { id: 'el-3', label: '插件', tag: 'button', rect: { x: 10, y: 80, width: 80, height: 32 } },
    ] },
  })
  assert.equal(run.pointElementId, 'el-3')
  assert.equal(run.summarySource, 'local')
  assert.equal(run.deciderStats.calls, 0)
  const readyToClick = request('ui-bridge/poll?wait=1')
  const clicked = request('run', {
    text: '点击「插件」', mode: 'drive', wait: true,
    uiSnapshot: { capturedAt: Date.now(), elements: [
      { id: 'el-3', label: '插件', tag: 'button', rect: { x: 10, y: 80, width: 80, height: 32 } },
    ] },
  })
  const [click] = (await readyToClick).commands
  assert.equal(click?.kind, 'ui_click')
  assert.equal(click.args.id, 'el-3')
  await request('ui-bridge/result', { id: click.id, ok: true, summary: 'Clicked', data: { label: '插件' } })
  const result = (await clicked).run
  assert.equal(result.summary, '已点击「插件」')
  assert.equal(result.deciderStats.calls, 1)
  assert.equal(riskCalls, 1)
  console.log('PASS Local click via DSH Web, one fixture risk assessment, renderer receipt')
  const page = { elements: ['插件', '自动化任务'].map((label, i) => ({
    id: 'el-' + (i + 1), label, tag: 'button', rect: { x: 10, y: 80 + i * 42, width: 86, height: 30 },
  })) }
  const guide = (await request('run', { mode: 'drive', text: '圈出「插件」和「自动化任务」', uiSnapshot: page, wait: true })).run
  assert.deepEqual(guide.marks.map(m => m.id), ['el-1', 'el-2'])
  const follow = { mode: 'drive', text: '点第二个', actionSpeed: 'deliberate', pointedId: guide.marks[1].id, uiSnapshot: page }
  const held = (await request('run', follow)).run
  const pause = (runId, reason) => request('runs/pause', { runId, reason, uiSnapshot: page })
  assert.equal((await pause(held.id, 'manual')).run.paused, 'manual')
  await new Promise(resolve => setTimeout(resolve, 1000)) // past the deliberate pacing window
  assert.deepEqual((await request('ui-bridge/poll')).commands, [])
  await pause(held.id, 'resume')
  const batch = (await request('ui-bridge/poll?wait=1')).commands
  assert.deepEqual(batch.map(c => c.args.id), ['el-2'])
  await request('ui-bridge/result', { id: batch[0].id, ok: true, summary: 'Clicked' })
  const savedRun = (await request('runs?id=' + held.id)).run
  assert.equal(savedRun.status, 'done')
  assert.equal(savedRun.summary, '已点击「自动化任务」')
  assert.equal(savedRun.steps.length, 1)
  const interrupted = (await request('run', follow)).run
  await pause(interrupted.id, 'manual')
  assert.equal((await request('runs/stop', { runId: interrupted.id, replacing: true })).run.status, 'stopped')
  const change = await request('run', { text: '停下，只指出插件', mode: 'drive', uiSnapshot: page, wait: true })
  assert.equal(change.run.pointElementId, 'el-1')
  assert.deepEqual((await request('ui-bridge/poll')).commands, [])
  console.log('PASS numbered marks, slow drive, manual pause, one resumed click, stop and corrected guidance')
  const action = async (kind, args = {}, options = {}) =>
    (await request('action', { kind, args, mode: 'drive', ...options })).result
  assert.equal((await action('list_sessions')).ok, true)
  const waiting = request('ui-bridge/poll?wait=1')
  const started = performance.now()
  const refreshing = action('ui_refresh_dom')
  const { commands } = await waiting
  assert.equal(commands[0]?.kind, 'ui_refresh_dom')
  const ack = await request('ui-bridge/result', { id: commands[0].id, ok: true, summary: 'Fixture observed' })
  assert.equal(ack.resolved, true)
  assert.equal((await refreshing).summary, 'Fixture observed')
  console.log('Web command round trip with a fixture renderer (ms)', Math.round(performance.now() - started))
  for (const kind of ['computer_apps', 'list_files', 'list_terminals']) {
    assert.equal((await action(kind)).ok, false, kind)
  }
  const approved = { autoConfirm: true }
  assert.equal((await action('list_schedules')).data.total, 0)
  console.log('PASS DSH Web with staged SkyDrive, read-only session and scheduling services')
  const readSkill = () => action('get_skill', { name: 'sky-demo' })
  const initial = await readSkill()
  assert.equal(initial.data?.source, 'user-dsh', JSON.stringify(initial))
  assert.match(initial.data.content, /Revision one/)
  writeSkill('two')
  // Wait for the actual DSH filesystem provider to publish the new catalog.
  const deadline = Date.now() + 4000
  let entry
  do {
    entry = (await action('list_skills', { query: 'sky-demo' })).data.items[0]
    if (entry?.description === 'Test two') break
    await new Promise((resolve) => setTimeout(resolve, 100))
  } while (Date.now() < deadline)
  assert.equal(entry?.description, 'Test two')
  assert.match((await readSkill()).data.content, /Revision two/)
  console.log('PASS native skills: configured source changes reflected in both catalog and body')

  // A local fixture exposes a route only while its actual Cordis fiber is live.
  const name = '@skydrive/test-bundle'
  const fixture = join(home, 'fixture')
  mkdirSync(fixture)
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({
    name, version: '1.0.0', type: 'module', main: './index.js',
    engines: { dsh: '>=0.2.2-0 <0.4.0' },
    dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(fixture, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'sky-test-bundle', name }] }]))
  writeFileSync(join(fixture, 'index.js'), `
    export const name = 'sky-test-bundle'
    export const inject = ['connection']
    export function apply(ctx) {
      ctx.effect(() => ctx.connection.fetch.register({
        path: '/api/skydrive/test-bundle', methods: ['GET'], requestBody: 'buffered',
        fetch: () => Response.json({ loaded: true }),
      }), 'skydrive-test: active')
    }
  `)
  const spec = 'link:' + fixture
  assert.equal((await request('action', { kind: 'install_plugin', args: { spec } })).needsConfirm, true)
  assert.equal((await action('list_plugins', { query: name })).data.total, 0)
  const installed = await action('install_plugin', { spec }, approved)
  assert.equal(installed.data?.bundle?.active, true, JSON.stringify(installed))
  assert.equal((await request('test-bundle')).loaded, true)
  const disabled = await action('set_plugin_enabled', { name, enabled: false }, approved)
  assert.equal(disabled.data?.bundle?.enabled, false, JSON.stringify(disabled))
  assert.equal((await action('list_plugins', { query: name })).data.items[0].active, false)
  const enabled = await action('set_plugin_enabled', { name, enabled: true }, approved)
  assert.equal(enabled.data?.bundle?.active, true, JSON.stringify(enabled))
  assert.equal((await request('test-bundle')).loaded, true)
  console.log('PASS native plugin manager: install, verify live route, disable, re-enable and dispatch')
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  fixtureServer.close()
  rmSync(home, { recursive: true, force: true })
}
