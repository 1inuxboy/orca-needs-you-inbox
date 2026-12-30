import { closeSync, openSync, readSync, statSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { toEpochMs } from './domain.ts'
import {
  hashSnapshotFnv1a64,
  hashSnapshotFnv1a64BigInt,
  scanJsonlChunk,
  type ScannedJsonlRecord
} from './rust-wasm-bridge.ts'

declare module 'node:fs' {
  export function openSync(path: string, flags: string): number
  export function readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null
  ): number
  export function closeSync(fd: number): void
}

export type JsonlTranscriptFormat = 'claude' | 'codex' | 'antigravity'

export type IncrementalCursorStep = {
  timestampMs: number | null
  uncachedInputTokens: number
  cacheWriteInputTokens: number
  cacheReadInputTokens: number
  totalOutputTokens: number
  thinkingTokens: number | null
  visibleOutputTokens: number | null
  totalInputTokens: number
  logModel: string | null
  isEstimated: boolean
}

export type IncrementalReadMode = 'cache-hit' | 'incremental' | 'full'

export type IncrementalCursorReadResult = {
  steps: IncrementalCursorStep[]
  logModel: string | null
  sessionMetaId: string | null
  readMode: IncrementalReadMode
  /** JSONL transcript payload bytes scanned for records (`0` on `cache-hit`, appended range on `incremental`). */
  bytesRead: number
  /** Prefix/tail integrity verification bytes read from disk via rolling 64KB digest checks. */
  verificationBytesRead: number
  /** Total physical bytes read from the OS file handle (`bytesRead + verificationBytesRead`). */
  totalDiskBytesRead: number
  /** Transcript payload bytes skipped from JSONL parsing (`parsedByteOffset` on `incremental`, `size` on `cache-hit`). */
  bytesSkipped: number
  size: number
  mtimeMs: number
  parsedByteOffset: number
  trailingBytes: number
  usedWasmScanner: boolean
  skippedOversizedLines: number
}

export type IncrementalCursorEntrySnapshot = {
  filePath: string
  format: JsonlTranscriptFormat
  size: number
  mtimeMs: number
  parsedByteOffset: number
  trailingBytes: number
  accumulatedStepCount: number
  logModel: string | null
  sessionMetaId: string | null
}

export type IncrementalFileCursorMetrics = {
  cacheHits: number
  incrementalReads: number
  fullReads: number
  truncationResets: number
  evictions: number
  /** JSONL transcript payload bytes scanned for records. */
  bytesRead: number
  /** Prefix/tail integrity verification bytes read from disk. */
  verificationBytesRead: number
  /** Total physical bytes read from disk (`bytesRead + verificationBytesRead`). */
  totalDiskBytesRead: number
  /** Transcript payload bytes skipped from JSONL parsing. */
  bytesSkipped: number
  wasmChunkScans: number
  oversizedLinesSkipped: number
}

/**
 * Optional native/WASM chunk scanner hook (wired to `src/rust-wasm-bridge.ts`).
 * Given a UTF-8 byte chunk `[0, byteLength)` and format, returns complete byte offset
 * (bytes up to and including the last `0x0A`) plus pre-parsed step records if handled,
 * or `null` to fall back to the built-in JS parser.
 */
export type WasmJsonlChunkScanRecord = {
  timestampMs: number | null
  uncachedInputTokens: number
  cacheWriteInputTokens: number
  cacheReadInputTokens: number
  totalOutputTokens: number
  thinkingTokens: number | null
  visibleOutputTokens: number | null
  totalInputTokens: number
  logModel: string | null
  dedupeKey?: string | null
  cumulativeTotalTokens?: number | null
  sessionMetaId?: string | null
  isMetaOnly?: boolean
}

export type WasmJsonlChunkScanOutput = {
  consumedBytes: number
  trailingBytes: number
  records: WasmJsonlChunkScanRecord[]
}

export type WasmJsonlChunkScanner = (
  chunk: Uint8Array,
  format: JsonlTranscriptFormat
) => WasmJsonlChunkScanOutput | null

export interface IncrementalFileCursor {
  readAndParse(
    filePath: string,
    format: JsonlTranscriptFormat,
    precomputedStat?: { size: number; mtimeMs: number } | null
  ): Promise<IncrementalCursorReadResult | null>
  getEntrySnapshot(
    filePath: string,
    format?: JsonlTranscriptFormat
  ): IncrementalCursorEntrySnapshot | null
  size(): number
  invalidate(filePath?: string): void
  getMetrics(): IncrementalFileCursorMetrics
  resetMetrics(): void
  setWasmChunkScanner(scanner: WasmJsonlChunkScanner | null): void
}

const DEFAULT_MAX_CURSOR_ENTRIES = 256
const HASH_BLOCK_BYTES = 64 * 1024
const DEFAULT_STREAM_WINDOW_BYTES = 256 * 1024
const MIN_STREAM_WINDOW_BYTES = 256
const DEFAULT_MAX_SINGLE_LINE_BYTES = 16 * 1024 * 1024
const MIN_MAX_SINGLE_LINE_BYTES = 512
const MAX_POOLED_IO_BUFFERS = 4

const FNV64_CHAIN_BASIS = 0xcbf29ce484222325n
const FNV64_CHAIN_PRIME = 0x00000100000001b3n
const FNV64_CHAIN_MASK = 0xffffffffffffffffn

type FileIdentity = {
  dev: number | null
  ino: number | null
  birthtimeMs: number | null
}

type RuntimeExtendedStats = {
  size: number
  mtimeMs: number
  dev?: unknown
  ino?: unknown
  birthtimeMs?: unknown
}

function normalizeCursorPath(rawPath: string): string {
  const resolved = path.resolve(rawPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function extractFileIdentity(st: RuntimeExtendedStats): FileIdentity {
  const dev =
    typeof st.dev === 'number' && Number.isFinite(st.dev) && st.dev > 0 ? st.dev : null
  const ino =
    typeof st.ino === 'number' && Number.isFinite(st.ino) && st.ino > 0 ? st.ino : null
  const birthtimeMs =
    typeof st.birthtimeMs === 'number' &&
    Number.isFinite(st.birthtimeMs) &&
    st.birthtimeMs > 0
      ? st.birthtimeMs
      : null
  return { dev, ino, birthtimeMs }
}

function isSameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  if (a.dev !== null && b.dev !== null && a.dev !== b.dev) {
    return false
  }
  if (a.ino !== null && b.ino !== null && a.ino !== b.ino) {
    return false
  }
  if (
    a.birthtimeMs !== null &&
    b.birthtimeMs !== null &&
    Math.abs(a.birthtimeMs - b.birthtimeMs) > 1
  ) {
    return false
  }
  return true
}

function cloneCursorStep(step: IncrementalCursorStep): IncrementalCursorStep {
  return { ...step }
}

function cloneAccumulatedState(state: AccumulatedCursorState): AccumulatedCursorState {
  if (state.kind === 'claude') {
    const nextMap = new Map<string, IncrementalCursorStep>()
    for (const [k, v] of state.dedupedByMsgId.entries()) {
      nextMap.set(k, cloneCursorStep(v))
    }
    return {
      kind: 'claude',
      orderedKeys: state.orderedKeys.slice(),
      dedupedByMsgId: nextMap,
      anonCounter: state.anonCounter,
      latestModel: state.latestModel
    }
  }
  if (state.kind === 'codex') {
    return {
      kind: 'codex',
      steps: state.steps.map(cloneCursorStep),
      lastTotalTokens: state.lastTotalTokens,
      latestModel: state.latestModel,
      sessionMetaId: state.sessionMetaId
    }
  }
  const nextMap = new Map<string, IncrementalCursorStep>()
  for (const [k, v] of state.byStepKey.entries()) {
    nextMap.set(k, cloneCursorStep(v))
  }
  return {
    kind: 'antigravity',
    orderedKeys: state.orderedKeys.slice(),
    byStepKey: nextMap,
    anonSeq: state.anonSeq,
    latestModel: state.latestModel
  }
}

function toPositiveInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = toEpochMs(raw, 0)
    return ms > 0 ? ms : null
  }
  return null
}

type ClaudeCursorState = {
  kind: 'claude'
  orderedKeys: string[]
  dedupedByMsgId: Map<string, IncrementalCursorStep>
  anonCounter: number
  latestModel: string | null
}

type CodexCursorState = {
  kind: 'codex'
  steps: IncrementalCursorStep[]
  lastTotalTokens: number
  latestModel: string | null
  sessionMetaId: string | null
}

type AntigravityCursorState = {
  kind: 'antigravity'
  orderedKeys: string[]
  byStepKey: Map<string, IncrementalCursorStep>
  anonSeq: number
  latestModel: string | null
}

type AccumulatedCursorState =
  | ClaudeCursorState
  | CodexCursorState
  | AntigravityCursorState

function createInitialState(format: JsonlTranscriptFormat): AccumulatedCursorState {
  if (format === 'claude') {
    return {
      kind: 'claude',
      orderedKeys: [],
      dedupedByMsgId: new Map(),
      anonCounter: 0,
      latestModel: null
    }
  }
  if (format === 'codex') {
    return {
      kind: 'codex',
      steps: [],
      lastTotalTokens: -1,
      latestModel: null,
      sessionMetaId: null
    }
  }
  return {
    kind: 'antigravity',
    orderedKeys: [],
    byStepKey: new Map(),
    anonSeq: 0,
    latestModel: null
  }
}

function parseClaudeSingleLine(rawLine: string): {
  key: string | null
  step: IncrementalCursorStep
  model: string | null
} | null {
  const line = rawLine.trim()
  if (!line || !line.startsWith('{')) {
    return null
  }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  const msg =
    parsed.message && typeof parsed.message === 'object'
      ? (parsed.message as Record<string, unknown>)
      : null
  const usage =
    msg?.usage && typeof msg.usage === 'object'
      ? (msg.usage as Record<string, unknown>)
      : null
  if (!usage) {
    return null
  }

  const uncachedInputTokens = toPositiveInt(usage.input_tokens)
  const cacheWriteInputTokens = toPositiveInt(usage.cache_creation_input_tokens)
  const cacheReadInputTokens = toPositiveInt(usage.cache_read_input_tokens)
  const totalOutputTokens = toPositiveInt(usage.output_tokens)
  const outDetails =
    usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
      ? (usage.output_tokens_details as Record<string, unknown>)
      : null
  const rawThinking =
    outDetails && typeof outDetails.thinking_tokens === 'number'
      ? outDetails.thinking_tokens
      : null
  const thinkingTokens =
    rawThinking !== null && Number.isFinite(rawThinking) && rawThinking >= 0
      ? Math.round(rawThinking)
      : null
  const visibleOutputTokens =
    thinkingTokens !== null ? Math.max(0, totalOutputTokens - thinkingTokens) : null
  const totalInputTokens =
    uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens

  if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
    return null
  }

  const rawModel =
    typeof msg?.model === 'string' && msg.model.trim()
      ? msg.model.trim()
      : typeof parsed.requestedModel === 'string' && parsed.requestedModel.trim()
        ? parsed.requestedModel.trim()
        : null
  const msgId = typeof msg?.id === 'string' && msg.id.trim() ? msg.id.trim() : null

  return {
    key: msgId ? `id:${msgId}` : null,
    model: rawModel,
    step: {
      timestampMs: parseTimestampMs(parsed.timestamp ?? msg?.timestamp),
      uncachedInputTokens,
      cacheWriteInputTokens,
      cacheReadInputTokens,
      totalOutputTokens,
      thinkingTokens,
      visibleOutputTokens,
      totalInputTokens,
      logModel: rawModel,
      isEstimated: false
    }
  }
}

function commitClaudeRecord(
  state: ClaudeCursorState,
  dedupeKey: string | null,
  step: IncrementalCursorStep,
  model: string | null
): void {
  if (model) {
    state.latestModel = model
  }
  const key = dedupeKey ?? `anon:${++state.anonCounter}`
  if (!state.dedupedByMsgId.has(key)) {
    state.orderedKeys.push(key)
  }
  state.dedupedByMsgId.set(key, step)
}

function parseCodexSingleLine(
  rawLine: string,
  lastTotalTokens: number,
  latestModel: string | null
):
  | { kind: 'ignore' }
  | { kind: 'meta'; sessionMetaId: string | null; model: string | null }
  | {
      kind: 'step'
      step: IncrementalCursorStep
      nextLastTotalTokens: number
      model: string | null
    } {
  const line = rawLine.trim()
  if (!line || !line.startsWith('{')) {
    return { kind: 'ignore' }
  }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(line) as Record<string, unknown>
  } catch {
    return { kind: 'ignore' }
  }
  const payload =
    parsed.payload && typeof parsed.payload === 'object'
      ? (parsed.payload as Record<string, unknown>)
      : null
  if (!payload) {
    return { kind: 'ignore' }
  }

  if (parsed.type === 'session_meta') {
    return {
      kind: 'meta',
      sessionMetaId:
        typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : null,
      model:
        typeof payload.model === 'string' && payload.model.trim()
          ? payload.model.trim()
          : null
    }
  }

  if (parsed.type !== 'event_msg' || payload.type !== 'token_count') {
    return { kind: 'ignore' }
  }
  const info =
    payload.info && typeof payload.info === 'object'
      ? (payload.info as Record<string, unknown>)
      : null
  const lastUsage =
    info?.last_token_usage && typeof info.last_token_usage === 'object'
      ? (info.last_token_usage as Record<string, unknown>)
      : null
  if (!lastUsage) {
    return { kind: 'ignore' }
  }

  const totalInfo =
    info?.total_token_usage && typeof info.total_token_usage === 'object'
      ? (info.total_token_usage as Record<string, unknown>)
      : null
  const cumulativeTotal =
    typeof totalInfo?.total_tokens === 'number' && Number.isFinite(totalInfo.total_tokens)
      ? totalInfo.total_tokens
      : null
  let nextLastTotalTokens = lastTotalTokens
  if (cumulativeTotal !== null) {
    if (cumulativeTotal <= lastTotalTokens) {
      return { kind: 'ignore' }
    }
    nextLastTotalTokens = cumulativeTotal
  }

  const rawInput = toPositiveInt(lastUsage.input_tokens)
  const cacheReadInputTokens = toPositiveInt(lastUsage.cached_input_tokens)
  const cacheWriteInputTokens = toPositiveInt(lastUsage.cache_write_input_tokens)
  const uncachedInputTokens = Math.max(
    0,
    rawInput - cacheReadInputTokens - cacheWriteInputTokens
  )
  const totalOutputTokens = toPositiveInt(lastUsage.output_tokens)
  const rawReasoning =
    typeof lastUsage.reasoning_output_tokens === 'number'
      ? lastUsage.reasoning_output_tokens
      : null
  const thinkingTokens =
    rawReasoning !== null && Number.isFinite(rawReasoning) && rawReasoning >= 0
      ? Math.round(rawReasoning)
      : null
  const visibleOutputTokens =
    thinkingTokens !== null ? Math.max(0, totalOutputTokens - thinkingTokens) : null
  const totalInputTokens =
    uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens

  if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
    return { kind: 'ignore' }
  }

  const stepModel =
    typeof info?.model === 'string' && info.model.trim()
      ? info.model.trim()
      : typeof payload.model === 'string' && payload.model.trim()
        ? payload.model.trim()
        : latestModel

  return {
    kind: 'step',
    nextLastTotalTokens,
    model: stepModel,
    step: {
      timestampMs: parseTimestampMs(parsed.timestamp),
      uncachedInputTokens,
      cacheWriteInputTokens,
      cacheReadInputTokens,
      totalOutputTokens,
      thinkingTokens,
      visibleOutputTokens,
      totalInputTokens,
      logModel: stepModel,
      isEstimated: false
    }
  }
}

function parseAntigravitySingleLine(rawLine: string): {
  key: string | null
  step: IncrementalCursorStep
  model: string | null
} | null {
  const line = rawLine.trim()
  if (!line || !line.startsWith('{')) {
    return null
  }
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') {
    return null
  }
  const recType = typeof obj.type === 'string' ? obj.type.trim().toUpperCase() : ''
  const nestedUsage =
    obj.usage && typeof obj.usage === 'object'
      ? (obj.usage as Record<string, unknown>)
      : null
  const hasExplicitTokenFields =
    typeof obj.input_tokens === 'number' ||
    typeof obj.cache_read_tokens === 'number' ||
    typeof obj.output_tokens === 'number' ||
    (nestedUsage !== null &&
      (typeof nestedUsage.input_tokens === 'number' ||
        typeof nestedUsage.cache_read_tokens === 'number' ||
        typeof nestedUsage.cache_read_input_tokens === 'number'))
  if (recType !== 'PLANNER_RESPONSE' && !hasExplicitTokenFields) {
    return null
  }

  const uncachedInputTokens = toPositiveInt(
    obj.input_tokens ?? nestedUsage?.input_tokens
  )
  const cacheReadInputTokens = toPositiveInt(
    obj.cache_read_tokens ??
      obj.cache_read_input_tokens ??
      nestedUsage?.cache_read_tokens ??
      nestedUsage?.cache_read_input_tokens
  )
  const cacheWriteInputTokens = toPositiveInt(
    obj.cache_write_tokens ??
      obj.cache_creation_input_tokens ??
      nestedUsage?.cache_write_tokens ??
      nestedUsage?.cache_creation_input_tokens
  )
  const totalOutputTokens = toPositiveInt(
    obj.output_tokens ?? nestedUsage?.output_tokens
  )
  const totalInputTokens =
    uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens

  if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
    return null
  }

  const rawThinkingNum =
    typeof obj.thinking_tokens === 'number'
      ? obj.thinking_tokens
      : typeof nestedUsage?.thinking_tokens === 'number'
        ? nestedUsage.thinking_tokens
        : null
  const thinkingTokens =
    rawThinkingNum !== null && Number.isFinite(rawThinkingNum) && rawThinkingNum >= 0
      ? Math.round(rawThinkingNum)
      : null
  const visibleOutputTokens =
    thinkingTokens !== null && totalOutputTokens >= thinkingTokens
      ? totalOutputTokens - thinkingTokens
      : null

  const stepModel =
    typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null
  const timestampMs =
    parseTimestampMs(obj.created_at) ??
    parseTimestampMs(obj.timestamp) ??
    parseTimestampMs(obj.completed_at)
  const key =
    typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
      ? `step:${obj.step_index}`
      : null

  return {
    key,
    model: stepModel,
    step: {
      timestampMs,
      uncachedInputTokens,
      cacheWriteInputTokens,
      cacheReadInputTokens,
      totalOutputTokens,
      thinkingTokens,
      visibleOutputTokens,
      totalInputTokens,
      logModel: stepModel,
      isEstimated: false
    }
  }
}

function commitAntigravityRecord(
  state: AntigravityCursorState,
  dedupeKey: string | null,
  step: IncrementalCursorStep,
  model: string | null
): void {
  if (model) {
    state.latestModel = model
  }
  const key = dedupeKey ?? `line:${state.anonSeq++}`
  if (!state.byStepKey.has(key)) {
    state.orderedKeys.push(key)
  }
  state.byStepKey.set(key, step)
}

function feedCompleteLinesJs(state: AccumulatedCursorState, committedText: string): void {
  if (!committedText) {
    return
  }
  const lines = committedText.split('\n')
  if (state.kind === 'claude') {
    for (let i = 0; i < lines.length; i++) {
      const item = parseClaudeSingleLine(lines[i])
      if (item) {
        commitClaudeRecord(state, item.key, item.step, item.model)
      }
    }
    return
  }
  if (state.kind === 'codex') {
    for (let i = 0; i < lines.length; i++) {
      const res = parseCodexSingleLine(
        lines[i],
        state.lastTotalTokens,
        state.latestModel
      )
      if (res.kind === 'meta') {
        if (res.sessionMetaId) state.sessionMetaId = res.sessionMetaId
        if (res.model) state.latestModel = res.model
      } else if (res.kind === 'step') {
        state.lastTotalTokens = res.nextLastTotalTokens
        if (res.model) state.latestModel = res.model
        state.steps.push(res.step)
      }
    }
    return
  }
  for (let i = 0; i < lines.length; i++) {
    const item = parseAntigravitySingleLine(lines[i])
    if (item) {
      commitAntigravityRecord(state, item.key, item.step, item.model)
    }
  }
}

function feedRustScannedRecords(
  state: AccumulatedCursorState,
  records: readonly ScannedJsonlRecord[]
): void {
  if (state.kind === 'claude') {
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      if (rec.kind !== 'step') continue
      if (rec.totalInputTokens <= 0 && rec.totalOutputTokens <= 0) continue
      commitClaudeRecord(
        state,
        rec.dedupKey,
        {
          timestampMs: rec.timestampMs,
          uncachedInputTokens: rec.uncachedInputTokens,
          cacheWriteInputTokens: rec.cacheWriteInputTokens,
          cacheReadInputTokens: rec.cacheReadInputTokens,
          totalOutputTokens: rec.totalOutputTokens,
          thinkingTokens: rec.thinkingTokens,
          visibleOutputTokens: rec.visibleOutputTokens,
          totalInputTokens: rec.totalInputTokens,
          logModel: rec.logModel,
          isEstimated: false
        },
        rec.logModel
      )
    }
    return
  }

  if (state.kind === 'codex') {
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      if (rec.kind === 'session_meta') {
        if (rec.sessionMetaId) {
          state.sessionMetaId = rec.sessionMetaId
        }
        if (rec.logModel) {
          state.latestModel = rec.logModel
        }
        continue
      }
      if (
        typeof rec.cumulativeTotalTokens === 'number' &&
        Number.isFinite(rec.cumulativeTotalTokens)
      ) {
        if (rec.cumulativeTotalTokens <= state.lastTotalTokens) {
          continue
        }
        state.lastTotalTokens = rec.cumulativeTotalTokens
      }
      if (rec.totalInputTokens <= 0 && rec.totalOutputTokens <= 0) {
        continue
      }
      const effectiveModel = rec.logModel ?? state.latestModel
      if (effectiveModel) {
        state.latestModel = effectiveModel
      }
      state.steps.push({
        timestampMs: rec.timestampMs,
        uncachedInputTokens: rec.uncachedInputTokens,
        cacheWriteInputTokens: rec.cacheWriteInputTokens,
        cacheReadInputTokens: rec.cacheReadInputTokens,
        totalOutputTokens: rec.totalOutputTokens,
        thinkingTokens: rec.thinkingTokens,
        visibleOutputTokens: rec.visibleOutputTokens,
        totalInputTokens: rec.totalInputTokens,
        logModel: effectiveModel,
        isEstimated: false
      })
    }
    return
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (rec.kind !== 'step') continue
    if (rec.totalInputTokens <= 0 && rec.totalOutputTokens <= 0) continue
    commitAntigravityRecord(
      state,
      rec.dedupKey,
      {
        timestampMs: rec.timestampMs,
        uncachedInputTokens: rec.uncachedInputTokens,
        cacheWriteInputTokens: rec.cacheWriteInputTokens,
        cacheReadInputTokens: rec.cacheReadInputTokens,
        totalOutputTokens: rec.totalOutputTokens,
        thinkingTokens: rec.thinkingTokens,
        visibleOutputTokens: rec.visibleOutputTokens,
        totalInputTokens: rec.totalInputTokens,
        logModel: rec.logModel,
        isEstimated: false
      },
      rec.logModel
    )
  }
}

function feedWasmRecords(
  state: AccumulatedCursorState,
  records: readonly WasmJsonlChunkScanRecord[]
): void {
  if (state.kind === 'claude') {
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      if (rec.isMetaOnly) continue
      if (rec.totalInputTokens <= 0 && rec.totalOutputTokens <= 0) continue
      commitClaudeRecord(
        state,
        rec.dedupeKey ?? null,
        {
          timestampMs: rec.timestampMs,
          uncachedInputTokens: rec.uncachedInputTokens,
          cacheWriteInputTokens: rec.cacheWriteInputTokens,
          cacheReadInputTokens: rec.cacheReadInputTokens,
          totalOutputTokens: rec.totalOutputTokens,
          thinkingTokens: rec.thinkingTokens,
          visibleOutputTokens: rec.visibleOutputTokens,
          totalInputTokens: rec.totalInputTokens,
          logModel: rec.logModel,
          isEstimated: false
        },
        rec.logModel
      )
    }
    return
  }

  if (state.kind === 'codex') {
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      if (rec.sessionMetaId) {
        state.sessionMetaId = rec.sessionMetaId
      }
      if (rec.isMetaOnly) {
        if (rec.logModel) {
          state.latestModel = rec.logModel
        }
        continue
      }
      if (
        typeof rec.cumulativeTotalTokens === 'number' &&
        Number.isFinite(rec.cumulativeTotalTokens)
      ) {
        if (rec.cumulativeTotalTokens <= state.lastTotalTokens) {
          continue
        }
        state.lastTotalTokens = rec.cumulativeTotalTokens
      }
      if (rec.totalInputTokens <= 0 && rec.totalOutputTokens <= 0) {
        continue
      }
      const effectiveModel = rec.logModel ?? state.latestModel
      if (effectiveModel) {
        state.latestModel = effectiveModel
      }
      state.steps.push({
        timestampMs: rec.timestampMs,
        uncachedInputTokens: rec.uncachedInputTokens,
        cacheWriteInputTokens: rec.cacheWriteInputTokens,
        cacheReadInputTokens: rec.cacheReadInputTokens,
        totalOutputTokens: rec.totalOutputTokens,
        thinkingTokens: rec.thinkingTokens,
        visibleOutputTokens: rec.visibleOutputTokens,
        totalInputTokens: rec.totalInputTokens,
        logModel: effectiveModel,
        isEstimated: false
      })
    }
    return
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (rec.isMetaOnly) continue
    if (rec.totalInputTokens <= 0 && rec.totalOutputTokens <= 0) continue
    commitAntigravityRecord(
      state,
      rec.dedupeKey ?? null,
      {
        timestampMs: rec.timestampMs,
        uncachedInputTokens: rec.uncachedInputTokens,
        cacheWriteInputTokens: rec.cacheWriteInputTokens,
        cacheReadInputTokens: rec.cacheReadInputTokens,
        totalOutputTokens: rec.totalOutputTokens,
        thinkingTokens: rec.thinkingTokens,
        visibleOutputTokens: rec.visibleOutputTokens,
        totalInputTokens: rec.totalInputTokens,
        logModel: rec.logModel,
        isEstimated: false
      },
      rec.logModel
    )
  }
}

/**
 * Materializes the committed state plus any uncommitted trailing fragment (without `\n`).
 * Trailing fragments NEVER mutate `state` and NEVER advance `parsedByteOffset`:
 * - If the trailing fragment is partial/incomplete JSON or split mid-UTF-8 codepoint,
 *   ephemeral parsing yields `null` and the next incremental read from `parsedByteOffset`
 *   reassembles the complete raw UTF-8 line cleanly.
 * - If the trailing fragment is a complete JSON line written without a trailing `\n`,
 *   it is included in the returned steps without duplicating once `\n` is appended later.
 */
function materializeCursorState(
  state: AccumulatedCursorState,
  uncommittedTrailingBytes: NodeBuffer | null
): {
  steps: IncrementalCursorStep[]
  logModel: string | null
  sessionMetaId: string | null
} {
  const trailingText =
    uncommittedTrailingBytes && uncommittedTrailingBytes.byteLength > 0
      ? uncommittedTrailingBytes.toString('utf8')
      : ''

  if (state.kind === 'claude') {
    const steps = state.orderedKeys.map((k) => state.dedupedByMsgId.get(k)!)
    let logModel = state.latestModel
    if (trailingText && !trailingText.includes('\uFFFD')) {
      const extra = parseClaudeSingleLine(trailingText)
      if (extra) {
        if (extra.model) logModel = extra.model
        if (extra.key && state.dedupedByMsgId.has(extra.key)) {
          const idx = state.orderedKeys.indexOf(extra.key)
          if (idx >= 0) steps[idx] = extra.step
        } else {
          steps.push(extra.step)
        }
      }
    }
    return { steps, logModel, sessionMetaId: null }
  }

  if (state.kind === 'codex') {
    const steps = state.steps.slice()
    let logModel = state.latestModel
    let sessionMetaId = state.sessionMetaId
    if (trailingText && !trailingText.includes('\uFFFD')) {
      const extra = parseCodexSingleLine(
        trailingText,
        state.lastTotalTokens,
        state.latestModel
      )
      if (extra.kind === 'meta') {
        if (extra.sessionMetaId) sessionMetaId = extra.sessionMetaId
        if (extra.model) logModel = extra.model
      } else if (extra.kind === 'step') {
        if (extra.model) logModel = extra.model
        steps.push(extra.step)
      }
    }
    return { steps, logModel, sessionMetaId }
  }

  const steps = state.orderedKeys.map((k) => state.byStepKey.get(k)!)
  let logModel = state.latestModel
  if (trailingText && !trailingText.includes('\uFFFD')) {
    const extra = parseAntigravitySingleLine(trailingText)
    if (extra) {
      if (extra.model) logModel = extra.model
      if (extra.key && state.byStepKey.has(extra.key)) {
        const idx = state.orderedKeys.indexOf(extra.key)
        if (idx >= 0) steps[idx] = extra.step
      } else {
        steps.push(extra.step)
      }
    }
  }
  return { steps, logModel, sessionMetaId: null }
}

function foldFnv64Block(chain: bigint, blockHash: bigint): bigint {
  return ((chain ^ blockHash) * FNV64_CHAIN_PRIME) & FNV64_CHAIN_MASK
}

/**
 * Exact full-stream 64-bit block-chained FNV-1a hasher using a fixed 64 KB buffer
 * and Rust WASM `hashSnapshotFnv1a64BigInt` per 64 KB block:
 * - Zero whole-file `Buffer.alloc`
 * - Zero sampling blind spots (hashes every single byte)
 * - Chunk-boundary invariant: produces the exact same digest regardless of feed slice sizes,
 *   and can continue rolling forward from `oldParsedByteOffset` to `newParsedByteOffset`.
 */
class RollingFullDigestHasher {
  private chainHash: bigint = FNV64_CHAIN_BASIS
  private completedBlocks = 0
  private readonly partialBuf: NodeBuffer = Buffer.allocUnsafe(HASH_BLOCK_BYTES)
  private partialFill = 0
  private totalBytes = 0

  update(data: Uint8Array): void {
    let offset = 0
    const len = data.byteLength
    if (len <= 0) {
      return
    }
    this.totalBytes += len

    if (this.partialFill > 0) {
      const space = HASH_BLOCK_BYTES - this.partialFill
      const take = Math.min(space, len)
      this.partialBuf.set(data.subarray(0, take), this.partialFill)
      this.partialFill += take
      offset += take
      if (this.partialFill === HASH_BLOCK_BYTES) {
        this.chainHash = foldFnv64Block(
          this.chainHash,
          hashSnapshotFnv1a64BigInt(this.partialBuf)
        )
        this.completedBlocks++
        this.partialFill = 0
      }
    }

    while (len - offset >= HASH_BLOCK_BYTES) {
      const block = data.subarray(offset, offset + HASH_BLOCK_BYTES)
      this.chainHash = foldFnv64Block(this.chainHash, hashSnapshotFnv1a64BigInt(block))
      this.completedBlocks++
      offset += HASH_BLOCK_BYTES
    }

    if (offset < len) {
      const rem = len - offset
      this.partialBuf.set(data.subarray(offset, len), 0)
      this.partialFill = rem
    }
  }

  digest(): string {
    if (this.totalBytes === 0) {
      return 'empty'
    }
    const tailHash =
      this.partialFill > 0
        ? hashSnapshotFnv1a64BigInt(this.partialBuf.subarray(0, this.partialFill))
        : 0n
    return `${this.totalBytes}:${this.completedBlocks}:${this.chainHash.toString(16)}:${tailHash.toString(16)}`
  }

  clone(): RollingFullDigestHasher {
    const copy = new RollingFullDigestHasher()
    copy.chainHash = this.chainHash
    copy.completedBlocks = this.completedBlocks
    copy.partialFill = this.partialFill
    copy.totalBytes = this.totalBytes
    if (this.partialFill > 0) {
      copy.partialBuf.set(this.partialBuf.subarray(0, this.partialFill), 0)
    }
    return copy
  }
}

async function readFullRangeRollingDigest(
  fh: fs.FileHandle,
  startOffset: number,
  byteLength: number,
  exclusiveScratch64k: NodeBuffer
): Promise<{
  ok: boolean
  digest: string
  hasher: RollingFullDigestHasher
  physicalBytesRead: number
}> {
  const hasher = new RollingFullDigestHasher()
  if (byteLength <= 0) {
    return { ok: true, digest: 'empty', hasher, physicalBytesRead: 0 }
  }
  let remaining = byteLength
  let pos = startOffset
  let physicalBytesRead = 0
  while (remaining > 0) {
    const toRead = Math.min(HASH_BLOCK_BYTES, remaining)
    const { bytesRead } = await fh.read(exclusiveScratch64k, 0, toRead, pos)
    if (bytesRead <= 0) {
      return {
        ok: false,
        digest: `short:${byteLength - remaining}`,
        hasher,
        physicalBytesRead
      }
    }
    hasher.update(
      bytesRead === HASH_BLOCK_BYTES
        ? exclusiveScratch64k
        : exclusiveScratch64k.subarray(0, bytesRead)
    )
    pos += bytesRead
    remaining -= bytesRead
    physicalBytesRead += bytesRead
  }
  return { ok: true, digest: hasher.digest(), hasher, physicalBytesRead }
}

function hashInMemoryBytesRolling(bytes: Uint8Array | null): string {
  if (!bytes || bytes.byteLength === 0) {
    return 'none'
  }
  const hasher = new RollingFullDigestHasher()
  hasher.update(bytes)
  return hasher.digest()
}

type CursorCacheEntry = {
  key: string
  filePath: string
  normalizedPath: string
  format: JsonlTranscriptFormat
  size: number
  mtimeMs: number
  identity: FileIdentity
  parsedByteOffset: number
  prefixFullDigest: string
  tailFullDigest: string
  accumulatedState: AccumulatedCursorState
  materialized: {
    steps: IncrementalCursorStep[]
    logModel: string | null
    sessionMetaId: string | null
  }
}

export function createIncrementalFileCursor(options?: {
  maxEntries?: number
  streamChunkBytes?: number
  maxSingleLineBytes?: number
  useRustWasm?: boolean
  wasmChunkScanner?: WasmJsonlChunkScanner | null
}): IncrementalFileCursor {
  const maxEntries =
    typeof options?.maxEntries === 'number' &&
    Number.isFinite(options.maxEntries) &&
    options.maxEntries > 0
      ? Math.floor(options.maxEntries)
      : DEFAULT_MAX_CURSOR_ENTRIES

  const streamWindowBytes =
    typeof options?.streamChunkBytes === 'number' &&
    Number.isFinite(options.streamChunkBytes) &&
    options.streamChunkBytes >= MIN_STREAM_WINDOW_BYTES
      ? Math.floor(options.streamChunkBytes)
      : DEFAULT_STREAM_WINDOW_BYTES

  const maxSingleLineBytes =
    typeof options?.maxSingleLineBytes === 'number' &&
    Number.isFinite(options.maxSingleLineBytes) &&
    options.maxSingleLineBytes >= MIN_MAX_SINGLE_LINE_BYTES
      ? Math.floor(options.maxSingleLineBytes)
      : DEFAULT_MAX_SINGLE_LINE_BYTES

  const useRustWasm = options?.useRustWasm ?? true
  let wasmScanner: WasmJsonlChunkScanner | null = options?.wasmChunkScanner ?? null
  const entries = new Map<string, CursorCacheEntry>()
  const inFlightByKey = new Map<string, Promise<IncrementalCursorReadResult | null>>()

  // Strict checkout/release pool: every active in-flight `executeReadAndParse` owns an EXCLUSIVE
  // buffer pair until its `finally` block completes, eliminating cross-file concurrent buffer races!
  type ExclusiveIoBuffers = {
    hashScratch64k: NodeBuffer
    streamWindow: NodeBuffer
  }
  const ioBufferPool: ExclusiveIoBuffers[] = []
  const acquireIoBuffers = (): ExclusiveIoBuffers =>
    ioBufferPool.pop() ?? {
      hashScratch64k: Buffer.allocUnsafe(HASH_BLOCK_BYTES),
      streamWindow: Buffer.allocUnsafe(streamWindowBytes)
    }
  const releaseIoBuffers = (bufs: ExclusiveIoBuffers): void => {
    if (ioBufferPool.length < MAX_POOLED_IO_BUFFERS) {
      ioBufferPool.push(bufs)
    }
  }

  const metrics: IncrementalFileCursorMetrics = {
    cacheHits: 0,
    incrementalReads: 0,
    fullReads: 0,
    truncationResets: 0,
    evictions: 0,
    bytesRead: 0,
    verificationBytesRead: 0,
    totalDiskBytesRead: 0,
    bytesSkipped: 0,
    wasmChunkScans: 0,
    oversizedLinesSkipped: 0
  }

  const touchEntry = (key: string, entry: CursorCacheEntry): void => {
    if (entries.has(key)) {
      entries.delete(key)
    }
    entries.set(key, entry)
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value
      if (oldestKey === undefined) {
        break
      }
      entries.delete(oldestKey)
      metrics.evictions++
    }
  }

  /**
   * Scans a complete `\n`-terminated buffer slice (`completeChunk[completeChunk.byteLength - 1] === 0x0A`)
   * into `state` and returns whether WASM executed the scan.
   */
  const scanCompleteNewlineSlice = (
    completeChunk: NodeBuffer,
    format: JsonlTranscriptFormat,
    state: AccumulatedCursorState
  ): boolean => {
    const sliceLen = completeChunk.byteLength
    if (sliceLen <= 0) {
      return false
    }

    if (wasmScanner) {
      const wasmOut = wasmScanner(completeChunk, format)
      if (wasmOut && wasmOut.consumedBytes === sliceLen) {
        feedWasmRecords(state, wasmOut.records)
        metrics.wasmChunkScans++
        return true
      }
    }

    if (useRustWasm) {
      const rustScan = scanJsonlChunk(completeChunk, format, {
        flushTrailingLine: false,
        codexLastTotalTokens: state.kind === 'codex' ? state.lastTotalTokens : -1,
        codexInitialModel: state.kind === 'codex' ? state.latestModel : null
      })
      if (rustScan.consumedBytes === sliceLen) {
        feedRustScannedRecords(state, rustScan.records)
        if (
          state.kind === 'codex' &&
          Number.isFinite(rustScan.nextCodexLastTotalTokens) &&
          rustScan.nextCodexLastTotalTokens > state.lastTotalTokens
        ) {
          state.lastTotalTokens = rustScan.nextCodexLastTotalTokens
        }
        if (rustScan.engine === 'wasm') {
          metrics.wasmChunkScans++
          return true
        }
        return false
      }
    }

    feedCompleteLinesJs(state, completeChunk.toString('utf8', 0, sliceLen))
    return false
  }

  const executeReadAndParse = async (
    filePath: string,
    normalizedPath: string,
    key: string,
    format: JsonlTranscriptFormat
  ): Promise<IncrementalCursorReadResult | null> => {
    const ioBufs = acquireIoBuffers()
    let fh: fs.FileHandle | null = null
    try {
      fh = await fs.open(filePath, 'r')
      const liveStat = await fh.stat()
      if (!liveStat.isFile()) {
        return null
      }
      const newSize = liveStat.size
      const newMtimeMs = liveStat.mtimeMs
      const liveIdentity = extractFileIdentity(
        liveStat as unknown as RuntimeExtendedStats
      )

      const existing = entries.get(key)
      let identityMatches = false
      let committedPrefixIntact = false
      let trailingSuffixIntact = false
      let verifiedPrefixHasher: RollingFullDigestHasher | null = null
      let verificationBytesThisCall = 0

      if (existing) {
        identityMatches = isSameFileIdentity(existing.identity, liveIdentity)
        if (identityMatches) {
          if (existing.parsedByteOffset === 0) {
            committedPrefixIntact = true
            verifiedPrefixHasher = new RollingFullDigestHasher()
          } else if (newSize >= existing.parsedByteOffset) {
            const prefixCheck = await readFullRangeRollingDigest(
              fh,
              0,
              existing.parsedByteOffset,
              ioBufs.hashScratch64k
            )
            verificationBytesThisCall += prefixCheck.physicalBytesRead
            if (prefixCheck.ok && prefixCheck.digest === existing.prefixFullDigest) {
              committedPrefixIntact = true
              verifiedPrefixHasher = prefixCheck.hasher
            }
          }

          if (committedPrefixIntact && newSize === existing.size) {
            if (existing.size <= existing.parsedByteOffset) {
              trailingSuffixIntact = existing.tailFullDigest === 'none'
            } else {
              const tailCheck = await readFullRangeRollingDigest(
                fh,
                existing.parsedByteOffset,
                newSize - existing.parsedByteOffset,
                ioBufs.hashScratch64k
              )
              verificationBytesThisCall += tailCheck.physicalBytesRead
              trailingSuffixIntact =
                tailCheck.ok && tailCheck.digest === existing.tailFullDigest
            }
          }
        }
      }

      // Verified cache hit: file identity, byte size, AND exact full-byte rolling digest match
      if (
        existing &&
        existing.size === newSize &&
        identityMatches &&
        committedPrefixIntact &&
        trailingSuffixIntact
      ) {
        if (existing.mtimeMs !== newMtimeMs) {
          existing.mtimeMs = newMtimeMs
        }
        metrics.cacheHits++
        metrics.verificationBytesRead += verificationBytesThisCall
        metrics.totalDiskBytesRead += verificationBytesThisCall
        metrics.bytesSkipped += newSize
        touchEntry(key, existing)
        return {
          steps: existing.materialized.steps.map(cloneCursorStep),
          logModel: existing.materialized.logModel,
          sessionMetaId: existing.materialized.sessionMetaId,
          readMode: 'cache-hit',
          bytesRead: 0,
          verificationBytesRead: verificationBytesThisCall,
          totalDiskBytesRead: verificationBytesThisCall,
          bytesSkipped: newSize,
          size: newSize,
          mtimeMs: newMtimeMs,
          parsedByteOffset: existing.parsedByteOffset,
          trailingBytes: existing.size - existing.parsedByteOffset,
          usedWasmScanner: false,
          skippedOversizedLines: 0
        }
      }

      let state: AccumulatedCursorState
      let parsedByteOffset: number
      let readMode: IncrementalReadMode
      let bytesSkippedThisCall = 0
      let prefixHasher: RollingFullDigestHasher

      const shrankOrRotated =
        Boolean(existing) &&
        (newSize < existing!.parsedByteOffset ||
          newSize < existing!.size ||
          !identityMatches ||
          !committedPrefixIntact ||
          (newSize === existing!.size && !trailingSuffixIntact))

      if (shrankOrRotated) {
        metrics.truncationResets++
      }

      if (
        existing &&
        !shrankOrRotated &&
        identityMatches &&
        committedPrefixIntact &&
        verifiedPrefixHasher &&
        newSize > existing.parsedByteOffset
      ) {
        // Clone state immutably so cached snapshots are never mutated in-place
        state = cloneAccumulatedState(existing.accumulatedState)
        parsedByteOffset = existing.parsedByteOffset
        prefixHasher = verifiedPrefixHasher
        readMode = 'incremental'
        bytesSkippedThisCall = parsedByteOffset
        metrics.incrementalReads++
      } else {
        state = createInitialState(format)
        parsedByteOffset = 0
        prefixHasher = new RollingFullDigestHasher()
        readMode = 'full'
        bytesSkippedThisCall = 0
        metrics.fullReads++
      }

      // Bounded chunk streaming over `[parsedByteOffset .. newSize)`:
      // - Uses exclusive `ioBufs.streamWindow` (never shared across concurrent reads).
      // - Collects partial line chunks in `carryChunks` without repeated `Buffer.concat`.
      // - Enforces `maxSingleLineBytes` (default 16 MB): oversized lines without `\n` switch
      //   to streaming drop mode (`0` bytes retained in RAM) while keeping `parsedByteOffset`,
      //   `prefixFullDigest`, and `tailFullDigest` 100% exact.
      let readCursor = parsedByteOffset
      let actualBytesRead = 0
      let usedWasmScanner = false
      let skippedOversizedThisCall = 0
      let carryChunks: NodeBuffer[] = []
      let carryTotalBytes = 0
      let droppingOversizedLine = false
      let oversizedPrefixRolling = null as RollingFullDigestHasher | null
      let oversizedTailRolling = null as RollingFullDigestHasher | null
      let oversizedByteCount = 0

      const commitCompleteSlice = (slice: NodeBuffer): void => {
        if (slice.byteLength <= 0) return
        if (scanCompleteNewlineSlice(slice, format, state)) {
          usedWasmScanner = true
        }
        prefixHasher.update(slice)
        parsedByteOffset += slice.byteLength
      }

      const startOversizedDrop = (extraPart?: Uint8Array): void => {
        droppingOversizedLine = true
        oversizedPrefixRolling = prefixHasher.clone()
        oversizedTailRolling = new RollingFullDigestHasher()
        oversizedByteCount = 0
        for (let i = 0; i < carryChunks.length; i++) {
          oversizedPrefixRolling.update(carryChunks[i])
          oversizedTailRolling.update(carryChunks[i])
          oversizedByteCount += carryChunks[i].byteLength
        }
        carryChunks = []
        carryTotalBytes = 0
        if (extraPart && extraPart.byteLength > 0) {
          oversizedPrefixRolling.update(extraPart)
          oversizedTailRolling.update(extraPart)
          oversizedByteCount += extraPart.byteLength
        }
      }

      const appendPendingFragment = (fragment: Uint8Array): void => {
        if (fragment.byteLength <= 0) return
        if (droppingOversizedLine) {
          oversizedPrefixRolling!.update(fragment)
          oversizedTailRolling!.update(fragment)
          oversizedByteCount += fragment.byteLength
          return
        }
        if (carryTotalBytes + fragment.byteLength > maxSingleLineBytes) {
          startOversizedDrop(fragment)
          return
        }
        const copy = Buffer.from(fragment)
        carryChunks.push(copy)
        carryTotalBytes += copy.byteLength
      }

      const finishOversizedLineAtNewline = (headThroughNewline: Uint8Array): void => {
        oversizedPrefixRolling!.update(headThroughNewline)
        oversizedByteCount += headThroughNewline.byteLength
        prefixHasher = oversizedPrefixRolling!
        parsedByteOffset += oversizedByteCount
        droppingOversizedLine = false
        oversizedPrefixRolling = null
        oversizedTailRolling = null
        oversizedByteCount = 0
        skippedOversizedThisCall++
        metrics.oversizedLinesSkipped++
      }

      const processFreshRemainderSlice = (slice: NodeBuffer): void => {
        let offset = 0
        while (offset < slice.byteLength) {
          const remSlice = slice.subarray(offset)
          const firstNl = remSlice.indexOf(0x0a)
          if (firstNl < 0) {
            appendPendingFragment(remSlice)
            break
          }
          // If the next line exceeds `maxSingleLineBytes`, skip just that single line cleanly
          if (firstNl + 1 > maxSingleLineBytes) {
            const hugeLine = remSlice.subarray(0, firstNl + 1)
            prefixHasher.update(hugeLine)
            parsedByteOffset += hugeLine.byteLength
            skippedOversizedThisCall++
            metrics.oversizedLinesSkipped++
            offset += firstNl + 1
            continue
          }
          // Batch as many consecutive normal-sized complete lines as possible in one WASM scan!
          let batchEnd = firstNl + 1
          while (batchEnd < remSlice.byteLength) {
            const nextRelNl = remSlice.subarray(batchEnd).indexOf(0x0a)
            if (nextRelNl < 0) {
              break
            }
            const lineLen = nextRelNl + 1
            if (lineLen > maxSingleLineBytes) {
              break
            }
            batchEnd += lineLen
          }
          commitCompleteSlice(remSlice.subarray(0, batchEnd))
          offset += batchEnd
        }
      }

      while (readCursor < newSize) {
        const toRead = Math.min(streamWindowBytes, newSize - readCursor)
        const { bytesRead } = await fh.read(ioBufs.streamWindow, 0, toRead, readCursor)
        if (bytesRead <= 0) {
          break
        }
        readCursor += bytesRead
        actualBytesRead += bytesRead
        const windowSlice = ioBufs.streamWindow.subarray(0, bytesRead)

        if (droppingOversizedLine) {
          const firstNl = windowSlice.indexOf(0x0a)
          if (firstNl < 0) {
            appendPendingFragment(windowSlice)
          } else {
            finishOversizedLineAtNewline(windowSlice.subarray(0, firstNl + 1))
            if (firstNl + 1 < bytesRead) {
              processFreshRemainderSlice(windowSlice.subarray(firstNl + 1, bytesRead))
            }
          }
        } else if (carryTotalBytes === 0) {
          processFreshRemainderSlice(windowSlice)
        } else {
          const firstNl = windowSlice.indexOf(0x0a)
          if (firstNl < 0) {
            appendPendingFragment(windowSlice)
          } else {
            const headPart = windowSlice.subarray(0, firstNl + 1)
            const totalStitchedLen = carryTotalBytes + headPart.byteLength
            if (totalStitchedLen > maxSingleLineBytes) {
              startOversizedDrop()
              finishOversizedLineAtNewline(headPart)
            } else {
              const stitchedLine = Buffer.concat(
                [...carryChunks, headPart],
                totalStitchedLen
              )
              carryChunks = []
              carryTotalBytes = 0
              commitCompleteSlice(stitchedLine)
            }
            if (firstNl + 1 < bytesRead) {
              processFreshRemainderSlice(windowSlice.subarray(firstNl + 1, bytesRead))
            }
          }
        }
      }

      let uncommittedTrailing: NodeBuffer | null = null
      let trailingBytesCount = 0
      let tailFullDigest = 'none'

      if (droppingOversizedLine) {
        // EOF reached inside an unterminated >maxSingleLineBytes trailing line:
        // Zero payload bytes kept in memory, while preserving exact trailing byte count & rolling digest!
        uncommittedTrailing = null
        trailingBytesCount = oversizedByteCount
        tailFullDigest = oversizedTailRolling ? oversizedTailRolling.digest() : 'none'
        skippedOversizedThisCall++
        metrics.oversizedLinesSkipped++
      } else if (carryTotalBytes > 0) {
        uncommittedTrailing =
          carryChunks.length === 1
            ? carryChunks[0]
            : Buffer.concat(carryChunks, carryTotalBytes)
        trailingBytesCount = uncommittedTrailing.byteLength
        tailFullDigest = hashInMemoryBytesRolling(uncommittedTrailing)
      }

      const materialized = materializeCursorState(state, uncommittedTrailing)
      const effectiveSize = parsedByteOffset + trailingBytesCount
      const prefixFullDigest = prefixHasher.digest()
      const totalDiskBytesThisCall = actualBytesRead + verificationBytesThisCall

      metrics.bytesRead += actualBytesRead
      metrics.verificationBytesRead += verificationBytesThisCall
      metrics.totalDiskBytesRead += totalDiskBytesThisCall
      metrics.bytesSkipped += bytesSkippedThisCall

      const nextEntry: CursorCacheEntry = {
        key,
        filePath,
        normalizedPath,
        format,
        size: effectiveSize,
        mtimeMs: newMtimeMs,
        identity: liveIdentity,
        parsedByteOffset,
        prefixFullDigest,
        tailFullDigest,
        accumulatedState: state,
        materialized
      }
      touchEntry(key, nextEntry)

      return {
        steps: materialized.steps.map(cloneCursorStep),
        logModel: materialized.logModel,
        sessionMetaId: materialized.sessionMetaId,
        readMode,
        bytesRead: actualBytesRead,
        verificationBytesRead: verificationBytesThisCall,
        totalDiskBytesRead: totalDiskBytesThisCall,
        bytesSkipped: bytesSkippedThisCall,
        size: effectiveSize,
        mtimeMs: newMtimeMs,
        parsedByteOffset,
        trailingBytes: trailingBytesCount,
        usedWasmScanner,
        skippedOversizedLines: skippedOversizedThisCall
      }
    } catch {
      return null
    } finally {
      if (fh) {
        try {
          await fh.close()
        } catch {
          // ignore close errors
        }
      }
      releaseIoBuffers(ioBufs)
    }
  }

  return {
    setWasmChunkScanner(scanner: WasmJsonlChunkScanner | null) {
      wasmScanner = scanner
    },

    async readAndParse(filePath, format, _precomputedStat) {
      const normalizedPath = normalizeCursorPath(filePath)
      const key = `${format}\0${normalizedPath}`
      const prev = inFlightByKey.get(key) ?? Promise.resolve(null)
      const runPromise = prev
        .catch(() => null)
        .then(() => executeReadAndParse(filePath, normalizedPath, key, format))
      inFlightByKey.set(key, runPromise)
      try {
        return await runPromise
      } finally {
        if (inFlightByKey.get(key) === runPromise) {
          inFlightByKey.delete(key)
        }
      }
    },

    getEntrySnapshot(filePath, format) {
      const normalizedPath = normalizeCursorPath(filePath)
      if (format) {
        const exact = entries.get(`${format}\0${normalizedPath}`)
        if (!exact) return null
        return {
          filePath: exact.filePath,
          format: exact.format,
          size: exact.size,
          mtimeMs: exact.mtimeMs,
          parsedByteOffset: exact.parsedByteOffset,
          trailingBytes: exact.size - exact.parsedByteOffset,
          accumulatedStepCount: exact.materialized.steps.length,
          logModel: exact.materialized.logModel,
          sessionMetaId: exact.materialized.sessionMetaId
        }
      }
      for (const entry of entries.values()) {
        if (entry.normalizedPath === normalizedPath) {
          return {
            filePath: entry.filePath,
            format: entry.format,
            size: entry.size,
            mtimeMs: entry.mtimeMs,
            parsedByteOffset: entry.parsedByteOffset,
            trailingBytes: entry.size - entry.parsedByteOffset,
            accumulatedStepCount: entry.materialized.steps.length,
            logModel: entry.materialized.logModel,
            sessionMetaId: entry.materialized.sessionMetaId
          }
        }
      }
      return null
    },

    size() {
      return entries.size
    },

    invalidate(filePath?: string) {
      if (!filePath) {
        entries.clear()
        return
      }
      const normalizedPath = normalizeCursorPath(filePath)
      for (const k of Array.from(entries.keys())) {
        const entry = entries.get(k)
        if (entry && entry.normalizedPath === normalizedPath) {
          entries.delete(k)
        }
      }
    },

    getMetrics() {
      return { ...metrics }
    },

    resetMetrics() {
      metrics.cacheHits = 0
      metrics.incrementalReads = 0
      metrics.fullReads = 0
      metrics.truncationResets = 0
      metrics.evictions = 0
      metrics.bytesRead = 0
      metrics.verificationBytesRead = 0
      metrics.totalDiskBytesRead = 0
      metrics.bytesSkipped = 0
      metrics.wasmChunkScans = 0
      metrics.oversizedLinesSkipped = 0
    }
  }
}

/**
 * Reads only up to `maxBytes` from offset 0 to extract the first line of a JSONL file,
 * avoiding full multi-MB transcript reads when inspecting `session_meta` headers.
 */
export async function readFirstJsonlLine(
  filePath: string,
  maxBytes = 8192
): Promise<string | null> {
  let fh: fs.FileHandle | null = null
  try {
    fh = await fs.open(filePath, 'r')
    const buf = Buffer.allocUnsafe(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    if (bytesRead <= 0) {
      return ''
    }
    const slice = buf.subarray(0, bytesRead)
    const nl = slice.indexOf(0x0a)
    const end = nl >= 0 ? nl : bytesRead
    return slice.toString('utf8', 0, end).trim()
  } catch {
    return null
  } finally {
    if (fh) {
      try {
        await fh.close()
      } catch {
        // ignore close errors
      }
    }
  }
}

export type SqliteWalFingerprintMetrics = {
  hits: number
  misses: number
  evictions: number
}

export interface SqliteFingerprintCache {
  computeFingerprint(dbPath: string): Promise<string | null>
  computeFingerprintSync(dbPath: string): string | null
  getAsync<T>(
    dbPath: string,
    queryKey: string
  ): Promise<{ hit: true; fp: string; value: T } | { hit: false; fp: string | null }>
  get<T>(
    dbPath: string,
    queryKey: string
  ): { hit: true; fp: string; value: T } | { hit: false; fp: string | null }
  set<T>(dbPath: string, queryKey: string, fp: string | null, value: T): void
  invalidate(dbPath?: string): void
  getMetrics(): SqliteWalFingerprintMetrics
  size(): number
}

const DEFAULT_MAX_SQLITE_CACHE_ENTRIES = 256
const SQLITE_HEADER_PROBE_BYTES = 100
const WAL_SYNC_PROBE_BYTES = 128
const SHM_PROBE_BYTES = 96

const asyncHashPool64k: NodeBuffer[] = []
function acquireAsyncScratch64k(): NodeBuffer {
  return asyncHashPool64k.pop() ?? Buffer.allocUnsafe(HASH_BLOCK_BYTES)
}
function releaseAsyncScratch64k(buf: NodeBuffer): void {
  if (asyncHashPool64k.length < MAX_POOLED_IO_BUFFERS) {
    asyncHashPool64k.push(buf)
  }
}

async function readAsyncProbeDigest(
  targetPath: string,
  maxProbeBytes: number
): Promise<{ stat: fs.FileStats; id: FileIdentity; digest: string } | null> {
  let fh: fs.FileHandle | null = null
  try {
    fh = await fs.open(targetPath, 'r')
    const st = await fh.stat()
    if (!st.isFile()) {
      return null
    }
    const id = extractFileIdentity(st as unknown as RuntimeExtendedStats)
    if (st.size <= 0) {
      return { stat: st, id, digest: '0' }
    }
    const headLen = Math.min(maxProbeBytes, st.size)
    const buf = Buffer.allocUnsafe(headLen)
    const { bytesRead } = await fh.read(buf, 0, headLen, 0)
    const digest = hashSnapshotFnv1a64(
      bytesRead === headLen ? buf : buf.subarray(0, Math.max(0, bytesRead))
    )
    return { stat: st, id, digest }
  } catch {
    return null
  } finally {
    if (fh) {
      try {
        await fh.close()
      } catch {
        // ignore close errors
      }
    }
  }
}

async function readAsyncFullRollingFileSignature(
  targetPath: string
): Promise<{ stat: fs.FileStats; id: FileIdentity; digest: string } | null> {
  const scratch = acquireAsyncScratch64k()
  let fh: fs.FileHandle | null = null
  try {
    fh = await fs.open(targetPath, 'r')
    const st = await fh.stat()
    if (!st.isFile()) {
      return null
    }
    const id = extractFileIdentity(st as unknown as RuntimeExtendedStats)
    if (st.size <= 0) {
      return { stat: st, id, digest: '0' }
    }
    const check = await readFullRangeRollingDigest(fh, 0, st.size, scratch)
    return {
      stat: st,
      id,
      digest: check.ok ? check.digest : 'unreadable'
    }
  } catch {
    return null
  } finally {
    if (fh) {
      try {
        await fh.close()
      } catch {
        // ignore close errors
      }
    }
    releaseAsyncScratch64k(scratch)
  }
}

/**
 * Non-blocking async content + identity signature for `.jsonl`, `.db`, or `.sqlite` files:
 * - Uses async `fs.open` + `await fh.read` with an exclusive pooled 64 KB buffer so multi-MB
 *   transcripts or `-wal` files NEVER block Node's event loop synchronously!
 */
export async function computeFastFileSignature(filePath: string): Promise<string | null> {
  const lower = filePath.toLowerCase()
  if (lower.endsWith('.db') || lower.endsWith('.sqlite')) {
    return computeSqliteCompositeFingerprintAsync(filePath)
  }
  const info = await readAsyncFullRollingFileSignature(filePath)
  if (!info) {
    return null
  }
  return `${info.stat.size}:${info.stat.mtimeMs}:${info.id.dev ?? 0}:${info.id.ino ?? 0}:${Math.floor(info.id.birthtimeMs ?? 0)}:${info.digest}`
}

async function computeSqliteCompositeFingerprintAsync(
  dbPath: string
): Promise<string | null> {
  const dbProbe = await readAsyncProbeDigest(dbPath, SQLITE_HEADER_PROBE_BYTES)
  if (!dbProbe) {
    return null
  }
  const [walInfo, shmProbe] = await Promise.all([
    readAsyncFullRollingFileSignature(`${dbPath}-wal`),
    readAsyncProbeDigest(`${dbPath}-shm`, SHM_PROBE_BYTES)
  ])
  const walSig = walInfo
    ? `${walInfo.stat.size}:${walInfo.stat.mtimeMs}:${walInfo.id.ino ?? 0}:${walInfo.digest}`
    : 'nowal'
  const shmSig = shmProbe
    ? `${shmProbe.stat.size}:${shmProbe.stat.mtimeMs}:${shmProbe.id.ino ?? 0}:${shmProbe.digest}`
    : 'noshm'
  return `${dbProbe.stat.size}:${dbProbe.stat.mtimeMs}:${dbProbe.id.ino ?? 0}:${dbProbe.digest}|${walSig}|${shmSig}`
}

function readSyncBoundedProbeDigest(
  targetPath: string,
  totalSize: number,
  headMax: number,
  tailMax: number
): string {
  if (totalSize <= 0) {
    return '0'
  }
  let fd: number | null = null
  try {
    fd = openSync(targetPath, 'r')
    const headLen = Math.min(headMax, totalSize)
    if (tailMax <= 0 || totalSize <= headLen) {
      const buf = Buffer.allocUnsafe(headLen)
      const n = readSync(fd, buf, 0, headLen, 0)
      return hashSnapshotFnv1a64(n === headLen ? buf : buf.subarray(0, Math.max(0, n)))
    }
    const tailLen = Math.min(tailMax, totalSize - headLen)
    const buf = Buffer.allocUnsafe(headLen + tailLen)
    const nHead = readSync(fd, buf, 0, headLen, 0)
    const nTail = readSync(fd, buf, nHead, tailLen, Math.max(0, totalSize - tailLen))
    return hashSnapshotFnv1a64(buf.subarray(0, Math.max(0, nHead + nTail)))
  } catch {
    return 'unreadable'
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore close errors
      }
    }
  }
}

function computeSqliteCompositeFingerprintSyncBounded(dbPath: string): string | null {
  try {
    const st = statSync(dbPath)
    if (!st.isFile()) {
      return null
    }
    const id = extractFileIdentity(st as unknown as RuntimeExtendedStats)
    const dbHdr = readSyncBoundedProbeDigest(dbPath, st.size, SQLITE_HEADER_PROBE_BYTES, 0)
    let walSig = 'nowal'
    try {
      const walPath = `${dbPath}-wal`
      const walSt = statSync(walPath)
      if (walSt.isFile()) {
        const walId = extractFileIdentity(walSt as unknown as RuntimeExtendedStats)
        const walDigest = readSyncBoundedProbeDigest(
          walPath,
          walSt.size,
          WAL_SYNC_PROBE_BYTES,
          WAL_SYNC_PROBE_BYTES
        )
        walSig = `${walSt.size}:${walSt.mtimeMs}:${walId.ino ?? 0}:${walDigest}`
      }
    } catch {
      // WAL optional
    }
    let shmSig = 'noshm'
    try {
      const shmPath = `${dbPath}-shm`
      const shmSt = statSync(shmPath)
      if (shmSt.isFile()) {
        const shmId = extractFileIdentity(shmSt as unknown as RuntimeExtendedStats)
        const shmDigest = readSyncBoundedProbeDigest(
          shmPath,
          shmSt.size,
          SHM_PROBE_BYTES,
          0
        )
        shmSig = `${shmSt.size}:${shmSt.mtimeMs}:${shmId.ino ?? 0}:${shmDigest}`
      }
    } catch {
      // SHM optional
    }
    return `${st.size}:${st.mtimeMs}:${id.ino ?? 0}:${dbHdr}|${walSig}|${shmSig}`
  } catch {
    return null
  }
}

/**
 * Bounded LRU cache for SQLite bill & session queries keyed by `dbPath` + `${dbPath}-wal` + `${dbPath}-shm`
 * `(size, mtimeMs, ino)` + SQLite 100-byte header change-counter & WAL/SHM digests.
 */
export function createSqliteFingerprintCache(options?: {
  maxEntries?: number
}): SqliteFingerprintCache {
  const maxEntries =
    typeof options?.maxEntries === 'number' &&
    Number.isFinite(options.maxEntries) &&
    options.maxEntries > 0
      ? Math.floor(options.maxEntries)
      : DEFAULT_MAX_SQLITE_CACHE_ENTRIES

  const store = new Map<
    string,
    { dbPath: string; normalizedDbPath: string; fp: string; value: unknown }
  >()
  const metrics: SqliteWalFingerprintMetrics = {
    hits: 0,
    misses: 0,
    evictions: 0
  }

  const lookupWithFp = <T>(
    dbPath: string,
    fp: string | null,
    queryKey: string
  ): { hit: true; fp: string; value: T } | { hit: false; fp: string | null } => {
    if (!fp) {
      metrics.misses++
      return { hit: false, fp: null }
    }
    const normalizedDbPath = normalizeCursorPath(dbPath)
    const key = `${normalizedDbPath}\0${queryKey}`
    const existing = store.get(key)
    if (existing && existing.fp === fp) {
      store.delete(key)
      store.set(key, existing)
      metrics.hits++
      return { hit: true, fp, value: existing.value as T }
    }
    metrics.misses++
    return { hit: false, fp }
  }

  const computeFingerprint = (dbPath: string): Promise<string | null> =>
    computeSqliteCompositeFingerprintAsync(dbPath)

  const computeFingerprintSync = (dbPath: string): string | null =>
    computeSqliteCompositeFingerprintSyncBounded(dbPath)

  return {
    computeFingerprint,
    computeFingerprintSync,

    async getAsync<T>(dbPath: string, queryKey: string) {
      const fp = await computeFingerprint(dbPath)
      return lookupWithFp<T>(dbPath, fp, queryKey)
    },

    get<T>(dbPath: string, queryKey: string) {
      const fp = computeFingerprintSync(dbPath)
      return lookupWithFp<T>(dbPath, fp, queryKey)
    },

    set<T>(dbPath: string, queryKey: string, fp: string | null, value: T) {
      if (!fp) {
        return
      }
      const normalizedDbPath = normalizeCursorPath(dbPath)
      const key = `${normalizedDbPath}\0${queryKey}`
      if (store.has(key)) {
        store.delete(key)
      }
      store.set(key, { dbPath, normalizedDbPath, fp, value })
      while (store.size > maxEntries) {
        const oldestKey = store.keys().next().value
        if (oldestKey === undefined) {
          break
        }
        store.delete(oldestKey)
        metrics.evictions++
      }
    },

    invalidate(dbPath?: string) {
      if (!dbPath) {
        store.clear()
        return
      }
      const normalizedDbPath = normalizeCursorPath(dbPath)
      for (const k of Array.from(store.keys())) {
        const item = store.get(k)
        if (item && item.normalizedDbPath === normalizedDbPath) {
          store.delete(k)
        }
      }
    },

    getMetrics() {
      return { ...metrics }
    },

    size() {
      return store.size
    }
  }
}
