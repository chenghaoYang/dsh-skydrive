// @ts-ignore The running DSH Host supplies this optional peer.
import Schema from '@deepseek-ai/schemastery'
import type { SkyDriveSettingsSnapshot as Settings } from './types.js'

export type SkyDrivePluginConfig = {
  [K in keyof Settings]: Settings[K] | { get(): Settings[K] }
}

export const DEFAULT_SETTINGS: Settings = {
  plannerTransport: 'dsh',
  dshProvider: '', dshModel: '',
  plannerUrl: '', plannerModel: '', plannerApiKeyEnv: '',
  plannerThinking: 'auto',
  deciderBackend: 'local',
  deciderUrl: '', deciderModel: '', deciderApiKeyEnv: '',
  voiceInput: false, audioTransport: 'dsh',
  audioUrl: '', audioModel: '', audioApiKeyEnv: '',
  runStyle: 'drive', computerUse: false,
  defaultMode: 'live', approvalMode: 'manual', autoApproveSafe: false,
  maxTurns: 12, maxTokens: 2048, riskThreshold: 0.6,
}

const options = {
  plannerTransport: ['dsh', 'openai', 'anthropic'],
  plannerThinking: ['auto', 'model', 'fast', 'deep'],
  deciderBackend: ['local', 'openai', 'systemone'],
  audioTransport: ['dsh', 'openai', 'browser'],
  runStyle: ['drive', 'background'],
  defaultMode: ['live', 'dry-run'],
  approvalMode: ['manual', 'decider', 'passthrough'],
} as const
const limits = {
  maxTurns: [1, 40, 1],
  maxTokens: [2048, 16384, 256],
  riskThreshold: [0, 1, 0.05],
} as const
const keyHint = 'Environment variable name only. Leave blank for a keyless server. / 只填密钥环境变量名，无需密钥时留空。'
const urlHint = 'Base URL including /v1, or the complete endpoint. / 填含 /v1 的基础地址或完整接口地址。'
const descriptions: Record<keyof Settings, string> = {
  plannerTransport: 'Planner · DSH, OpenAI Chat Completions or Anthropic Messages / 规划模型接口',
  dshProvider: 'DSH provider ID · leave both DSH fields blank to follow DSH / DSH 服务商 ID，两项均留空跟随默认模型',
  dshModel: 'DSH model ID / DSH 模型 ID',
  plannerUrl: 'Planner · ' + urlHint,
  plannerModel: 'Planner · model ID for direct APIs / 直连规划模型 ID',
  plannerApiKeyEnv: 'Planner · ' + keyHint,
  plannerThinking: 'DSH reasoning effort / DSH 规划思考强度',
  deciderBackend: 'Decisions · local rules, OpenAI Chat Completions or SystemOne / 决策方式，默认本地规则',
  deciderUrl: 'Decisions · ' + urlHint,
  deciderModel: 'Decisions · model ID / 决策模型 ID',
  deciderApiKeyEnv: 'Decisions · ' + keyHint,
  voiceInput: 'Show the microphone. Recording starts on request. / 显示麦克风，手动开始录音',
  audioTransport: 'Speech · DSH, OpenAI Audio Transcriptions or browser recognition / 语音识别服务',
  audioUrl: 'Speech · ' + urlHint,
  audioModel: 'Speech · transcription model ID / 语音转写模型 ID',
  audioApiKeyEnv: 'Speech · ' + keyHint,
  runStyle: 'Visible pointer or background actions / 可视指针或后台操作',
  computerUse: 'Allow other apps through DSH Computer Use / 允许通过 DSH 自动电脑操作访问其他应用',
  defaultMode: 'Execute or plan only / 执行或仅预演',
  approvalMode: 'Handle DSH tool requests manually, via the decider or in DSH / DSH 工具审批方式',
  autoApproveSafe: 'Allow low-risk tool requests in decider mode / 决策审批模式下自动批准低风险工具',
  maxTurns: 'Planning turns per run before progress extensions / 每次任务的基础规划轮数',
  maxTokens: 'Planner output token limit / 规划输出上限',
  riskThreshold: 'Require confirmation at or above this risk / 达到此风险值时请求确认',
}

const fields = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]
function field(key: keyof Settings) {
  const value = DEFAULT_SETTINGS[key]
  if (key in options) return Schema.union(options[key as keyof typeof options].map(v => Schema.const(v)))
  if (key in limits) {
    const [min, max, step] = limits[key as keyof typeof limits]
    return Schema.number().min(min).max(max).step(step)
  }
  return typeof value === 'boolean' ? Schema.boolean() : Schema.string()
}
export const Config = Schema.object(Object.fromEntries(fields.map(key => [
  key, field(key).default(DEFAULT_SETTINGS[key]).volatile().description(descriptions[key]),
])))

// Cordis passes volatile handles in the Host and plain values in isolated clients.
export function readConfigSnapshot(config?: Partial<SkyDrivePluginConfig> | null): Settings {
  const result = { ...DEFAULT_SETTINGS }
  for (const key of fields) {
    const raw = config?.[key]
    let v = raw && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw
    if (typeof v !== typeof result[key]) continue
    if (typeof v === 'string') {
      v = v.trim()
      if (key in options && !(options[key as keyof typeof options] as readonly string[]).includes(v)) continue
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) continue
      const [min, max] = limits[key as keyof typeof limits]
      v = Math.min(max, Math.max(min, key === 'riskThreshold' ? v : Math.round(v)))
    }
    Object.assign(result, { [key]: v })
  }
  return result
}
