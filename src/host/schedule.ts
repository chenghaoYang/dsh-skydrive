/** DSH 0.2.2/0.3 schedule service. DSH owns time calculation, persistence and delivery. */
import type { ActionExecutionResult, DshActionKind } from './types.js'

type Args = Record<string, unknown>
type Entry = {
  id: string
  title: string
  prompt: string
  kind: string
  target: { kind: string; sessionId?: string }
  status: 'active' | 'paused' | 'ended'
  scheduledAt: string
  updatedAt?: string
  timeZone?: string
}
type Miss = { id: string; code: 'schedule_not_found' | 'schedule_conflict' }
type Result = Omit<ActionExecutionResult, 'kind' | 'durationMs'>

export interface ScheduleService {
  catalog(): Promise<Entry[]>
  view(request: { id: string }): Promise<Entry | Miss>
  create(request: Args, actor: undefined, signal: AbortSignal): Promise<Entry>
  edit(request: Args, actor: undefined, signal: AbortSignal): Promise<Entry | Miss | { deleted: true; id: string }>
}

function describe(task: Entry): string {
  const next = task.status === 'active' ? ', next ' + task.scheduledAt : ''
  return JSON.stringify(task.title) + ' (' + task.status + next + ', DSH ' + task.target.kind + ')'
}

function fields(args: Args, create: boolean): Args {
  const allowed = create ? ['title', 'prompt', 'timing', 'target'] :
    ['id', 'expectedUpdatedAt', 'title', 'prompt', 'timing', 'target', 'active']
  const extra = Object.keys(args).find((key) => !allowed.includes(key))
  if (extra) throw new Error('Unsupported schedule field ' + extra + '. Delivery is to DSH sessions only.')
  if (args.active !== undefined && typeof args.active !== 'boolean') throw new Error('active must be a boolean')
  const target = args.target as Args | undefined
  if (target !== undefined && (!target || !['session', 'new', 'new_once'].includes(String(target.kind)))) {
    throw new Error('Only DSH session, new_once or new targets are supported')
  }
  if (create && !args.timing) throw new Error('Specify the schedule timing')
  const { id, expectedUpdatedAt, ...patch } = args
  return patch
}

export async function executeSchedule(
  service: ScheduleService,
  kind: Extract<DshActionKind, 'list_schedules' | `${string}_schedule`>,
  args: Args,
  signal: AbortSignal,
): Promise<Result> {
  if (kind === 'list_schedules') {
    const query = String(args.query ?? '').toLowerCase().trim()
    const status = args.status === 'all' ? undefined : args.status
    if (status && !['active', 'paused', 'ended'].includes(String(status))) {
      throw new Error('Schedule status must be active, paused, ended or all')
    }
    const rows = (await service.catalog()).filter((row) =>
      (!query || row.title.toLowerCase().includes(query)) && (!status || row.status === status))
    const offset = Math.max(0, Math.trunc(Number(args.offset)) || 0)
    const items = rows.slice(offset, offset + 10).map(({ id, title, status, kind, scheduledAt, timeZone, updatedAt, target }) =>
      ({ id, title, status, kind, scheduledAt, timeZone, updatedAt, target: target.kind }))
    return { ok: true, summary: `Found ${rows.length} DSH schedules, showing ${items.length}`, data: { total: rows.length, offset, items } }
  }

  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (kind !== 'create_schedule' && !id) throw new Error('Select a schedule id from list_schedules first')
  if (kind === 'get_schedule') {
    const item = await service.view({ id })
    if ('code' in item) throw new Error(item.code)
    return { ok: true, summary: describe(item), data: item }
  }

  // The SDK's create/edit receipts mean the write has committed. A subsequent
  // read failure must never turn that write into a retryable create.
  const receipt = kind === 'create_schedule'
    ? await service.create(fields(args, true), undefined, signal)
    : await service.edit({
        id, expectedUpdatedAt: args.expectedUpdatedAt,
        ...(kind === 'delete_schedule' ? { action: 'delete' } : { action: 'update', patch: fields(args, false) }),
      }, undefined, signal)
  if ('code' in receipt) throw new Error(receipt.code)
  try {
    const current = await service.view({ id: receipt.id })
    if ('deleted' in receipt) {
      if ('code' in current && current.code === 'schedule_not_found') {
        return { ok: true, summary: 'Deleted DSH schedule ' + receipt.id, data: receipt }
      }
      throw new Error('Schedule still present after deletion')
    }
    if ('code' in current) throw new Error(current.code)
    if (current.updatedAt !== receipt.updatedAt) throw new Error('Schedule changed since write')
    return { ok: true, summary: 'Saved and re-read ' + describe(current), data: current }
  } catch (error) {
    const readbackError = error instanceof Error ? error.message : String(error)
    return {
      ok: true, readbackError, data: receipt,
      summary: `DSH committed ${kind} (${receipt.id}), readback failed. Do not repeat the write. Check the task list.`,
    }
  }
}
