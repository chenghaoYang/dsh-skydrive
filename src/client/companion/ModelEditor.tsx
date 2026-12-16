import React, { useEffect, useState } from 'react'
import type { ModelSettings } from '../../host/types'
import { loadModels, saveModels, SkyDriveApiError } from '../api'
import type { TranslateFn } from '../shared/state'
import { SkyDriveMark } from '../brand/Mark'

interface Props {
  t: TranslateFn
  close: () => void
  saved: () => void
}

type Role = 'planner' | 'decider' | 'audio'

function failure(t: TranslateFn, error: unknown) {
  const code = error instanceof SkyDriveApiError ? error.code : ''
  if (code === 'BUSY') return t('companion.models.busy')
  if (code === 'BAD_URL') return t('companion.models.badUrl')
  if (code === 'BAD_KEY_NAME') return t('companion.models.badKey')
  if (code === 'MISSING_MODEL') return t('companion.models.missing')
  if (code === 'DSH_PAIR') return t('companion.models.pair')
  return t('companion.models.error')
}

export function ModelEditor({ t, close, saved }: Props) {
  const [config, setConfig] = useState<ModelSettings | null>(null)
  const [tab, setTab] = useState<Role>('planner')
  const [issue, setIssue] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void loadModels(controller.signal).then(setConfig).catch(error => {
      if (!controller.signal.aborted) setIssue(failure(t, error))
    })
    return () => controller.abort()
  }, [])
  if (!config) return <div className="sky-model-form">
    <p role="status">{issue || t('companion.models.loading')}</p>
    <button className="sky-cmp-btn" type="button" onClick={close}>{t('companion.models.cancel')}</button>
  </div>

  const tabs: [Role, string][] = [
    ['planner', t('companion.models.planner')], ['decider', t('companion.models.decider')], ['audio', t('companion.models.speech')],
  ]
  const choices: Record<Role, [string, string][]> = {
    planner: [['dsh', 'DSH'], ['openai', 'OpenAI · Chat Completions'], ['anthropic', 'Anthropic · Messages']],
    decider: [['local', t('companion.models.rules')], ['openai', 'OpenAI · Chat Completions'], ['systemone', 'SystemOne']],
    audio: [['off', t('companion.models.off')], ['dsh', 'DSH'], ['openai', 'OpenAI · Audio Transcriptions'], ['browser', t('companion.voice.browser')]],
  }
  const source = tab === 'planner' ? config.plannerTransport : tab === 'decider'
    ? config.deciderBackend : config.voiceInput ? config.audioTransport : 'off'
  const custom = ['openai', 'anthropic', 'systemone'].includes(source)
  function update(patch: Partial<ModelSettings>) {
    setConfig(prev => prev && { ...prev, ...patch })
    setIssue('')
  }
  function select(value: string) {
    if (tab === 'audio') {
      update(value === 'off' ? { voiceInput: false } : { voiceInput: true, audioTransport: value as ModelSettings['audioTransport'] })
    } else if (tab === 'planner') update({ plannerTransport: value as ModelSettings['plannerTransport'] })
    else update({ deciderBackend: value as ModelSettings['deciderBackend'] })
  }
  function field(key: keyof ModelSettings, label: string, placeholder: string) {
    return <label className="sky-model-field">{label}
      <input name={key} autoComplete="off" spellCheck={false} placeholder={placeholder}
        value={String(config?.[key] ?? '')} onChange={e => update({ [key]: e.target.value })} />
    </label>
  }
  const submit: React.FormEventHandler = async e => {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    try {
      await saveModels(config)
      saved()
    } catch (error) {
      setIssue(failure(t, error))
      setSaving(false)
    }
  }
  return <form className="sky-model-form" onSubmit={submit} autoComplete="off">
    <header><SkyDriveMark size={22} />{t('companion.models.title')}</header>
    <div className="sky-cmp-seg" role="group" aria-label={t('companion.models.title')}>
      {tabs.map(([id, label]) => <button className="sky-cmp-seg-btn" type="button" key={id}
        aria-pressed={tab === id} onClick={() => setTab(id)}>{label}</button>)}
    </div>
    <label className="sky-model-field">{t('companion.models.service')}
      <select name="transport" value={source} onChange={e => select(e.target.value)}>
        {choices[tab].map(([value,label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    {custom ? <>
      {field(`${tab}Url`, t('companion.models.url'), 'http://localhost:8000/v1')}
      {field(`${tab}Model`, t('companion.models.id'), tab === 'audio' ? 'whisper-1' : t('companion.models.modelHint'))}
      {field(`${tab}ApiKeyEnv`, t('companion.models.key'), `SKYDRIVE_${tab.toUpperCase()}_API_KEY`)}
      <p className="sky-cmp-settings-hint">{t('companion.models.envHint')}</p>
    </> : tab === 'planner' ? <>
      {field('dshProvider', t('companion.models.providerId'), t('companion.models.dsh'))}
      {field('dshModel', t('companion.models.id'), t('companion.models.dsh'))}
      <p className="sky-cmp-settings-hint">{t('companion.models.pair')}</p>
    </> : <p className="sky-cmp-settings-hint">{tab === 'decider' ? t('companion.models.localHint') : t('companion.models.audioHint')}</p>}
    {tab === 'planner' ? <label className="sky-model-permission">
      <input type="checkbox" checked={config.computerUse} onChange={e => update({ computerUse: e.target.checked })} />
      {t('companion.models.computer')}
    </label> : null}
    {issue ? <p role="alert">{issue}</p> : null}
    <footer>
      <button type="button" className="sky-cmp-btn" onClick={close} disabled={saving}>{t('companion.models.cancel')}</button>
      <button type="submit" className="sky-cmp-btn" data-variant="primary" disabled={saving}>
        {saving ? t('companion.models.saving') : t('companion.models.save')}
      </button>
    </footer>
  </form>
}
