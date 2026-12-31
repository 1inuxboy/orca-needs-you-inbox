import type { JsonValue } from 'orca/worker'
import { truncateMarkdownSafe, truncateSnapshotForCache } from './domain.ts'
import type {
  ActivePipelineItem,
  CompletedPipelineItem,
  InboxSnapshot,
  RelayNode
} from './protocol.ts'
import type { TokenSummaryCacheEntry } from './token-diagnostics.ts'

/** Orca host `storage.set` hard UTF-8 serialized byte limit per key (256 KiB). */
export const STORAGE_KEY_HARD_LIMIT_BYTES = 262_144

/**
 * Plugin-side UTF-8 byte budget per storage key (200 KiB).
 * Leaves >= 56 KiB safety margin below the host 256 KiB hard ceiling.
 */
export const STORAGE_KEY_BUDGET_BYTES = 200 * 1024

/** Target payload ceiling for individual token-cache shards (185 KiB). */
export const STORAGE_SHARD_TARGET_BYTES = 185 * 1024

/** Maximum number of shards for a single logical cache key (4 * 185 KiB <= 740 KiB). */
export const MAX_TOKEN_CACHE_SHARDS = 4

export const STORAGE_WRITE_BACKOFF_BASE_MS = 30_000
export const STORAGE_WRITE_BACKOFF_MAX_MS = 10 * 60_000

const LEGACY_SHARD_INFIX = '::shard:'
const SLOT_SHARD_INFIX_A = '::slot:a:shard:'
const SLOT_SHARD_INFIX_B = '::slot:b:shard:'

export type TokenCacheSlot = 'a' | 'b'

export type ShardedTokenCacheManifest = {
  __orcaStorageSharded: 1
  version: 1 | 2
  activeSlot?: TokenCacheSlot
  generation?: number
  shardKeys: string[]
  updatedAt: number
}

export type TokenCacheBudgetWritePlan = {
  /** Shard payload writes that MUST all succeed before committing `manifestWrite`. */
  shardWrites: Array<{ key: string; value: JsonValue }>
  /** Root key commit write (either flat object or manifest pointing to `nextSlot`). */
  manifestWrite: { key: string; value: JsonValue }
  /** Ordered convenience list: `[...shardWrites, manifestWrite]`. */
  writes: Array<{ key: string; value: JsonValue }>
  /** Whitelisted inactive-slot & legacy shard keys safe to delete AFTER `manifestWrite` succeeds. */
  obsoleteShardKeys: string[]
  activeSlot: TokenCacheSlot | null
  generation: number
  stats: {
    totalEntries: number
    keptEntries: number
    droppedEntries: number
    sharded: boolean
    shardCount: number
    maxKeyBytes: number
  }
}

export function utf8JsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value)
  if (typeof serialized !== 'string') {
    return 4
  }
  return Buffer.from(serialized, 'utf8').length
}

export function buildTokenCacheShardKey(
  baseKey: string,
  shardIndex: number,
  slot?: TokenCacheSlot
): string {
  if (slot === 'a') {
    return `${baseKey}${SLOT_SHARD_INFIX_A}${shardIndex}`
  }
  if (slot === 'b') {
    return `${baseKey}${SLOT_SHARD_INFIX_B}${shardIndex}`
  }
  return `${baseKey}${LEGACY_SHARD_INFIX}${shardIndex}`
}

/**
 * Strict prefix & index whitelist for token-cache shard keys belonging to `baseKey`.
 * Prevents a corrupted or tampered manifest from reading or deleting unrelated storage keys.
 */
export function isAllowedTokenCacheShardKey(baseKey: string, candidateKey: string): boolean {
  if (!baseKey || !candidateKey) {
    return false
  }
  for (const infix of [SLOT_SHARD_INFIX_A, SLOT_SHARD_INFIX_B, LEGACY_SHARD_INFIX]) {
    const prefix = `${baseKey}${infix}`
    if (!candidateKey.startsWith(prefix)) {
      continue
    }
    const suffix = candidateKey.slice(prefix.length)
    if (!/^\d+$/.test(suffix)) {
      return false
    }
    const idx = Number(suffix)
    return Number.isInteger(idx) && idx >= 0 && idx < MAX_TOKEN_CACHE_SHARDS
  }
  return false
}

export function enumerateSlotShardKeys(baseKey: string, slot: TokenCacheSlot): string[] {
  const keys: string[] = []
  for (let i = 0; i < MAX_TOKEN_CACHE_SHARDS; i++) {
    keys.push(buildTokenCacheShardKey(baseKey, i, slot))
  }
  return keys
}

export function enumerateLegacyShardKeys(baseKey: string): string[] {
  const keys: string[] = []
  for (let i = 0; i < MAX_TOKEN_CACHE_SHARDS; i++) {
    keys.push(buildTokenCacheShardKey(baseKey, i))
  }
  return keys
}

export function isShardedTokenCacheManifest(value: unknown): value is ShardedTokenCacheManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const obj = value as Record<string, unknown>
  return (
    obj.__orcaStorageSharded === 1 &&
    Array.isArray(obj.shardKeys) &&
    obj.shardKeys.every((k) => typeof k === 'string' && k.length > 0)
  )
}

function isTokenCacheEntryLike(value: unknown): value is TokenSummaryCacheEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const obj = value as Record<string, unknown>
  return typeof obj.cacheKey === 'string' && typeof obj.fingerprint === 'string'
}

export function extractLegacyTokenCacheEntries(
  raw: unknown
): Record<string, TokenSummaryCacheEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const out: Record<string, TokenSummaryCacheEntry> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (key.startsWith('__orcaStorage')) {
      continue
    }
    if (isTokenCacheEntryLike(val)) {
      out[key] = val
    }
  }
  return out
}

export type StorageReadResult =
  | { status: 'ok'; value: JsonValue }
  | { status: 'not_found' }
  | { status: 'read_error' }

export type ReadShardedTokenCacheStatus = 'ok' | 'not_found' | 'incomplete' | 'read_error'

export type ReadShardedTokenCacheResult = {
  status: ReadShardedTokenCacheStatus
  allowWriteAndCleanup: boolean
  cache: Record<string, TokenSummaryCacheEntry>
  shardKeys: string[]
  activeSlot: TokenCacheSlot | null
  generation: number
  isLegacyV1Sharded: boolean
}

function hasShardedManifestMarker(value: unknown): boolean {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    '__orcaStorageSharded' in (value as Record<string, unknown>)
  )
}

function validateCanonicalManifestShardKeys(
  baseKey: string,
  root: Record<string, unknown>
):
  | { ok: true; activeSlot: TokenCacheSlot | null; generation: number; isLegacyV1Sharded: boolean; shardKeys: string[] }
  | { ok: false } {
  if (root.__orcaStorageSharded !== 1) {
    return { ok: false }
  }
  const version = root.version
  if (version !== 1 && version !== 2) {
    return { ok: false }
  }
  if (!Array.isArray(root.shardKeys) || root.shardKeys.length === 0 || root.shardKeys.length > MAX_TOKEN_CACHE_SHARDS) {
    return { ok: false }
  }
  if (!root.shardKeys.every((k): k is string => typeof k === 'string' && k.length > 0)) {
    return { ok: false }
  }

  let activeSlot: TokenCacheSlot | null = null
  let isLegacyV1Sharded = false
  if (version === 2) {
    if (root.activeSlot !== 'a' && root.activeSlot !== 'b') {
      return { ok: false }
    }
    activeSlot = root.activeSlot
  } else {
    if (root.activeSlot !== undefined) {
      return { ok: false }
    }
    isLegacyV1Sharded = true
  }

  // Every shard key must match the exact canonical contiguous sequence 0..N-1 for this slot (no foreign, cross-slot, duplicate, or skipped keys).
  for (let i = 0; i < root.shardKeys.length; i++) {
    const expectedKey =
      version === 2
        ? buildTokenCacheShardKey(baseKey, i, activeSlot!)
        : buildTokenCacheShardKey(baseKey, i)
    if (root.shardKeys[i] !== expectedKey) {
      return { ok: false }
    }
  }

  const generation =
    typeof root.generation === 'number' && Number.isFinite(root.generation) && root.generation >= 0
      ? Math.floor(root.generation)
      : 0

  return {
    ok: true,
    activeSlot,
    generation,
    isLegacyV1Sharded,
    shardKeys: [...root.shardKeys]
  }
}

/**
 * Detailed reader distinguishing `not_found` vs `read_error` vs `incomplete` shards.
 * When `allowWriteAndCleanup` is `false` (root read error, malformed/tampered manifest,
 * missing shard, or shard read error), callers MUST NOT overwrite or delete any shard/manifest
 * keys and MUST NOT fall back to treating a sharded marker object as a flat cache.
 */
export async function readShardedTokenCacheDetailed(
  baseKey: string,
  storageGetDetailed: (key: string) => Promise<StorageReadResult>
): Promise<ReadShardedTokenCacheResult> {
  const rootRes = await storageGetDetailed(baseKey)
  if (rootRes.status === 'read_error') {
    return {
      status: 'read_error',
      allowWriteAndCleanup: false,
      cache: {},
      shardKeys: [],
      activeSlot: null,
      generation: 0,
      isLegacyV1Sharded: false
    }
  }
  if (rootRes.status === 'not_found') {
    return {
      status: 'not_found',
      allowWriteAndCleanup: true,
      cache: {},
      shardKeys: [],
      activeSlot: null,
      generation: 0,
      isLegacyV1Sharded: false
    }
  }
  const root = rootRes.value
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return {
      status: 'not_found',
      allowWriteAndCleanup: true,
      cache: {},
      shardKeys: [],
      activeSlot: null,
      generation: 0,
      isLegacyV1Sharded: false
    }
  }
  if (!hasShardedManifestMarker(root)) {
    return {
      status: 'ok',
      allowWriteAndCleanup: true,
      cache: extractLegacyTokenCacheEntries(root),
      shardKeys: [],
      activeSlot: null,
      generation: 0,
      isLegacyV1Sharded: false
    }
  }

  const validated = validateCanonicalManifestShardKeys(baseKey, root as Record<string, unknown>)
  if (!validated.ok) {
    return {
      status: 'incomplete',
      allowWriteAndCleanup: false,
      cache: {},
      shardKeys: [],
      activeSlot: null,
      generation: 0,
      isLegacyV1Sharded: false
    }
  }

  const { activeSlot, generation, isLegacyV1Sharded, shardKeys: validShardKeys } = validated
  const merged: Record<string, TokenSummaryCacheEntry> = {}
  let hadShardErrorOrMissing = false
  for (const shardKey of validShardKeys) {
    const shardRes = await storageGetDetailed(shardKey)
    if (shardRes.status !== 'ok') {
      hadShardErrorOrMissing = true
      continue
    }
    const shardRaw = shardRes.value
    if (!shardRaw || typeof shardRaw !== 'object' || Array.isArray(shardRaw)) {
      hadShardErrorOrMissing = true
      continue
    }
    for (const [entryKey, entryVal] of Object.entries(shardRaw as Record<string, unknown>)) {
      if (isTokenCacheEntryLike(entryVal)) {
        merged[entryKey] = entryVal
      }
    }
  }

  return {
    status: hadShardErrorOrMissing ? 'incomplete' : 'ok',
    allowWriteAndCleanup: !hadShardErrorOrMissing,
    cache: merged,
    shardKeys: validShardKeys,
    activeSlot,
    generation,
    isLegacyV1Sharded
  }
}

/**
 * Convenience reader wrapping `readShardedTokenCacheDetailed` for simple `storageGet` callers.
 */
export async function readShardedTokenCache(
  baseKey: string,
  storageGet: (key: string) => Promise<JsonValue | null>
): Promise<ReadShardedTokenCacheResult> {
  return readShardedTokenCacheDetailed(baseKey, async (key) => {
    try {
      const val = await storageGet(key)
      return val === null || val === undefined ? { status: 'not_found' } : { status: 'ok', value: val }
    } catch {
      return { status: 'read_error' }
    }
  })
}

/**
 * Plans writes for `inbox.tokenSummaryCache.v1` (and env-scoped variants) using a
 * dual-slot (A/B) atomic switch protocol so every persisted key stays strictly <= `maxKeyBytes`
 * (default 200 KiB UTF-8) and partial shard failures NEVER corrupt the active slot:
 * - If the flat record fits within `maxKeyBytes`, writes a single legacy-compatible key
 *   and schedules cleanup of any whitelisted shard keys if previously sharded/dirty.
 * - Otherwise sorts entries by LRU (`lastAccessedAt` descending), packs them into
 *   <= `maxShards` shards in the INACTIVE slot (`a` <-> `b`), and commits a v2 manifest
 *   pointing to the new slot only after all shard writes succeed.
 */
export function buildTokenCacheWritePlan(
  baseKey: string,
  cache: Record<string, TokenSummaryCacheEntry>,
  options: {
    maxKeyBytes?: number
    shardTargetBytes?: number
    maxShards?: number
    previousShardKeys?: readonly string[]
    activeSlot?: TokenCacheSlot | null
    generation?: number
    sweepAllInactive?: boolean
    nowMs?: number
  } = {}
): TokenCacheBudgetWritePlan {
  const maxKeyBytes =
    typeof options.maxKeyBytes === 'number' &&
    Number.isFinite(options.maxKeyBytes) &&
    options.maxKeyBytes >= 1024
      ? Math.min(STORAGE_KEY_BUDGET_BYTES, Math.floor(options.maxKeyBytes))
      : STORAGE_KEY_BUDGET_BYTES
  const shardTargetBytes =
    typeof options.shardTargetBytes === 'number' &&
    Number.isFinite(options.shardTargetBytes) &&
    options.shardTargetBytes >= 1024
      ? Math.min(maxKeyBytes, Math.floor(options.shardTargetBytes))
      : Math.min(maxKeyBytes, STORAGE_SHARD_TARGET_BYTES)
  const maxShards =
    typeof options.maxShards === 'number' && Number.isFinite(options.maxShards)
      ? Math.max(1, Math.min(MAX_TOKEN_CACHE_SHARDS, Math.floor(options.maxShards)))
      : MAX_TOKEN_CACHE_SHARDS

  const currentSlot = options.activeSlot === 'a' || options.activeSlot === 'b' ? options.activeSlot : null
  const prevGen =
    typeof options.generation === 'number' && Number.isFinite(options.generation) && options.generation >= 0
      ? Math.floor(options.generation)
      : 0
  const prevValidShards = (options.previousShardKeys ?? []).filter((k) =>
    isAllowedTokenCacheShardKey(baseKey, k)
  )
  const hadPriorShards = prevValidShards.length > 0 || currentSlot !== null || options.sweepAllInactive === true

  const entries = Object.entries(cache).filter(([, v]) => isTokenCacheEntryLike(v))
  const totalEntries = entries.length

  const buildFlatCleanupKeys = (): string[] => {
    if (!hadPriorShards) {
      return []
    }
    const set = new Set<string>(prevValidShards)
    if (options.sweepAllInactive || currentSlot !== null) {
      for (const k of enumerateSlotShardKeys(baseKey, 'a')) set.add(k)
      for (const k of enumerateSlotShardKeys(baseKey, 'b')) set.add(k)
      for (const k of enumerateLegacyShardKeys(baseKey)) set.add(k)
    }
    return Array.from(set).filter((k) => isAllowedTokenCacheShardKey(baseKey, k))
  }

  // Fast path: flat legacy-compatible record fits within budget.
  const flatObj: Record<string, TokenSummaryCacheEntry> = {}
  for (const [k, v] of entries) {
    flatObj[k] = v
  }
  const flatBytes = utf8JsonByteLength(flatObj)
  if (flatBytes <= maxKeyBytes) {
    const manifestWrite = { key: baseKey, value: flatObj as unknown as JsonValue }
    return {
      shardWrites: [],
      manifestWrite,
      writes: [manifestWrite],
      obsoleteShardKeys: buildFlatCleanupKeys(),
      activeSlot: null,
      generation: prevGen + 1,
      stats: {
        totalEntries,
        keptEntries: totalEntries,
        droppedEntries: 0,
        sharded: false,
        shardCount: 0,
        maxKeyBytes: flatBytes
      }
    }
  }

  // Sort most recently accessed first (LRU priority).
  entries.sort((a, b) => {
    const tsDiff = (b[1]?.lastAccessedAt ?? 0) - (a[1]?.lastAccessedAt ?? 0)
    if (tsDiff !== 0) {
      return tsDiff
    }
    return a[0].localeCompare(b[0])
  })

  const shards: Array<Record<string, TokenSummaryCacheEntry>> = []
  let currentShard: Record<string, TokenSummaryCacheEntry> = {}
  let currentBytes = 2 // "{}"
  let keptEntries = 0

  for (const [k, v] of entries) {
    const entryPairBytes =
      utf8JsonByteLength(k) + 1 + utf8JsonByteLength(v) + (Object.keys(currentShard).length > 0 ? 1 : 0)
    if (entryPairBytes + 2 > shardTargetBytes) {
      continue
    }

    if (Object.keys(currentShard).length > 0 && currentBytes + entryPairBytes > shardTargetBytes) {
      shards.push(currentShard)
      if (shards.length >= maxShards) {
        currentShard = {}
        break
      }
      currentShard = {}
      currentBytes = 2
    }

    const exactAddBytes =
      utf8JsonByteLength(k) + 1 + utf8JsonByteLength(v) + (Object.keys(currentShard).length > 0 ? 1 : 0)
    if (currentBytes + exactAddBytes > maxKeyBytes) {
      continue
    }
    currentShard[k] = v
    currentBytes += exactAddBytes
    keptEntries += 1
  }

  if (Object.keys(currentShard).length > 0 && shards.length < maxShards) {
    shards.push(currentShard)
  }

  // If sharding collapsed down to 0 or 1 shard that fits in baseKey, write directly as flat record.
  if (shards.length <= 1) {
    const single = shards[0] ?? {}
    const singleBytes = utf8JsonByteLength(single)
    const manifestWrite = { key: baseKey, value: single as unknown as JsonValue }
    return {
      shardWrites: [],
      manifestWrite,
      writes: [manifestWrite],
      obsoleteShardKeys: buildFlatCleanupKeys(),
      activeSlot: null,
      generation: prevGen + 1,
      stats: {
        totalEntries,
        keptEntries,
        droppedEntries: Math.max(0, totalEntries - keptEntries),
        sharded: false,
        shardCount: 0,
        maxKeyBytes: singleBytes
      }
    }
  }

  // Dual-slot switch: write to the INACTIVE slot so active slot stays untouched until manifest commits.
  const nextSlot: TokenCacheSlot = currentSlot === 'a' ? 'b' : 'a'
  const inactiveSlot: TokenCacheSlot = nextSlot === 'a' ? 'b' : 'a'
  const nextGeneration = prevGen + 1

  const shardKeys: string[] = []
  const shardWrites: Array<{ key: string; value: JsonValue }> = []
  let peakBytes = 0

  for (let i = 0; i < shards.length; i++) {
    const shardKey = buildTokenCacheShardKey(baseKey, i, nextSlot)
    const shardVal = shards[i]
    const bytes = utf8JsonByteLength(shardVal)
    if (bytes > peakBytes) {
      peakBytes = bytes
    }
    shardKeys.push(shardKey)
    shardWrites.push({ key: shardKey, value: shardVal as unknown as JsonValue })
  }

  const manifest: ShardedTokenCacheManifest = {
    __orcaStorageSharded: 1,
    version: 2,
    activeSlot: nextSlot,
    generation: nextGeneration,
    shardKeys,
    updatedAt: typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  }
  const manifestBytes = utf8JsonByteLength(manifest)
  if (manifestBytes > peakBytes) {
    peakBytes = manifestBytes
  }
  const manifestWrite = { key: baseKey, value: manifest as unknown as JsonValue }

  // Build strict whitelist of obsolete keys: inactive slot + unused tail in nextSlot + legacy v1 shards.
  const activeSet = new Set(shardKeys)
  const obsoleteSet = new Set<string>()
  for (const k of prevValidShards) {
    if (!activeSet.has(k)) obsoleteSet.add(k)
  }
  if (hadPriorShards) {
    for (const k of enumerateSlotShardKeys(baseKey, inactiveSlot)) {
      obsoleteSet.add(k)
    }
    for (const k of enumerateLegacyShardKeys(baseKey)) {
      obsoleteSet.add(k)
    }
  }
  // Also sweep any tail shards in `nextSlot` beyond current `shards.length` if previously dirty.
  if (options.sweepAllInactive) {
    for (const k of enumerateSlotShardKeys(baseKey, nextSlot)) {
      if (!activeSet.has(k)) obsoleteSet.add(k)
    }
  }
  const obsoleteShardKeys = Array.from(obsoleteSet).filter((k) =>
    isAllowedTokenCacheShardKey(baseKey, k)
  )

  return {
    shardWrites,
    manifestWrite,
    writes: [...shardWrites, manifestWrite],
    obsoleteShardKeys,
    activeSlot: nextSlot,
    generation: nextGeneration,
    stats: {
      totalEntries,
      keptEntries,
      droppedEntries: Math.max(0, totalEntries - keptEntries),
      sharded: true,
      shardCount: shards.length,
      maxKeyBytes: peakBytes
    }
  }
}

function stripNodeHeavyFields(
  chain: readonly RelayNode[] | undefined,
  opts: { stripOutputMarkdown?: boolean; stripSummaries?: boolean }
): RelayNode[] | undefined {
  if (!chain) {
    return undefined
  }
  return chain.map((node) => {
    const next: RelayNode = { ...node }
    if (opts.stripOutputMarkdown && next.outputMarkdown) {
      next.outputMarkdown = null
    }
    if (opts.stripSummaries) {
      if (next.assignmentSummary) {
        next.assignmentSummary = null
      }
      if (next.handoffSummary) {
        next.handoffSummary = null
      }
      if (next.waitingNote) {
        next.waitingNote = null
      }
    }
    return next
  })
}

function stripPipelineHeavyFields<T extends ActivePipelineItem | CompletedPipelineItem>(
  pipelines: readonly T[],
  opts: {
    stripOutputMarkdown?: boolean
    stripCloseNote?: boolean
    stripSummaries?: boolean
    stripRelayChain?: boolean
  }
): T[] {
  return pipelines.map((pipe) => ({
    ...pipe,
    ...(opts.stripCloseNote && 'closeNote' in pipe ? { closeNote: null } : {}),
    relayChain: opts.stripRelayChain
      ? []
      : (stripNodeHeavyFields(pipe.relayChain, opts) ?? [])
  }))
}

/**
 * Guarantees `inbox.cachedSnapshot.v1` (and env-scoped variants) fits strictly
 * within `maxBytes` (default 200 KiB UTF-8) via priority-preserving progressive trimming:
 * `items` (Needs You) > `activePipelines` > `waitingPipelines` > `completedPipelines`.
 */
export function enforceSnapshotStorageBudget(
  snapshot: InboxSnapshot,
  maxBytes: number = STORAGE_KEY_BUDGET_BYTES
): InboxSnapshot {
  const safeBudget =
    Number.isFinite(maxBytes) && maxBytes >= 2048
      ? Math.min(STORAGE_KEY_BUDGET_BYTES, Math.floor(maxBytes))
      : STORAGE_KEY_BUDGET_BYTES

  let candidate = truncateSnapshotForCache(snapshot)
  if (utf8JsonByteLength(candidate) <= safeBudget) {
    return candidate
  }

  // Stage 1: Strip markdown/notes from completed pipelines (lowest priority).
  candidate = {
    ...candidate,
    completedPipelines: stripPipelineHeavyFields(candidate.completedPipelines ?? [], {
      stripOutputMarkdown: true,
      stripCloseNote: true,
      stripSummaries: true
    })
  }
  if (utf8JsonByteLength(candidate) <= safeBudget) {
    return candidate
  }

  // Stage 2: Trim completed pipelines count down to 0 if needed.
  for (const limit of [10, 5, 2, 0]) {
    if ((candidate.completedPipelines?.length ?? 0) > limit) {
      candidate = {
        ...candidate,
        completedPipelines: (candidate.completedPipelines ?? []).slice(0, limit)
      }
      if (utf8JsonByteLength(candidate) <= safeBudget) {
        return candidate
      }
    }
  }

  // Stage 3: Strip heavy outputMarkdown from waiting & active pipelines.
  candidate = {
    ...candidate,
    waitingPipelines: stripPipelineHeavyFields(candidate.waitingPipelines ?? [], {
      stripOutputMarkdown: true
    }),
    activePipelines: stripPipelineHeavyFields(candidate.activePipelines ?? [], {
      stripOutputMarkdown: true
    })
  }
  if (utf8JsonByteLength(candidate) <= safeBudget) {
    return candidate
  }

  // Stage 4: Strip heavy markdown from Needs You items' relay chains & shrink context.
  for (const maxCtx of [1024, 256, 0]) {
    candidate = {
      ...candidate,
      items: candidate.items.map((item) => ({
        ...item,
        context:
          maxCtx === 0
            ? ''
            : item.context.length > maxCtx
              ? (truncateMarkdownSafe(item.context, maxCtx) ?? item.context.slice(0, maxCtx))
              : item.context,
        ...(item.relayChain
          ? {
              relayChain: stripNodeHeavyFields(item.relayChain, {
                stripOutputMarkdown: true,
                stripSummaries: maxCtx === 0
              })
            }
          : {})
      }))
    }
    if (utf8JsonByteLength(candidate) <= safeBudget) {
      return candidate
    }
  }

  // Stage 5: Strip summaries & trim waitingPipelines, then activePipelines.
  candidate = {
    ...candidate,
    waitingPipelines: stripPipelineHeavyFields(candidate.waitingPipelines ?? [], {
      stripOutputMarkdown: true,
      stripSummaries: true
    }),
    activePipelines: stripPipelineHeavyFields(candidate.activePipelines ?? [], {
      stripOutputMarkdown: true,
      stripSummaries: true
    })
  }
  if (utf8JsonByteLength(candidate) <= safeBudget) {
    return candidate
  }

  while ((candidate.waitingPipelines?.length ?? 0) > 0 && utf8JsonByteLength(candidate) > safeBudget) {
    const nextLen = Math.floor((candidate.waitingPipelines?.length ?? 0) / 2)
    candidate = {
      ...candidate,
      waitingPipelines: (candidate.waitingPipelines ?? []).slice(0, nextLen)
    }
  }
  if (utf8JsonByteLength(candidate) <= safeBudget) {
    return candidate
  }

  while ((candidate.activePipelines?.length ?? 0) > 0 && utf8JsonByteLength(candidate) > safeBudget) {
    const nextLen = Math.floor((candidate.activePipelines?.length ?? 0) / 2)
    candidate = {
      ...candidate,
      activePipelines: (candidate.activePipelines ?? []).slice(0, nextLen)
    }
  }
  if (utf8JsonByteLength(candidate) <= safeBudget) {
    return candidate
  }

  // Stage 6: Last-resort safety net — drop relayChains on items and trim items if still oversized.
  candidate = {
    ...candidate,
    items: candidate.items.map((item) => {
      const next = { ...item, context: '' }
      delete next.relayChain
      return next
    }),
    partialWarnings: (candidate.partialWarnings ?? []).slice(0, 5)
  }
  while (candidate.items.length > 0 && utf8JsonByteLength(candidate) > safeBudget) {
    const nextLen = Math.floor(candidate.items.length / 2)
    candidate = {
      ...candidate,
      items: candidate.items.slice(0, nextLen)
    }
  }

  return candidate
}

/**
 * Trims a timestamped map (`notifiedKeys`, `repliedSnapshots`, `completedReadWatermarks`, etc.)
 * by keeping the most recent entries so the serialized UTF-8 payload stays <= `maxBytes`.
 */
export function enforceRecordStorageBudget<T>(
  record: Record<string, T>,
  getTimestamp: (value: T) => number,
  maxBytes: number = STORAGE_KEY_BUDGET_BYTES
): Record<string, T> {
  const safeBudget =
    Number.isFinite(maxBytes) && maxBytes >= 256
      ? Math.min(STORAGE_KEY_BUDGET_BYTES, Math.floor(maxBytes))
      : STORAGE_KEY_BUDGET_BYTES

  if (utf8JsonByteLength(record) <= safeBudget) {
    return record
  }

  const entries = Object.entries(record).sort((a, b) => {
    const diff = getTimestamp(b[1]) - getTimestamp(a[1])
    return diff !== 0 ? diff : a[0].localeCompare(b[0])
  })

  const kept: Record<string, T> = {}
  let currentBytes = 2 // "{}"
  for (const [k, v] of entries) {
    const pairBytes =
      utf8JsonByteLength(k) + 1 + utf8JsonByteLength(v) + (Object.keys(kept).length > 0 ? 1 : 0)
    if (currentBytes + pairBytes > safeBudget) {
      break
    }
    kept[k] = v
    currentBytes += pairBytes
  }
  return kept
}

export type StorageWriteBackoffState = {
  failures: number
  nextRetryAtMs: number
  lastBackoffMs: number
}

export type StorageWriteBackoffController = {
  canWrite(key: string): boolean
  recordSuccess(key: string): void
  recordFailure(key: string): { failures: number; backoffMs: number; nextRetryAtMs: number }
  getState(key: string): StorageWriteBackoffState | null
  clearKey(key: string): void
  clearPrefix(prefix: string): void
  clear(): void
}

export function createStorageWriteBackoffController(
  now: () => number = () => Date.now(),
  options: { baseBackoffMs?: number; maxBackoffMs?: number } = {}
): StorageWriteBackoffController {
  const baseBackoffMs =
    typeof options.baseBackoffMs === 'number' &&
    Number.isFinite(options.baseBackoffMs) &&
    options.baseBackoffMs > 0
      ? Math.floor(options.baseBackoffMs)
      : STORAGE_WRITE_BACKOFF_BASE_MS
  const maxBackoffMs =
    typeof options.maxBackoffMs === 'number' &&
    Number.isFinite(options.maxBackoffMs) &&
    options.maxBackoffMs >= baseBackoffMs
      ? Math.floor(options.maxBackoffMs)
      : STORAGE_WRITE_BACKOFF_MAX_MS

  const states = new Map<string, StorageWriteBackoffState>()

  return {
    canWrite(key: string): boolean {
      const st = states.get(key)
      if (!st) {
        return true
      }
      return now() >= st.nextRetryAtMs
    },

    recordSuccess(key: string): void {
      states.delete(key)
    },

    recordFailure(key: string): { failures: number; backoffMs: number; nextRetryAtMs: number } {
      const prev = states.get(key)
      const failures = (prev?.failures ?? 0) + 1
      const exp = Math.min(failures - 1, 6)
      const backoffMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** exp)
      const nextRetryAtMs = now() + backoffMs
      states.set(key, {
        failures,
        nextRetryAtMs,
        lastBackoffMs: backoffMs
      })
      return { failures, backoffMs, nextRetryAtMs }
    },

    getState(key: string): StorageWriteBackoffState | null {
      const st = states.get(key)
      return st ? { ...st } : null
    },

    clearKey(key: string): void {
      states.delete(key)
    },

    clearPrefix(prefix: string): void {
      for (const k of Array.from(states.keys())) {
        if (k.startsWith(prefix)) {
          states.delete(k)
        }
      }
    },

    clear(): void {
      states.clear()
    }
  }
}
