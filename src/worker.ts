import { execFile, spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Disposable, HostCallError, JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  applyAgentsMdWrite as runApplyAgentsMdWrite,
  buildAgentsMdMergePrompt,
  deriveDiagnosticGuardrailRules,
  formatGuardrailRulesMarkdown,
  normalizeInputRules,
  previewAgentsMdWrite as runPreviewAgentsMdWrite,
  resolveRegisteredRepoTarget,
  type GitExecFn
} from './agents-md-rules.ts'
import {
  createNodeCliRunner,
  mapWithConcurrency,
  runOrcaJson,
  type CliEnvelope,
  type CliExecOptions,
  type CliRunner
} from './cli.ts'
import {
  aggregateDualZoneState,
  annotateSharedSessionsAcrossPipelines,
  applyMarkCompletedRead,
  areTaskKeysSuffixCompatible,
  buildEnvStorageKey,
  buildOwnerReplyMessage,
  buildRemoteAgentsMdDirectWriteDisabledMessage,
  buildRemoteTokenUnsupportedMessage,
  capRepliedSnapshots,
  computeStatusBarState,
  ensureSafeInboxSnapshot,
  extractBotHomeWorkingSignals,
  extractBotUnreadSignals,
  extractItemOwnTaskKey,
  extractOrchestrationRecords,
  extractTaskKey,
  findLatestAskEvent,
  formatReplySummary,
  getBotScopeKey,
  isPreservedPipelineSupersededByUpperNeeds,
  isRemoteTargetEnvironment,
  isValidPollInterval,
  mapRawItemToInboxItem,
  normalizeAvailableEnvironments,
  normalizeBotServer,
  normalizeChatId,
  normalizeColorTheme,
  normalizeEnvironmentSelector,
  normalizeLocalWorktrees,
  normalizeTargetEnvironment,
  parseCompletedReadWatermarks,
  parseSettings,
  parseTitleBotPrefix,
  pickCanonicalTaskKey,
  reconcileCompletedReadState,
  reconcileRepliedSnapshots,
  resolveTargetEnvironmentDisplayName,
  sanitizeJsonValue,
  selectItemsToNotify,
  sortInboxItems,
  toEpochMs,
  toLegacyCompatibleSnapshot,
  truncateSnapshotForCache,
  withEnvironmentArgs,
  type ChatTriggerOrigin,
  type PluginSettingsValues,
  type RawBotChat,
  type RawBotItem,
  type RawBotSummary,
  type RawCompletedDispatchRecord,
  type RawItemEvent,
  type RawItemShowResult,
  type RawOrchestrationMessage,
  type RawTerminalEntry,
  type RawWorktreeEntry
} from './domain.ts'
import {
  COMMAND_OPEN_INBOX,
  COMMAND_REFRESH_INBOX,
  COMPLETED_RETENTION_MS,
  DEFAULT_COLOR_THEME,
  DEFAULT_NOTIFICATIONS_ENABLED,
  DEFAULT_POLL_INTERVAL_SECONDS,
  DEFAULT_TARGET_ENVIRONMENT,
  InboxRpcError,
  MAX_COMPLETED_PIPELINES,
  MAX_COMPLETED_SUBMISSIONS,
  PANEL_ID,
  STORAGE_KEY_CACHED,
  STORAGE_KEY_COMPLETED_READ,
  STORAGE_KEY_NOTIFIED,
  STORAGE_KEY_REPLIED,
  STORAGE_KEY_TOKEN_CACHE,
  VALID_COLOR_THEMES,
  VALID_POLL_INTERVALS,
  type ActivePipelineItem,
  type AgentsMdGuardrailRule,
  type ApplyAgentsMdWriteInput,
  type ApplyAgentsMdWriteResult,
  type CompletedPipelineItem,
  type CompletedReadWatermarks,
  type CopyAgentsMdRulesInput,
  type CopyAgentsMdRulesResult,
  type CopyDiagnosticPromptInput,
  type CopyDiagnosticPromptResult,
  type FocusWorkerInput,
  type FocusWorkerResult,
  type GetAgentsMdContextInput,
  type GetAgentsMdContextResult,
  type GetBotAvatarsInput,
  type GetBotAvatarsResult,
  type GetTokenDiagnosisInput,
  type InboxExternalLink,
  type InboxItem,
  type InboxSnapshot,
  type LaunchAgentsMdChatInput,
  type LaunchAgentsMdChatResult,
  type LaunchOptimizationChatInput,
  type LaunchOptimizationChatResult,
  type PanelActivityInput,
  type PanelActivityResult,
  type MarkCompletedReadInput,
  type MarkCompletedReadResult,
  type NotifiedKeysMap,
  type OrcaEnvironmentOption,
  type PipelineTokenBadgeSummary,
  type PipelineTokenDiagnosisDetail,
  type PreviewAgentsMdWriteInput,
  type PreviewAgentsMdWriteResult,
  type RegisteredRepoOption,
  type RelayNode,
  type RepliedSnapshotsMap,
  type SetColorThemeInput,
  type SetColorThemeResult,
  type SetPollIntervalInput,
  type SetPollIntervalResult,
  type SetTargetEnvironmentInput,
  type SetTargetEnvironmentResult,
  type SubmitReplyInput,
  type SubmitReplyResult
} from './protocol.ts'
import {
  createPollScheduler,
  type PollExecutionContext,
  type PollRequestOptions,
  type PollSchedulerMetrics,
  type PollSchedulerOptions
} from './poll-scheduler.ts'
import {
  buildTokenBadgeSignature,
  createTokenDiagnosticsEngine,
  type TokenDiagnosticsMetrics,
  type TokenPipelineTarget,
  type TokenSummaryCacheEntry
} from './token-diagnostics.ts'
import {
  STORAGE_KEY_BUDGET_BYTES,
  buildTokenCacheWritePlan,
  createStorageWriteBackoffController,
  enforceRecordStorageBudget,
  enforceSnapshotStorageBudget,
  isAllowedTokenCacheShardKey,
  readShardedTokenCacheDetailed,
  utf8JsonByteLength,
  type StorageReadResult
} from './storage-budget.ts'

export const POLL_CONCURRENCY = 10
export const WINDOWS_POLL_CONCURRENCY = 3
export const WINDOWS_REMOTE_POLL_CONCURRENCY = 2
export const REMOTE_POLL_CONCURRENCY = 3
export const ENV_DISCOVERY_CACHE_TTL_MS = 5 * 60_000
export const MAX_POLL_BACKOFF_MS = 5 * 60_000
export const PANEL_IDLE_THRESHOLD_MS = 5 * 60_000
export const PANEL_LEASE_TTL_MS = 10 * 60_000
export const POLL_CLI_TIMEOUT_MS = 10_000
export const POLL_TOTAL_BUDGET_MS = 60_000
export const POLL_MAX_TOTAL_BUDGET_MS = 120_000
const POLL_ADAPTIVE_BASE_HEADROOM_MS = 15_000
const POLL_ADAPTIVE_PER_WAVE_MS = 4_500

export function resolveEffectivePollConcurrency(options?: {
  platform?: string
  isRemote?: boolean
  override?: number
}): number {
  if (
    typeof options?.override === 'number' &&
    Number.isFinite(options.override) &&
    options.override > 0
  ) {
    return Math.max(1, Math.floor(options.override))
  }
  const platform = options?.platform ?? process.platform
  const isRemote = options?.isRemote === true
  if (platform === 'win32') {
    return isRemote ? WINDOWS_REMOTE_POLL_CONCURRENCY : WINDOWS_POLL_CONCURRENCY
  }
  return isRemote ? REMOTE_POLL_CONCURRENCY : POLL_CONCURRENCY
}

export function computeEffectivePollDelayMs(options: {
  baseIntervalSeconds: number
  consecutiveFailures: number
  panelVisible: boolean
  idleDurationMs: number
  hasPendingOrActiveWork: boolean
}): number {
  const safeBaseSec =
    Number.isFinite(options.baseIntervalSeconds) && options.baseIntervalSeconds > 0
      ? options.baseIntervalSeconds
      : DEFAULT_POLL_INTERVAL_SECONDS
  const baseMs = Math.max(1_000, Math.floor(safeBaseSec * 1000))
  const failures =
    Number.isFinite(options.consecutiveFailures) && options.consecutiveFailures > 0
      ? Math.floor(options.consecutiveFailures)
      : 0

  if (failures > 0) {
    const exp = Math.min(failures, 4)
    return Math.min(MAX_POLL_BACKOFF_MS, baseMs * 2 ** exp)
  }

  if (!options.panelVisible) {
    if (options.hasPendingOrActiveWork) {
      return Math.min(60_000, Math.max(baseMs * 2, 30_000))
    }
    return Math.min(120_000, Math.max(baseMs * 4, 60_000))
  }

  if (
    Number.isFinite(options.idleDurationMs) &&
    options.idleDurationMs >= PANEL_IDLE_THRESHOLD_MS &&
    !options.hasPendingOrActiveWork
  ) {
    return Math.min(90_000, Math.max(baseMs * 3, 45_000))
  }

  return baseMs
}

function createAsyncSemaphore(maxConcurrent: number) {
  const limit = Number.isFinite(maxConcurrent) && maxConcurrent >= 1 ? Math.floor(maxConcurrent) : 1
  let active = 0
  const queue: Array<() => void> = []

  const acquire = (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return Promise.reject(new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。'))
    }
    if (active < limit) {
      active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const entry = () => {
        signal?.removeEventListener('abort', onAbort)
        active += 1
        resolve()
      }
      const onAbort = () => {
        const idx = queue.indexOf(entry)
        if (idx >= 0) {
          queue.splice(idx, 1)
        }
        reject(new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      queue.push(entry)
    })
  }

  const release = (): void => {
    active = Math.max(0, active - 1)
    const next = queue.shift()
    if (next) {
      next()
    }
  }

  return { acquire, release }
}

function isRemoteCliInvocation(args: readonly string[], options: CliExecOptions): boolean {
  if (isRemoteTargetEnvironment(options.environment)) {
    return true
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--environment' && i + 1 < args.length) {
      return isRemoteTargetEnvironment(args[i + 1])
    }
    if (arg.startsWith('--environment=')) {
      return isRemoteTargetEnvironment(arg.slice('--environment='.length))
    }
  }
  return false
}

function createDomainLimitedCliRunner(
  baseRunner: CliRunner,
  limits: { maxConcurrent: number; remoteMaxConcurrent?: number }
): CliRunner {
  const globalSem = createAsyncSemaphore(limits.maxConcurrent)
  const remoteCap =
    typeof limits.remoteMaxConcurrent === 'number' &&
    Number.isFinite(limits.remoteMaxConcurrent) &&
    limits.remoteMaxConcurrent >= 1 &&
    limits.remoteMaxConcurrent < limits.maxConcurrent
      ? Math.floor(limits.remoteMaxConcurrent)
      : null
  const remoteSem = remoteCap !== null ? createAsyncSemaphore(remoteCap) : null

  return {
    async exec(args, options) {
      const needRemoteGate = remoteSem !== null && isRemoteCliInvocation(args, options)
      if (needRemoteGate) {
        await remoteSem.acquire(options.signal)
      }
      try {
        await globalSem.acquire(options.signal)
        try {
          return await baseRunner.exec(args, options)
        } finally {
          globalSem.release()
        }
      } finally {
        if (needRemoteGate) {
          remoteSem.release()
        }
      }
    }
  }
}

export function computeAdaptivePollBudgetMs(
  botCount: number,
  concurrency: number = POLL_CONCURRENCY,
  baseBudgetMs: number = POLL_TOTAL_BUDGET_MS
): number {
  const safeConcurrency = Number.isFinite(concurrency)
    ? Math.max(1, Math.floor(concurrency))
    : POLL_CONCURRENCY
  const safeBotCount = Number.isFinite(botCount) ? Math.max(0, Math.floor(botCount)) : 0
  const safeBase =
    Number.isFinite(baseBudgetMs) && baseBudgetMs > 0
      ? Math.floor(baseBudgetMs)
      : POLL_TOTAL_BUDGET_MS
  const waves = Math.ceil(safeBotCount / safeConcurrency)
  const scaled = POLL_ADAPTIVE_BASE_HEADROOM_MS + waves * POLL_ADAPTIVE_PER_WAVE_MS
  return Math.min(POLL_MAX_TOTAL_BUDGET_MS, Math.max(safeBase, scaled))
}
const SEND_CLI_TIMEOUT_MS = 15_000
const MAX_ITEM_LIST_PAGES = 5
const MAX_SHOW_CACHE_ENTRIES = 200

type BotListResult = {
  bots?: RawBotSummary[]
}

type BotItemListResult = {
  items?: RawBotItem[]
  nextCursor?: string | null
}

type OrchestrationInboxResult = {
  messages?: RawOrchestrationMessage[]
}

type WorktreePsResult = {
  worktrees?: RawWorktreeEntry[]
}

type TerminalListResult = {
  terminals?: RawTerminalEntry[]
}

type BotChatsResult = {
  chats?: RawBotChat[]
}

type PluginListResult = {
  plugins?: Array<{
    pluginKey?: unknown
    panels?: Array<{ id?: unknown }>
  }>
}

export type WorkerDeps = {
  cliRunner?: CliRunner
  now?: () => number
  isCheckMode?: boolean
  pollConcurrency?: number
  pollTotalBudgetMs?: number
  pollCliTimeoutMs?: number
  botsRootDir?: string
  avatarThumbnailer?: (srcPath: string, destPath: string) => Promise<void>
  orcaDataDir?: string
  claudeProjectsDir?: string
  codexSessionsDir?: string
  tokenSoftBudgetMs?: number
  clipboardWriter?: (text: string) => Promise<void>
  gitExec?: GitExecFn
  pollSchedulerOptions?: PollSchedulerOptions<InboxSnapshot>
  platform?: string
  initialPanelVisible?: boolean
  panelLeaseTtlMs?: number
  storageBudgetBytes?: number
}

const activeTeardowns = new Set<() => void>()
let testDepsOverride: WorkerDeps | undefined
let lastDiagnosticsMetricsGetter: (() => TokenDiagnosticsMetrics) | null = null
let lastPollSchedulerMetricsGetter: (() => PollSchedulerMetrics) | null = null

export function setWorkerTestDeps(deps?: WorkerDeps): void {
  testDepsOverride = deps
}

export function getLastWorkerDiagnosticsMetrics(): TokenDiagnosticsMetrics | null {
  return lastDiagnosticsMetricsGetter ? lastDiagnosticsMetricsGetter() : null
}

export function getLastWorkerPollSchedulerMetrics(): PollSchedulerMetrics | null {
  return lastPollSchedulerMetricsGetter ? lastPollSchedulerMetricsGetter() : null
}

export type ClipboardEnv = Record<string, string | undefined>

function writeClipboardViaCommand(
  command: string,
  args: readonly string[],
  text: string,
  opts?: { env?: ClipboardEnv; spawnFn?: ClipboardSpawnFn }
): Promise<void> {
  const spawnImpl = opts?.spawnFn ?? spawn
  const env = opts?.env ?? buildUtf8ClipboardEnv(process.env)
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (err?: Error) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      if (err) {
        reject(err)
      } else {
        resolve()
      }
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawnImpl(command, args, {
        shell: false,
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
        env
      })
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)))
      return
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(new InboxRpcError('timeout', '写入系统剪贴板超时，请手动复制预览框内容。'))
    }, 5_000)

    child.on('error', (err) => {
      finish(err)
    })
    child.on('close', (code) => {
      if (code === 0) {
        finish()
      } else {
        finish(new InboxRpcError('action_failed', `系统剪贴板命令退出码 ${String(code)}`))
      }
    })

    if (child.stdin) {
      child.stdin.on?.('error', () => {
        // handled via child error/close
      })
      child.stdin.write(Buffer.from(text, 'utf8'))
      child.stdin.end()
    } else {
      finish(new InboxRpcError('action_failed', '无法写入系统剪贴板 stdin'))
    }
  })
}

function readClipboardViaCommand(
  command: string,
  args: readonly string[],
  opts?: { env?: ClipboardEnv; spawnFn?: ClipboardSpawnFn }
): Promise<string> {
  const spawnImpl = opts?.spawnFn ?? spawn
  const env = opts?.env ?? buildUtf8ClipboardEnv(process.env)
  const MAX_READBACK_BYTES = 64 * 1024
  return new Promise((resolve, reject) => {
    let settled = false
    const chunks: Uint8Array[] = []
    let capturedBytes = 0
    const finish = (err?: Error, value = '') => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      if (err) {
        reject(err)
      } else {
        resolve(value)
      }
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawnImpl(command, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        env
      })
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)))
      return
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      finish(new InboxRpcError('timeout', '回读校验系统剪贴板超时，请使用手动复制文本框。'))
    }, 5_000)

    if (child.stdout) {
      child.stdout.on('data', (chunk: NodeBuffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
        if (capturedBytes < MAX_READBACK_BYTES) {
          const remaining = MAX_READBACK_BYTES - capturedBytes
          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf
          chunks.push(slice)
          capturedBytes += slice.length
        }
      })
    }

    child.on('error', (err) => {
      finish(err)
    })
    child.on('close', (code) => {
      if (code === 0) {
        finish(undefined, Buffer.concat(chunks).toString('utf8'))
      } else {
        finish(new InboxRpcError('action_failed', `系统剪贴板回读退出码 ${String(code)}`))
      }
    })
  })
}

function isMissingClipboardBinaryError(err: unknown): boolean {
  return Boolean(
    err && typeof err === 'object' && (err as { code?: string }).code === 'ENOENT'
  )
}

export type ClipboardSpawnFn = typeof spawn

export function buildUtf8ClipboardEnv(
  baseEnv: ClipboardEnv = process.env
): ClipboardEnv {
  const next: ClipboardEnv = { ...baseEnv }
  if (
    next.LC_ALL === undefined ||
    (typeof next.LC_ALL === 'string' && !/utf-?8/i.test(next.LC_ALL))
  ) {
    delete next.LC_ALL
  }
  return {
    ...next,
    LANG:
      typeof baseEnv.LANG === 'string' && /utf-?8/i.test(baseEnv.LANG)
        ? baseEnv.LANG
        : 'en_US.UTF-8',
    LC_CTYPE: 'UTF-8'
  }
}

export function createSystemClipboardWriter(opts?: {
  platform?: string
  baseEnv?: ClipboardEnv
  spawnFn?: ClipboardSpawnFn
}): (text: string) => Promise<void> {
  return async (text: string): Promise<void> => {
    const platform = opts?.platform ?? process.platform
    const utf8Env = buildUtf8ClipboardEnv(opts?.baseEnv ?? process.env)
    const cmdOpts = { env: utf8Env, spawnFn: opts?.spawnFn }

    if (platform === 'darwin') {
      try {
        await writeClipboardViaCommand('/usr/bin/pbcopy', [], text, cmdOpts)
      } catch (err) {
        if (!isMissingClipboardBinaryError(err)) {
          throw err
        }
        await writeClipboardViaCommand('pbcopy', [], text, cmdOpts)
      }

      if (text.length > 0) {
        let readBack = ''
        try {
          readBack = await readClipboardViaCommand('/usr/bin/pbpaste', [], cmdOpts)
        } catch (err) {
          if (!isMissingClipboardBinaryError(err)) {
            throw err
          }
          readBack = await readClipboardViaCommand('pbpaste', [], cmdOpts)
        }
        const isEmptyReadBack =
          text.trim().length > 0 ? readBack.trim().length === 0 : readBack.length === 0
        if (isEmptyReadBack) {
          throw new InboxRpcError(
            'action_failed',
            '写入 macOS 系统剪贴板后回读为空，请使用手动复制文本框全选复制。'
          )
        }
      }
      return
    }

    if (platform === 'win32') {
      await writeClipboardViaCommand('clip', [], text, cmdOpts)
      return
    }

    try {
      await writeClipboardViaCommand('wl-copy', [], text, cmdOpts)
    } catch {
      await writeClipboardViaCommand('xclip', ['-selection', 'clipboard'], text, cmdOpts)
    }
  }
}

const defaultClipboardWriter = createSystemClipboardWriter()

function detectPluginCheckRuntime(): boolean {
  if (process.env.ORCA_PLUGIN_CHECK === '1') {
    return true
  }
  return process.argv.includes('check') && process.argv.includes('plugin')
}

function isHostError(err: unknown): err is HostCallError {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
  )
}

function isPermissionErrorCode(code: string): boolean {
  return code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted'
}

function makeDefaultSnapshot(
  settings: PluginSettingsValues,
  availableEnvironments: readonly OrcaEnvironmentOption[] = []
): InboxSnapshot {
  const targetEnvironment = normalizeTargetEnvironment(settings.targetEnvironment)
  return {
    items: [],
    activePipelines: [],
    waitingPipelines: [],
    completedPipelines: [],
    lastSyncedAt: null,
    pollError: null,
    partialWarnings: [],
    pollIntervalSeconds: settings.pollIntervalSeconds,
    notificationsEnabled: settings.notificationsEnabled,
    colorTheme: settings.colorTheme,
    targetEnvironment,
    availableEnvironments: normalizeAvailableEnvironments(availableEnvironments),
    isRemoteEnvironment: isRemoteTargetEnvironment(targetEnvironment)
  }
}

type EnvironmentListResult = {
  environments?: Array<{
    id?: unknown
    name?: unknown
    hostPlatform?: unknown
  }>
}

function buildRemoteUnsupportedBadge(pipelineKey: string): PipelineTokenBadgeSummary {
  return {
    pipelineKey,
    tone: 'unavailable',
    llmCalls: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    peakContextTokens: 0,
    over200kCalls: 0,
    cacheHitRate: null,
    spikeCount: 0,
    isEstimated: false,
    alerts: [],
    remoteUnsupported: true
  }
}

function parseStoredRecord<T>(raw: JsonValue | null): Record<string, T> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  return raw as Record<string, T>
}

function parseStoredSnapshot(
  raw: JsonValue | null,
  settings: PluginSettingsValues
): InboxSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.items)) {
    return null
  }
  return ensureSafeInboxSnapshot(obj, settings)
}

function shortErrorForLog(err: unknown): string {
  if (err instanceof InboxRpcError) {
    return err.code
  }
  if (isHostError(err)) {
    return err.code
  }
  if (err instanceof Error) {
    return err.name
  }
  return 'unknown_error'
}

function toUserErrorMessage(err: unknown): string {
  if (err instanceof InboxRpcError) {
    return err.message
  }
  if (isHostError(err)) {
    if (isPermissionErrorCode(err.code)) {
      return `${err.code}: 插件权限未就绪，请在 Settings → Plugins 确认启用并授权。`
    }
    return err.message || err.code
  }
  if (err instanceof Error) {
    return err.message
  }
  return '未知错误'
}

function isNoReceiptReplayError(code?: string, message?: string): boolean {
  return (
    code === 'retry_not_replayable' ||
    /no receipt to replay|may already have taken effect/i.test(message ?? '')
  )
}

function extractReplayRequestId(env: {
  id?: string
  error: { data?: Record<string, unknown> }
}): string | null {
  const fromData = env.error.data?.requestId
  if (typeof fromData === 'string' && fromData.trim()) {
    return fromData.trim()
  }
  if (typeof env.id === 'string' && env.id.trim() && env.id.trim() !== 'local') {
    return env.id.trim()
  }
  return null
}

function resolveLiveAskEventId(
  item: RawBotItem,
  events: readonly RawItemEvent[] | undefined,
  version: number
): string {
  const qEventId = typeof item.question?.eventId === 'string' ? item.question.eventId.trim() : ''
  const askEv = findLatestAskEvent(events, qEventId || undefined)
  return (
    qEventId ||
    (typeof askEv?.id === 'string' ? askEv.id.trim() : '') ||
    (typeof item.lastEventId === 'string' ? item.lastEventId.trim() : '') ||
    `v${version}`
  )
}

const AVATAR_THUMBNAIL_THRESHOLD_BYTES = 32 * 1024
const AVATAR_MAX_FALLBACK_BYTES = 2 * 1024 * 1024
const AVATAR_CONCURRENCY = 4
let avatarTempCounter = 0

function isValidPngBuffer(buf: Uint8Array): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  )
}

function defaultMacSipsThumbnailer(srcPath: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      'sips',
      ['-Z', '96', srcPath, '--out', destPath],
      { timeout: 3_000, shell: false, encoding: 'utf8' },
      (err) => {
        if (err) {
          reject(err)
          return
        }
        resolve()
      }
    )
  })
}

export function createInboxWorker(orca: OrcaWorkerApi, deps: WorkerDeps = {}): () => void {
  const cliRunner = deps.cliRunner ?? createNodeCliRunner()
  const now = deps.now ?? (() => Date.now())
  const isCheckMode = deps.isCheckMode ?? detectPluginCheckRuntime()
  const runtimePlatform = deps.platform ?? process.platform
  const hasValidPollConcurrency =
    typeof deps.pollConcurrency === 'number' &&
    Number.isFinite(deps.pollConcurrency) &&
    deps.pollConcurrency > 0
  const pollConcurrencyOverride = hasValidPollConcurrency
    ? Math.max(1, Math.floor(deps.pollConcurrency!))
    : undefined
  const storageBudgetBytes =
    typeof deps.storageBudgetBytes === 'number' &&
    Number.isFinite(deps.storageBudgetBytes) &&
    deps.storageBudgetBytes >= 2048
      ? Math.min(STORAGE_KEY_BUDGET_BYTES, Math.floor(deps.storageBudgetBytes))
      : STORAGE_KEY_BUDGET_BYTES
  const storageWriteBackoff = createStorageWriteBackoffController(now)
  const hasPinnedPollBudget =
    typeof deps.pollTotalBudgetMs === 'number' &&
    Number.isFinite(deps.pollTotalBudgetMs) &&
    deps.pollTotalBudgetMs > 0
  const pollTotalBudgetMs = hasPinnedPollBudget
    ? Math.max(1, Math.floor(deps.pollTotalBudgetMs!))
    : POLL_TOTAL_BUDGET_MS
  const pollCliTimeoutMs =
    typeof deps.pollCliTimeoutMs === 'number' &&
    Number.isFinite(deps.pollCliTimeoutMs) &&
    deps.pollCliTimeoutMs > 0
      ? Math.max(1, Math.floor(deps.pollCliTimeoutMs))
      : POLL_CLI_TIMEOUT_MS
  const botsRootDir = deps.botsRootDir ?? path.join(os.homedir(), '.orca', 'bots')
  const avatarThumbnailer =
    deps.avatarThumbnailer ??
    (process.platform === 'darwin' ? defaultMacSipsThumbnailer : undefined)
  const clipboardWriter = deps.clipboardWriter ?? defaultClipboardWriter
  const tokenDiagnosticsEnabled = !(deps.cliRunner && !deps.orcaDataDir)
  const tokenEngine = createTokenDiagnosticsEngine({
    sources: {
      orcaDataDir: deps.orcaDataDir,
      claudeProjectsDir: deps.claudeProjectsDir,
      codexSessionsDir: deps.codexSessionsDir
    },
    now,
    softBudgetMs: deps.tokenSoftBudgetMs
  })
  lastDiagnosticsMetricsGetter = () => tokenEngine.getMetrics()
  const pollScheduler = createPollScheduler<InboxSnapshot>(deps.pollSchedulerOptions)
  lastPollSchedulerMetricsGetter = () => pollScheduler.getMetrics()

  let disposed = false
  const lifecycleController = new AbortController()
  let initPromise: Promise<void> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let nextPollDeadlineMs: number | null = null
  let activePollController: AbortController | null = null
  let cachedPluginKey: string | null = null
  const panelLeaseTtlMs =
    typeof deps.panelLeaseTtlMs === 'number' &&
    Number.isFinite(deps.panelLeaseTtlMs) &&
    deps.panelLeaseTtlMs > 0
      ? Math.floor(deps.panelLeaseTtlMs)
      : PANEL_LEASE_TTL_MS
  let fallbackPanelVisible = deps.initialPanelVisible ?? true
  let hasRegisteredPanelLease = false
  let lastPanelInteractionAt = now()
  const panelLeases = new Map<
    string,
    { visible: boolean; updatedAt: number; lastInteractionAt: number; expiresAt: number }
  >()
  let lastEnvDiscoveryAtMs = 0
  const consecutivePollFailuresByEnv = new Map<string, number>()
  const faultDomainBackoff = createStorageWriteBackoffController(now, {
    baseBackoffMs: 30_000,
    maxBackoffMs: MAX_POLL_BACKOFF_MS
  })
  const pendingTokenShardCleanup = new Set<string>()
  const dirtyRepliedByEnv = new Map<string, RepliedSnapshotsMap>()
  const dirtyNotifiedByEnv = new Map<string, NotifiedKeysMap>()
  const dirtyWatermarksByEnv = new Map<string, CompletedReadWatermarks>()

  const isTransportOrHostError = (err: unknown): boolean => {
    if (err instanceof InboxRpcError && (err.code === 'timeout' || err.code === 'unavailable')) {
      return true
    }
    const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? '').toLowerCase()
    return (
      msg.includes('timeout') ||
      msg.includes('timed out') ||
      msg.includes('aborted') ||
      msg.includes('unreachable') ||
      msg.includes('econnrefused') ||
      msg.includes('econnreset') ||
      msg.includes('enotfound') ||
      msg.includes('offline')
    )
  }

  const clearFaultDomainBackoffsForEnv = (
    targetEnv: string,
    includePairedRemoteHosts = false
  ): void => {
    faultDomainBackoff.clearKey(`inbox:${targetEnv}`)
    faultDomainBackoff.clearKey(`worktree:${targetEnv}`)
    faultDomainBackoff.clearPrefix(`chats:${targetEnv}:`)
    faultDomainBackoff.clearPrefix(`bot:${targetEnv}:`)
    if (isRemoteTargetEnvironment(targetEnv)) {
      faultDomainBackoff.clearKey(`remote-host:${targetEnv}`)
    } else if (includePairedRemoteHosts) {
      faultDomainBackoff.clearPrefix('remote-host:')
    }
  }

  const getAggregatedPanelActivity = (nowMs: number): { visible: boolean; lastInteractionAt: number } => {
    for (const [id, lease] of Array.from(panelLeases.entries())) {
      if (nowMs >= lease.expiresAt) {
        panelLeases.delete(id)
      }
    }
    if (panelLeases.size === 0) {
      // Distinguish "never registered any panel" (default true) from "all registered panels hidden or expired" (false).
      return {
        visible: hasRegisteredPanelLease ? false : fallbackPanelVisible,
        lastInteractionAt: lastPanelInteractionAt
      }
    }
    let anyVisible = false
    let latestInteraction = lastPanelInteractionAt
    for (const lease of panelLeases.values()) {
      if (lease.visible) {
        anyVisible = true
        if (lease.lastInteractionAt > latestInteraction) {
          latestInteraction = lease.lastInteractionAt
        }
      }
    }
    return { visible: anyVisible, lastInteractionAt: latestInteraction }
  }

  const markPanelActive = (interactionAt?: number, panelId?: string): void => {
    const ts =
      typeof interactionAt === 'number' && Number.isFinite(interactionAt) ? interactionAt : now()
    fallbackPanelVisible = true
    if (ts > lastPanelInteractionAt) {
      lastPanelInteractionAt = ts
    }
    if (panelId && panelId.trim()) {
      const id = panelId.trim()
      panelLeases.set(id, {
        visible: true,
        updatedAt: now(),
        lastInteractionAt: ts,
        expiresAt: now() + panelLeaseTtlMs
      })
    }
  }

  const mergeRepliedMaps = (
    stored: RepliedSnapshotsMap,
    dirty?: RepliedSnapshotsMap
  ): RepliedSnapshotsMap => {
    if (!dirty) return stored
    const merged: RepliedSnapshotsMap = { ...stored }
    for (const [k, v] of Object.entries(dirty)) {
      const prev = merged[k]
      if (!prev || (v?.repliedAt ?? 0) >= (prev?.repliedAt ?? 0)) {
        merged[k] = v
      }
    }
    return capRepliedSnapshots(merged)
  }

  const mergeNotifiedMaps = (
    stored: NotifiedKeysMap,
    dirty?: NotifiedKeysMap
  ): NotifiedKeysMap => {
    if (!dirty) return stored
    const merged: NotifiedKeysMap = { ...stored }
    for (const [k, v] of Object.entries(dirty)) {
      const prev = merged[k]
      if (typeof prev !== 'number' || v > prev) {
        merged[k] = v
      }
    }
    return merged
  }

  const mergeWatermarks = (
    stored: CompletedReadWatermarks | null,
    dirty?: CompletedReadWatermarks
  ): CompletedReadWatermarks | null => {
    if (!dirty) return stored
    if (!stored) return { initializedAt: dirty.initializedAt, seenByPipeline: { ...dirty.seenByPipeline } }
    const seenByPipeline: Record<string, number> = { ...stored.seenByPipeline }
    for (const [k, v] of Object.entries(dirty.seenByPipeline)) {
      const prev = seenByPipeline[k]
      if (typeof prev !== 'number' || v > prev) {
        seenByPipeline[k] = v
      }
    }
    return {
      initializedAt: Math.min(stored.initializedAt, dirty.initializedAt),
      seenByPipeline
    }
  }

  const hasFreshEnvDiscoveryCache = (): boolean => {
    const currentNow = now()
    return (
      availableEnvironments.length > 0 &&
      lastEnvDiscoveryAtMs > 0 &&
      currentNow >= lastEnvDiscoveryAtMs &&
      currentNow - lastEnvDiscoveryAtMs < ENV_DISCOVERY_CACHE_TTL_MS
    )
  }

  let replyEpoch = 0
  let envEpoch = 0
  const repliedEpochByUid = new Map<string, number>()
  let latestRepliedSnapshots: RepliedSnapshotsMap | null = null
  let availableEnvironments: OrcaEnvironmentOption[] = []
  let stateMutexChain: Promise<void> = Promise.resolve()

  const withStateLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = stateMutexChain
    let release!: () => void
    stateMutexChain = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  let currentSettings: PluginSettingsValues = {
    pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
    notificationsEnabled: DEFAULT_NOTIFICATIONS_ENABLED,
    colorTheme: DEFAULT_COLOR_THEME,
    targetEnvironment: DEFAULT_TARGET_ENVIRONMENT
  }
  let currentSnapshot: InboxSnapshot = makeDefaultSnapshot(currentSettings, availableEnvironments)

  const storageKeyFor = (baseKey: string, targetEnv?: string): string =>
    buildEnvStorageKey(baseKey, targetEnv ?? currentSettings.targetEnvironment)

  const runTargetOrcaJson = <T>(
    args: readonly string[],
    options: Omit<CliExecOptions, 'scope'>,
    runnerOverride?: CliRunner
  ): Promise<CliEnvelope<T>> =>
    runOrcaJson<T>(runnerOverride ?? cliRunner, args, {
      ...options,
      scope: 'target',
      environment: options.environment ?? currentSettings.targetEnvironment
    })

  const runLocalOrcaJson = <T>(
    args: readonly string[],
    options: Omit<CliExecOptions, 'environment' | 'scope'>,
    runnerOverride?: CliRunner
  ): Promise<CliEnvelope<T>> =>
    runOrcaJson<T>(runnerOverride ?? cliRunner, args, {
      ...options,
      scope: 'local'
    })

  const discoverEnvironments = async (
    signal: AbortSignal,
    timeoutMs: number = pollCliTimeoutMs,
    forceRefresh = false,
    runnerOverride?: CliRunner,
    execCtx?: PollExecutionContext
  ): Promise<OrcaEnvironmentOption[]> => {
    if (!forceRefresh && hasFreshEnvDiscoveryCache()) {
      execCtx?.markUsedSlowCache()
      return availableEnvironments
    }
    try {
      const env = await runLocalOrcaJson<EnvironmentListResult>(
        ['environment', 'list', '--json'],
        { timeoutMs, signal },
        runnerOverride
      )
      if (!env.ok || !env.result) {
        return availableEnvironments
      }
      const next = normalizeAvailableEnvironments(env.result.environments)
      availableEnvironments = next
      lastEnvDiscoveryAtMs = now()
      return next
    } catch {
      return availableEnvironments
    }
  }

  const showCache = new Map<string, RawItemShowResult>()
  const avatarMemoryCache = new Map<
    string,
    { mtimeMs: number; size: number; dataUri: string }
  >()
  const pipelineTargetsByKey = new Map<string, TokenPipelineTarget>()
  const diagnosedDetailByKey = new Map<string, PipelineTokenDiagnosisDetail>()
  let latestHomeChatIds = new Set<string>()
  let latestWorktreePathById = new Map<string, string>()
  let latestCompletedReadWatermarks: CompletedReadWatermarks | null = null
  let prevBotUnreadByBotId = new Map<string, boolean>()

  const buildPipelineTarget = (params: {
    pipelineKey: string
    taskKey: string | null
    title: string
    isCompleted: boolean
    relayChain: RelayNode[]
    workerPods: readonly { worktreeId: string | null }[] & TokenPipelineTarget['workerPods']
    updatedAt: number
    itemChatId?: string | null
    itemIsHomeChat?: boolean
    homeChatIds?: ReadonlySet<string>
    worktreePathById?: ReadonlyMap<string, string>
  }): TokenPipelineTarget => {
    const mergedHomeIds = new Set<string>(params.homeChatIds ?? latestHomeChatIds)
    if (params.itemIsHomeChat && typeof params.itemChatId === 'string') {
      const clean = normalizeChatId(params.itemChatId.replace(/^chat:/i, ''))
      if (clean) mergedHomeIds.add(clean)
    }
    for (const node of params.relayChain) {
      if (node.isHomeChat && typeof node.chatId === 'string') {
        const clean = normalizeChatId(node.chatId.replace(/^chat:/i, ''))
        if (clean) mergedHomeIds.add(clean)
      }
    }
    const wtMap = params.worktreePathById ?? latestWorktreePathById
    const selectors: string[] = []
    const seenSelectors = new Set<string>()
    const addSelector = (wtId: string | null | undefined): void => {
      if (!wtId) return
      const resolved = wtMap.get(wtId) ?? wtId
      if (!seenSelectors.has(resolved)) {
        seenSelectors.add(resolved)
        selectors.push(resolved)
      }
    }
    for (const pod of params.workerPods) {
      addSelector(pod.worktreeId)
    }
    for (const node of params.relayChain) {
      for (const pod of node.workerPods ?? []) {
        addSelector(pod.worktreeId)
      }
    }
    return {
      pipelineKey: params.pipelineKey,
      taskKey: params.taskKey,
      title: params.title,
      isCompleted: params.isCompleted,
      relayChain: params.relayChain,
      workerPods: params.workerPods,
      homeChatIds: mergedHomeIds,
      worktreeSelectors: selectors,
      updatedAt: params.updatedAt
    }
  }
  const inFlightSubmissionsByUid = new Map<
    string,
    { submissionId: string; promise: Promise<SubmitReplyResult> }
  >()
  const completedSubmissionIds = new Set<string>()
  const disposables: Disposable[] = []

  const rememberCompletedSubmission = (submissionId: string): void => {
    if (completedSubmissionIds.has(submissionId)) {
      completedSubmissionIds.delete(submissionId)
    }
    completedSubmissionIds.add(submissionId)
    if (completedSubmissionIds.size > MAX_COMPLETED_SUBMISSIONS) {
      const oldest = completedSubmissionIds.values().next().value
      if (oldest !== undefined) {
        completedSubmissionIds.delete(oldest)
      }
    }
  }

  const resolveEffectiveEnvironment = (
    primary?: { name?: string | null; on?: string | null } | string | null,
    fallbackTargetEnv?: string | null
  ): string | null =>
    normalizeEnvironmentSelector(primary) ?? normalizeEnvironmentSelector(fallbackTargetEnv)

  const invalidateShowCacheForUid = (uid: string, environment?: string | null): void => {
    const cleanEnv = normalizeEnvironmentSelector(environment)
    const legacyPrefix = `${uid}:`
    const scopedMarker = `::${uid}:`
    const envColonPrefix = cleanEnv ? `${cleanEnv}:${uid}:` : ''
    for (const key of Array.from(showCache.keys())) {
      if (cleanEnv) {
        if (
          (key.startsWith(`${cleanEnv}::`) && key.includes(scopedMarker)) ||
          (envColonPrefix && key.startsWith(envColonPrefix))
        ) {
          showCache.delete(key)
        }
      } else if (key.startsWith(legacyPrefix) || key.includes(scopedMarker)) {
        showCache.delete(key)
      }
    }
  }

  const uniqueRemoteEnvByBotId = new Map<string, string>()
  const remoteEnvByChatId = new Map<string, string>()

  const resolveSnapshotEnvironmentForChat = (
    botId: string,
    cleanChatId: string
  ): string | null => {
    for (const it of currentSnapshot.items) {
      if (normalizeChatId(it.chatId) === cleanChatId && (!botId || it.botId === botId)) {
        return normalizeEnvironmentSelector(it.server)
      }
      for (const n of it.relayChain ?? []) {
        if (n.chatId && normalizeChatId(n.chatId) === cleanChatId && (!botId || n.botId === botId)) {
          return normalizeEnvironmentSelector(n.server)
        }
      }
    }
    for (const p of [
      ...(currentSnapshot.activePipelines ?? []),
      ...(currentSnapshot.completedPipelines ?? [])
    ]) {
      for (const n of p.relayChain ?? []) {
        if (n.chatId && normalizeChatId(n.chatId) === cleanChatId && (!botId || n.botId === botId)) {
          return normalizeEnvironmentSelector(n.server)
        }
      }
      if (p.currentChatId && normalizeChatId(p.currentChatId) === cleanChatId && (!botId || p.currentBotId === botId)) {
        return normalizeEnvironmentSelector(p.server)
      }
    }
    return remoteEnvByChatId.get(cleanChatId) ?? null
  }

  const setShowCache = (key: string, value: RawItemShowResult): void => {
    if (showCache.has(key)) {
      showCache.delete(key)
    }
    showCache.set(key, value)
    if (showCache.size > MAX_SHOW_CACHE_ENTRIES) {
      const oldestKey = showCache.keys().next().value
      if (oldestKey !== undefined) {
        showCache.delete(oldestKey)
      }
    }
  }

  const safeUpdateStatusBar = async (snapshot: InboxSnapshot): Promise<void> => {
    if (disposed || !orca.host.has('statusBar.update')) {
      return
    }
    try {
      await orca.host.call('statusBar.update', computeStatusBarState(snapshot))
    } catch (err) {
      orca.log(`needs-you-inbox: statusBar.update failed (${shortErrorForLog(err)})`)
    }
  }

  const safeStorageGetDetailed = async (key: string): Promise<StorageReadResult> => {
    try {
      const value = await orca.storage.get(key)
      if (value === null || value === undefined) {
        return { status: 'not_found' }
      }
      return { status: 'ok', value }
    } catch (err) {
      if (isHostError(err) && isPermissionErrorCode(err.code)) {
        throw err
      }
      orca.log(`needs-you-inbox: storage.get(${key}) failed (${shortErrorForLog(err)})`)
      return { status: 'read_error' }
    }
  }

  const safeStorageGet = async (key: string): Promise<JsonValue | null> => {
    const res = await safeStorageGetDetailed(key)
    return res.status === 'ok' ? res.value : null
  }

  const safeStorageSet = async (
    key: string,
    value: JsonValue,
    opts?: { bypassBackoff?: boolean }
  ): Promise<boolean> => {
    if (!opts?.bypassBackoff && !storageWriteBackoff.canWrite(key)) {
      return false
    }
    const sanitized = sanitizeJsonValue(value)
    const byteLen = utf8JsonByteLength(sanitized)
    if (byteLen > storageBudgetBytes) {
      const info = storageWriteBackoff.recordFailure(key)
      orca.log(
        `needs-you-inbox: storage.set(${key}) skipped: ${byteLen} bytes exceeds ${storageBudgetBytes}B budget (backoff ${Math.round(info.backoffMs / 1000)}s)`
      )
      return false
    }
    try {
      await orca.storage.set(key, sanitized)
      storageWriteBackoff.recordSuccess(key)
      return true
    } catch (err) {
      if (isHostError(err) && isPermissionErrorCode(err.code)) {
        throw err
      }
      const info = storageWriteBackoff.recordFailure(key)
      orca.log(
        `needs-you-inbox: storage.set(${key}) failed (${shortErrorForLog(err)}, backoff ${Math.round(info.backoffMs / 1000)}s)`
      )
      return false
    }
  }

  const safeStorageDelete = async (key: string): Promise<boolean> => {
    const deleteFn = (orca.storage as { delete?: (k: string) => Promise<void> }).delete
    try {
      if (typeof deleteFn === 'function') {
        await deleteFn.call(orca.storage, key)
      } else {
        await orca.storage.set(key, null)
      }
      return true
    } catch {
      return false
    }
  }

  const persistCachedSnapshot = async (
    targetEnv: string,
    snapshot: InboxSnapshot,
    precomputedDigest?: string
  ): Promise<void> => {
    const budgeted = enforceSnapshotStorageBudget(snapshot, storageBudgetBytes)
    const wrote = await safeStorageSet(
      storageKeyFor(STORAGE_KEY_CACHED, targetEnv),
      budgeted as unknown as JsonValue
    )
    if (wrote) {
      pollScheduler.recordStoredSnapshot(targetEnv, precomputedDigest ?? snapshot)
    }
  }

  const formatSnapshotForClient = (
    snapshot: InboxSnapshot,
    supportsWaitingZone = false
  ): InboxSnapshot => {
    const safe = ensureSafeInboxSnapshot(snapshot, currentSettings)
    return supportsWaitingZone ? safe : toLegacyCompatibleSnapshot(safe)
  }

  const safePostSnapshot = (snapshot: InboxSnapshot, precomputedDigest?: string): void => {
    if (disposed) {
      return
    }
    try {
      orca.panels.post('inbox.updated', formatSnapshotForClient(snapshot, false))
      pollScheduler.recordPublishedSnapshot(
        snapshot.targetEnvironment ?? currentSettings.targetEnvironment,
        precomputedDigest ?? snapshot
      )
    } catch (err) {
      orca.log(`needs-you-inbox: panels.post(inbox.updated) failed (${shortErrorForLog(err)})`)
    }
  }

  const readSettings = async (): Promise<PluginSettingsValues> => {
    try {
      const raw = await orca.settings.get()
      return parseSettings(raw)
    } catch (err) {
      if (isHostError(err) && isPermissionErrorCode(err.code)) {
        throw err
      }
      orca.log(`needs-you-inbox: settings.get failed (${shortErrorForLog(err)})`)
      return currentSettings
    }
  }

  const applyEnvironmentSwitchLocked = async (
    nextSettings: PluginSettingsValues,
    opts?: { preserveInFlightPoll?: boolean }
  ): Promise<InboxSnapshot> => {
    if (disposed) {
      return currentSnapshot
    }
    if (!opts?.preserveInFlightPoll) {
      clearPollTimer()
      if (activePollController) {
        activePollController.abort()
        activePollController = null
      }
      pollScheduler.cancelInFlight(currentSnapshot)
    }
    currentSettings = nextSettings
    showCache.clear()
    pipelineTargetsByKey.clear()
    diagnosedDetailByKey.clear()
    latestRepliedSnapshots = null
    repliedEpochByUid.clear()
    latestHomeChatIds = new Set<string>()
    latestWorktreePathById = new Map<string, string>()
    latestCompletedReadWatermarks = null
    prevBotUnreadByBotId = new Map<string, boolean>()
    pollScheduler.clearSnapshotDigests(nextSettings.targetEnvironment)

    const cached = parseStoredSnapshot(
      await safeStorageGet(storageKeyFor(STORAGE_KEY_CACHED, nextSettings.targetEnvironment)),
      nextSettings
    )
    currentSnapshot = cached
      ? ensureSafeInboxSnapshot(
          {
            ...cached,
            pollIntervalSeconds: nextSettings.pollIntervalSeconds,
            notificationsEnabled: nextSettings.notificationsEnabled,
            colorTheme: nextSettings.colorTheme,
            targetEnvironment: nextSettings.targetEnvironment,
            availableEnvironments,
            isRemoteEnvironment: isRemoteTargetEnvironment(nextSettings.targetEnvironment)
          },
          nextSettings
        )
      : makeDefaultSnapshot(nextSettings, availableEnvironments)
    await safeUpdateStatusBar(currentSnapshot)
    safePostSnapshot(currentSnapshot)
    return currentSnapshot
  }

  const switchActiveEnvironmentState = async (
    nextSettings: PluginSettingsValues
  ): Promise<InboxSnapshot> => {
    // Advance epoch and cancel in-flight poll immediately so any concurrent stale readSettings()
    // or in-flight poll is invalidated before acquiring stateMutexChain.
    envEpoch += 1
    clearPollTimer()
    if (activePollController) {
      activePollController.abort()
      activePollController = null
    }
    pollScheduler.cancelInFlight(currentSnapshot)

    return withStateLock(async () => {
      return applyEnvironmentSwitchLocked(nextSettings, { preserveInFlightPoll: false })
    })
  }

  const syncSettingsFromHost = async (opts?: {
    preserveInFlightPoll?: boolean
    onPreserveEnvironmentSwitch?: (nextTargetEnv: string, nextEpoch: number) => void
  }): Promise<{
    settings: PluginSettingsValues
    environmentChanged: boolean
    stale: boolean
  }> => {
    const readEpoch = envEpoch
    const nextSettings = await readSettings()
    return withStateLock(async () => {
      if (disposed || readEpoch !== envEpoch) {
        return { settings: currentSettings, environmentChanged: false, stale: true }
      }
      if (nextSettings.targetEnvironment !== currentSettings.targetEnvironment) {
        envEpoch += 1
        if (opts?.preserveInFlightPoll) {
          opts.onPreserveEnvironmentSwitch?.(nextSettings.targetEnvironment, envEpoch)
        }
        await applyEnvironmentSwitchLocked(nextSettings, {
          preserveInFlightPoll: opts?.preserveInFlightPoll === true
        })
        return { settings: currentSettings, environmentChanged: true, stale: false }
      }
      const settingsChanged =
        nextSettings.pollIntervalSeconds !== currentSettings.pollIntervalSeconds ||
        nextSettings.notificationsEnabled !== currentSettings.notificationsEnabled ||
        nextSettings.colorTheme !== currentSettings.colorTheme
      if (settingsChanged) {
        currentSettings = {
          ...currentSettings,
          pollIntervalSeconds: nextSettings.pollIntervalSeconds,
          notificationsEnabled: nextSettings.notificationsEnabled,
          colorTheme: nextSettings.colorTheme
        }
        currentSnapshot = ensureSafeInboxSnapshot(
          {
            ...currentSnapshot,
            pollIntervalSeconds: currentSettings.pollIntervalSeconds,
            notificationsEnabled: currentSettings.notificationsEnabled,
            colorTheme: currentSettings.colorTheme
          },
          currentSettings
        )
        await persistCachedSnapshot(currentSettings.targetEnvironment, currentSnapshot)
        safePostSnapshot(currentSnapshot)
      }
      return { settings: currentSettings, environmentChanged: false, stale: false }
    })
  }

  const initializeState = async (): Promise<void> => {
    if (initPromise) {
      return initPromise
    }
    initPromise = (async () => {
      try {
        currentSettings = await readSettings()
        const cached = parseStoredSnapshot(
          await safeStorageGet(storageKeyFor(STORAGE_KEY_CACHED, currentSettings.targetEnvironment)),
          currentSettings
        )
        if (cached) {
          currentSnapshot = ensureSafeInboxSnapshot(
            {
              ...cached,
              pollIntervalSeconds: currentSettings.pollIntervalSeconds,
              notificationsEnabled: currentSettings.notificationsEnabled,
              colorTheme: currentSettings.colorTheme,
              targetEnvironment: currentSettings.targetEnvironment,
              availableEnvironments,
              isRemoteEnvironment: isRemoteTargetEnvironment(currentSettings.targetEnvironment)
            },
            currentSettings
          )
        } else {
          currentSnapshot = makeDefaultSnapshot(currentSettings, availableEnvironments)
        }
      } catch (err) {
        currentSnapshot = {
          ...makeDefaultSnapshot(currentSettings, availableEnvironments),
          pollError: toUserErrorMessage(err)
        }
      }
      await safeUpdateStatusBar(currentSnapshot)
    })()
    return initPromise
  }

  const clearPollTimer = (): void => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    nextPollDeadlineMs = null
  }

  const triggerBackgroundPoll = (options?: PollRequestOptions): void => {
    if (disposed || isCheckMode) {
      return
    }
    // Strict re-entrancy guard: never stack timer-driven polls while one is already in-flight.
    if (options?.reason === 'timer' && pollScheduler.isInFlight()) {
      return
    }
    void pollOnce(options ?? { forceFull: false, reason: 'timer' }).catch((err) => {
      orca.log(`needs-you-inbox: background poll error (${shortErrorForLog(err)})`)
    })
  }

  const getEffectiveNextPollDelayMs = (): number => {
    const envKey = currentSettings.targetEnvironment
    const failures = consecutivePollFailuresByEnv.get(envKey) ?? 0
    const hasPendingOrActiveWork =
      currentSnapshot.items.length > 0 || (currentSnapshot.activePipelines?.length ?? 0) > 0
    const nowMs = now()
    const agg = getAggregatedPanelActivity(nowMs)
    const idleDurationMs = Math.max(0, nowMs - agg.lastInteractionAt)
    return computeEffectivePollDelayMs({
      baseIntervalSeconds: currentSettings.pollIntervalSeconds,
      consecutiveFailures: failures,
      panelVisible: agg.visible,
      idleDurationMs,
      hasPendingOrActiveWork
    })
  }

  const scheduleNextPoll = (): void => {
    clearPollTimer()
    if (disposed || isCheckMode) {
      return
    }
    if (pollScheduler.isInFlight()) {
      return
    }
    const delayMs = getEffectiveNextPollDelayMs()
    nextPollDeadlineMs = now() + delayMs
    pollTimer = setTimeout(() => {
      pollTimer = null
      nextPollDeadlineMs = null
      if (!disposed) {
        triggerBackgroundPoll({ forceFull: false, reason: 'timer' })
      }
    }, delayMs)
  }

  /**
   * Activity/visibility updates may only pull a scheduled poll EARLIER, never push an
   * already-scheduled poll deadline further into the future.
   */
  const reconcilePollTimerOnActivity = (): void => {
    if (disposed || isCheckMode || pollScheduler.isInFlight()) {
      return
    }
    if (pollTimer === null || nextPollDeadlineMs === null) {
      return
    }
    const desiredDelayMs = getEffectiveNextPollDelayMs()
    const desiredDeadlineMs = now() + desiredDelayMs
    if (desiredDeadlineMs < nextPollDeadlineMs) {
      scheduleNextPoll()
    }
  }

  const fetchBotItems = async (
    bot: RawBotSummary,
    signal: AbortSignal,
    getRemainingTimeout: () => number | null,
    getEffectiveBudgetMs: () => number,
    targetEnv: string = currentSettings.targetEnvironment,
    runnerOverride?: CliRunner,
    cachedClosedHint?: { closed: RawBotItem[]; prevOpenUids: Set<string> } | null
  ): Promise<{
    needsYou: RawBotItem[]
    active: RawBotItem[]
    closed: RawBotItem[]
    refreshedClosed: boolean
    needsClosedBackfill: boolean
  }> => {
    const runner = runnerOverride ?? cliRunner
    const needsYou: RawBotItem[] = []
    const active: RawBotItem[] = []
    const closed: RawBotItem[] = []
    const seenUids = new Set<string>()
    let cursor: string | null = null
    const skipClosedInitially = Boolean(cachedClosedHint)
    let statusFilter = skipClosedInitially
      ? 'needs-you,in-progress,waiting'
      : 'needs-you,in-progress,waiting,done,canceled'
    let hasMoreMainClosedCursor = false

    for (let page = 0; page < MAX_ITEM_LIST_PAGES; page++) {
      const timeoutMs = getRemainingTimeout()
      if (timeoutMs === null) {
        throw new InboxRpcError('timeout', `轮询总耗时超过 ${getEffectiveBudgetMs()}ms 预算。`)
      }
      const baseArgs = [
        'bot',
        'item',
        'list',
        '--bot',
        bot.id,
        '--status',
        statusFilter,
        '--limit',
        '100'
      ]
      if (cursor) {
        baseArgs.push('--cursor', cursor)
      }
      baseArgs.push('--json')
      const effectiveEnv = resolveEffectiveEnvironment(bot.server, targetEnv)
      const args = withEnvironmentArgs(baseArgs, effectiveEnv)

      const env = await runOrcaJson<BotItemListResult>(runner, args, {
        timeoutMs,
        signal
      })
      if (!env.ok) {
        const rawCode = typeof env.error.code === 'string' ? env.error.code.trim().toLowerCase() : ''
        const rpcCode =
          rawCode === 'timeout' || rawCode === 'etimedout' || rawCode === 'abort_err'
            ? 'timeout'
            : rawCode === 'unavailable' || rawCode === 'offline' || rawCode === 'network_error'
              ? 'unavailable'
              : 'action_failed'
        throw new InboxRpcError(rpcCode, env.error.message || env.error.code || 'item list failed')
      }
      const pageItems = env.result?.items ?? []
      let allPageItemsAncientClosed = pageItems.length >= 100
      const retentionCutoff = now() - COMPLETED_RETENTION_MS

      for (const item of pageItems) {
        if (!item) {
          continue
        }
        const uid = typeof item.uid === 'string' ? item.uid.trim() : ''
        if (uid) {
          if (seenUids.has(uid)) {
            continue
          }
          seenUids.add(uid)
        }
        if (item.status === 'needs_you') {
          allPageItemsAncientClosed = false
          needsYou.push(item)
        } else if (item.status === 'in_progress' || item.status === 'waiting') {
          allPageItemsAncientClosed = false
          active.push(item)
        } else if (item.status === 'done' || item.status === 'canceled') {
          const closedTs = toEpochMs(
            item.closedAt,
            toEpochMs(item.updatedAt, toEpochMs(item.lastActivityAt, 0))
          )
          if (closedTs >= retentionCutoff) {
            allPageItemsAncientClosed = false
          }
          closed.push(item)
        }
      }

      const nextCursor = env.result?.nextCursor
      if (typeof nextCursor === 'string' && nextCursor.trim()) {
        if (allPageItemsAncientClosed && statusFilter.includes('done')) {
          statusFilter = 'needs-you,in-progress,waiting'
          cursor = null
          continue
        }
        if (page === MAX_ITEM_LIST_PAGES - 1 && statusFilter.includes('done')) {
          hasMoreMainClosedCursor = true
          break
        }
        cursor = nextCursor
      } else {
        break
      }
    }

    if (skipClosedInitially && cachedClosedHint) {
      const currentOpenUids = new Set<string>()
      for (const item of [...needsYou, ...active]) {
        if (typeof item.uid === 'string' && item.uid.trim()) {
          currentOpenUids.add(item.uid.trim())
        }
      }
      // Exclude any UID that is currently open (prevents reopened items leaving stale closed duplicates).
      const filteredCachedClosed = cachedClosedHint.closed.filter((item) => {
        const uid = typeof item?.uid === 'string' ? item.uid.trim() : ''
        return !uid || !currentOpenUids.has(uid)
      })
      let openItemDisappeared = false
      for (const prevUid of cachedClosedHint.prevOpenUids) {
        if (!currentOpenUids.has(prevUid)) {
          openItemDisappeared = true
          break
        }
      }
      if (!openItemDisappeared) {
        return {
          needsYou,
          active,
          closed: filteredCachedClosed,
          refreshedClosed: false,
          needsClosedBackfill: false
        }
      }
      // An open item transitioned out of needs_you/in_progress/waiting: paginated backfill of done,canceled.
      const effectiveEnv = resolveEffectiveEnvironment(bot.server, targetEnv)
      const retentionCutoff = now() - COMPLETED_RETENTION_MS
      let closedCursor: string | null = null
      let backfillOk = true
      let hasMoreClosedCursor = false
      try {
        for (let page = 0; page < MAX_ITEM_LIST_PAGES; page++) {
          const timeoutMs = getRemainingTimeout()
          if (timeoutMs === null) {
            backfillOk = false
            break
          }
          const pageArgs = [
            'bot',
            'item',
            'list',
            '--bot',
            bot.id,
            '--status',
            'done,canceled',
            '--limit',
            '100'
          ]
          if (closedCursor) {
            pageArgs.push('--cursor', closedCursor)
          }
          pageArgs.push('--json')
          const closedEnv = await runOrcaJson<BotItemListResult>(
            runner,
            withEnvironmentArgs(pageArgs, effectiveEnv),
            { timeoutMs, signal }
          )
          if (!closedEnv.ok) {
            backfillOk = false
            break
          }
          const pageItems = closedEnv.result?.items ?? []
          let allAncient = pageItems.length >= 100
          for (const item of pageItems) {
            if (!item) continue
            const uid = typeof item.uid === 'string' ? item.uid.trim() : ''
            if (uid && (seenUids.has(uid) || currentOpenUids.has(uid))) continue
            if (uid) seenUids.add(uid)
            if (item.status === 'done' || item.status === 'canceled') {
              const closedTs = toEpochMs(
                item.closedAt,
                toEpochMs(item.updatedAt, toEpochMs(item.lastActivityAt, 0))
              )
              if (closedTs >= retentionCutoff) {
                allAncient = false
              }
              closed.push(item)
            }
          }
          const nextClosedCursor = closedEnv.result?.nextCursor
          if (typeof nextClosedCursor === 'string' && nextClosedCursor.trim() && !allAncient) {
            if (page === MAX_ITEM_LIST_PAGES - 1) {
              hasMoreClosedCursor = true
              break
            }
            closedCursor = nextClosedCursor
          } else {
            break
          }
        }
      } catch {
        backfillOk = false
      }
      if (backfillOk && !hasMoreClosedCursor) {
        return {
          needsYou,
          active,
          closed,
          refreshedClosed: true,
          needsClosedBackfill: false
        }
      }
      // Backfill failed or cursor remained unfinished after MAX_ITEM_LIST_PAGES:
      // keep bot hot & flag needsClosedBackfill so next poll continues full refresh.
      return {
        needsYou,
        active,
        closed: backfillOk ? closed : filteredCachedClosed,
        refreshedClosed: false,
        needsClosedBackfill: true
      }
    }

    return {
      needsYou,
      active,
      closed,
      refreshedClosed: !hasMoreMainClosedCursor,
      needsClosedBackfill: hasMoreMainClosedCursor
    }
  }

  const fetchBotChats = async (
    bot: RawBotSummary,
    signal: AbortSignal,
    getRemainingTimeout: () => number | null,
    checkBudgetExceeded: () => boolean,
    targetEnv: string = currentSettings.targetEnvironment,
    runnerOverride?: CliRunner
  ): Promise<{ chats: RawBotChat[] | null; warning: string | null }> => {
    if (disposed || lifecycleController.signal.aborted || checkBudgetExceeded()) {
      return { chats: null, warning: null }
    }
    const timeoutMs = getRemainingTimeout()
    if (timeoutMs === null) {
      return { chats: null, warning: null }
    }
    const botLabel = bot.server?.name ? `${bot.name} (${bot.server.name})` : bot.name
    try {
      const effectiveEnv = resolveEffectiveEnvironment(bot.server, targetEnv)
      const env = await runOrcaJson<BotChatsResult>(
        runnerOverride ?? cliRunner,
        withEnvironmentArgs(['bot', 'chats', '--bot', bot.id, '--all', '--json'], effectiveEnv),
        { timeoutMs, signal }
      )
      if (!env.ok) {
        orca.log(`needs-you-inbox: bot chats ${botLabel} failed (${env.error.code ?? 'action_failed'})`)
        return {
          chats: null,
          warning: `${botLabel} 会话列表获取失败，深跳能力已局部降级。`
        }
      }
      return {
        chats: Array.isArray(env.result?.chats) ? env.result.chats : [],
        warning: null
      }
    } catch (err) {
      if (disposed || lifecycleController.signal.aborted) {
        return { chats: null, warning: null }
      }
      if (checkBudgetExceeded() || signal.aborted) {
        return { chats: null, warning: null }
      }
      orca.log(`needs-you-inbox: bot chats ${botLabel} skipped (${shortErrorForLog(err)})`)
      return {
        chats: null,
        warning: `${botLabel} 会话列表获取失败，深跳能力已局部降级。`
      }
    }
  }

  const fetchTerminalList = async (
    signal: AbortSignal,
    getRemainingTimeout: () => number | null,
    checkBudgetExceeded: () => boolean,
    targetEnv: string = currentSettings.targetEnvironment,
    runnerOverride?: CliRunner
  ): Promise<{ terminals: RawTerminalEntry[]; warning: string | null }> => {
    if (disposed || lifecycleController.signal.aborted || checkBudgetExceeded()) {
      return { terminals: [], warning: null }
    }
    const timeoutMs = getRemainingTimeout()
    if (timeoutMs === null) {
      return { terminals: [], warning: null }
    }
    try {
      const env = await runTargetOrcaJson<TerminalListResult>(
        ['terminal', 'list', '--limit', '100', '--json'],
        { timeoutMs, signal, environment: targetEnv },
        runnerOverride
      )
      if (!env.ok) {
        orca.log(`needs-you-inbox: terminal list degraded (${env.error.code || 'action_failed'})`)
        return {
          terminals: [],
          warning: 'terminal list 获取失败，Worker 终端直达已降级为工作区激活。'
        }
      }
      return {
        terminals: Array.isArray(env.result?.terminals) ? env.result.terminals : [],
        warning: null
      }
    } catch (err) {
      if (disposed || lifecycleController.signal.aborted) {
        return { terminals: [], warning: null }
      }
      if (checkBudgetExceeded() || signal.aborted) {
        return { terminals: [], warning: null }
      }
      orca.log(`needs-you-inbox: terminal list degraded (${shortErrorForLog(err)})`)
      return {
        terminals: [],
        warning: 'terminal list 获取失败，Worker 终端直达已降级为工作区激活。'
      }
    }
  }

  const fetchShowDetails = async (
    rawItem: RawBotItem,
    bot: RawBotSummary,
    signal: AbortSignal,
    getRemainingTimeout: () => number | null,
    checkBudgetExceeded: () => boolean,
    targetEnv: string = currentSettings.targetEnvironment,
    runnerOverride?: CliRunner
  ): Promise<RawItemShowResult | null> => {
    const uid = typeof rawItem.uid === 'string' ? rawItem.uid.trim() : ''
    const number = typeof rawItem.number === 'number' ? rawItem.number : NaN
    if (!uid || !Number.isFinite(number)) {
      return null
    }
    const version = typeof rawItem.version === 'number' ? rawItem.version : 1
    const qEventId =
      typeof rawItem.question?.eventId === 'string' ? rawItem.question.eventId.trim() : ''
    const effectiveEnv = resolveEffectiveEnvironment(bot.server, targetEnv)
    const scopeKey = getBotScopeKey(bot.id, effectiveEnv)
    const cacheKey = `${scopeKey}::${uid}:${qEventId || `v${version}`}`

    const cached = showCache.get(cacheKey)
    if (cached) {
      return cached
    }

    const timeoutMs = getRemainingTimeout()
    if (timeoutMs === null) {
      return null
    }

    try {
      const env = await runOrcaJson<RawItemShowResult>(
        runnerOverride ?? cliRunner,
        withEnvironmentArgs(['bot', 'item', 'show', String(number), '--json'], effectiveEnv),
        { timeoutMs, signal }
      )
      if (env.ok && env.result) {
        setShowCache(cacheKey, env.result)
        return env.result
      }
    } catch (err) {
      if (disposed || lifecycleController.signal.aborted) {
        return null
      }
      if (checkBudgetExceeded() || signal.aborted) {
        return null
      }
      orca.log(`needs-you-inbox: item show #${number} skipped (${shortErrorForLog(err)})`)
    }
    return null
  }

  const runPoll = async (execCtx?: PollExecutionContext): Promise<InboxSnapshot> => {
    await initializeState()
    if (disposed || lifecycleController.signal.aborted || isCheckMode) {
      return currentSnapshot
    }

    let pollEnvEpoch = envEpoch
    let pollTargetEnv = currentSettings.targetEnvironment
    let isRemotePoll = isRemoteTargetEnvironment(pollTargetEnv)

    const pollStartEpoch = replyEpoch
    const pollStartMs = now()
    let effectivePollBudgetMs = pollTotalBudgetMs
    let deadline = pollStartMs + effectivePollBudgetMs
    let budgetExceeded = false

    const controller = new AbortController()
    activePollController = controller
    const signal = controller.signal

    const onLifecycleAbort = (): void => {
      controller.abort()
    }
    if (lifecycleController.signal.aborted) {
      controller.abort()
    } else {
      lifecycleController.signal.addEventListener('abort', onLifecycleAbort, { once: true })
    }

    let budgetTimer: ReturnType<typeof setTimeout> | null = null
    const clearBudgetTimer = (): void => {
      if (budgetTimer !== null) {
        clearTimeout(budgetTimer)
        budgetTimer = null
      }
    }
    const armBudgetTimer = (): void => {
      clearBudgetTimer()
      const remaining = Math.max(0, deadline - now())
      budgetTimer = setTimeout(() => {
        if (!disposed && !lifecycleController.signal.aborted) {
          budgetExceeded = true
          controller.abort()
        }
      }, remaining)
    }
    armBudgetTimer()

    const checkBudgetExceeded = (): boolean => {
      if (disposed || lifecycleController.signal.aborted) {
        return false
      }
      if (budgetExceeded || now() >= deadline) {
        budgetExceeded = true
        if (!controller.signal.aborted) {
          controller.abort()
        }
        return true
      }
      return false
    }

    const getRemainingTimeout = (): number | null => {
      if (disposed || lifecycleController.signal.aborted) {
        return null
      }
      const remaining = deadline - now()
      if (remaining <= 0 || budgetExceeded) {
        budgetExceeded = true
        if (!controller.signal.aborted) {
          controller.abort()
        }
        return null
      }
      return Math.min(pollCliTimeoutMs, Math.max(1, remaining))
    }

    try {
      const syncRes = await syncSettingsFromHost({
        preserveInFlightPoll: true,
        onPreserveEnvironmentSwitch: (nextTargetEnv, nextEpoch) => {
          execCtx?.updateEnvironment(nextTargetEnv, nextEpoch)
        }
      })
      if (disposed || lifecycleController.signal.aborted || controller.signal.aborted || syncRes.stale) {
        return currentSnapshot
      }
      pollEnvEpoch = envEpoch
      pollTargetEnv = currentSettings.targetEnvironment
      isRemotePoll = isRemoteTargetEnvironment(pollTargetEnv)
      execCtx?.updateEnvironment(pollTargetEnv, pollEnvEpoch)

      const isForceFullPoll = execCtx?.forceFull === true
      const effectiveConcurrency = resolveEffectivePollConcurrency({
        platform: runtimePlatform,
        isRemote: isRemotePoll,
        override: pollConcurrencyOverride
      })
      const remoteSubLimit = resolveEffectivePollConcurrency({
        platform: runtimePlatform,
        isRemote: true,
        override: pollConcurrencyOverride
      })
      const pollCliRunner = createDomainLimitedCliRunner(cliRunner, {
        maxConcurrent: effectiveConcurrency,
        remoteMaxConcurrent: remoteSubLimit
      })

      const phase1Timeout = getRemainingTimeout()
      if (phase1Timeout === null) {
        if (disposed || lifecycleController.signal.aborted || pollEnvEpoch !== envEpoch) {
          return currentSnapshot
        }
        throw new InboxRpcError('timeout', `轮询总耗时超过 ${effectivePollBudgetMs}ms 预算。`)
      }

      const inboxDomainKey = `inbox:${pollTargetEnv}`
      const worktreeDomainKey = `worktree:${pollTargetEnv}`
      const skipInboxByBackoff = !isForceFullPoll && !faultDomainBackoff.canWrite(inboxDomainKey)
      const skipWorktreeByBackoff = !isForceFullPoll && !faultDomainBackoff.canWrite(worktreeDomainKey)
      if (skipInboxByBackoff || skipWorktreeByBackoff) {
        execCtx?.markUsedSlowCache()
      }

      const [botListSettled, inboxMsgsSettled, worktreePsSettled] = await Promise.allSettled([
        runTargetOrcaJson<BotListResult>(
          ['bot', 'list', '--json'],
          {
            timeoutMs: phase1Timeout,
            signal,
            environment: pollTargetEnv
          },
          pollCliRunner
        ),
        skipInboxByBackoff
          ? Promise.resolve<CliEnvelope<OrchestrationInboxResult>>({
              ok: false,
              error: { code: 'backoff', message: 'orchestration inbox backing off' }
            })
          : runTargetOrcaJson<OrchestrationInboxResult>(
              ['orchestration', 'inbox', '--limit', '100', '--full', '--json'],
              { timeoutMs: phase1Timeout, signal, environment: pollTargetEnv },
              pollCliRunner
            ),
        skipWorktreeByBackoff
          ? Promise.resolve<CliEnvelope<WorktreePsResult>>({
              ok: false,
              error: { code: 'backoff', message: 'worktree ps backing off' }
            })
          : runTargetOrcaJson<WorktreePsResult>(
              ['worktree', 'ps', '--since', '7d', '--limit', '100', '--json'],
              { timeoutMs: phase1Timeout, signal, environment: pollTargetEnv },
              pollCliRunner
            ),
        discoverEnvironments(
          signal,
          phase1Timeout,
          isForceFullPoll || execCtx?.reason === 'env_switch',
          pollCliRunner,
          execCtx
        )
      ])

      if (disposed || lifecycleController.signal.aborted || pollEnvEpoch !== envEpoch) {
        return currentSnapshot
      }

      if (botListSettled.status === 'rejected') {
        throw botListSettled.reason
      }
      const botListEnv = botListSettled.value
      if (!botListEnv.ok) {
        throw new InboxRpcError(
          'action_failed',
          botListEnv.error.message || botListEnv.error.code || 'bot list failed'
        )
      }

      const bots: RawBotSummary[] = []
      const envsByBotId = new Map<string, Set<string>>()
      for (const rawBot of botListEnv.result?.bots ?? []) {
        if (!rawBot || typeof rawBot.id !== 'string' || typeof rawBot.name !== 'string') {
          continue
        }
        const server = isRemotePoll
          ? null
          : normalizeBotServer((rawBot as Record<string, unknown>).server)
        const normalizedBot: RawBotSummary = {
          id: rawBot.id,
          name: rawBot.name,
          ...(typeof rawBot.paused === 'boolean' ? { paused: rawBot.paused } : {}),
          ...(server ? { server } : {})
        }
        bots.push(normalizedBot)
        const envSet = envsByBotId.get(normalizedBot.id) ?? new Set<string>()
        envSet.add(server ? server.on : '__local__')
        envsByBotId.set(normalizedBot.id, envSet)
      }
      if (!isRemotePoll) {
        uniqueRemoteEnvByBotId.clear()
        for (const [bId, envSet] of envsByBotId.entries()) {
          if (envSet.size === 1) {
            const onlyEnv = Array.from(envSet)[0]
            if (onlyEnv && onlyEnv !== '__local__') {
              uniqueRemoteEnvByBotId.set(bId, onlyEnv)
            }
          }
        }
      }

      if (!hasPinnedPollBudget) {
        const adaptiveBudgetMs = computeAdaptivePollBudgetMs(
          bots.length,
          effectiveConcurrency,
          pollTotalBudgetMs
        )
        if (adaptiveBudgetMs > effectivePollBudgetMs) {
          effectivePollBudgetMs = adaptiveBudgetMs
          deadline = pollStartMs + effectivePollBudgetMs
          if (!budgetExceeded && !controller.signal.aborted) {
            armBudgetTimer()
          }
        }
      }

      const partialWarnings: string[] = []
      let orchestrationMessages: RawOrchestrationMessage[] = []
      if (inboxMsgsSettled.status === 'fulfilled') {
        if (inboxMsgsSettled.value.ok) {
          faultDomainBackoff.recordSuccess(inboxDomainKey)
          orchestrationMessages = Array.isArray(inboxMsgsSettled.value.result?.messages)
            ? inboxMsgsSettled.value.result.messages
            : []
        } else {
          if (!skipInboxByBackoff) {
            faultDomainBackoff.recordFailure(inboxDomainKey)
          }
          orca.log(
            `needs-you-inbox: orchestration inbox degraded (${inboxMsgsSettled.value.error.code || 'action_failed'})`
          )
          partialWarnings.push('orchestration inbox 获取失败，接力链已降级为标题推断。')
        }
      } else {
        if (!skipInboxByBackoff) {
          faultDomainBackoff.recordFailure(inboxDomainKey)
        }
        orca.log(
          `needs-you-inbox: orchestration inbox degraded (${shortErrorForLog(inboxMsgsSettled.reason)})`
        )
        partialWarnings.push('orchestration inbox 获取失败，接力链已降级为标题推断。')
      }

      let rawWorktrees: RawWorktreeEntry[] = []
      let worktreePsSucceeded = false
      if (worktreePsSettled.status === 'fulfilled') {
        if (worktreePsSettled.value.ok) {
          faultDomainBackoff.recordSuccess(worktreeDomainKey)
          worktreePsSucceeded = true
          rawWorktrees = Array.isArray(worktreePsSettled.value.result?.worktrees)
            ? worktreePsSettled.value.result.worktrees
            : []
        } else {
          if (!skipWorktreeByBackoff) {
            faultDomainBackoff.recordFailure(worktreeDomainKey)
          }
          orca.log(
            `needs-you-inbox: worktree ps degraded (${worktreePsSettled.value.error.code || 'action_failed'})`
          )
          partialWarnings.push('worktree ps 获取失败，已隐藏 Worker 执行舱与本地工作区状态。')
        }
      } else {
        if (!skipWorktreeByBackoff) {
          faultDomainBackoff.recordFailure(worktreeDomainKey)
        }
        orca.log(
          `needs-you-inbox: worktree ps degraded (${shortErrorForLog(worktreePsSettled.reason)})`
        )
        partialWarnings.push('worktree ps 获取失败，已隐藏 Worker 执行舱与本地工作区状态。')
      }

      const botErrors: string[] = []
      const localBotErrors: string[] = []
      const succeededBotIds = new Set<string>()
      const botRawPairs: Array<{ bot: RawBotSummary; rawItem: RawBotItem }> = []
      const botActivePairs: Array<{ bot: RawBotSummary; rawItem: RawBotItem }> = []
      const botClosedPairs: Array<{ bot: RawBotSummary; rawItem: RawBotItem }> = []

      const prePollNow = now()
      const preliminaryPods = normalizeLocalWorktrees(rawWorktrees, bots, prePollNow)
      const preliminaryBotHomeSignals = extractBotHomeWorkingSignals(
        rawWorktrees,
        bots,
        new Map(),
        prePollNow
      )
      const activeWorkerBotIds = new Set<string>()
      for (const rec of preliminaryPods) {
        if (rec.botId) {
          activeWorkerBotIds.add(rec.botId)
        }
      }
      for (const sig of preliminaryBotHomeSignals) {
        if (sig.botId) {
          activeWorkerBotIds.add(sig.botId)
        }
      }

      const externalWakeBotIds = new Set<string>()
      if (rawWorktrees.length > 0 && bots.length > 0) {
        const wakeById = new Map(bots.map((b) => [b.id, b]))
        const wakeByName = new Map(bots.map((b) => [b.name.trim().toLowerCase(), b]))
        for (const wt of rawWorktrees) {
          if (!wt || typeof wt !== 'object' || wt.isArchived === true) {
            continue
          }
          const rawBotRef =
            typeof wt.botId === 'string' && wt.botId.trim()
              ? wt.botId.trim()
              : typeof wt.bot === 'string' && wt.bot.trim()
                ? wt.bot.trim()
                : ''
          if (!rawBotRef) {
            continue
          }
          const matchedBot =
            wakeById.get(rawBotRef) ?? wakeByName.get(rawBotRef.toLowerCase()) ?? null
          if (!matchedBot) {
            continue
          }
          if (wt.unread === true && prevBotUnreadByBotId.get(matchedBot.id) !== true) {
            externalWakeBotIds.add(matchedBot.id)
            continue
          }
          const tierEntry = pollScheduler.getBotTierState(pollTargetEnv, matchedBot.id)
          if (!tierEntry) {
            continue
          }
          let latestWtActivityMs = toEpochMs(wt.lastActivityAt, 0)
          if (Array.isArray(wt.agents)) {
            for (const ag of wt.agents) {
              if (!ag || typeof ag !== 'object') continue
              const agTs = toEpochMs(ag.updatedAt, toEpochMs(ag.stateStartedAt, 0))
              if (agTs > latestWtActivityMs) {
                latestWtActivityMs = agTs
              }
            }
          }
          if (latestWtActivityMs > tierEntry.lastPolledAtMs) {
            externalWakeBotIds.add(matchedBot.id)
          }
        }
      }

      const botPollPlan = pollScheduler.planBotPollCycle({
        targetEnvironment: pollTargetEnv,
        bots,
        nowMs: prePollNow,
        forceFull: execCtx?.forceFull === true,
        activeWorkerBotIds,
        externalWakeBotIds,
        execCtx
      })

      for (const cached of botPollPlan.cachedBots) {
        succeededBotIds.add(getBotScopeKey(cached.bot.id, cached.bot.server))
        for (const rawItem of cached.items.needsYou) {
          botRawPairs.push({ bot: cached.bot, rawItem })
        }
        for (const rawItem of cached.items.active) {
          botActivePairs.push({ bot: cached.bot, rawItem })
        }
        for (const rawItem of cached.items.closed) {
          botClosedPairs.push({ bot: cached.bot, rawItem })
        }
      }

      const remoteHostTransportFailures = new Set<string>()
      const remoteHostSuccesses = new Set<string>()
      let coreTransportFailureCount = 0

      await mapWithConcurrency(botPollPlan.botsToPoll, effectiveConcurrency, async (bot) => {
        if (disposed || lifecycleController.signal.aborted || checkBudgetExceeded()) {
          return
        }
        const botScopeKey = getBotScopeKey(bot.id, bot.server)
        const botLabel = bot.server?.name ? `${bot.name} (${bot.server.name})` : bot.name
        const pairedRemoteHostKey =
          !isRemotePoll && bot.server?.on ? `remote-host:${bot.server.on}` : null
        const botBusinessDomainKey = `bot:${pollTargetEnv}:${botScopeKey}`
        if (
          pairedRemoteHostKey &&
          !isForceFullPoll &&
          !faultDomainBackoff.canWrite(pairedRemoteHostKey)
        ) {
          execCtx?.markUsedSlowCache()
          botErrors.push(`${botLabel}: 远端主机传输退避中，已临时跳过`)
          return
        }
        if (!isForceFullPoll && !faultDomainBackoff.canWrite(botBusinessDomainKey)) {
          execCtx?.markUsedSlowCache()
          botErrors.push(`${botLabel}: 单 Bot 异常退避中，已临时跳过`)
          return
        }
        const cachedClosedHint = !isForceFullPoll
          ? pollScheduler.getFreshCachedClosedItems(pollTargetEnv, botScopeKey, prePollNow)
          : null
        try {
          const { needsYou, active, closed, refreshedClosed, needsClosedBackfill } = await fetchBotItems(
            bot,
            signal,
            getRemainingTimeout,
            () => effectivePollBudgetMs,
            pollTargetEnv,
            pollCliRunner,
            cachedClosedHint
          )
          if (disposed || lifecycleController.signal.aborted || pollEnvEpoch !== envEpoch) {
            return
          }
          faultDomainBackoff.recordSuccess(botBusinessDomainKey)
          if (pairedRemoteHostKey) {
            remoteHostSuccesses.add(pairedRemoteHostKey)
          }
          if (!refreshedClosed && cachedClosedHint) {
            execCtx?.markUsedSlowCache()
          }
          pollScheduler.recordBotPollSuccess({
            targetEnvironment: pollTargetEnv,
            botId: botScopeKey,
            nowMs: now(),
            items: { needsYou, active, closed },
            hasActiveWorker:
              activeWorkerBotIds.has(botScopeKey) || (!bot.server && activeWorkerBotIds.has(bot.id)),
            paused: bot.paused === true,
            refreshedClosed,
            needsClosedBackfill
          })
          succeededBotIds.add(botScopeKey)
          for (const rawItem of needsYou) {
            botRawPairs.push({ bot, rawItem })
          }
          for (const rawItem of active) {
            botActivePairs.push({ bot, rawItem })
          }
          for (const rawItem of closed) {
            botClosedPairs.push({ bot, rawItem })
          }
        } catch (err) {
          if (disposed || lifecycleController.signal.aborted || pollEnvEpoch !== envEpoch) {
            return
          }
          pollScheduler.recordBotPollFailure(pollTargetEnv, botScopeKey)
          if (pairedRemoteHostKey && isTransportOrHostError(err)) {
            remoteHostTransportFailures.add(pairedRemoteHostKey)
          } else {
            if (!pairedRemoteHostKey && isTransportOrHostError(err)) {
              coreTransportFailureCount += 1
            } else {
              // Isolate single-bot business failures so healthy bots on the same host are unaffected.
              faultDomainBackoff.recordFailure(botBusinessDomainKey)
            }
          }
          if (checkBudgetExceeded() || signal.aborted) {
            budgetExceeded = true
            return
          }
          const code = shortErrorForLog(err)
          orca.log(`needs-you-inbox: poll bot ${botLabel} failed (${code})`)
          const errLine = `${botLabel}: ${toUserErrorMessage(err)}`
          botErrors.push(errLine)
          if (!pairedRemoteHostKey) {
            localBotErrors.push(errLine)
          }
        }
      })

      // Aggregate host-level transport failures ONCE per poll (prevents concurrent amplification
      // and prevents another bot's success in the same wave from clearing a host transport failure).
      for (const hostKey of remoteHostTransportFailures) {
        faultDomainBackoff.recordFailure(hostKey)
      }
      for (const hostKey of remoteHostSuccesses) {
        if (!remoteHostTransportFailures.has(hostKey)) {
          faultDomainBackoff.recordSuccess(hostKey)
        }
      }

      if (disposed || lifecycleController.signal.aborted) {
        return currentSnapshot
      }

      const mappedMaybe = await mapWithConcurrency(
        botRawPairs,
        effectiveConcurrency,
        async ({ bot, rawItem }) => {
          if (disposed || lifecycleController.signal.aborted) {
            return null
          }
          const showResult = await fetchShowDetails(
            rawItem,
            bot,
            signal,
            getRemainingTimeout,
            checkBudgetExceeded,
            pollTargetEnv,
            pollCliRunner
          )
          if (disposed || lifecycleController.signal.aborted) {
            return null
          }
          return mapRawItemToInboxItem(rawItem, bot, showResult, now())
        }
      )

      if (disposed || lifecycleController.signal.aborted) {
        return currentSnapshot
      }

      // Phase 2 selective `bot chats` & on-demand `terminal list`:
      // Only bots with active items, active worktree/botHome sessions, recent (<=7d, top 20) completed chains, or upstream handoffs.
      const activeBotIds = new Set<string>()
      const unanchoredActiveBotIds = new Set<string>()
      const trackedChatIds = new Set<string>()
      const activeTaskKeys = new Set<string>()
      const knownChatTaskKeys = new Map<string, string>()

      const pollReferenceNow = now()
      const recentClosedCutoff = pollReferenceNow - COMPLETED_RETENTION_MS
      const recentClosedTopPairs = [...botClosedPairs]
        .filter(({ rawItem }) => {
          const ts = toEpochMs(
            rawItem.closedAt,
            toEpochMs(rawItem.updatedAt, toEpochMs(rawItem.lastActivityAt, 0))
          )
          return ts > 0 && ts >= recentClosedCutoff
        })
        .sort((a, b) => {
          const tsA = toEpochMs(
            a.rawItem.closedAt,
            toEpochMs(a.rawItem.updatedAt, toEpochMs(a.rawItem.lastActivityAt, 0))
          )
          const tsB = toEpochMs(
            b.rawItem.closedAt,
            toEpochMs(b.rawItem.updatedAt, toEpochMs(b.rawItem.lastActivityAt, 0))
          )
          return tsB - tsA
        })
        .slice(0, MAX_COMPLETED_PIPELINES * 2)

      for (const pair of [...botRawPairs, ...botActivePairs, ...recentClosedTopPairs]) {
        const pairBotKey = getBotScopeKey(pair.bot.id, pair.bot.server)
        activeBotIds.add(pairBotKey)
        const rawChatId = pair.rawItem.chat?.id
        const isHome = pair.rawItem.chat?.kind === 'home'
        const cleanChatId =
          typeof rawChatId === 'string' && rawChatId.trim() ? normalizeChatId(rawChatId) : null
        if (cleanChatId && pair.bot.server?.on) {
          remoteEnvByChatId.set(cleanChatId, pair.bot.server.on)
        }
        if (cleanChatId && !isHome) {
          trackedChatIds.add(cleanChatId)
        }
        // Strictly extract taskKey from structured titles ONLY (never rawItem.description)
        const key = extractTaskKey(
          typeof pair.rawItem.title === 'string' ? pair.rawItem.title : '',
          !isHome && typeof pair.rawItem.chat?.title === 'string' ? pair.rawItem.chat.title : ''
        )
        if (key) {
          activeTaskKeys.add(key)
          if (cleanChatId && !isHome) {
            knownChatTaskKeys.set(cleanChatId, key)
          }
        }
        if (!cleanChatId && !key && pair.rawItem.status !== 'done' && pair.rawItem.status !== 'canceled') {
          unanchoredActiveBotIds.add(pairBotKey)
        }
      }

      for (const rec of preliminaryPods) {
        const recScopeKey = rec.botId ? getBotScopeKey(rec.botId, null) : null
        if (recScopeKey) {
          activeBotIds.add(recScopeKey)
        }
        if (rec.parentChatId) {
          trackedChatIds.add(rec.parentChatId)
        }
        if (rec.agentChatId) {
          trackedChatIds.add(rec.agentChatId)
        }
        if (rec.taskKey) {
          activeTaskKeys.add(rec.taskKey)
        }
        if (recScopeKey && !rec.parentChatId && !rec.agentChatId && !rec.taskKey) {
          unanchoredActiveBotIds.add(recScopeKey)
        }
      }

      for (const sig of preliminaryBotHomeSignals) {
        activeBotIds.add(getBotScopeKey(sig.botId, null))
        if (sig.chatId && !sig.isHomeChat) {
          trackedChatIds.add(sig.chatId)
        }
        if (sig.taskKey) {
          activeTaskKeys.add(sig.taskKey)
        }
      }

      let recentCompletedDispatches: RawCompletedDispatchRecord[] = []
      if (tokenDiagnosticsEnabled && !isRemotePoll) {
        try {
          recentCompletedDispatches = await tokenEngine.readRecentCompletedDispatches({
            nowMs: pollReferenceNow,
            worktrees: rawWorktrees,
            bots
          })
        } catch {
          recentCompletedDispatches = []
        }
      }
      for (const rec of recentCompletedDispatches) {
        if (rec.botId) {
          activeBotIds.add(rec.botId)
        }
        if (rec.coordinatorChatId) {
          trackedChatIds.add(normalizeChatId(rec.coordinatorChatId))
        }
      }

      const localFirstBots = [...bots].sort((a, b) => (a.server ? 1 : 0) - (b.server ? 1 : 0))
      const botsByIdLookup = new Map<string, RawBotSummary>()
      const botsByNameLookup = new Map<string, RawBotSummary>()
      const localOnlyBotsById = new Map<string, RawBotSummary>()
      const localOnlyBotsByName = new Map<string, RawBotSummary>()
      for (const b of localFirstBots) {
        if (!botsByIdLookup.has(b.id)) botsByIdLookup.set(b.id, b)
        const lower = b.name.trim().toLowerCase()
        if (lower && !botsByNameLookup.has(lower)) botsByNameLookup.set(lower, b)
        if (!b.server) {
          if (!localOnlyBotsById.has(b.id)) localOnlyBotsById.set(b.id, b)
          if (lower && !localOnlyBotsByName.has(lower)) localOnlyBotsByName.set(lower, b)
        }
      }
      for (const wt of rawWorktrees) {
        if (!wt || typeof wt !== 'object' || wt.botHome === true || wt.isArchived === true) {
          continue
        }
        const hostId = typeof wt.hostId === 'string' && wt.hostId.trim() ? wt.hostId.trim() : 'local'
        if (hostId !== 'local') continue
        const agents = Array.isArray(wt.agents) ? wt.agents : []
        const wtStatus = typeof wt.status === 'string' ? wt.status.trim().toLowerCase() : ''
        const wtLiveTerms =
          typeof wt.liveTerminalCount === 'number' && Number.isFinite(wt.liveTerminalCount)
            ? wt.liveTerminalCount
            : 0
        const wtKind =
          typeof wt.workspaceKind === 'string' ? wt.workspaceKind.trim().toLowerCase() : ''
        const isUserActiveWt =
          wtStatus === 'active' ||
          wtStatus === 'working' ||
          wtLiveTerms > 0 ||
          wt.hasAttachedPty === true ||
          wtKind === 'folder-workspace'
        const hasDoneAgent = agents.some((a) => {
          if (!a || typeof a !== 'object') return false
          const mainObj =
            a.mainAgent && typeof a.mainAgent === 'object'
              ? (a.mainAgent as Record<string, unknown>)
              : null
          if (a.interrupted === true || mainObj?.interrupted === true) return false
          const st = typeof a.state === 'string' ? a.state.trim().toLowerCase() : ''
          const mainSt = typeof mainObj?.state === 'string' ? mainObj.state.trim().toLowerCase() : ''
          if (st !== 'done' && st !== 'completed' && mainSt !== 'done' && mainSt !== 'completed') {
            return false
          }
          const outcome =
            (typeof mainObj?.outcome === 'string' ? mainObj.outcome.trim().toLowerCase() : '') ||
            (typeof a.outcome === 'string' ? a.outcome.trim().toLowerCase() : '')
          if (
            outcome === 'failed' ||
            outcome === 'failure' ||
            outcome === 'error' ||
            outcome === 'abandoned' ||
            outcome === 'stopped' ||
            outcome === 'interrupted'
          ) {
            return false
          }
          const ts = toEpochMs(a.updatedAt, toEpochMs(wt.lastActivityAt, toEpochMs(a.stateStartedAt, 0)))
          if (ts <= 0 || ts < recentClosedCutoff) return false
          const hasParent = typeof a.parentPaneKey === 'string' && a.parentPaneKey.trim().length > 0
          const hasTaskTitle = typeof a.taskTitle === 'string' && a.taskTitle.trim().length > 0
          const hasTaskPrompt =
            typeof a.prompt === 'string' &&
            (a.prompt.includes('=== TASK ===') ||
              /Your coordinator's Orca session ID is:/i.test(a.prompt) ||
              /--dispatch-id\s+ctx_/i.test(a.prompt))
          const hasDispatchCred = hasParent || hasTaskPrompt || a.structuredHostOwned === true
          return hasDispatchCred || (wt.isMainWorktree !== true && !isUserActiveWt && hasTaskTitle)
        })
        if (!hasDoneAgent) continue
        const rawBot = typeof wt.bot === 'string' ? wt.bot.trim() : ''
        const matchedBot = rawBot
          ? localOnlyBotsById.get(rawBot) ?? localOnlyBotsByName.get(rawBot.toLowerCase()) ?? null
          : null
        if (matchedBot) {
          activeBotIds.add(getBotScopeKey(matchedBot.id, matchedBot.server))
        }
      }

      const botsNeedingChatsIds = new Set<string>(activeBotIds)
      if (activeBotIds.size > 0) {
        const botsByNameLower = botsByNameLookup
        for (const pair of [...botRawPairs, ...botActivePairs, ...recentClosedTopPairs]) {
          for (const titleCandidate of [pair.rawItem.chat?.title, pair.rawItem.title]) {
            if (typeof titleCandidate === 'string' && titleCandidate.trim()) {
              const prefixed = parseTitleBotPrefix(titleCandidate, botsByNameLower).bot
              if (prefixed) {
                botsNeedingChatsIds.add(getBotScopeKey(prefixed.id, prefixed.server))
              }
            }
          }
        }
      }
      if (activeBotIds.size > 0 && orchestrationMessages.length > 0) {
        const parsedPreview = extractOrchestrationRecords(
          orchestrationMessages,
          bots,
          new Map(),
          pollReferenceNow
        )
        const botsByScopeMap = new Map(bots.map((b) => [getBotScopeKey(b.id, b.server), b]))
        for (let pass = 0; pass < 4; pass++) {
          let grew = false
          for (const ev of parsedPreview) {
            const evToChatId = ev.toChatId ?? ev.toActor?.chatId ?? null
            const evFromChatId = ev.fromChatId ?? ev.fromActor?.chatId ?? null
            const fromScopeKey = ev.fromActor?.botId
              ? getBotScopeKey(ev.fromActor.botId, ev.fromActor.server)
              : null
            const toScopeKey = ev.toActor?.botId
              ? getBotScopeKey(ev.toActor.botId, ev.toActor.server)
              : null
            const targetChatKnownKey = evToChatId ? knownChatTaskKeys.get(evToChatId) ?? null : null
            const sourceChatKnownKey = evFromChatId ? knownChatTaskKeys.get(evFromChatId) ?? null : null
            if (
              targetChatKnownKey &&
              ev.taskKey &&
              !areTaskKeysSuffixCompatible(ev.taskKey, targetChatKnownKey)
            ) {
              continue
            }
            if (
              sourceChatKnownKey &&
              ev.taskKey &&
              !areTaskKeysSuffixCompatible(ev.taskKey, sourceChatKnownKey)
            ) {
              continue
            }
            if (
              targetChatKnownKey &&
              sourceChatKnownKey &&
              !areTaskKeysSuffixCompatible(targetChatKnownKey, sourceChatKnownKey)
            ) {
              continue
            }
            const isDirectDerivation = ev.type === 'handoff' || ev.type === 'question'
            const touchesTrackedChat = Boolean(
              (evToChatId && trackedChatIds.has(evToChatId)) ||
                (isDirectDerivation && evFromChatId && trackedChatIds.has(evFromChatId))
            )
            const touchesActiveTask = Boolean(ev.taskKey && activeTaskKeys.has(ev.taskKey))
            const touchesUnanchoredBot =
              pass === 0 &&
              unanchoredActiveBotIds.size > 0 &&
              !ev.taskKey &&
              Boolean(
                (fromScopeKey && unanchoredActiveBotIds.has(fromScopeKey)) ||
                  (toScopeKey && unanchoredActiveBotIds.has(toScopeKey))
              )
            if (!touchesTrackedChat && !touchesActiveTask && !touchesUnanchoredBot) {
              continue
            }
            let discoveredKey = ev.taskKey ?? targetChatKnownKey ?? sourceChatKnownKey
            if (discoveredKey && targetChatKnownKey) {
              discoveredKey = pickCanonicalTaskKey(discoveredKey, targetChatKnownKey)
            }
            if (discoveredKey && sourceChatKnownKey) {
              discoveredKey = pickCanonicalTaskKey(discoveredKey, sourceChatKnownKey)
            }
            if (discoveredKey && !activeTaskKeys.has(discoveredKey)) {
              activeTaskKeys.add(discoveredKey)
              grew = true
            }
            if (
              evToChatId &&
              discoveredKey &&
              targetChatKnownKey &&
              discoveredKey !== targetChatKnownKey
            ) {
              knownChatTaskKeys.set(evToChatId, discoveredKey)
            }
            if (
              evFromChatId &&
              discoveredKey &&
              sourceChatKnownKey &&
              discoveredKey !== sourceChatKnownKey
            ) {
              knownChatTaskKeys.set(evFromChatId, discoveredKey)
            }
            if (evFromChatId && !trackedChatIds.has(evFromChatId)) {
              trackedChatIds.add(evFromChatId)
              if (discoveredKey && !knownChatTaskKeys.has(evFromChatId)) {
                knownChatTaskKeys.set(evFromChatId, discoveredKey)
              }
              grew = true
            }
            if (isDirectDerivation && evToChatId && !trackedChatIds.has(evToChatId)) {
              trackedChatIds.add(evToChatId)
              if (discoveredKey && !knownChatTaskKeys.has(evToChatId)) {
                knownChatTaskKeys.set(evToChatId, discoveredKey)
              }
              grew = true
            }
            if (fromScopeKey && botsByScopeMap.has(fromScopeKey)) {
              botsNeedingChatsIds.add(fromScopeKey)
            }
            if (toScopeKey && botsByScopeMap.has(toScopeKey)) {
              botsNeedingChatsIds.add(toScopeKey)
            }
          }
          if (!grew) {
            break
          }
        }
      }

      const chatsByBotId = new Map<string, readonly RawBotChat[]>()
      let rawTerminals: RawTerminalEntry[] = []
      const liveBotsNeedingChats: RawBotSummary[] = []
      const botReferencedChatIds = new Map<string, Set<string>>()
      for (const pair of [...botRawPairs, ...botActivePairs, ...recentClosedTopPairs]) {
        const pairBotKey = getBotScopeKey(pair.bot.id, pair.bot.server)
        const rawChatId = pair.rawItem.chat?.id
        if (typeof rawChatId === 'string' && rawChatId.trim()) {
          const set = botReferencedChatIds.get(pairBotKey) ?? new Set<string>()
          set.add(normalizeChatId(rawChatId))
          botReferencedChatIds.set(pairBotKey, set)
        }
      }
      for (const b of bots) {
        const scopeKey = getBotScopeKey(b.id, b.server)
        if (!botsNeedingChatsIds.has(scopeKey) && (b.server || !botsNeedingChatsIds.has(b.id))) {
          continue
        }
        if (botPollPlan.coldSkippedBotIds.has(scopeKey)) {
          const cachedChats = pollScheduler.getCachedBotChats(pollTargetEnv, scopeKey)
          if (cachedChats !== null) {
            chatsByBotId.set(scopeKey, cachedChats)
            if (b.server?.on) {
              for (const c of cachedChats) {
                if (c && typeof c.id === 'string' && c.id.trim()) {
                  remoteEnvByChatId.set(normalizeChatId(c.id), b.server.on)
                }
              }
            }
            continue
          }
        }
        if (!isForceFullPoll) {
          const freshChats = pollScheduler.getFreshCachedBotChats(
            pollTargetEnv,
            scopeKey,
            pollReferenceNow
          )
          if (freshChats !== null) {
            const knownIds = new Set(
              freshChats
                .map((c) => (c && typeof c.id === 'string' && c.id.trim() ? normalizeChatId(c.id) : ''))
                .filter(Boolean)
            )
            const neededIds = botReferencedChatIds.get(scopeKey)
            let hasUnknownChat = false
            if (neededIds) {
              for (const id of neededIds) {
                if (!knownIds.has(id)) {
                  hasUnknownChat = true
                  break
                }
              }
            }
            if (!hasUnknownChat) {
              execCtx?.markUsedSlowCache()
              chatsByBotId.set(scopeKey, freshChats)
              if (b.server?.on) {
                for (const c of freshChats) {
                  if (c && typeof c.id === 'string' && c.id.trim()) {
                    remoteEnvByChatId.set(normalizeChatId(c.id), b.server.on)
                  }
                }
              }
              continue
            }
          }
        }
        const chatsDomainKey = `chats:${pollTargetEnv}:${scopeKey}`
        if (!isForceFullPoll && !faultDomainBackoff.canWrite(chatsDomainKey)) {
          execCtx?.markUsedSlowCache()
          const fallbackChats = pollScheduler.getCachedBotChats(pollTargetEnv, scopeKey)
          if (fallbackChats !== null) {
            chatsByBotId.set(scopeKey, fallbackChats)
          }
          continue
        }
        liveBotsNeedingChats.push(b)
      }
      if (!checkBudgetExceeded()) {
        await Promise.all([
          liveBotsNeedingChats.length > 0
            ? mapWithConcurrency(liveBotsNeedingChats, effectiveConcurrency, async (bot) => {
                const scopeKey = getBotScopeKey(bot.id, bot.server)
                const chatsDomainKey = `chats:${pollTargetEnv}:${scopeKey}`
                const { chats, warning } = await fetchBotChats(
                  bot,
                  signal,
                  getRemainingTimeout,
                  checkBudgetExceeded,
                  pollTargetEnv,
                  pollCliRunner
                )
                if (chats !== null) {
                  faultDomainBackoff.recordSuccess(chatsDomainKey)
                  chatsByBotId.set(scopeKey, chats)
                  if (bot.server?.on) {
                    for (const c of chats) {
                      if (c && typeof c.id === 'string' && c.id.trim()) {
                        remoteEnvByChatId.set(normalizeChatId(c.id), bot.server.on)
                      }
                    }
                  }
                  if (!disposed && !lifecycleController.signal.aborted && pollEnvEpoch === envEpoch) {
                    pollScheduler.recordBotChats(pollTargetEnv, scopeKey, chats, now())
                  }
                } else if (warning) {
                  faultDomainBackoff.recordFailure(chatsDomainKey)
                }
                if (warning) {
                  partialWarnings.push(warning)
                }
              })
            : Promise.resolve(),
          preliminaryPods.length > 0
            ? (async () => {
                const [{ terminals, warning }, structuredTerminals] = await Promise.all([
                  fetchTerminalList(
                    signal,
                    getRemainingTimeout,
                    checkBudgetExceeded,
                    pollTargetEnv,
                    pollCliRunner
                  ),
                  tokenDiagnosticsEnabled && !isRemotePoll
                    ? tokenEngine.readActiveWorkerTerminals().catch(() => [])
                    : Promise.resolve([])
                ])
                if (structuredTerminals.length > 0) {
                  const seenHandles = new Set<string>()
                  const combined: RawTerminalEntry[] = []
                  for (const t of [...terminals, ...structuredTerminals]) {
                    const h = typeof t?.handle === 'string' ? t.handle.trim() : ''
                    if (!h || seenHandles.has(h)) continue
                    seenHandles.add(h)
                    combined.push(t)
                  }
                  rawTerminals = combined
                } else {
                  rawTerminals = terminals
                }
                if (warning) {
                  partialWarnings.push(warning)
                }
              })()
            : Promise.resolve()
        ])
      }

      if (disposed || lifecycleController.signal.aborted) {
        return currentSnapshot
      }

      const rawMappedItems = mappedMaybe.filter((item): item is InboxItem => item !== null)
      const nowMs = now()
      const allBotsSucceeded =
        botErrors.length === 0 && !budgetExceeded && succeededBotIds.size === bots.length
      const allBotsFailed = bots.length > 0 && succeededBotIds.size === 0

      let pollError: string | null = null
      if (budgetExceeded) {
        const budgetDetail =
          bots.length > 0 && succeededBotIds.size < bots.length
            ? `轮询总耗时超过 ${effectivePollBudgetMs}ms 预算（已完成 ${succeededBotIds.size}/${bots.length} 个 Bot）`
            : `轮询总耗时超过 ${effectivePollBudgetMs}ms 预算，部分详情加载已跳过`
        pollError =
          botErrors.length > 0
            ? `部分 Bot 轮询失败：${[...botErrors, budgetDetail].join('；')}`
            : budgetDetail
      } else if (allBotsFailed) {
        pollError = `全部 Bot 轮询失败（${botErrors.join('；')}）`
      } else if (botErrors.length > 0) {
        pollError = `部分 Bot 轮询失败：${botErrors.join('；')}`
      }

      let epochAfterInitialReconcile = replyEpoch
      let reconciledItems = await withStateLock(async () => {
        const rawUids = new Set(rawMappedItems.map((item) => item.uid))
        const preservedFromUnsyncedBots = allBotsSucceeded
          ? []
          : currentSnapshot.items.filter(
              (item) =>
                !succeededBotIds.has(getBotScopeKey(item.botId, item.server)) &&
                !rawUids.has(item.uid)
            )
        const candidateItems = allBotsFailed
          ? currentSnapshot.items
          : [...rawMappedItems, ...preservedFromUnsyncedBots]

        let preserveMissing: boolean | ReadonlySet<string> = true
        if (allBotsSucceeded) {
          const concurrentUids = new Set<string>()
          for (const [uid, epoch] of repliedEpochByUid.entries()) {
            if (epoch > pollStartEpoch) {
              concurrentUids.add(uid)
            }
          }
          preserveMissing = concurrentUids
        }

        const storedReplied = mergeRepliedMaps(
          parseStoredRecord<RepliedSnapshotsMap[string]>(
            await safeStorageGet(storageKeyFor(STORAGE_KEY_REPLIED, pollTargetEnv))
          ),
          dirtyRepliedByEnv.get(pollTargetEnv)
        )
        const { visibleItems, nextReplied, changed: repliedChanged } = reconcileRepliedSnapshots(
          candidateItems,
          storedReplied,
          nowMs,
          { preserveMissing }
        )
        if (pollEnvEpoch !== envEpoch) {
          return visibleItems
        }
        latestRepliedSnapshots = nextReplied
        for (const uid of Array.from(repliedEpochByUid.keys())) {
          if (!(uid in nextReplied)) {
            repliedEpochByUid.delete(uid)
          }
        }
        if (repliedChanged || dirtyRepliedByEnv.has(pollTargetEnv)) {
          const budgetedReplied = enforceRecordStorageBudget(
            nextReplied,
            (v) => v?.repliedAt ?? 0,
            storageBudgetBytes
          )
          const wrote = await safeStorageSet(
            storageKeyFor(STORAGE_KEY_REPLIED, pollTargetEnv),
            budgetedReplied as unknown as JsonValue
          )
          if (wrote) {
            dirtyRepliedByEnv.delete(pollTargetEnv)
          } else {
            dirtyRepliedByEnv.set(pollTargetEnv, budgetedReplied)
          }
        }
        epochAfterInitialReconcile = replyEpoch
        return visibleItems
      })

      if (!allBotsFailed && !disposed && !lifecycleController.signal.aborted && pollEnvEpoch === envEpoch) {
        const storedNotified = mergeNotifiedMaps(
          parseStoredRecord<number>(
            await safeStorageGet(storageKeyFor(STORAGE_KEY_NOTIFIED, pollTargetEnv))
          ) as NotifiedKeysMap,
          dirtyNotifiedByEnv.get(pollTargetEnv)
        )
        if (replyEpoch !== epochAfterInitialReconcile && latestRepliedSnapshots) {
          reconciledItems = reconcileRepliedSnapshots(
            reconciledItems,
            latestRepliedSnapshots,
            now(),
            { preserveMissing: true }
          ).visibleItems
        }
        const { toNotify, nextNotified, changed: notifiedChanged } = selectItemsToNotify(
          reconciledItems,
          storedNotified,
          currentSettings.notificationsEnabled,
          nowMs
        )
        if (pollEnvEpoch !== envEpoch) {
          return currentSnapshot
        }
        if (notifiedChanged || dirtyNotifiedByEnv.has(pollTargetEnv)) {
          const budgetedNotified = enforceRecordStorageBudget(
            nextNotified,
            (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0),
            storageBudgetBytes
          )
          const wrote = await safeStorageSet(
            storageKeyFor(STORAGE_KEY_NOTIFIED, pollTargetEnv),
            budgetedNotified as unknown as JsonValue
          )
          if (wrote) {
            dirtyNotifiedByEnv.delete(pollTargetEnv)
          } else {
            dirtyNotifiedByEnv.set(pollTargetEnv, budgetedNotified)
          }
        }
        for (const item of toNotify) {
          if (disposed || lifecycleController.signal.aborted || pollEnvEpoch !== envEpoch) {
            break
          }
          if (replyEpoch !== epochAfterInitialReconcile && latestRepliedSnapshots) {
            const stillVisible = reconcileRepliedSnapshots(
              [item],
              latestRepliedSnapshots,
              now(),
              { preserveMissing: true }
            ).visibleItems
            if (stillVisible.length === 0) {
              continue
            }
          }
          const summary = item.title
          const envPrefix = isRemotePoll
            ? `[${resolveTargetEnvironmentDisplayName(pollTargetEnv, availableEnvironments)}] `
            : ''
          const notifyBotLabel =
            !isRemotePoll && item.server?.name ? `${item.botName} @ ${item.server.name}` : item.botName
          try {
            await orca.host.call('notifications.show', {
              title: `${envPrefix}[${notifyBotLabel}] 需要你确认 · #${item.number}`,
              body: summary
            })
          } catch (err) {
            orca.log(`needs-you-inbox: notifications.show failed (${shortErrorForLog(err)})`)
          }
        }
      }

      return await withStateLock(async () => {
        if (disposed || lifecycleController.signal.aborted || pollEnvEpoch !== envEpoch) {
          return currentSnapshot
        }
        let finalItems = reconciledItems
        if (replyEpoch !== epochAfterInitialReconcile) {
          const latestReplied =
            latestRepliedSnapshots ??
            parseStoredRecord<RepliedSnapshotsMap[string]>(
              await safeStorageGet(storageKeyFor(STORAGE_KEY_REPLIED, pollTargetEnv))
            )
          finalItems = reconcileRepliedSnapshots(finalItems, latestReplied, now(), {
            preserveMissing: true
          }).visibleItems
        }

        let dbKnownChatItems: Array<{
          chatId: string
          itemNumber: number | null
          uid: string | null
          taskKey: string | null
        }> = []
        let dbChatTriggerOrigins = new Map<string, ChatTriggerOrigin>()
        if (!allBotsFailed && tokenDiagnosticsEnabled && !isRemotePoll) {
          try {
            const candidateChatIds = new Set<string>(trackedChatIds)
            for (const it of finalItems) {
              if (it.chatId) candidateChatIds.add(it.chatId)
            }
            for (const pair of [...botActivePairs, ...botClosedPairs]) {
              if (typeof pair.rawItem.chat?.id === 'string') {
                candidateChatIds.add(pair.rawItem.chat.id)
              }
            }
            for (const p of [
              ...(currentSnapshot.activePipelines ?? []),
              ...(currentSnapshot.waitingPipelines ?? []),
              ...(currentSnapshot.completedPipelines ?? [])
            ]) {
              for (const n of p.relayChain ?? []) {
                if (typeof n.chatId === 'string' && n.chatId) {
                  candidateChatIds.add(n.chatId)
                }
              }
            }
            const [knownItemsRes, triggerOriginsRes] = await Promise.all([
              tokenEngine.readKnownChatItemsForChats(candidateChatIds),
              tokenEngine.readChatTriggerOriginsForChats(candidateChatIds)
            ])
            dbKnownChatItems = knownItemsRes
            dbChatTriggerOrigins = triggerOriginsRes
          } catch {
            dbKnownChatItems = []
            dbChatTriggerOrigins = new Map()
          }
        }

        const livePsWorktreeIds = new Set<string>()
        if (worktreePsSucceeded) {
          for (const wt of rawWorktrees) {
            if (!wt || typeof wt !== 'object' || wt.isArchived === true) continue
            const wtId = typeof wt.worktreeId === 'string' ? wt.worktreeId.trim() : ''
            if (wtId) livePsWorktreeIds.add(wtId)
          }
        }
        const pathStatCache = new Map<string, boolean>()
        const isWorktreeCleaned = worktreePsSucceeded
          ? (wtId: string): boolean => {
              const clean = wtId.trim()
              if (!clean || clean.startsWith('folder:') || clean.startsWith('wt:')) {
                return false
              }
              if (livePsWorktreeIds.has(clean)) {
                return false
              }
              const sepIdx = clean.indexOf('::')
              const candidatePath =
                sepIdx >= 0
                  ? clean.slice(sepIdx + 2).trim()
                  : /^path:/i.test(clean)
                    ? clean.slice(5).trim()
                    : ''
              if (
                candidatePath &&
                (candidatePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(candidatePath))
              ) {
                let exists = pathStatCache.get(candidatePath)
                if (exists === undefined) {
                  try {
                    exists = Boolean(statSync(candidatePath))
                  } catch {
                    exists = false
                  }
                  pathStatCache.set(candidatePath, exists)
                }
                if (exists) {
                  return false
                }
              }
              return true
            }
          : undefined

        const aggregated = allBotsFailed
          ? {
              items: sortInboxItems(finalItems),
              activePipelines: currentSnapshot.activePipelines,
              waitingPipelines: currentSnapshot.waitingPipelines ?? [],
              completedPipelines: currentSnapshot.completedPipelines ?? []
            }
          : aggregateDualZoneState({
              bots,
              needsYouItems: finalItems,
              activeItems: botActivePairs,
              closedItems: botClosedPairs,
              messages: orchestrationMessages,
              worktrees: rawWorktrees,
              terminals: rawTerminals,
              chatsByBotId,
              extraKnownChatItems: dbKnownChatItems,
              completedDispatches: recentCompletedDispatches,
              chatTriggerOrigins: dbChatTriggerOrigins,
              isWorktreeCleaned,
              nowMs
            })

        let mergedActivePipelines = aggregated.activePipelines
        let mergedWaitingPipelines = aggregated.waitingPipelines
        let mergedCompletedPipelines = aggregated.completedPipelines
        if (!allBotsSucceeded && !allBotsFailed) {
          const upperPipelineKeys = new Set<string>()
          for (const item of aggregated.items) {
            const pKey = item.pipelineKey ?? `needs:${item.uid}`
            upperPipelineKeys.add(pKey)
            const itemSuffixIdx = pKey.indexOf(':item:')
            if (itemSuffixIdx > 0) {
              upperPipelineKeys.add(pKey.slice(0, itemSuffixIdx))
            }
          }
          const isSupersededByUpperNeedsItem = (
            card: Parameters<typeof isPreservedPipelineSupersededByUpperNeeds>[0]
          ): boolean => isPreservedPipelineSupersededByUpperNeeds(card, aggregated.items)

          const lowerKeys = new Set([
            ...aggregated.activePipelines.map((p) => p.pipelineKey),
            ...aggregated.waitingPipelines.map((p) => p.pipelineKey)
          ])
          const preservedPipelines = (currentSnapshot.activePipelines ?? []).filter(
            (p) =>
              Boolean(p.currentBotId) &&
              p.currentBotId.toLowerCase() !== 'worker' &&
              !succeededBotIds.has(getBotScopeKey(p.currentBotId, p.server)) &&
              !lowerKeys.has(p.pipelineKey) &&
              !isSupersededByUpperNeedsItem(p)
          )
          mergedActivePipelines = [...aggregated.activePipelines, ...preservedPipelines].sort(
            (a, b) => b.updatedAt - a.updatedAt
          )

          const preservedActiveKeys = new Set(preservedPipelines.map((p) => p.pipelineKey))
          const preservedWaitingPipelines = (currentSnapshot.waitingPipelines ?? []).filter(
            (p) =>
              Boolean(p.currentBotId) &&
              p.currentBotId.toLowerCase() !== 'worker' &&
              !succeededBotIds.has(p.currentBotId) &&
              !lowerKeys.has(p.pipelineKey) &&
              !preservedActiveKeys.has(p.pipelineKey) &&
              !isSupersededByUpperNeedsItem(p)
          )
          mergedWaitingPipelines = [
            ...aggregated.waitingPipelines,
            ...preservedWaitingPipelines
          ].sort((a, b) => b.updatedAt - a.updatedAt)

          // Enforce "open items win" across all four zones: exclude any pipelineKey present in
          // needs_you, activePipelines, or waitingPipelines from BOTH freshly aggregated and preserved completedPipelines.
          const openPipelineKeys = new Set([
            ...Array.from(upperPipelineKeys),
            ...mergedActivePipelines.map((p) => p.pipelineKey),
            ...mergedWaitingPipelines.map((p) => p.pipelineKey)
          ])
          const filteredAggregatedCompleted = aggregated.completedPipelines.filter(
            (p) => !openPipelineKeys.has(p.pipelineKey)
          )
          const completedKeys = new Set(filteredAggregatedCompleted.map((p) => p.pipelineKey))
          const preservedCompleted = (currentSnapshot.completedPipelines ?? []).filter(
            (p) =>
              Boolean(p.currentBotId) &&
              p.currentBotId.toLowerCase() !== 'worker' &&
              !succeededBotIds.has(getBotScopeKey(p.currentBotId, p.server)) &&
              !completedKeys.has(p.pipelineKey) &&
              !openPipelineKeys.has(p.pipelineKey) &&
              !isSupersededByUpperNeedsItem(p) &&
              nowMs - p.completedAt <= COMPLETED_RETENTION_MS
          )
          mergedCompletedPipelines = [...filteredAggregatedCompleted, ...preservedCompleted]
            .sort((a, b) => {
              if (b.completedAt !== a.completedAt) return b.completedAt - a.completedAt
              return b.updatedAt - a.updatedAt
            })
            .slice(0, MAX_COMPLETED_PIPELINES)

          const partialChatTitleByChatId = new Map<string, string>()
          for (const chats of chatsByBotId.values()) {
            for (const c of chats) {
              if (c.home !== true && typeof c.id === 'string' && typeof c.title === 'string' && c.title.trim()) {
                const cid = normalizeChatId(c.id)
                if (cid && !partialChatTitleByChatId.has(cid)) {
                  partialChatTitleByChatId.set(cid, c.title.trim())
                }
              }
            }
          }
          const partialKnownChatItems: Array<{
            chatId: string
            itemNumber: number | null
            uid: string | null
            taskKey: string | null
          }> = [...dbKnownChatItems]
          for (const pair of [...botRawPairs, ...botActivePairs, ...botClosedPairs]) {
            const rChat = pair.rawItem.chat
            if (!rChat || typeof rChat.id !== 'string') {
              continue
            }
            const cid = normalizeChatId(rChat.id)
            if (!cid) {
              continue
            }
            const rTitle = typeof pair.rawItem.title === 'string' ? pair.rawItem.title : ''
            partialKnownChatItems.push({
              chatId: cid,
              itemNumber:
                typeof pair.rawItem.number === 'number' && Number.isFinite(pair.rawItem.number)
                  ? pair.rawItem.number
                  : null,
              uid: typeof pair.rawItem.uid === 'string' && pair.rawItem.uid.trim() ? pair.rawItem.uid.trim() : null,
              taskKey: extractItemOwnTaskKey(rTitle)
            })
          }
          for (const it of aggregated.items) {
            if (!it.chatId) {
              continue
            }
            const cid = normalizeChatId(it.chatId)
            if (!cid) {
              continue
            }
            partialKnownChatItems.push({
              chatId: cid,
              itemNumber: typeof it.number === 'number' && Number.isFinite(it.number) ? it.number : null,
              uid: it.uid || null,
              taskKey: extractItemOwnTaskKey(it.title)
            })
          }
          annotateSharedSessionsAcrossPipelines({
            items: aggregated.items,
            activePipelines: mergedActivePipelines,
            waitingPipelines: mergedWaitingPipelines,
            completedPipelines: mergedCompletedPipelines,
            chatTitleByChatId: partialChatTitleByChatId,
            knownChatItems: partialKnownChatItems
          })
        }

        const storedCompletedWatermarks = mergeWatermarks(
          latestCompletedReadWatermarks ??
            parseCompletedReadWatermarks(
              await safeStorageGet(storageKeyFor(STORAGE_KEY_COMPLETED_READ, pollTargetEnv))
            ),
          dirtyWatermarksByEnv.get(pollTargetEnv)
        )
        const botUnreadNow = worktreePsSucceeded
          ? extractBotUnreadSignals(rawWorktrees, bots)
          : new Map<string, boolean>()
        const completedReadReconciled = reconcileCompletedReadState({
          completedPipelines: mergedCompletedPipelines,
          storedWatermarks: storedCompletedWatermarks,
          botUnreadNow,
          prevBotUnread: prevBotUnreadByBotId,
          nowMs
        })
        latestCompletedReadWatermarks = completedReadReconciled.watermarks
        if (worktreePsSucceeded) {
          prevBotUnreadByBotId = botUnreadNow
        }
        if (completedReadReconciled.watermarksChanged || dirtyWatermarksByEnv.has(pollTargetEnv)) {
          const wm = completedReadReconciled.watermarks
          const budgetedReadMap = enforceRecordStorageBudget(
            wm.seenByPipeline ?? {},
            (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0),
            storageBudgetBytes - 256
          )
          const budgetedWm: CompletedReadWatermarks = { ...wm, seenByPipeline: budgetedReadMap }
          const wrote = await safeStorageSet(
            storageKeyFor(STORAGE_KEY_COMPLETED_READ, pollTargetEnv),
            budgetedWm as unknown as JsonValue
          )
          if (wrote) {
            dirtyWatermarksByEnv.delete(pollTargetEnv)
          } else {
            dirtyWatermarksByEnv.set(pollTargetEnv, budgetedWm)
          }
        }

        const nextSnapshot: InboxSnapshot = {
          items: aggregated.items,
          activePipelines: mergedActivePipelines,
          waitingPipelines: mergedWaitingPipelines,
          completedPipelines: completedReadReconciled.pipelines,
          unreadCompletedCount: completedReadReconciled.unreadCompletedCount,
          lastSyncedAt: allBotsFailed ? currentSnapshot.lastSyncedAt : nowMs,
          pollError,
          pollErrorKind: pollError === null ? null : allBotsFailed ? 'offline' : 'partial',
          partialWarnings,
          pollIntervalSeconds: currentSettings.pollIntervalSeconds,
          notificationsEnabled: currentSettings.notificationsEnabled,
          colorTheme: currentSettings.colorTheme,
          targetEnvironment: pollTargetEnv,
          availableEnvironments,
          isRemoteEnvironment: isRemotePoll
        }

        // Phase 2b: Lightweight Token Health Badge aggregation (mtime+size cached, 1500ms soft budget, never blocks snapshot)
        if (isRemotePoll) {
          nextSnapshot.items = nextSnapshot.items.map((item) => {
            const pKey = item.pipelineKey ?? `needs:${item.uid}`
            return { ...item, tokenBadge: buildRemoteUnsupportedBadge(pKey) }
          })
          nextSnapshot.activePipelines = nextSnapshot.activePipelines.map((pipe) => ({
            ...pipe,
            tokenBadge: buildRemoteUnsupportedBadge(pipe.pipelineKey)
          }))
          nextSnapshot.waitingPipelines = (nextSnapshot.waitingPipelines ?? []).map((pipe) => ({
            ...pipe,
            tokenBadge: buildRemoteUnsupportedBadge(pipe.pipelineKey)
          }))
          nextSnapshot.completedPipelines = (nextSnapshot.completedPipelines ?? []).map((pipe) => ({
            ...pipe,
            tokenBadge: buildRemoteUnsupportedBadge(pipe.pipelineKey)
          }))
        } else if (tokenDiagnosticsEnabled) try {
          const homeChatIds = new Set<string>()
          for (const pair of [...botRawPairs, ...botActivePairs, ...botClosedPairs]) {
            if (pair.rawItem.chat?.kind === 'home' && typeof pair.rawItem.chat.id === 'string') {
              const cid = normalizeChatId(pair.rawItem.chat.id)
              if (cid) homeChatIds.add(cid)
            }
          }
          for (const chats of chatsByBotId.values()) {
            for (const c of chats) {
              if (c.home === true && typeof c.id === 'string') {
                const cid = normalizeChatId(c.id)
                if (cid) homeChatIds.add(cid)
              }
            }
          }

          const worktreePathById = new Map<string, string>()
          for (const wt of rawWorktrees) {
            const wtId = typeof wt.worktreeId === 'string' ? wt.worktreeId.trim() : ''
            if (wtId && wtId.includes('::')) {
              const p = wtId.slice(wtId.indexOf('::') + 2).trim()
              if (p) {
                worktreePathById.set(wtId, `path:${p}`)
              }
            }
          }

          latestHomeChatIds = homeChatIds
          latestWorktreePathById = worktreePathById
          pipelineTargetsByKey.clear()

          const targets: TokenPipelineTarget[] = []
          for (const item of nextSnapshot.items) {
            const pKey = item.pipelineKey ?? `needs:${item.uid}`
            const target = buildPipelineTarget({
              pipelineKey: pKey,
              taskKey: item.taskKey ?? null,
              title: item.title,
              isCompleted: false,
              relayChain: item.relayChain ?? [],
              workerPods: item.workerPods ?? [],
              updatedAt: item.updatedAt,
              itemChatId: item.chatId,
              itemIsHomeChat: item.isHomeChat,
              homeChatIds,
              worktreePathById
            })
            targets.push(target)
            pipelineTargetsByKey.set(pKey, target)
          }
          for (const pipe of nextSnapshot.activePipelines) {
            const target = buildPipelineTarget({
              pipelineKey: pipe.pipelineKey,
              taskKey: pipe.taskKey,
              title: pipe.title,
              isCompleted: false,
              relayChain: pipe.relayChain ?? [],
              workerPods: pipe.workerPods ?? [],
              updatedAt: pipe.updatedAt,
              homeChatIds,
              worktreePathById
            })
            targets.push(target)
            pipelineTargetsByKey.set(pipe.pipelineKey, target)
          }
          for (const pipe of nextSnapshot.waitingPipelines ?? []) {
            const target = buildPipelineTarget({
              pipelineKey: pipe.pipelineKey,
              taskKey: pipe.taskKey,
              title: pipe.title,
              isCompleted: false,
              relayChain: pipe.relayChain ?? [],
              workerPods: pipe.workerPods ?? [],
              updatedAt: pipe.updatedAt,
              homeChatIds,
              worktreePathById
            })
            targets.push(target)
            pipelineTargetsByKey.set(pipe.pipelineKey, target)
          }
          for (const pipe of nextSnapshot.completedPipelines ?? []) {
            const target = buildPipelineTarget({
              pipelineKey: pipe.pipelineKey,
              taskKey: pipe.taskKey,
              title: pipe.title,
              isCompleted: true,
              relayChain: pipe.relayChain ?? [],
              workerPods: [],
              updatedAt: pipe.updatedAt,
              homeChatIds,
              worktreePathById
            })
            targets.push(target)
            pipelineTargetsByKey.set(pipe.pipelineKey, target)
          }

          const prevBadges = new Map<string, PipelineTokenBadgeSummary>()
          for (const it of currentSnapshot.items) {
            if (it.tokenBadge) prevBadges.set(it.tokenBadge.pipelineKey, it.tokenBadge)
          }
          for (const p of currentSnapshot.activePipelines ?? []) {
            if (p.tokenBadge) prevBadges.set(p.pipelineKey, p.tokenBadge)
          }
          for (const p of currentSnapshot.waitingPipelines ?? []) {
            if (p.tokenBadge) prevBadges.set(p.pipelineKey, p.tokenBadge)
          }
          for (const p of currentSnapshot.completedPipelines ?? []) {
            if (p.tokenBadge) prevBadges.set(p.pipelineKey, p.tokenBadge)
          }

          const tokenCacheStorageKey = storageKeyFor(STORAGE_KEY_TOKEN_CACHE, pollTargetEnv)
          const tokenRead = await readShardedTokenCacheDetailed(
            tokenCacheStorageKey,
            safeStorageGetDetailed
          )
          const {
            cache: storedTokenCache,
            shardKeys: prevTokenShardKeys,
            activeSlot: prevActiveSlot,
            generation: prevGeneration,
            isLegacyV1Sharded,
            allowWriteAndCleanup
          } = tokenRead
          const { badgesByPipelineKey, nextPersistedCache, cacheChanged } =
            await tokenEngine.collectPipelineBadges(targets, storedTokenCache, signal)

          if (!allowWriteAndCleanup) {
            orca.log(
              `needs-you-inbox: token cache read ${tokenRead.status} (${tokenCacheStorageKey}); preserving on-disk slot without overwrite or cleanup`
            )
          } else {
            const legacyOversized =
              prevTokenShardKeys.length === 0 &&
              utf8JsonByteLength(nextPersistedCache) > storageBudgetBytes
            const needsCleanupSweep = pendingTokenShardCleanup.has(tokenCacheStorageKey)
            if (cacheChanged || legacyOversized || isLegacyV1Sharded || needsCleanupSweep) {
              const writePlan = buildTokenCacheWritePlan(tokenCacheStorageKey, nextPersistedCache, {
                maxKeyBytes: storageBudgetBytes,
                previousShardKeys: prevTokenShardKeys,
                activeSlot: prevActiveSlot,
                generation: prevGeneration,
                sweepAllInactive: needsCleanupSweep,
                nowMs: now()
              })
              // Dual-slot atomic commit: write all inactive-slot shards first; abort before manifest on any failure.
              let allShardsOk = true
              for (const shardItem of writePlan.shardWrites) {
                const ok = await safeStorageSet(shardItem.key, shardItem.value)
                if (!ok) {
                  allShardsOk = false
                  pendingTokenShardCleanup.add(tokenCacheStorageKey)
                  break
                }
              }
              if (allShardsOk) {
                const manifestOk = await safeStorageSet(
                  writePlan.manifestWrite.key,
                  writePlan.manifestWrite.value
                )
                if (manifestOk) {
                  let allDeletesOk = true
                  for (const obsoleteKey of writePlan.obsoleteShardKeys) {
                    if (!isAllowedTokenCacheShardKey(tokenCacheStorageKey, obsoleteKey)) {
                      continue
                    }
                    const deleted = await safeStorageDelete(obsoleteKey)
                    if (!deleted) {
                      allDeletesOk = false
                    }
                  }
                  if (allDeletesOk) {
                    pendingTokenShardCleanup.delete(tokenCacheStorageKey)
                  } else {
                    pendingTokenShardCleanup.add(tokenCacheStorageKey)
                  }
                } else {
                  pendingTokenShardCleanup.add(tokenCacheStorageKey)
                }
              }
            }
          }

          nextSnapshot.items = nextSnapshot.items.map((item) => {
            const pKey = item.pipelineKey ?? `needs:${item.uid}`
            const badge = badgesByPipelineKey.get(pKey) ?? prevBadges.get(pKey) ?? null
            return badge ? { ...item, tokenBadge: badge } : item
          })
          nextSnapshot.activePipelines = nextSnapshot.activePipelines.map((pipe) => {
            const badge =
              badgesByPipelineKey.get(pipe.pipelineKey) ?? prevBadges.get(pipe.pipelineKey) ?? null
            return badge ? { ...pipe, tokenBadge: badge } : pipe
          })
          nextSnapshot.waitingPipelines = (nextSnapshot.waitingPipelines ?? []).map((pipe) => {
            const badge =
              badgesByPipelineKey.get(pipe.pipelineKey) ?? prevBadges.get(pipe.pipelineKey) ?? null
            return badge ? { ...pipe, tokenBadge: badge } : pipe
          })
          nextSnapshot.completedPipelines = (nextSnapshot.completedPipelines ?? []).map((pipe) => {
            const badge =
              badgesByPipelineKey.get(pipe.pipelineKey) ?? prevBadges.get(pipe.pipelineKey) ?? null
            return badge ? { ...pipe, tokenBadge: badge } : pipe
          })

          // Invalidate cached diagnosis details whose pipeline disappeared or whose badge fingerprint changed
          const latestBadgesByKey = new Map<string, PipelineTokenBadgeSummary | null>()
          for (const it of nextSnapshot.items) {
            latestBadgesByKey.set(it.pipelineKey ?? `needs:${it.uid}`, it.tokenBadge ?? null)
          }
          for (const p of nextSnapshot.activePipelines) {
            latestBadgesByKey.set(p.pipelineKey, p.tokenBadge ?? null)
          }
          for (const p of nextSnapshot.waitingPipelines ?? []) {
            latestBadgesByKey.set(p.pipelineKey, p.tokenBadge ?? null)
          }
          for (const p of nextSnapshot.completedPipelines ?? []) {
            latestBadgesByKey.set(p.pipelineKey, p.tokenBadge ?? null)
          }
          for (const [diagKey, cachedDetail] of Array.from(diagnosedDetailByKey.entries())) {
            if (!latestBadgesByKey.has(diagKey)) {
              diagnosedDetailByKey.delete(diagKey)
              continue
            }
            const nextBadge = latestBadgesByKey.get(diagKey)
            if (
              buildTokenBadgeSignature(cachedDetail.badge) !==
              buildTokenBadgeSignature(nextBadge)
            ) {
              diagnosedDetailByKey.delete(diagKey)
            }
          }
        } catch (tokErr) {
          orca.log(`needs-you-inbox: token badge aggregation skipped (${shortErrorForLog(tokErr)})`)
        }

        if (pollEnvEpoch !== envEpoch) {
          return currentSnapshot
        }
        // Fault-domain isolation: only core transport/host failures, budget exhaustion, or
        // total bot failure escalate the environment-wide poll backoff; single-bot business
        // errors and per-bot backoff skips never slow down healthy bots in local or remote mode.
        const coreDomainFailed =
          budgetExceeded || allBotsFailed || coreTransportFailureCount > 0
        if (!coreDomainFailed) {
          consecutivePollFailuresByEnv.delete(pollTargetEnv)
        } else {
          consecutivePollFailuresByEnv.set(
            pollTargetEnv,
            (consecutivePollFailuresByEnv.get(pollTargetEnv) ?? 0) + 1
          )
        }
        const safeNextSnapshot = ensureSafeInboxSnapshot(nextSnapshot, currentSettings)
        currentSnapshot = safeNextSnapshot
        const pubPlan = pollScheduler.evaluateSnapshotPublish(pollTargetEnv, safeNextSnapshot)
        if (pubPlan.shouldPersistStorage) {
          await persistCachedSnapshot(pollTargetEnv, safeNextSnapshot, pubPlan.digest)
        }
        if (pubPlan.shouldBroadcastPanel) {
          await safeUpdateStatusBar(safeNextSnapshot)
          safePostSnapshot(safeNextSnapshot, pubPlan.digest)
        }
        return safeNextSnapshot
      })
    } catch (err) {
      if (disposed || lifecycleController.signal.aborted || pollEnvEpoch !== envEpoch) {
        return currentSnapshot
      }
      consecutivePollFailuresByEnv.set(
        pollTargetEnv,
        (consecutivePollFailuresByEnv.get(pollTargetEnv) ?? 0) + 1
      )
      checkBudgetExceeded()
      const errCode = shortErrorForLog(err)
      orca.log(`needs-you-inbox: poll failed (${errCode})`)
      const rawErrMsg = toUserErrorMessage(err)
      const errMsg =
        budgetExceeded && !rawErrMsg.includes('预算')
          ? `轮询总耗时超过 ${effectivePollBudgetMs}ms 预算：${rawErrMsg}`
          : rawErrMsg

      return await withStateLock(async () => {
        if (disposed || lifecycleController.signal.aborted || pollEnvEpoch !== envEpoch) {
          return currentSnapshot
        }
        let preservedItems = currentSnapshot.items
        if (latestRepliedSnapshots) {
          preservedItems = reconcileRepliedSnapshots(
            preservedItems,
            latestRepliedSnapshots,
            now(),
            { preserveMissing: true }
          ).visibleItems
        }
        const nextSnapshot: InboxSnapshot = {
          ...currentSnapshot,
          items: preservedItems,
          pollError: errMsg,
          pollErrorKind: 'offline',
          pollIntervalSeconds: currentSettings.pollIntervalSeconds,
          notificationsEnabled: currentSettings.notificationsEnabled,
          colorTheme: currentSettings.colorTheme,
          targetEnvironment: pollTargetEnv,
          availableEnvironments,
          isRemoteEnvironment: isRemoteTargetEnvironment(pollTargetEnv)
        }
        const safeErrSnapshot = ensureSafeInboxSnapshot(nextSnapshot, currentSettings)
        currentSnapshot = safeErrSnapshot
        const errPubPlan = pollScheduler.evaluateSnapshotPublish(pollTargetEnv, safeErrSnapshot)
        if (errPubPlan.shouldPersistStorage) {
          try {
            await persistCachedSnapshot(pollTargetEnv, safeErrSnapshot, errPubPlan.digest)
          } catch {
            // Permission error already captured in pollError
          }
        }
        if (errPubPlan.shouldBroadcastPanel) {
          await safeUpdateStatusBar(safeErrSnapshot)
          safePostSnapshot(safeErrSnapshot, errPubPlan.digest)
        }
        return safeErrSnapshot
      })
    } finally {
      clearBudgetTimer()
      lifecycleController.signal.removeEventListener('abort', onLifecycleAbort)
      if (activePollController === controller) {
        activePollController = null
      }
    }
  }

  const pollOnce = (options?: PollRequestOptions): Promise<InboxSnapshot> => {
    if (isCheckMode) {
      return initializeState().then(() => currentSnapshot)
    }
    const targetEnv = currentSettings.targetEnvironment
    if (options?.reason === 'manual') {
      consecutivePollFailuresByEnv.delete(targetEnv)
      if (options?.forceFull === true) {
        clearFaultDomainBackoffsForEnv(targetEnv, true)
      }
    } else if (options?.reason === 'env_switch') {
      consecutivePollFailuresByEnv.delete(targetEnv)
      clearFaultDomainBackoffsForEnv(targetEnv, false)
    } else if (options?.reason === 'mutation') {
      consecutivePollFailuresByEnv.delete(targetEnv)
    }
    const forceFull = options?.forceFull === true
    return pollScheduler.runPoll(
      {
        targetEnvironment: targetEnv,
        epoch: envEpoch,
        forceFull,
        hasPotentialSlowCache: !forceFull && hasFreshEnvDiscoveryCache(),
        stateMutated: options?.stateMutated === true,
        reason: options?.reason,
        onIdle: scheduleNextPoll
      },
      (execCtx) => runPoll(execCtx)
    )
  }

  const submitReply = (input: SubmitReplyInput, signal: AbortSignal): Promise<SubmitReplyResult> => {
    if (
      !input ||
      typeof input.uid !== 'string' ||
      !input.uid.trim() ||
      typeof input.itemNumber !== 'number' ||
      !Number.isFinite(input.itemNumber) ||
      typeof input.botId !== 'string' ||
      !input.botId.trim() ||
      typeof input.chatId !== 'string' ||
      !input.chatId.trim() ||
      typeof input.submissionId !== 'string' ||
      !input.submissionId.trim() ||
      !Array.isArray(input.answers)
    ) {
      return Promise.reject(new InboxRpcError('invalid_params', '批复请求参数不完整。'))
    }

    // Validate non-empty answers or customText synchronously before acquiring per-item lock.
    let summary: string
    try {
      summary = formatReplySummary(input)
    } catch (err) {
      return Promise.reject(err)
    }

    const uid = input.uid.trim()
    const submissionId = input.submissionId.trim()

    if (completedSubmissionIds.has(submissionId)) {
      return initializeState().then(() => ({
        ok: true as const,
        snapshot: currentSnapshot
      }))
    }

    const activeSubmission = inFlightSubmissionsByUid.get(uid)
    if (activeSubmission) {
      if (activeSubmission.submissionId === submissionId) {
        return activeSubmission.promise
      }
      return Promise.reject(
        new InboxRpcError('conflict', '该事项正在提交批复中，请勿重复提交。')
      )
    }

    const commitAcceptedReply = async (
      ackedVersion: number,
      ackedAskEventId: string,
      targetEnv: string,
      expectedEpoch: number
    ): Promise<InboxSnapshot> => {
      return withStateLock(async () => {
        const storedReplied = mergeRepliedMaps(
          parseStoredRecord<RepliedSnapshotsMap[string]>(
            await safeStorageGet(storageKeyFor(STORAGE_KEY_REPLIED, targetEnv))
          ),
          dirtyRepliedByEnv.get(targetEnv)
        )
        const nextReplied = enforceRecordStorageBudget(
          capRepliedSnapshots({
            ...storedReplied,
            [uid]: {
              version: ackedVersion,
              askEventId: ackedAskEventId,
              repliedAt: now(),
              summary
            }
          }),
          (v) => v?.repliedAt ?? 0,
          storageBudgetBytes
        )
        const wroteReplied = await safeStorageSet(
          storageKeyFor(STORAGE_KEY_REPLIED, targetEnv),
          nextReplied as unknown as JsonValue,
          { bypassBackoff: true }
        )
        if (wroteReplied) {
          dirtyRepliedByEnv.delete(targetEnv)
        } else {
          dirtyRepliedByEnv.set(targetEnv, nextReplied)
        }

        const isStillActiveEnv =
          expectedEpoch === envEpoch && currentSettings.targetEnvironment === targetEnv
        if (!isStillActiveEnv) {
          // Persist optimistic removal into the original environment's cache without touching the new active environment.
          const targetCached = parseStoredSnapshot(
            await safeStorageGet(storageKeyFor(STORAGE_KEY_CACHED, targetEnv)),
            { ...currentSettings, targetEnvironment: targetEnv }
          )
          if (targetCached) {
            const updatedTargetCached = ensureSafeInboxSnapshot(
              {
                ...targetCached,
                items: targetCached.items.filter((item) => item.uid !== uid)
              },
              { ...currentSettings, targetEnvironment: targetEnv }
            )
            await safeStorageSet(
              storageKeyFor(STORAGE_KEY_CACHED, targetEnv),
              truncateSnapshotForCache(updatedTargetCached) as unknown as JsonValue
            )
          }
          pollScheduler.notifyStateMutation(targetEnv, input.botId)
          pollScheduler.clearSnapshotDigests(targetEnv)
          return currentSnapshot
        }

        replyEpoch++
        repliedEpochByUid.set(uid, replyEpoch)
        latestRepliedSnapshots = nextReplied
        pollScheduler.notifyStateMutation(targetEnv, input.botId)

        const updatedSnapshot = ensureSafeInboxSnapshot(
          {
            ...currentSnapshot,
            items: currentSnapshot.items.filter((item) => item.uid !== uid)
          },
          currentSettings
        )
        currentSnapshot = updatedSnapshot
        await persistCachedSnapshot(targetEnv, updatedSnapshot)
        await safeUpdateStatusBar(updatedSnapshot)
        safePostSnapshot(updatedSnapshot)
        return updatedSnapshot
      })
    }

    const executeSubmit = async (): Promise<SubmitReplyResult> => {
      await initializeState()
      const submitTargetEnv = currentSettings.targetEnvironment
      const submitEnvEpoch = envEpoch
      const triggerPollIfSameEnv = (): void => {
        pollScheduler.markBotHot(submitTargetEnv, input.botId)
        if (submitEnvEpoch === envEpoch && currentSettings.targetEnvironment === submitTargetEnv) {
          triggerBackgroundPoll({ forceFull: true, stateMutated: true, reason: 'mutation' })
        }
      }

      const normalizedChatId = normalizeChatId(input.chatId)
      const cleanBotId = input.botId.trim()
      const matchedItemInSnapshot = currentSnapshot.items.find((it) => it.uid === uid)
      const targetEnvironment =
        input.environment !== undefined
          ? normalizeEnvironmentSelector(input.environment)
          : normalizeEnvironmentSelector(matchedItemInSnapshot?.server) ??
            (matchedItemInSnapshot
              ? null
              : remoteEnvByChatId.get(normalizedChatId) ??
                uniqueRemoteEnvByBotId.get(cleanBotId) ??
                null)

      const effectiveSubmitEnv = resolveEffectiveEnvironment(targetEnvironment, submitTargetEnv)

      // Step 1: Optimistic lock check via live `orca bot item show`.
      const showEnv = await runOrcaJson<RawItemShowResult>(
        cliRunner,
        withEnvironmentArgs(
          ['bot', 'item', 'show', String(input.itemNumber), '--json'],
          effectiveSubmitEnv
        ),
        { timeoutMs: pollCliTimeoutMs, signal }
      )
      if (!showEnv.ok || !showEnv.result?.item) {
        const code = showEnv.ok ? 'action_failed' : showEnv.error.code || 'action_failed'
        if (code === 'not_found') {
          triggerPollIfSameEnv()
          throw new InboxRpcError('conflict', '该事项已不存在或已被移除，已刷新收件箱。')
        }
        throw new InboxRpcError('unavailable', '无法确认事项最新状态，草稿已保留，请稍后重试。')
      }

      const liveItem = showEnv.result.item
      if (liveItem.status !== 'needs_you') {
        orca.log(
          `needs-you-inbox: submitReply #${input.itemNumber} status conflict (${String(liveItem.status)})`
        )
        triggerPollIfSameEnv()
        throw new InboxRpcError(
          'conflict',
          `该事项已在其他会话中处理或关闭（当前状态：${String(liveItem.status)}），请查看最新状态。`
        )
      }

      const liveVersion = typeof liveItem.version === 'number' ? liveItem.version : 1
      const liveAskEventId = resolveLiveAskEventId(liveItem, showEnv.result.events, liveVersion)

      if (liveVersion !== input.expectedVersion || liveAskEventId !== input.expectedAskEventId) {
        orca.log(
          `needs-you-inbox: submitReply #${input.itemNumber} version conflict (expected v${input.expectedVersion}, live v${liveVersion})`
        )
        triggerPollIfSameEnv()
        throw new InboxRpcError(
          'conflict',
          '该事项已更新为新一轮提问，请查看最新问题后再批复。'
        )
      }

      const preSendLastEventId =
        typeof liveItem.lastEventId === 'string' ? liveItem.lastEventId.trim() : ''
      const preSendEvents = showEnv.result.events ?? []
      const preSendEventsCount = preSendEvents.length
      const preSendEventIds = new Set(
        preSendEvents
          .map((ev) => (typeof ev?.id === 'string' ? ev.id.trim() : ''))
          .filter(Boolean)
      )

      // Step 2: Send structured Owner decision message.
      // Never pass `--retry-request` on an initial send: Orca reserves `--retry-request`
      // strictly for replaying a host-issued requestId whose reply was lost/timed out.
      const liveTitle =
        typeof liveItem.title === 'string' && liveItem.title.trim()
          ? liveItem.title.trim()
          : `Item #${input.itemNumber}`
      const message = buildOwnerReplyMessage(
        { number: input.itemNumber, version: liveVersion, title: liveTitle },
        input
      )
      const sessionTarget = `orca_session_id:${normalizedChatId}`
      const freshSendArgs = withEnvironmentArgs(
        ['agent', 'send', sessionTarget, message, '--json'],
        effectiveSubmitEnv
      )

      type SendAttemptOutcome =
        | { status: 'accepted' }
        | { status: 'agent_unknown' }
        | { status: 'uncertain'; reason: 'no_receipt' | 'timeout' }
        | { status: 'failed'; message: string }

      const attemptSendOnce = async (): Promise<SendAttemptOutcome> => {
        try {
          const env = await runOrcaJson<unknown>(cliRunner, freshSendArgs, {
            timeoutMs: SEND_CLI_TIMEOUT_MS,
            signal
          })
          if (env.ok) {
            return { status: 'accepted' }
          }
          if (env.error.code === 'agent_unknown') {
            return { status: 'agent_unknown' }
          }
          if (env.error.code === 'runtime_timeout' || env.error.code === 'timeout') {
            const replayId = extractReplayRequestId(env)
            if (replayId) {
              try {
                const replayEnv = await runOrcaJson<unknown>(
                  cliRunner,
                  withEnvironmentArgs(
                    [
                      'agent',
                      'send',
                      sessionTarget,
                      message,
                      '--retry-request',
                      replayId,
                      '--json'
                    ],
                    effectiveSubmitEnv
                  ),
                  { timeoutMs: SEND_CLI_TIMEOUT_MS, signal }
                )
                if (replayEnv.ok) {
                  return { status: 'accepted' }
                }
                if (isNoReceiptReplayError(replayEnv.error.code, replayEnv.error.message)) {
                  return { status: 'uncertain', reason: 'no_receipt' }
                }
              } catch (replayErr) {
                if (
                  !(replayErr instanceof InboxRpcError && replayErr.code === 'timeout') ||
                  disposed ||
                  lifecycleController.signal.aborted ||
                  signal.aborted
                ) {
                  throw replayErr
                }
              }
            }
            return { status: 'uncertain', reason: 'timeout' }
          }
          if (isNoReceiptReplayError(env.error.code, env.error.message)) {
            return { status: 'uncertain', reason: 'no_receipt' }
          }
          return {
            status: 'failed',
            message: env.error.message || '批复投递失败，草稿已保留。'
          }
        } catch (err) {
          if (
            err instanceof InboxRpcError &&
            err.code === 'timeout' &&
            !disposed &&
            !lifecycleController.signal.aborted &&
            !signal.aborted
          ) {
            return { status: 'uncertain', reason: 'timeout' }
          }
          throw err
        }
      }

      let outcome = await attemptSendOnce()

      if (outcome.status === 'agent_unknown') {
        orca.log(`needs-you-inbox: agent_unknown for #${input.itemNumber}, reopening chat`)
        const openEnv = await runOrcaJson<unknown>(
          cliRunner,
          withEnvironmentArgs(
            ['bot', 'chats', 'open', normalizedChatId, '--bot', input.botId, '--json'],
            effectiveSubmitEnv
          ),
          { timeoutMs: pollCliTimeoutMs, signal }
        )
        if (!openEnv.ok) {
          throw new InboxRpcError(
            'unavailable',
            '原会话未加载且自动唤起失败，草稿已保留，请点击「打开原会话」核查。'
          )
        }
        outcome = await attemptSendOnce()
        if (outcome.status === 'agent_unknown' || outcome.status === 'failed') {
          throw new InboxRpcError(
            'unavailable',
            '原会话重连后仍无法投递批复，草稿已保留，请稍后重试。'
          )
        }
      } else if (outcome.status === 'failed') {
        throw new InboxRpcError('unavailable', outcome.message)
      }

      // Step 2b: Reconcile uncertain outcomes (`retry_not_replayable` / `no receipt to replay` / CLI timeout).
      if (outcome.status === 'uncertain') {
        orca.log(
          `needs-you-inbox: submitReply #${input.itemNumber} uncertain (${outcome.reason}), reconciling live state`
        )
        invalidateShowCacheForUid(uid, effectiveSubmitEnv)

        let recShowEnv: Awaited<ReturnType<typeof runOrcaJson<RawItemShowResult>>>
        try {
          recShowEnv = await runOrcaJson<RawItemShowResult>(
            cliRunner,
            withEnvironmentArgs(
              ['bot', 'item', 'show', String(input.itemNumber), '--json'],
              effectiveSubmitEnv
            ),
            { timeoutMs: pollCliTimeoutMs, signal }
          )
        } catch {
          throw new InboxRpcError(
            'timeout',
            '批复状态未确认且回查失败；已重置请求标识并保留所选内容，请刷新收件箱或打开原会话核查后重试。'
          )
        }

        if (!recShowEnv.ok && recShowEnv.error.code === 'not_found') {
          const updatedSnapshot = await commitAcceptedReply(
            liveVersion,
            liveAskEventId,
            submitTargetEnv,
            submitEnvEpoch
          )
          rememberCompletedSubmission(submissionId)
          triggerPollIfSameEnv()
          return {
            ok: true as const,
            reconciled: true,
            notice: `已回查确认事项 #${input.itemNumber} 状态已更新，批复已生效。`,
            snapshot: updatedSnapshot
          }
        }

        if (recShowEnv.ok && recShowEnv.result?.item) {
          const afterItem = recShowEnv.result.item
          if (afterItem.status !== 'needs_you') {
            const updatedSnapshot = await commitAcceptedReply(
              liveVersion,
              liveAskEventId,
              submitTargetEnv,
              submitEnvEpoch
            )
            rememberCompletedSubmission(submissionId)
            triggerPollIfSameEnv()
            orca.log(
              `needs-you-inbox: submitReply #${input.itemNumber} reconciled as applied (status=${String(afterItem.status)})`
            )
            return {
              ok: true as const,
              reconciled: true,
              notice: `已回查确认事项 #${input.itemNumber} 状态已更新，批复已生效。`,
              snapshot: updatedSnapshot
            }
          }

          const afterVersion = typeof afterItem.version === 'number' ? afterItem.version : 1
          const afterAskEventId = resolveLiveAskEventId(
            afterItem,
            recShowEnv.result.events,
            afterVersion
          )
          const afterLastEventId =
            typeof afterItem.lastEventId === 'string' ? afterItem.lastEventId.trim() : ''
          const afterEvents = recShowEnv.result.events ?? []
          const hasNewEvent =
            afterEvents.length > preSendEventsCount ||
            afterEvents.some(
              (ev) =>
                typeof ev?.id === 'string' &&
                ev.id.trim() !== '' &&
                !preSendEventIds.has(ev.id.trim())
            )
          const itemUpdated =
            afterVersion !== liveVersion ||
            Boolean(afterLastEventId && afterLastEventId !== preSendLastEventId) ||
            hasNewEvent

          if (itemUpdated) {
            if (afterAskEventId === liveAskEventId) {
              const updatedSnapshot = await commitAcceptedReply(
                afterVersion,
                afterAskEventId,
                submitTargetEnv,
                submitEnvEpoch
              )
              rememberCompletedSubmission(submissionId)
              triggerPollIfSameEnv()
              orca.log(
                `needs-you-inbox: submitReply #${input.itemNumber} reconciled as applied (v${afterVersion})`
              )
              return {
                ok: true as const,
                reconciled: true,
                notice: `已回查确认事项 #${input.itemNumber} 已记录更新，批复已生效。`,
                snapshot: updatedSnapshot
              }
            }

            const refreshed =
              submitEnvEpoch === envEpoch && currentSettings.targetEnvironment === submitTargetEnv
                ? await pollOnce({ forceFull: true, stateMutated: true, reason: 'mutation' })
                : currentSnapshot
            rememberCompletedSubmission(submissionId)
            return {
              ok: true as const,
              reconciled: true,
              notice: `已回查确认事项 #${input.itemNumber} 已推进至最新状态，列表已刷新。`,
              snapshot: refreshed
            }
          }

          // Item has not mutated yet (Bot turn may still be running): check chat transcript best-effort.
          const storedReplied = parseStoredRecord<RepliedSnapshotsMap[string]>(
            await safeStorageGet(storageKeyFor(STORAGE_KEY_REPLIED, submitTargetEnv))
          )
          const priorSameReply =
            storedReplied[uid]?.version === liveVersion &&
            storedReplied[uid]?.summary === summary
          if (!priorSameReply) {
            try {
              const readEnv = await runOrcaJson<{
                entries?: Array<{ kind?: unknown; role?: unknown; text?: unknown }>
              }>(
                cliRunner,
                withEnvironmentArgs(
                  ['agent', 'read', sessionTarget, '--limit', '20', '--json'],
                  effectiveSubmitEnv
                ),
                { timeoutMs: pollCliTimeoutMs, signal }
              )
              const deliveredToChat =
                readEnv.ok &&
                Array.isArray(readEnv.result?.entries) &&
                readEnv.result.entries.some(
                  (entry) =>
                    entry?.kind === 'message' &&
                    entry?.role === 'user' &&
                    entry?.text === message
                )
              if (deliveredToChat) {
                const updatedSnapshot = await commitAcceptedReply(
                  liveVersion,
                  liveAskEventId,
                  submitTargetEnv,
                  submitEnvEpoch
                )
                rememberCompletedSubmission(submissionId)
                orca.log(
                  `needs-you-inbox: submitReply #${input.itemNumber} reconciled via chat transcript`
                )
                return {
                  ok: true as const,
                  reconciled: true,
                  notice: `已回查确认批复消息已投递至会话（事项 #${input.itemNumber}），批复已生效。`,
                  snapshot: updatedSnapshot
                }
              }
            } catch {
              // Ignore optional chat transcript check failures and fall through to not-applied diagnostic.
            }
          }
        } else {
          throw new InboxRpcError(
            'timeout',
            '批复状态未确认且回查失败；已重置请求标识并保留所选内容，请刷新收件箱或打开原会话核查后重试。'
          )
        }

        // Confirmed NOT applied: do not cache submissionId or Pending-Ack so the user can safely retry with a fresh request.
        if (outcome.reason === 'no_receipt') {
          throw new InboxRpcError(
            'action_failed',
            '批复请求凭证失效，已回查确认该事项尚未生效；已重置请求标识并保留所选内容，请重新点击提交。'
          )
        }
        throw new InboxRpcError(
          'timeout',
          '批复投递超时，已回查确认该事项尚未生效；已重置请求标识并保留所选内容，请重新提交重试。'
        )
      }

      // Step 3: Serialized optimistic removal & Pending-Ack snapshot persistence.
      const nextSnapshot = await commitAcceptedReply(
        liveVersion,
        liveAskEventId,
        submitTargetEnv,
        submitEnvEpoch
      )
      rememberCompletedSubmission(submissionId)
      orca.log(`needs-you-inbox: submitReply #${input.itemNumber} (v${liveVersion}) accepted`)
      return { ok: true as const, snapshot: nextSnapshot }
    }

    const promise = executeSubmit().finally(() => {
      if (inFlightSubmissionsByUid.get(uid)?.promise === promise) {
        inFlightSubmissionsByUid.delete(uid)
      }
    })
    inFlightSubmissionsByUid.set(uid, { submissionId, promise })
    return promise
  }

  const openChat = async (
    botId: string,
    chatId: string,
    environment: string | null | undefined,
    signal: AbortSignal
  ) => {
    const cleanBotId = typeof botId === 'string' ? botId.trim() : ''
    const cleanChatId = typeof chatId === 'string' ? normalizeChatId(chatId) : ''
    if (!cleanBotId || cleanBotId.toLowerCase() === 'worker' || !cleanChatId) {
      throw new InboxRpcError(
        'invalid_params',
        '该节点暂无可跳转的具体子会话记录，无法精准打开。'
      )
    }
    await initializeState()
    const targetEnvironment =
      environment !== undefined
        ? normalizeEnvironmentSelector(environment)
        : resolveSnapshotEnvironmentForChat(cleanBotId, cleanChatId) ??
          uniqueRemoteEnvByBotId.get(cleanBotId) ??
          null
    const effectiveOpenEnv = resolveEffectiveEnvironment(
      targetEnvironment,
      currentSettings.targetEnvironment
    )
    const env = await runOrcaJson<{ focused?: boolean; focus?: { navigated?: boolean } }>(
      cliRunner,
      withEnvironmentArgs(
        ['bot', 'chats', 'open', cleanChatId, '--bot', cleanBotId, '--focus', '--json'],
        effectiveOpenEnv
      ),
      { timeoutMs: pollCliTimeoutMs, signal }
    )
    if (!env.ok) {
      throw new InboxRpcError(
        'unavailable',
        '原具体子会话已失效或不可用，未自动切换至默认会话，请检查该 Bot 会话列表。'
      )
    }
    const isRemote = Boolean(effectiveOpenEnv)
    const didFocus = env.result?.focused !== false && env.result?.focus?.navigated !== false
    if (isRemote && !didFocus) {
      return {
        ok: true as const,
        focused: false,
        notice: '已在远端环境恢复该会话，Orca 暂不支持跨机聚焦本地窗口。'
      }
    }
    return { ok: true as const, ...(didFocus ? {} : { focused: false }) }
  }

  const focusWorker = async (
    input: FocusWorkerInput,
    signal: AbortSignal
  ): Promise<FocusWorkerResult> => {
    const terminalHandle =
      typeof input?.terminalHandle === 'string' ? input.terminalHandle.trim() : ''
    const worktreeId = typeof input?.worktreeId === 'string' ? input.worktreeId.trim() : ''
    const workspaceKind = input?.workspaceKind

    if (terminalHandle) {
      try {
        const termEnv = await runTargetOrcaJson<{ focus?: { navigated?: boolean } }>(
          ['terminal', 'switch', '--terminal', terminalHandle, '--json'],
          { timeoutMs: pollCliTimeoutMs, signal }
        )
        if (termEnv.ok && termEnv.result?.focus?.navigated !== false) {
          return { ok: true, method: 'terminal' }
        }
      } catch (err) {
        if (disposed || lifecycleController.signal.aborted || signal.aborted) {
          throw err
        }
      }
    }

    if (worktreeId && workspaceKind === 'worktree') {
      const wtEnv = await runTargetOrcaJson<unknown>(
        ['worktree', 'activate', '--worktree', worktreeId, '--json'],
        { timeoutMs: pollCliTimeoutMs, signal }
      )
      if (wtEnv.ok) {
        return { ok: true, method: 'worktree' }
      }
      throw new InboxRpcError(
        'unavailable',
        '目标 Worktree 已清理或不可用，无法激活。'
      )
    }

    if (workspaceKind === 'folder-workspace') {
      throw new InboxRpcError(
        'unavailable',
        terminalHandle
          ? '当前文件夹工作区 Worker 的终端句柄已失效或未就绪，且文件夹工作区暂不支持 CLI 激活，请在 Orca 侧边栏手动打开。'
          : '当前 Worker 运行在文件夹工作区且暂无可聚焦终端句柄，请在 Orca 侧边栏手动打开。'
      )
    }

    throw new InboxRpcError(
      'unavailable',
      '当前 Worker 暂无可聚焦终端句柄或可激活的 Worktree，请在 Orca 侧边栏手动打开。'
    )
  }

  const openInboxPanel = async (signal: AbortSignal): Promise<void> => {
    if (isCheckMode) {
      return
    }
    try {
      if (!cachedPluginKey) {
        const listEnv = await runLocalOrcaJson<PluginListResult>(
          ['plugin', 'list', '--json'],
          { timeoutMs: pollCliTimeoutMs, signal }
        )
        if (listEnv.ok) {
          const match = (listEnv.result?.plugins ?? []).find((p) =>
            p.panels?.some((panel) => panel?.id === PANEL_ID)
          )
          if (typeof match?.pluginKey === 'string' && match.pluginKey.trim()) {
            cachedPluginKey = match.pluginKey.trim()
          }
        }
      }
      if (cachedPluginKey) {
        const openEnv = await runLocalOrcaJson<unknown>(
          ['plugin', 'open', cachedPluginKey, '--panel', PANEL_ID, '--json'],
          { timeoutMs: pollCliTimeoutMs, signal }
        )
        if (!openEnv.ok && openEnv.error.code !== 'no_workspace') {
          orca.log(`needs-you-inbox: plugin open failed (${openEnv.error.code ?? 'unknown'})`)
        }
      }
    } catch (err) {
      orca.log(`needs-you-inbox: plugin open error (${shortErrorForLog(err)})`)
    } finally {
      if (!disposed) {
        triggerBackgroundPoll({ forceFull: false, reason: 'panel_open' })
      }
    }
  }

  const getBotAvatars = async (input?: GetBotAvatarsInput): Promise<GetBotAvatarsResult> => {
    await initializeState()
    if (isRemoteTargetEnvironment(currentSettings.targetEnvironment)) {
      return { avatars: {} }
    }
    const requestedIds =
      Array.isArray(input?.botIds) && input.botIds.length > 0
        ? new Set(
            input.botIds
              .map((id) => (typeof id === 'string' ? id.trim() : ''))
              .filter((id) => Boolean(id && id.toLowerCase() !== 'worker'))
          )
        : null
    if (requestedIds !== null && requestedIds.size === 0) {
      return { avatars: {} }
    }

    let dirents: fs.Dirent[]
    try {
      dirents = await fs.readdir(botsRootDir, { withFileTypes: true })
    } catch {
      return { avatars: {} }
    }

    const botDirs = dirents.filter((d) => d.isDirectory())
    const loaded = await mapWithConcurrency(botDirs, AVATAR_CONCURRENCY, async (dirent) => {
      if (disposed || lifecycleController.signal.aborted) {
        return null
      }
      const dirPath = path.join(botsRootDir, dirent.name)
      const botJsonPath = path.join(dirPath, 'bot.json')
      let botId = ''
      try {
        const rawJson = await fs.readFile(botJsonPath, 'utf8')
        const parsed = JSON.parse(rawJson) as { id?: unknown }
        botId = typeof parsed?.id === 'string' ? parsed.id.trim() : ''
      } catch {
        return null
      }
      if (!botId) {
        return null
      }
      if (requestedIds && !requestedIds.has(botId)) {
        return null
      }

      const avatarPath = path.join(dirPath, 'avatar.png')
      let st: Awaited<ReturnType<typeof fs.stat>>
      try {
        st = await fs.stat(avatarPath)
      } catch {
        return null
      }
      if (!st.isFile() || st.size <= 0) {
        return null
      }

      const cached = avatarMemoryCache.get(avatarPath)
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return { botId, dataUri: cached.dataUri }
      }

      let pngBytes: ReturnType<typeof Buffer.from> | null = null
      if (st.size > AVATAR_THUMBNAIL_THRESHOLD_BYTES && avatarThumbnailer) {
        const tmpFile = path.join(
          os.tmpdir(),
          `orca-ny-avatar-${process.pid}-${Date.now()}-${++avatarTempCounter}.png`
        )
        try {
          await avatarThumbnailer(avatarPath, tmpFile)
          const thumbBuf = await fs.readFile(tmpFile)
          if (isValidPngBuffer(thumbBuf)) {
            pngBytes = thumbBuf
          }
        } catch {
          // Graceful fallback to original file below
        } finally {
          await fs.unlink(tmpFile).catch(() => {})
        }
      }

      if (!pngBytes && st.size <= AVATAR_MAX_FALLBACK_BYTES) {
        try {
          const rawBuf = await fs.readFile(avatarPath)
          if (isValidPngBuffer(rawBuf)) {
            pngBytes = rawBuf
          }
        } catch {
          return null
        }
      }

      if (!pngBytes) {
        return null
      }

      const dataUri = `data:image/png;base64,${pngBytes.toString('base64')}`
      avatarMemoryCache.set(avatarPath, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        dataUri
      })
      return { botId, dataUri }
    })

    const avatars: Record<string, string> = {}
    for (const item of loaded) {
      if (item) {
        avatars[item.botId] = item.dataUri
      }
    }
    return { avatars }
  }

  // Register panel RPC handlers (all outputs strictly sanitized to plain JSON values).
  disposables.push(
    orca.panels.handle('inbox.getState', async (input) => {
      markPanelActive()
      const supportsWaitingZone = input?.supportsWaitingZone === true
      try {
        if (!disposed) {
          await initializeState()
        }
        return formatSnapshotForClient(currentSnapshot, supportsWaitingZone)
      } catch (err) {
        orca.log(`needs-you-inbox: getState fallback (${shortErrorForLog(err)})`)
        return formatSnapshotForClient(
          ensureSafeInboxSnapshot(
            {
              ...(currentSnapshot && typeof currentSnapshot === 'object' ? currentSnapshot : {}),
              pollError: currentSnapshot?.pollError ?? toUserErrorMessage(err)
            },
            currentSettings
          ),
          supportsWaitingZone
        )
      }
    })
  )

  disposables.push(
    orca.panels.handle('inbox.refresh', async (input) => {
      markPanelActive()
      const supportsWaitingZone = input?.supportsWaitingZone === true
      const snap = await pollOnce({ forceFull: true, reason: 'manual' })
      return formatSnapshotForClient(snap, supportsWaitingZone)
    })
  )

  disposables.push(
    orca.panels.handle('inbox.reportPanelActivity', async (input: PanelActivityInput): Promise<PanelActivityResult> => {
      const nowMs = now()
      const prevAgg = getAggregatedPanelActivity(nowMs)
      const nextVisible = input?.visible !== false
      const interactionTs =
        typeof input?.lastInteractionAt === 'number' && Number.isFinite(input.lastInteractionAt)
          ? input.lastInteractionAt
          : nowMs
      const panelId =
        typeof input?.panelId === 'string' && input.panelId.trim()
          ? input.panelId.trim()
          : '__default__'

      hasRegisteredPanelLease = true
      if (nextVisible) {
        panelLeases.set(panelId, {
          visible: true,
          updatedAt: nowMs,
          lastInteractionAt: interactionTs,
          expiresAt: nowMs + panelLeaseTtlMs
        })
        fallbackPanelVisible = true
        if (interactionTs > lastPanelInteractionAt) {
          lastPanelInteractionAt = interactionTs
        }
      } else {
        // Delete hidden panel lease immediately so closed/hidden panel IDs never accumulate in memory.
        panelLeases.delete(panelId)
        if (panelId === '__default__') {
          fallbackPanelVisible = false
        }
      }

      const nextAgg = getAggregatedPanelActivity(nowMs)
      if (!disposed && !isCheckMode) {
        if (!prevAgg.visible && nextAgg.visible) {
          const baseMs = currentSettings.pollIntervalSeconds * 1000
          const lastSynced = currentSnapshot.lastSyncedAt ?? 0
          if (nowMs - lastSynced >= baseMs && !pollScheduler.isInFlight()) {
            triggerBackgroundPoll({ forceFull: false, reason: 'panel_open' })
          } else {
            reconcilePollTimerOnActivity()
          }
        } else {
          // Only pull deadline earlier; never defer an already-scheduled poll on user activity.
          reconcilePollTimerOnActivity()
        }
      }
      return sanitizeJsonValue({
        ok: true as const,
        effectivePollIntervalMs: getEffectiveNextPollDelayMs()
      })
    })
  )

  disposables.push(
    orca.panels.handle('inbox.submitReply', async (input, context) => {
      const res = await submitReply(input, context.signal)
      return sanitizeJsonValue({
        ...res,
        snapshot: formatSnapshotForClient(res.snapshot, false)
      })
    })
  )

  disposables.push(
    orca.panels.handle('inbox.openChat', async (input, context) => {
      return sanitizeJsonValue(
        await openChat(input.botId, input.chatId, input.environment, context.signal)
      )
    })
  )

  disposables.push(
    orca.panels.handle('inbox.focusWorker', async (input, context) => {
      return sanitizeJsonValue(await focusWorker(input, context.signal))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.getBotAvatars', async (input) => {
      return sanitizeJsonValue(await getBotAvatars(input))
    })
  )

  const setPollInterval = async (input: SetPollIntervalInput): Promise<SetPollIntervalResult> => {
    const nextSec = input?.pollIntervalSeconds
    if (!isValidPollInterval(nextSec)) {
      throw new InboxRpcError(
        'invalid_params',
        `不支持的刷新间隔：${String(nextSec)}（可选值：${VALID_POLL_INTERVALS.join(', ')} 秒）。`
      )
    }
    await initializeState()
    await orca.settings.set('pollIntervalSeconds', nextSec)
    await withStateLock(async () => {
      if (disposed) {
        return
      }
      currentSettings = {
        ...currentSettings,
        pollIntervalSeconds: nextSec
      }
      currentSnapshot = ensureSafeInboxSnapshot(
        {
          ...currentSnapshot,
          pollIntervalSeconds: nextSec
        },
        currentSettings
      )
      await persistCachedSnapshot(currentSettings.targetEnvironment, currentSnapshot)
      safePostSnapshot(currentSnapshot)
    })
    scheduleNextPoll()
    return sanitizeJsonValue({
      ok: true,
      pollIntervalSeconds: nextSec,
      snapshot: ensureSafeInboxSnapshot(currentSnapshot, currentSettings)
    })
  }

  const setColorTheme = async (input: SetColorThemeInput): Promise<SetColorThemeResult> => {
    const rawTheme = input?.colorTheme
    const nextTheme = normalizeColorTheme(rawTheme)
    if (!nextTheme) {
      throw new InboxRpcError(
        'invalid_params',
        `不支持的配色主题：${String(rawTheme)}（可选值：${VALID_COLOR_THEMES.join(', ')}）。`
      )
    }
    await initializeState()
    await orca.settings.set('colorTheme', nextTheme)
    await withStateLock(async () => {
      if (disposed) {
        return
      }
      currentSettings = {
        ...currentSettings,
        colorTheme: nextTheme
      }
      currentSnapshot = ensureSafeInboxSnapshot(
        {
          ...currentSnapshot,
          colorTheme: nextTheme
        },
        currentSettings
      )
      await persistCachedSnapshot(currentSettings.targetEnvironment, currentSnapshot)
      safePostSnapshot(currentSnapshot)
    })
    return sanitizeJsonValue({
      ok: true,
      colorTheme: nextTheme,
      snapshot: ensureSafeInboxSnapshot(currentSnapshot, currentSettings)
    })
  }

  const markCompletedRead = async (
    input?: MarkCompletedReadInput
  ): Promise<MarkCompletedReadResult> => {
    await initializeState()
    const markAll = input?.all === true
    const pipelineKeys = Array.isArray(input?.pipelineKeys)
      ? input.pipelineKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : []

    let markedCount = 0
    let unreadCompletedCount = 0

    await withStateLock(async () => {
      if (disposed) {
        return
      }
      const targetEnv = currentSettings.targetEnvironment
      const storedWatermarks = mergeWatermarks(
        latestCompletedReadWatermarks ??
          parseCompletedReadWatermarks(
            await safeStorageGet(storageKeyFor(STORAGE_KEY_COMPLETED_READ, targetEnv))
          ),
        dirtyWatermarksByEnv.get(targetEnv)
      )
      const applied = applyMarkCompletedRead({
        completedPipelines: currentSnapshot.completedPipelines ?? [],
        watermarks: storedWatermarks,
        pipelineKeys,
        all: markAll,
        nowMs: now()
      })
      latestCompletedReadWatermarks = applied.watermarks
      markedCount = applied.markedCount
      unreadCompletedCount = applied.unreadCompletedCount
      const budgetedReadMap = enforceRecordStorageBudget(
        applied.watermarks.seenByPipeline ?? {},
        (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0),
        storageBudgetBytes - 256
      )
      const budgetedWm: CompletedReadWatermarks = {
        ...applied.watermarks,
        seenByPipeline: budgetedReadMap
      }
      const wroteWm = await safeStorageSet(
        storageKeyFor(STORAGE_KEY_COMPLETED_READ, targetEnv),
        budgetedWm as unknown as JsonValue,
        { bypassBackoff: true }
      )
      if (wroteWm) {
        dirtyWatermarksByEnv.delete(targetEnv)
      } else {
        dirtyWatermarksByEnv.set(targetEnv, budgetedWm)
      }
      currentSnapshot = ensureSafeInboxSnapshot(
        {
          ...currentSnapshot,
          completedPipelines: applied.pipelines,
          unreadCompletedCount: applied.unreadCompletedCount
        },
        currentSettings
      )
      await persistCachedSnapshot(targetEnv, currentSnapshot)
      safePostSnapshot(currentSnapshot)
    })

    return sanitizeJsonValue({
      ok: true,
      markedCount,
      unreadCompletedCount,
      snapshot: ensureSafeInboxSnapshot(currentSnapshot, currentSettings)
    })
  }

  const setTargetEnvironment = async (
    input: SetTargetEnvironmentInput
  ): Promise<SetTargetEnvironmentResult> => {
    if (!input || typeof input.targetEnvironment !== 'string') {
      throw new InboxRpcError('invalid_params', '缺少有效的目标环境标识 targetEnvironment。')
    }
    await initializeState()
    const nextTargetEnv = normalizeTargetEnvironment(input.targetEnvironment)
    await orca.settings.set('targetEnvironment', nextTargetEnv)
    const nextSettings: PluginSettingsValues = {
      ...currentSettings,
      targetEnvironment: nextTargetEnv
    }
    await switchActiveEnvironmentState(nextSettings)
    const refreshed = isCheckMode
      ? currentSnapshot
      : await pollOnce({ forceFull: true, reason: 'env_switch' })
    return sanitizeJsonValue({
      ok: true,
      targetEnvironment: nextTargetEnv,
      isRemoteEnvironment: isRemoteTargetEnvironment(nextTargetEnv),
      snapshot: ensureSafeInboxSnapshot(refreshed, currentSettings)
    })
  }

  const findTargetByPipelineKey = (pipelineKey: string): TokenPipelineTarget | null => {
    const cached = pipelineTargetsByKey.get(pipelineKey)
    if (cached) {
      return cached
    }
    const item = currentSnapshot.items.find(
      (it) => (it.pipelineKey ?? `needs:${it.uid}`) === pipelineKey
    )
    if (item) {
      return buildPipelineTarget({
        pipelineKey,
        taskKey: item.taskKey ?? null,
        title: item.title,
        isCompleted: false,
        relayChain: item.relayChain ?? [],
        workerPods: item.workerPods ?? [],
        updatedAt: item.updatedAt,
        itemChatId: item.chatId,
        itemIsHomeChat: item.isHomeChat
      })
    }
    const active = currentSnapshot.activePipelines.find((p) => p.pipelineKey === pipelineKey)
    if (active) {
      return buildPipelineTarget({
        pipelineKey,
        taskKey: active.taskKey,
        title: active.title,
        isCompleted: false,
        relayChain: active.relayChain ?? [],
        workerPods: active.workerPods ?? [],
        updatedAt: active.updatedAt
      })
    }
    const waiting = (currentSnapshot.waitingPipelines ?? []).find(
      (p) => p.pipelineKey === pipelineKey
    )
    if (waiting) {
      return buildPipelineTarget({
        pipelineKey,
        taskKey: waiting.taskKey,
        title: waiting.title,
        isCompleted: false,
        relayChain: waiting.relayChain ?? [],
        workerPods: waiting.workerPods ?? [],
        updatedAt: waiting.updatedAt
      })
    }
    const completed = (currentSnapshot.completedPipelines ?? []).find(
      (p) => p.pipelineKey === pipelineKey
    )
    if (completed) {
      return buildPipelineTarget({
        pipelineKey,
        taskKey: completed.taskKey,
        title: completed.title,
        isCompleted: true,
        relayChain: completed.relayChain ?? [],
        workerPods: [],
        updatedAt: completed.updatedAt
      })
    }
    return null
  }

  const syncSnapshotBadgeFromDetail = (
    pKey: string,
    freshBadge: PipelineTokenBadgeSummary
  ): void => {
    const freshSig = buildTokenBadgeSignature(freshBadge)
    let changed = false
    const nextItems = currentSnapshot.items.map((item) => {
      const k = item.pipelineKey ?? `needs:${item.uid}`
      if (k === pKey && buildTokenBadgeSignature(item.tokenBadge) !== freshSig) {
        changed = true
        return { ...item, tokenBadge: freshBadge }
      }
      return item
    })
    const nextActive = currentSnapshot.activePipelines.map((pipe) => {
      if (pipe.pipelineKey === pKey && buildTokenBadgeSignature(pipe.tokenBadge) !== freshSig) {
        changed = true
        return { ...pipe, tokenBadge: freshBadge }
      }
      return pipe
    })
    const nextWaiting = (currentSnapshot.waitingPipelines ?? []).map((pipe) => {
      if (pipe.pipelineKey === pKey && buildTokenBadgeSignature(pipe.tokenBadge) !== freshSig) {
        changed = true
        return { ...pipe, tokenBadge: freshBadge }
      }
      return pipe
    })
    const nextCompleted = (currentSnapshot.completedPipelines ?? []).map((pipe) => {
      if (pipe.pipelineKey === pKey && buildTokenBadgeSignature(pipe.tokenBadge) !== freshSig) {
        changed = true
        return { ...pipe, tokenBadge: freshBadge }
      }
      return pipe
    })
    if (changed) {
      currentSnapshot = ensureSafeInboxSnapshot(
        {
          ...currentSnapshot,
          items: nextItems,
          activePipelines: nextActive,
          waitingPipelines: nextWaiting,
          completedPipelines: nextCompleted
        },
        currentSettings
      )
      safePostSnapshot(currentSnapshot)
    }
  }

  const getTokenDiagnosis = async (
    input: GetTokenDiagnosisInput
  ): Promise<PipelineTokenDiagnosisDetail> => {
    const pKey = typeof input?.pipelineKey === 'string' ? input.pipelineKey.trim() : ''
    if (!pKey) {
      throw new InboxRpcError('invalid_params', '缺少有效的任务链标识 pipelineKey。')
    }
    await initializeState()
    if (isRemoteTargetEnvironment(currentSettings.targetEnvironment)) {
      const envName = resolveTargetEnvironmentDisplayName(
        currentSettings.targetEnvironment,
        availableEnvironments
      )
      const matchedItem = currentSnapshot.items.find(
        (it) => (it.pipelineKey ?? `needs:${it.uid}`) === pKey
      )
      const matchedActive = currentSnapshot.activePipelines.find((p) => p.pipelineKey === pKey)
      const matchedCompleted = (currentSnapshot.completedPipelines ?? []).find(
        (p) => p.pipelineKey === pKey
      )
      const title =
        matchedItem?.title ?? matchedActive?.title ?? matchedCompleted?.title ?? pKey
      const taskKey =
        matchedItem?.taskKey ?? matchedActive?.taskKey ?? matchedCompleted?.taskKey ?? null
      return {
        pipelineKey: pKey,
        taskKey,
        title,
        badge: buildRemoteUnsupportedBadge(pKey),
        sources: [],
        cacheHitCount: 0,
        totalSessionsCount: 0,
        degradedNodes: [],
        nodeCallsBreakdown: [],
        cacheBreakpoints: [],
        spikes: [],
        nodeModels: [],
        optimizationPrompt: '',
        diagnosticRules: [],
        remoteUnsupported: true,
        remoteEnvironmentName: envName,
        remoteUnsupportedReason: buildRemoteTokenUnsupportedMessage(envName)
      }
    }
    const target = findTargetByPipelineKey(pKey)
    if (!target) {
      throw new InboxRpcError('unavailable', '未找到该任务链上下文，请刷新收件箱后重试。')
    }
    const detail = await tokenEngine.diagnosePipeline(
      target,
      Array.from(pipelineTargetsByKey.values())
    )
    diagnosedDetailByKey.set(pKey, detail)
    syncSnapshotBadgeFromDetail(pKey, detail.badge)
    return detail
  }

  const copyDiagnosticPrompt = async (
    input: CopyDiagnosticPromptInput
  ): Promise<CopyDiagnosticPromptResult> => {
    const pKey = typeof input?.pipelineKey === 'string' ? input.pipelineKey.trim() : ''
    if (!pKey) {
      throw new InboxRpcError('invalid_params', '缺少有效的任务链标识 pipelineKey。')
    }
    let promptText = typeof input?.text === 'string' ? input.text.trim() : ''
    if (!promptText) {
      const existing = diagnosedDetailByKey.get(pKey)
      if (existing) {
        promptText = existing.optimizationPrompt
      } else {
        const detail = await getTokenDiagnosis({ pipelineKey: pKey })
        promptText = detail.optimizationPrompt
      }
    }
    if (promptText.length > 6000) {
      promptText = promptText.slice(0, 6000)
    }
    if (!promptText) {
      throw new InboxRpcError('unavailable', '暂无可复制的诊断优化 Prompt。')
    }
    await clipboardWriter(promptText)
    return { ok: true }
  }

  const assertSameEnvironmentEpoch = (expectedEpoch: number, expectedEnv: string): void => {
    if (expectedEpoch !== envEpoch || currentSettings.targetEnvironment !== expectedEnv) {
      throw new InboxRpcError('conflict', '目标环境已切换，当前操作已取消，请在新环境中重试。')
    }
  }

  const launchOptimizationChat = async (
    input: LaunchOptimizationChatInput,
    signal: AbortSignal
  ): Promise<LaunchOptimizationChatResult> => {
    const pKey = typeof input?.pipelineKey === 'string' ? input.pipelineKey.trim() : ''
    if (!pKey) {
      throw new InboxRpcError('invalid_params', '缺少有效的任务链标识 pipelineKey。')
    }
    await initializeState()
    const requestEnv = currentSettings.targetEnvironment
    const requestEpoch = envEpoch
    if (isRemoteTargetEnvironment(requestEnv)) {
      const envName = resolveTargetEnvironmentDisplayName(requestEnv, availableEnvironments)
      throw new InboxRpcError('unavailable', buildRemoteTokenUnsupportedMessage(envName))
    }
    const target = findTargetByPipelineKey(pKey)
    if (!target) {
      throw new InboxRpcError('unavailable', '未找到该任务链上下文，请刷新后重试。')
    }

    const detail = diagnosedDetailByKey.get(pKey) ?? (await getTokenDiagnosis({ pipelineKey: pKey }))
    assertSameEnvironmentEpoch(requestEpoch, requestEnv)
    const launchCtx = await tokenEngine.resolveLaunchContext(target)
    assertSameEnvironmentEpoch(requestEpoch, requestEnv)

    let selectedAgentId = ''
    try {
      const installedEnv = await runTargetOrcaJson<{
        agents?: Array<{ id?: unknown; default?: unknown }>
      }>(['agent', 'installed', '--json'], {
        timeoutMs: pollCliTimeoutMs,
        signal,
        environment: requestEnv
      })
      if (installedEnv.ok && Array.isArray(installedEnv.result?.agents)) {
        const validAgents = installedEnv.result.agents.filter(
          (a): a is { id: string; default?: unknown } =>
            Boolean(a && typeof a.id === 'string' && a.id.trim())
        )
        const defaultAgent = validAgents.find((a) => a.default === true)
        if (defaultAgent) {
          selectedAgentId = defaultAgent.id.trim()
        } else if (launchCtx.primaryProvider) {
          const matched = validAgents.find(
            (a) => a.id.trim().toLowerCase() === launchCtx.primaryProvider!.toLowerCase()
          )
          if (matched) {
            selectedAgentId = matched.id.trim()
          }
        }
        if (!selectedAgentId && validAgents[0]) {
          selectedAgentId = validAgents[0].id.trim()
        }
      }
    } catch {
      // Fallback safely below
    }
    if (!selectedAgentId) {
      selectedAgentId = launchCtx.primaryProvider || 'antigravity'
    }

    const buildLaunchArgs = (worktreeSel: string | null): string[] => {
      const a: string[] = ['agent', 'launch', '--agent', selectedAgentId]
      if (worktreeSel) {
        a.push('--worktree', worktreeSel)
      }
      a.push('--surface', 'chat', '--focus', '--prompt', detail.optimizationPrompt, '--json')
      return a
    }

    let finalWorktreeSelector: string | null = launchCtx.worktreeSelector
    let lastErrorMsg = ''

    const tryLaunchOnce = async (worktreeSel: string | null): Promise<boolean> => {
      assertSameEnvironmentEpoch(requestEpoch, requestEnv)
      try {
        const launchEnv = await runTargetOrcaJson<unknown>(buildLaunchArgs(worktreeSel), {
          timeoutMs: SEND_CLI_TIMEOUT_MS,
          signal,
          environment: requestEnv
        })
        if (launchEnv.ok) {
          finalWorktreeSelector = worktreeSel
          return true
        }
        lastErrorMsg = launchEnv.error.message || launchEnv.error.code || ''
        return false
      } catch (err) {
        if (
          disposed ||
          lifecycleController.signal.aborted ||
          signal.aborted ||
          (err instanceof InboxRpcError && (err.code === 'unavailable' || err.code === 'conflict'))
        ) {
          throw err
        }
        lastErrorMsg = err instanceof Error ? err.message : String(err)
        return false
      }
    }

    let launched = await tryLaunchOnce(launchCtx.worktreeSelector)
    if (!launched && launchCtx.worktreeSelector) {
      orca.log(
        `needs-you-inbox: launchOptimizationChat with --worktree failed (${lastErrorMsg || 'unknown'}), retrying without --worktree`
      )
      launched = await tryLaunchOnce(null)
    }

    if (!launched) {
      throw new InboxRpcError(
        'action_failed',
        lastErrorMsg || '启动独立分析 Chat 失败，请点击「复制优化 Prompt」手动分析。'
      )
    }
    return {
      ok: true,
      agentId: selectedAgentId,
      worktreeSelector: finalWorktreeSelector
    }
  }

  type InternalRegisteredRepo = RegisteredRepoOption & {
    remoteSlugs: string[]
  }

  const listRegisteredLocalRepos = async (
    signal?: AbortSignal,
    targetEnv: string = currentSettings.targetEnvironment
  ): Promise<InternalRegisteredRepo[]> => {
    try {
      const isRemote = isRemoteTargetEnvironment(targetEnv)
      const env = await runTargetOrcaJson<
        | {
            repos?: Array<Record<string, unknown>>
          }
        | Array<Record<string, unknown>>
      >(['repo', 'list', '--json'], {
        timeoutMs: pollCliTimeoutMs,
        signal,
        environment: targetEnv
      })
      if (!env.ok || !env.result) {
        return []
      }
      const rawList = Array.isArray(env.result)
        ? env.result
        : Array.isArray(env.result.repos)
          ? env.result.repos
          : []
      const seenIds = new Set<string>()
      const seenPaths = new Set<string>()
      const out: InternalRegisteredRepo[] = []

      for (const raw of rawList) {
        if (!raw || typeof raw !== 'object') continue
        const repoId = typeof raw.id === 'string' ? raw.id.trim() : ''
        const rawPath = typeof raw.path === 'string' ? raw.path.trim() : ''
        if (!repoId || !rawPath || seenIds.has(repoId)) {
          continue
        }
        let resolvedRepoPath: string
        if (isRemote) {
          resolvedRepoPath = rawPath
        } else {
          if (!path.isAbsolute(rawPath)) {
            continue
          }
          try {
            resolvedRepoPath = await fs.realpath(path.resolve(rawPath))
            const st = await fs.stat(resolvedRepoPath)
            if (!st.isDirectory()) continue
          } catch {
            continue
          }
        }
        if (seenPaths.has(resolvedRepoPath)) {
          continue
        }
        seenIds.add(repoId)
        seenPaths.add(resolvedRepoPath)

        const rawName = typeof raw.displayName === 'string' ? raw.displayName.trim() : ''
        const displayName = rawName || path.posix.basename(resolvedRepoPath.replace(/\\/g, '/')) || repoId
        const remoteSlugs: string[] = []
        const remoteObj =
          raw.gitRemoteIdentity && typeof raw.gitRemoteIdentity === 'object'
            ? (raw.gitRemoteIdentity as Record<string, unknown>)
            : null
        if (remoteObj) {
          const owner = typeof remoteObj.owner === 'string' ? remoteObj.owner.trim() : ''
          const repoName = typeof remoteObj.repo === 'string' ? remoteObj.repo.trim() : ''
          const slug = typeof remoteObj.slug === 'string' ? remoteObj.slug.trim() : ''
          if (owner && repoName) {
            remoteSlugs.push(`${owner}/${repoName}`.toLowerCase())
          }
          if (slug) {
            remoteSlugs.push(slug.toLowerCase())
          }
        }
        out.push({
          repoId,
          displayName,
          repoPath: resolvedRepoPath,
          remoteSlugs
        })
      }
      return out
    } catch {
      return []
    }
  }

  const collectExternalLinksForPipeline = (pipelineKey: string): InboxExternalLink[] => {
    const links: InboxExternalLink[] = []
    const item = currentSnapshot.items.find(
      (it) => (it.pipelineKey ?? `needs:${it.uid}`) === pipelineKey
    )
    if (item) {
      links.push(...(item.externalLinks ?? []))
      for (const n of item.relayChain ?? []) {
        links.push(...(n.links ?? []))
      }
    }
    const active = currentSnapshot.activePipelines.find((p) => p.pipelineKey === pipelineKey)
    if (active) {
      links.push(...(active.externalLinks ?? []))
      for (const n of active.relayChain ?? []) {
        links.push(...(n.links ?? []))
      }
    }
    const waiting = (currentSnapshot.waitingPipelines ?? []).find(
      (p) => p.pipelineKey === pipelineKey
    )
    if (waiting) {
      links.push(...(waiting.externalLinks ?? []))
      for (const n of waiting.relayChain ?? []) {
        links.push(...(n.links ?? []))
      }
    }
    const completed = (currentSnapshot.completedPipelines ?? []).find(
      (p) => p.pipelineKey === pipelineKey
    )
    if (completed) {
      links.push(...(completed.externalLinks ?? []))
      for (const n of completed.relayChain ?? []) {
        links.push(...(n.links ?? []))
      }
    }
    return links
  }

  const inferTargetRepoIdForPipeline = async (
    pipelineKey: string,
    repos: readonly InternalRegisteredRepo[],
    signal?: AbortSignal,
    targetEnv: string = currentSettings.targetEnvironment
  ): Promise<string | null> => {
    if (repos.length === 0) {
      return null
    }
    const repoById = new Map(repos.map((r) => [r.repoId, r]))
    const target = findTargetByPipelineKey(pipelineKey)
    if (!target) {
      return repos[0]?.repoId ?? null
    }

    const candidateWorktreeIds = new Set<string>()
    const candidateDirs = new Set<string>()

    for (const pod of target.workerPods) {
      if (pod.worktreeId) {
        candidateWorktreeIds.add(pod.worktreeId)
      }
    }
    for (const node of target.relayChain) {
      for (const pod of node.workerPods ?? []) {
        if (pod.worktreeId) {
          candidateWorktreeIds.add(pod.worktreeId)
        }
      }
    }

    // Tier 1: Direct `<repoId>::<path>` worktreeId prefix match
    for (const wtId of candidateWorktreeIds) {
      const sepIdx = wtId.indexOf('::')
      if (sepIdx > 0) {
        const prefixRepoId = wtId.slice(0, sepIdx).trim()
        const rightPath = wtId.slice(sepIdx + 2).trim()
        if (repoById.has(prefixRepoId)) {
          return prefixRepoId
        }
        if (rightPath && path.isAbsolute(rightPath)) {
          candidateDirs.add(rightPath)
        }
      }
    }

    for (const sel of target.worktreeSelectors ?? []) {
      const raw = sel.startsWith('path:') ? sel.slice(5).trim() : sel.trim()
      if (raw && path.isAbsolute(raw)) {
        candidateDirs.add(raw)
      }
    }

    const isRemote = isRemoteTargetEnvironment(targetEnv)
    if (!isRemote) {
      try {
        const launchCtx = await tokenEngine.resolveLaunchContext(target)
        if (launchCtx.worktreeSelector?.startsWith('path:')) {
          const dir = launchCtx.worktreeSelector.slice(5).trim()
          if (dir && path.isAbsolute(dir)) {
            candidateDirs.add(dir)
          }
        }
      } catch {
        // ignore
      }
    }

    // Resolve realpaths for candidate directories
    const resolvedDirs: string[] = []
    for (const d of candidateDirs) {
      if (isRemote) {
        resolvedDirs.push(d)
      } else {
        try {
          resolvedDirs.push(await fs.realpath(path.resolve(d)))
        } catch {
          resolvedDirs.push(path.resolve(d))
        }
      }
    }

    // Tier 2a: Direct directory or subdirectory match against registered repo roots
    for (const dir of resolvedDirs) {
      for (const repo of repos) {
        if (
          dir === repo.repoPath ||
          dir.startsWith(`${repo.repoPath}${path.sep}`) ||
          dir.startsWith(`${repo.repoPath}/`)
        ) {
          return repo.repoId
        }
      }
    }

    // Tier 2b: Match via `orca worktree list --json` repoId mapping
    if (candidateWorktreeIds.size > 0 || resolvedDirs.length > 0) {
      try {
        const wtEnv = await runTargetOrcaJson<{ worktrees?: Array<Record<string, unknown>> }>(
          ['worktree', 'list', '--json'],
          { timeoutMs: pollCliTimeoutMs, signal, environment: targetEnv }
        )
        if (wtEnv.ok && Array.isArray(wtEnv.result?.worktrees)) {
          for (const wt of wtEnv.result.worktrees) {
            if (!wt || typeof wt !== 'object') continue
            const wtId = typeof wt.id === 'string' ? wt.id.trim() : ''
            const wtRepoId = typeof wt.repoId === 'string' ? wt.repoId.trim() : ''
            const wtPath = typeof wt.path === 'string' ? wt.path.trim() : ''
            if (!wtRepoId || !repoById.has(wtRepoId)) continue
            if (wtId && candidateWorktreeIds.has(wtId)) {
              return wtRepoId
            }
            if (wtPath) {
              const normWtPath = path.resolve(wtPath)
              if (resolvedDirs.some((d) => d === normWtPath || d === wtPath)) {
                return wtRepoId
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }

    // Tier 2c: Orca managed child worktree parent folder `<workspaces>/<repo-name>/<branch-dir>`
    for (const dir of resolvedDirs) {
      const parentBase = path.basename(path.dirname(dir)).toLowerCase()
      if (parentBase) {
        const parentMatches = repos.filter(
          (r) =>
            r.displayName.toLowerCase() === parentBase ||
            path.basename(r.repoPath).toLowerCase() === parentBase
        )
        if (parentMatches.length === 1) {
          return parentMatches[0].repoId
        }
      }
    }

    // Tier 3: External PR / Issue URL repo slug match
    const links = collectExternalLinksForPipeline(pipelineKey)
    for (const link of links) {
      const m = /^https?:\/\/[^/]+\/([^/]+)\/([^/#?]+)(?:\/|$)/i.exec(link.url)
      if (!m) continue
      const ownerRepo = `${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase()
      const repoOnly = m[2].replace(/\.git$/i, '').toLowerCase()
      const exactRemote = repos.find((r) => r.remoteSlugs.includes(ownerRepo))
      if (exactRemote) {
        return exactRemote.repoId
      }
      const nameMatches = repos.filter(
        (r) =>
          r.displayName.toLowerCase() === repoOnly ||
          path.basename(r.repoPath).toLowerCase() === repoOnly
      )
      if (nameMatches.length === 1) {
        return nameMatches[0].repoId
      }
    }

    return repos[0]?.repoId ?? null
  }

  const resolvePreferredAgentId = async (
    primaryProvider: string | null,
    signal?: AbortSignal,
    targetEnv: string = currentSettings.targetEnvironment
  ): Promise<string> => {
    let selectedAgentId = ''
    try {
      const installedEnv = await runTargetOrcaJson<{
        agents?: Array<{ id?: unknown; default?: unknown }>
      }>(['agent', 'installed', '--json'], {
        timeoutMs: pollCliTimeoutMs,
        signal,
        environment: targetEnv
      })
      if (installedEnv.ok && Array.isArray(installedEnv.result?.agents)) {
        const validAgents = installedEnv.result.agents.filter(
          (a): a is { id: string; default?: unknown } =>
            Boolean(a && typeof a.id === 'string' && a.id.trim())
        )
        const defaultAgent = validAgents.find((a) => a.default === true)
        if (defaultAgent) {
          selectedAgentId = defaultAgent.id.trim()
        } else if (primaryProvider) {
          const matched = validAgents.find(
            (a) => a.id.trim().toLowerCase() === primaryProvider.toLowerCase()
          )
          if (matched) {
            selectedAgentId = matched.id.trim()
          }
        }
        if (!selectedAgentId && validAgents[0]) {
          selectedAgentId = validAgents[0].id.trim()
        }
      }
    } catch {
      // Fallback safely below
    }
    return selectedAgentId || primaryProvider || 'antigravity'
  }

  const launchIndependentChatWithPrompt = async (params: {
    selectedAgentId: string
    preferredWorktreeSelector: string | null
    prompt: string
    logLabel: string
    signal: AbortSignal
    targetEnv: string
    expectedEnvEpoch: number
  }): Promise<{ worktreeSelector: string | null }> => {
    const buildArgs = (worktreeSel: string | null): string[] => {
      const a: string[] = ['agent', 'launch', '--agent', params.selectedAgentId]
      if (worktreeSel) {
        a.push('--worktree', worktreeSel)
      }
      a.push('--surface', 'chat', '--focus', '--prompt', params.prompt, '--json')
      return a
    }

    let finalWorktreeSelector: string | null = params.preferredWorktreeSelector
    let lastErrorMsg = ''

    const tryOnce = async (worktreeSel: string | null): Promise<boolean> => {
      assertSameEnvironmentEpoch(params.expectedEnvEpoch, params.targetEnv)
      try {
        const launchEnv = await runTargetOrcaJson<unknown>(buildArgs(worktreeSel), {
          timeoutMs: SEND_CLI_TIMEOUT_MS,
          signal: params.signal,
          environment: params.targetEnv
        })
        if (launchEnv.ok) {
          finalWorktreeSelector = worktreeSel
          return true
        }
        lastErrorMsg = launchEnv.error.message || launchEnv.error.code || ''
        return false
      } catch (err) {
        if (
          disposed ||
          lifecycleController.signal.aborted ||
          params.signal.aborted ||
          (err instanceof InboxRpcError && (err.code === 'unavailable' || err.code === 'conflict'))
        ) {
          throw err
        }
        lastErrorMsg = err instanceof Error ? err.message : String(err)
        return false
      }
    }

    let launched = await tryOnce(params.preferredWorktreeSelector)
    if (!launched && params.preferredWorktreeSelector) {
      orca.log(
        `needs-you-inbox: ${params.logLabel} with --worktree failed (${lastErrorMsg || 'unknown'}), retrying without --worktree`
      )
      launched = await tryOnce(null)
    }

    if (!launched) {
      throw new InboxRpcError(
        'action_failed',
        lastErrorMsg || '启动独立 Chat 会话失败，请点击「复制规则」手动粘贴合入。'
      )
    }

    return { worktreeSelector: finalWorktreeSelector }
  }

  const getAgentsMdContext = async (
    input: GetAgentsMdContextInput | undefined,
    signal?: AbortSignal
  ): Promise<GetAgentsMdContextResult> => {
    await initializeState()
    const requestEnv = currentSettings.targetEnvironment
    const isRemote = isRemoteTargetEnvironment(requestEnv)
    const internalRepos = await listRegisteredLocalRepos(signal, requestEnv)
    const repos: RegisteredRepoOption[] = internalRepos.map((r) => ({
      repoId: r.repoId,
      displayName: r.displayName,
      repoPath: r.repoPath
    }))

    const pKey = typeof input?.pipelineKey === 'string' ? input.pipelineKey.trim() : ''
    let inferredRepoId: string | null = repos[0]?.repoId ?? null
    let diagnosticRules: AgentsMdGuardrailRule[] = []

    if (pKey) {
      inferredRepoId = await inferTargetRepoIdForPipeline(pKey, internalRepos, signal, requestEnv)
      if (!isRemote) {
        const existingDetail = diagnosedDetailByKey.get(pKey)
        if (existingDetail) {
          diagnosticRules = Array.isArray(existingDetail.diagnosticRules)
            ? [...existingDetail.diagnosticRules]
            : deriveDiagnosticGuardrailRules(existingDetail)
        } else {
          const target = findTargetByPipelineKey(pKey)
          if (target) {
            try {
              const freshDetail = await tokenEngine.diagnosePipeline(
                target,
                Array.from(pipelineTargetsByKey.values())
              )
              diagnosedDetailByKey.set(pKey, freshDetail)
              diagnosticRules = Array.isArray(freshDetail.diagnosticRules)
                ? [...freshDetail.diagnosticRules]
                : deriveDiagnosticGuardrailRules(freshDetail)
            } catch {
              // keep empty diagnostic rules on transient failure
            }
          }
        }
      }
    }

    if (isRemote) {
      const envName = resolveTargetEnvironmentDisplayName(
        currentSettings.targetEnvironment,
        availableEnvironments
      )
      return {
        repos,
        inferredRepoId,
        diagnosticRules,
        localDirectWriteDisabled: true,
        localDirectWriteDisabledReason: buildRemoteAgentsMdDirectWriteDisabledMessage(envName)
      }
    }

    return {
      repos,
      inferredRepoId,
      diagnosticRules
    }
  }

  const copyAgentsMdRules = async (
    input: CopyAgentsMdRulesInput,
    signal?: AbortSignal
  ): Promise<CopyAgentsMdRulesResult> => {
    const normalizedRules = normalizeInputRules(input?.rules)
    if (normalizedRules.length === 0) {
      throw new InboxRpcError('invalid_params', '请至少勾选 1 条待复制的防复发护栏规则。')
    }

    const format = input?.format === 'merge_prompt' ? 'merge_prompt' : 'markdown_rules'
    let repoDisplayName = '目标项目'
    let targetAgentsMdPath = './AGENTS.md'

    const rawRepoId = typeof input?.repoId === 'string' ? input.repoId.trim() : ''
    if (rawRepoId) {
      const requestEnv = currentSettings.targetEnvironment
      const internalRepos = await listRegisteredLocalRepos(signal, requestEnv)
      const matched = internalRepos.find((r) => r.repoId === rawRepoId)
      if (matched) {
        repoDisplayName = matched.displayName
        targetAgentsMdPath = path.join(matched.repoPath, 'AGENTS.md')
      }
    }

    const copiedText =
      format === 'merge_prompt'
        ? buildAgentsMdMergePrompt({
            repoDisplayName,
            targetAgentsMdPath,
            rules: normalizedRules
          })
        : formatGuardrailRulesMarkdown(normalizedRules)

    await clipboardWriter(copiedText)
    return {
      ok: true,
      copiedText
    }
  }

  const launchAgentsMdChat = async (
    input: LaunchAgentsMdChatInput,
    signal: AbortSignal
  ): Promise<LaunchAgentsMdChatResult> => {
    const normalizedRules = normalizeInputRules(input?.rules)
    if (normalizedRules.length === 0) {
      throw new InboxRpcError('invalid_params', '请至少勾选 1 条待写入 AGENTS.md 的防复发护栏规则。')
    }

    await initializeState()
    const requestEnv = currentSettings.targetEnvironment
    const requestEpoch = envEpoch
    const isRemote = isRemoteTargetEnvironment(requestEnv)
    const internalRepos = await listRegisteredLocalRepos(signal, requestEnv)
    assertSameEnvironmentEpoch(requestEpoch, requestEnv)
    let repo: RegisteredRepoOption
    let realRepoRoot: string
    let targetAgentsMdPath: string

    if (isRemote) {
      const requestedRepoId = typeof input?.repoId === 'string' ? input.repoId.trim() : ''
      const matched = internalRepos.find((r) => r.repoId === requestedRepoId)
      if (!matched) {
        throw new InboxRpcError(
          'invalid_params',
          '所选远端目标仓库不在 Orca 已登记仓库列表中，请刷新后重试。'
        )
      }
      repo = matched
      realRepoRoot = matched.repoPath
      const sep = matched.repoPath.includes('\\') && !matched.repoPath.includes('/') ? '\\' : '/'
      targetAgentsMdPath = matched.repoPath.endsWith(sep)
        ? `${matched.repoPath}AGENTS.md`
        : `${matched.repoPath}${sep}AGENTS.md`
    } else {
      const resolved = await resolveRegisteredRepoTarget({
        repoId: typeof input?.repoId === 'string' ? input.repoId : '',
        registeredRepos: internalRepos
      })
      repo = resolved.repo
      realRepoRoot = resolved.realRepoRoot
      targetAgentsMdPath = resolved.targetAgentsMdPath
    }

    const pKey = typeof input?.pipelineKey === 'string' ? input.pipelineKey.trim() : ''
    const target = pKey ? findTargetByPipelineKey(pKey) : null
    let primaryProvider: string | null = null
    if (target && !isRemote) {
      try {
        const ctx = await tokenEngine.resolveLaunchContext(target)
        primaryProvider = ctx.primaryProvider
      } catch {
        // ignore
      }
    }

    assertSameEnvironmentEpoch(requestEpoch, requestEnv)
    const selectedAgentId = await resolvePreferredAgentId(primaryProvider, signal, requestEnv)
    assertSameEnvironmentEpoch(requestEpoch, requestEnv)
    const pipelineTitle = target
      ? target.taskKey
        ? `${target.taskKey} (${target.title})`
        : target.title
      : null
    const prompt = buildAgentsMdMergePrompt({
      repoDisplayName: repo.displayName,
      targetAgentsMdPath,
      rules: normalizedRules,
      pipelineTitle
    })

    const { worktreeSelector } = await launchIndependentChatWithPrompt({
      selectedAgentId,
      preferredWorktreeSelector: `path:${realRepoRoot}`,
      prompt,
      logLabel: 'launchAgentsMdChat',
      signal,
      targetEnv: requestEnv,
      expectedEnvEpoch: requestEpoch
    })

    return {
      ok: true,
      agentId: selectedAgentId,
      repoPath: realRepoRoot,
      targetAgentsMdPath,
      worktreeSelector
    }
  }

  const previewAgentsMdWrite = async (
    input: PreviewAgentsMdWriteInput,
    signal?: AbortSignal
  ): Promise<PreviewAgentsMdWriteResult> => {
    await initializeState()
    const requestEnv = currentSettings.targetEnvironment
    const requestEpoch = envEpoch
    if (isRemoteTargetEnvironment(requestEnv)) {
      const envName = resolveTargetEnvironmentDisplayName(requestEnv, availableEnvironments)
      throw new InboxRpcError('unavailable', buildRemoteAgentsMdDirectWriteDisabledMessage(envName))
    }
    const internalRepos = await listRegisteredLocalRepos(signal, requestEnv)
    assertSameEnvironmentEpoch(requestEpoch, requestEnv)
    return runPreviewAgentsMdWrite({
      repoId: typeof input?.repoId === 'string' ? input.repoId : '',
      rules: input?.rules ?? [],
      registeredRepos: internalRepos,
      gitExec: deps.gitExec
    })
  }

  const applyAgentsMdWrite = async (
    input: ApplyAgentsMdWriteInput,
    signal?: AbortSignal
  ): Promise<ApplyAgentsMdWriteResult> => {
    await initializeState()
    const requestEnv = currentSettings.targetEnvironment
    const requestEpoch = envEpoch
    if (isRemoteTargetEnvironment(requestEnv)) {
      const envName = resolveTargetEnvironmentDisplayName(requestEnv, availableEnvironments)
      throw new InboxRpcError('unavailable', buildRemoteAgentsMdDirectWriteDisabledMessage(envName))
    }
    const internalRepos = await listRegisteredLocalRepos(signal, requestEnv)
    assertSameEnvironmentEpoch(requestEpoch, requestEnv)
    return runApplyAgentsMdWrite({
      repoId: typeof input?.repoId === 'string' ? input.repoId : '',
      rules: input?.rules ?? [],
      expectedBaseSha256:
        typeof input?.expectedBaseSha256 === 'string' ? input.expectedBaseSha256 : null,
      acknowledgeDirty: input?.acknowledgeDirty === true,
      registeredRepos: internalRepos,
      gitExec: deps.gitExec
    })
  }

  disposables.push(
    orca.panels.handle('inbox.getTokenDiagnosis', async (input) => {
      return sanitizeJsonValue(await getTokenDiagnosis(input))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.copyDiagnosticPrompt', async (input) => {
      return sanitizeJsonValue(await copyDiagnosticPrompt(input))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.launchOptimizationChat', async (input, context) => {
      return sanitizeJsonValue(await launchOptimizationChat(input, context.signal))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.getAgentsMdContext', async (input, context) => {
      return sanitizeJsonValue(await getAgentsMdContext(input, context.signal))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.copyAgentsMdRules', async (input, context) => {
      return sanitizeJsonValue(await copyAgentsMdRules(input, context.signal))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.launchAgentsMdChat', async (input, context) => {
      return sanitizeJsonValue(await launchAgentsMdChat(input, context.signal))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.previewAgentsMdWrite', async (input, context) => {
      return sanitizeJsonValue(await previewAgentsMdWrite(input, context.signal))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.applyAgentsMdWrite', async (input, context) => {
      return sanitizeJsonValue(await applyAgentsMdWrite(input, context.signal))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.setPollInterval', async (input) => {
      const res = await setPollInterval(input)
      return sanitizeJsonValue({
        ...res,
        snapshot: formatSnapshotForClient(res.snapshot, false)
      })
    })
  )

  disposables.push(
    orca.panels.handle('inbox.setColorTheme', async (input) => {
      return sanitizeJsonValue(await setColorTheme(input))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.markCompletedRead', async (input) => {
      return sanitizeJsonValue(await markCompletedRead(input))
    })
  )

  disposables.push(
    orca.panels.handle('inbox.setTargetEnvironment', async (input) => {
      return sanitizeJsonValue(await setTargetEnvironment(input))
    })
  )

  // Register global commands.
  disposables.push(
    orca.commands.register(COMMAND_OPEN_INBOX, async (_args, context) => {
      await openInboxPanel(context.signal)
      return { ok: true }
    })
  )

  disposables.push(
    orca.commands.register(COMMAND_REFRESH_INBOX, async () => {
      return pollOnce({ forceFull: true, reason: 'manual' })
    })
  )

  // Listen to settings changes for hot reload without restart.
  disposables.push(
    orca.settings.onDidChange(() => {
      if (disposed) {
        return
      }
      void (async () => {
        try {
          const { environmentChanged, stale } = await syncSettingsFromHost()
          if (stale) {
            return
          }
          if (environmentChanged) {
            if (!isCheckMode && !disposed) {
              triggerBackgroundPoll({ forceFull: true, reason: 'env_switch' })
            }
            return
          }
          scheduleNextPoll()
        } catch (err) {
          orca.log(`needs-you-inbox: settings reload failed (${shortErrorForLog(err)})`)
        }
      })()
    })
  )

  const teardown = (): void => {
    disposed = true
    lifecycleController.abort()
    clearPollTimer()
    if (activePollController) {
      activePollController.abort()
      activePollController = null
    }
    pollScheduler.cancelInFlight(currentSnapshot)
    while (disposables.length > 0) {
      const d = disposables.pop()
      try {
        d?.dispose()
      } catch {
        // Ignore disposal errors during shutdown.
      }
    }
    activeTeardowns.delete(teardown)
  }

  activeTeardowns.add(teardown)

  // Kick off initial state hydration and first poll asynchronously.
  if (isCheckMode) {
    void initializeState()
  } else {
    triggerBackgroundPoll({ forceFull: false, reason: 'initial' })
  }

  return teardown
}

export default function activate(orca: OrcaWorkerApi): void {
  createInboxWorker(orca, testDepsOverride)
}

export function deactivate(): void {
  for (const teardown of Array.from(activeTeardowns)) {
    teardown()
  }
}
