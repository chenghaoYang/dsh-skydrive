/** Native bundle operations. The DSH manager owns installation, activation, and cancellation. */
import { randomUUID } from 'node:crypto'
import type { ActionExecutionResult } from './types.js'

interface Bundle {
  name: string
  version?: string
  meta?: { title?: string | Record<string, string> }
  official: boolean
  installed: boolean
  availability: 'installation' | 'profile' | 'missing'
  enabled: boolean
  installTarget?: { spec: string }
  rows: Array<{ entryId?: string }>
  error?: { code: string }
}

interface Change {
  application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  changed: boolean
  restartReason?: string
  target: string
  bundle?: string
  error?: { code: string }
  pendingBuilds?: string[]
}

export interface PluginManager {
  listBundles(): Promise<Bundle[]>
  listPlugins(): Promise<Array<{ entryId: string; enabled: boolean; fiberPhase: string | null }>>
  setBundleEnabled(name: string, enabled: boolean): Promise<Change>
  installBundle(spec: string, options: { requestId: string }): Promise<Change>
  cancelInstall(requestId: string): Promise<unknown>
}

async function inventory(manager: PluginManager) {
  const [bundles, entries] = await Promise.all([manager.listBundles(), manager.listPlugins()])
  const byId = new Map(entries.map((entry) => [entry.entryId, entry]))
  return bundles.map((b) => {
    const title = b.meta?.title
    const rows = b.rows.map((row) => row.entryId ? byId.get(row.entryId) : undefined)
    const enabledRows = rows.filter((row) => row?.enabled)
    return {
      name: b.name, title: typeof title === 'string' ? title : title?.zh || title?.en,
      version: b.version, availability: b.availability, installed: b.installed,
      enabled: b.enabled, official: b.official, installSpec: b.installTarget?.spec,
      active: enabledRows.length > 0 && enabledRows.every((row) => row?.fiberPhase === 'active'),
      error: b.error?.code,
    }
  })
}

export async function executePlugin(
  manager: PluginManager,
  kind: 'list_plugins' | 'install_plugin' | 'set_plugin_enabled',
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Omit<ActionExecutionResult, 'kind' | 'durationMs'>> {
  if (kind === 'list_plugins') {
    const query = String(args.query ?? '').trim().toLowerCase()
    const rows = (await inventory(manager)).filter((p) =>
      [p.name, p.title].some((s) => s?.toLowerCase().includes(query)))
    const offset = Math.max(0, Math.trunc(Number(args.offset)) || 0)
    return {
      ok: true, summary: `Found ${rows.length} DSH bundles`,
      data: { total: rows.length, offset, items: rows.slice(offset, offset + 10) },
    }
  }
  let result: Change
  signal.throwIfAborted()
  if (kind === 'install_plugin') {
    const spec = typeof args.spec === 'string' ? args.spec.trim() : ''
    if (!spec) throw new Error('An exact DSH bundle spec or local plugin path is required')
    const requestId = randomUUID()
    const cancel = () => { void manager.cancelInstall(requestId).catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      result = await manager.installBundle(spec, { requestId })
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  } else {
    const name = typeof args.name === 'string' ? args.name.trim() : ''
    if (!name || typeof args.enabled !== 'boolean') throw new Error('Specify a bundle name and enabled boolean')
    if (name === 'dsh-skydrive' && !args.enabled) {
      throw new Error('Turn off SkyDrive from the DSH plugin page')
    }
    result = await manager.setBundleEnabled(name, args.enabled)
  }
  const name = result.bundle ?? result.target
  const { application, changed, restartReason, pendingBuilds } = result
  const data = { name, application, changed, restartReason, pendingBuilds }
  if (application !== 'applied' && application !== 'restart-required') {
    const error = result.error?.code ?? application
    return { ok: false, summary: 'DSH plugin manager: ' + error, error, data }
  }
  try {
    const bundle = (await inventory(manager)).find((b) => b.name === name)
    if (!bundle) throw new Error('Bundle missing from the catalog')
    const enabled = kind === 'install_plugin' || args.enabled === true
    if (application === 'restart-required') {
      return {
        ok: true, summary: 'DSH saved the change to ' + name + '. Restart required before it takes effect.',
        readbackError: 'DSH restart required', data: { ...data, bundle },
      }
    }
    if (pendingBuilds?.length) {
      return {
        ok: true, summary: 'DSH saved ' + name + '. Review pending builds in the plugin manager before use.',
        readbackError: 'Pending builds: ' + pendingBuilds.join(', '), data: { ...data, bundle },
      }
    }
    if (bundle.error || bundle.enabled !== enabled || bundle.active !== enabled ||
        (kind === 'install_plugin' && !bundle.installed)) {
      throw new Error('The live plugin inventory does not confirm the requested state')
    }
    return { ok: true, summary: name + (enabled ? ' is active' : ' is disabled'), data: { ...data, bundle } }
  } catch (error) {
    return {
      ok: true, data, summary: 'DSH applied the change to ' + name + '. Live state unverified. Do not reinstall.',
      readbackError: error instanceof Error ? error.message : String(error),
    }
  }
}
