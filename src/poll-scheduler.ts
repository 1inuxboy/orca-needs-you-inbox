import { getBotScopeKey, type RawBotChat, type RawBotItem, type RawBotSummary } from './domain.ts'
import type { InboxSnapshot } from './protocol.ts'
import { hashSnapshotFnv1a64 } from './pure-ts-fast-utils.ts'

export const DEFAULT_MIN_COLD_SKIP_TICKS = 2
export const DEFAULT_MAX_COLD_SKIP_TICKS = 4
export const DEFAULT_MAX_COLD_TTL_MS = 60_000
export const DEFAULT_IDLE_POLLS_TO_ENTER_COLD = 2
export const DEFAULT_PAUSED_BOT_SKIP_TICKS = 10
export const DEFAULT_PAUSED_BOT_TTL_MS = 150_000
export const DEFAULT_CHATS_CACHE_TTL_MS = 60_000
export const DEFAULT_CLOSED_ITEMS_CACHE_TTL_MS = 120_000

export type PollReason =
  | 'initial'
  | 'timer'
  | 'manual'
  | 'mutation'
  | 'env_switch'
  | 'panel_open'
  | 'settings'

export type PollRequestOptions = {
  /**
   * Bypasses cold-tier per-bot cache so 100% of bots are polled live in real time.
   * Required for manual panel/command refresh, post-reply mutation refresh, and env switches.
   */
  forceFull?: boolean
  /**
   * Signals that a state-mutating user action occurred. If a poll started prior to this
   * mutation is currently in-flight, queues at most 1 trailing refresh instead of dropping
   * the refresh or spawning overlapping CLI storms.
   */
  stateMutated?: boolean
  reason?: PollReason
}

export type CachedBotItemsPayload = {
  needsYou: RawBotItem[]
  active: RawBotItem[]
  closed: RawBotItem[]
}

export type BotActivityTier = 'hot' | 'cold'

export type BotTierEntry = {
  botId: string
  tier: BotActivityTier
  paused: boolean
  consecutiveIdlePolls: number
  remainingSkipTicks: number
  lastPolledAtMs: number
  cachedUntilMs: number
  changedOnLastPoll: boolean
  lastItemsDigest: string
  cachedItems: CachedBotItemsPayload
  cachedChats: readonly RawBotChat[] | null
  cachedChatsAtMs: number
  cachedClosedAtMs: number
  needsClosedBackfill?: boolean
}

export type BotPollPlan = {
  botsToPoll: RawBotSummary[]
  cachedBots: Array<{
    bot: RawBotSummary
    items: CachedBotItemsPayload
    chats: readonly RawBotChat[] | null
  }>
  coldSkippedBotIds: Set<string>
}

export type PollExecutionContext = {
  readonly forceFull: boolean
  readonly reason: PollReason
  readonly startMutationSeq: number
  updateEnvironment(nextTargetEnvironment: string, nextEpoch: number): void
  markUsedColdCache(): void
  markUsedSlowCache(): void
}

export type SnapshotPublishDecision = {
  digest: string
  shouldPersistStorage: boolean
  shouldBroadcastPanel: boolean
}

export type PollSchedulerMetrics = {
  totalRunsStarted: number
  coalescedInFlightCount: number
  queuedTrailingCount: number
  coalescedTrailingCount: number
  trailingRunsExecuted: number
  activeConcurrentRuns: number
  peakConcurrentRuns: number
  liveBotPolls: number
  coldBotSkips: number
  pausedBotSkips: number
  chatsCacheHits: number
  closedItemsCacheHits: number
  forceFullBypassCount: number
  digestChecks: number
  digestShortCircuits: number
  storageWritesSaved: number
  panelBroadcastsSaved: number
}

export type PollSchedulerOptions<TSnapshot = InboxSnapshot> = {
  minColdSkipTicks?: number
  maxColdSkipTicks?: number
  maxColdTtlMs?: number
  idlePollsToEnterCold?: number
  pausedBotSkipTicks?: number
  pausedBotTtlMs?: number
  chatsCacheTtlMs?: number
  closedItemsCacheTtlMs?: number
  hashFn?: (input: string) => string
  digestSnapshot?: (snapshot: TSnapshot) => string
}

/**
 * Zero-dependency, zero-allocation 64-bit FNV-1a streaming hash over UTF-8 bytes.
 * Uses four 16-bit V8 SMI limbs to match standard 64-bit FNV-1a
 * (`offset = 0xcbf29ce484222325`, `prime = 0x00000100000001b3`) bit-for-bit without BigInt heap churn.
 */
export function fnv1a64Hex(input: string): string {
  return hashSnapshotFnv1a64(input)
}

function serializeRawItemKeyFields(item: RawBotItem): string {
  const uid = typeof item.uid === 'string' ? item.uid : ''
  const num = typeof item.number === 'number' && Number.isFinite(item.number) ? item.number : ''
  const status = typeof item.status === 'string' ? item.status : ''
  const version =
    typeof item.version === 'number' && Number.isFinite(item.version) ? item.version : ''
  const lastEventId = typeof item.lastEventId === 'string' ? item.lastEventId : ''
  const qEventId = typeof item.question?.eventId === 'string' ? item.question.eventId : ''
  const updatedAt =
    typeof item.updatedAt === 'number' || typeof item.updatedAt === 'string'
      ? String(item.updatedAt)
      : ''
  const closedAt =
    typeof item.closedAt === 'number' || typeof item.closedAt === 'string'
      ? String(item.closedAt)
      : ''
  const lastActivityAt =
    typeof item.lastActivityAt === 'number' || typeof item.lastActivityAt === 'string'
      ? String(item.lastActivityAt)
      : ''
  const title = typeof item.title === 'string' ? item.title : ''
  const linksCount = Array.isArray(item.links) ? item.links.length : 0
  return `${uid}|${num}|${status}|${version}|${lastEventId}|${qEventId}|${updatedAt}|${closedAt}|${lastActivityAt}|${linksCount}|${title}`
}

/**
 * Deterministic 64-bit digest over a bot's categorized `bot item list` results.
 */
export function computeBotItemsDigest(
  payload: CachedBotItemsPayload,
  hashFn: (input: string) => string = hashSnapshotFnv1a64
): string {
  if (
    payload.needsYou.length === 0 &&
    payload.active.length === 0 &&
    payload.closed.length === 0
  ) {
    return hashFn('empty:0:0:0')
  }
  const parts: string[] = [
    `counts:${payload.needsYou.length}:${payload.active.length}:${payload.closed.length}`
  ]
  for (const item of payload.needsYou) {
    parts.push('N:', serializeRawItemKeyFields(item))
  }
  for (const item of payload.active) {
    parts.push('A:', serializeRawItemKeyFields(item))
  }
  for (const item of payload.closed) {
    parts.push('C:', serializeRawItemKeyFields(item))
  }
  return hashFn(parts.join('\n'))
}

/**
 * Computes a deterministic content digest of an `InboxSnapshot`, ignoring the volatile numeric
 * `lastSyncedAt` timestamp while preserving `hasSynced` (`lastSyncedAt !== null`) so the initial
 * cold-start skeleton -> synced transition is always broadcast and persisted.
 */
export function computeSnapshotContentDigest(
  snapshot: InboxSnapshot,
  hashFn: (input: string) => string = hashSnapshotFnv1a64
): string {
  const canonical = {
    hasSynced: snapshot.lastSyncedAt !== null,
    items: snapshot.items,
    activePipelines: snapshot.activePipelines,
    waitingPipelines: snapshot.waitingPipelines ?? [],
    completedPipelines: snapshot.completedPipelines ?? [],
    unreadCompletedCount: snapshot.unreadCompletedCount ?? 0,
    pollError: snapshot.pollError ?? null,
    pollErrorKind: snapshot.pollErrorKind ?? null,
    partialWarnings: snapshot.partialWarnings ?? [],
    pollIntervalSeconds: snapshot.pollIntervalSeconds,
    notificationsEnabled: snapshot.notificationsEnabled,
    colorTheme: snapshot.colorTheme ?? 'orca',
    targetEnvironment: snapshot.targetEnvironment ?? 'local',
    availableEnvironments: snapshot.availableEnvironments ?? [],
    isRemoteEnvironment: Boolean(snapshot.isRemoteEnvironment)
  }
  return hashFn(JSON.stringify(canonical))
}

function normalizeEnvKey(targetEnvironment?: string | null): string {
  if (typeof targetEnvironment !== 'string') {
    return 'local'
  }
  const trimmed = targetEnvironment.trim()
  return trimmed.length > 0 ? trimmed : 'local'
}

export type PollScheduler<TSnapshot = InboxSnapshot> = ReturnType<
  typeof createPollScheduler<TSnapshot>
>

export function createPollScheduler<TSnapshot = InboxSnapshot>(
  options: PollSchedulerOptions<TSnapshot> = {}
) {
  const minColdSkipTicks =
    typeof options.minColdSkipTicks === 'number' && Number.isFinite(options.minColdSkipTicks)
      ? Math.max(1, Math.floor(options.minColdSkipTicks))
      : DEFAULT_MIN_COLD_SKIP_TICKS
  const maxColdSkipTicks =
    typeof options.maxColdSkipTicks === 'number' && Number.isFinite(options.maxColdSkipTicks)
      ? Math.max(minColdSkipTicks, Math.floor(options.maxColdSkipTicks))
      : Math.max(minColdSkipTicks, DEFAULT_MAX_COLD_SKIP_TICKS)
  const maxColdTtlMs =
    typeof options.maxColdTtlMs === 'number' && Number.isFinite(options.maxColdTtlMs)
      ? Math.max(0, Math.floor(options.maxColdTtlMs))
      : DEFAULT_MAX_COLD_TTL_MS
  const idlePollsToEnterCold =
    typeof options.idlePollsToEnterCold === 'number' &&
    Number.isFinite(options.idlePollsToEnterCold)
      ? Math.max(1, Math.floor(options.idlePollsToEnterCold))
      : DEFAULT_IDLE_POLLS_TO_ENTER_COLD
  const pausedBotSkipTicks =
    typeof options.pausedBotSkipTicks === 'number' &&
    Number.isFinite(options.pausedBotSkipTicks)
      ? Math.max(1, Math.floor(options.pausedBotSkipTicks))
      : DEFAULT_PAUSED_BOT_SKIP_TICKS
  const pausedBotTtlMs =
    typeof options.pausedBotTtlMs === 'number' && Number.isFinite(options.pausedBotTtlMs)
      ? Math.max(0, Math.floor(options.pausedBotTtlMs))
      : DEFAULT_PAUSED_BOT_TTL_MS
  const chatsCacheTtlMs =
    typeof options.chatsCacheTtlMs === 'number' && Number.isFinite(options.chatsCacheTtlMs)
      ? Math.max(0, Math.floor(options.chatsCacheTtlMs))
      : DEFAULT_CHATS_CACHE_TTL_MS
  const closedItemsCacheTtlMs =
    typeof options.closedItemsCacheTtlMs === 'number' &&
    Number.isFinite(options.closedItemsCacheTtlMs)
      ? Math.max(0, Math.floor(options.closedItemsCacheTtlMs))
      : DEFAULT_CLOSED_ITEMS_CACHE_TTL_MS
  const hashFn = options.hashFn ?? hashSnapshotFnv1a64
  const digestSnapshot: (snapshot: TSnapshot) => string =
    options.digestSnapshot ??
    ((snapshot: TSnapshot) =>
      computeSnapshotContentDigest(snapshot as unknown as InboxSnapshot, hashFn))

  const metrics: PollSchedulerMetrics = {
    totalRunsStarted: 0,
    coalescedInFlightCount: 0,
    queuedTrailingCount: 0,
    coalescedTrailingCount: 0,
    trailingRunsExecuted: 0,
    activeConcurrentRuns: 0,
    peakConcurrentRuns: 0,
    liveBotPolls: 0,
    coldBotSkips: 0,
    pausedBotSkips: 0,
    chatsCacheHits: 0,
    closedItemsCacheHits: 0,
    forceFullBypassCount: 0,
    digestChecks: 0,
    digestShortCircuits: 0,
    storageWritesSaved: 0,
    panelBroadcastsSaved: 0
  }

  // Per-environment bot tier maps & dirty/hot overrides
  const botTiersByEnv = new Map<string, Map<string, BotTierEntry>>()
  const forcedHotBotsByEnv = new Map<string, Set<string>>()

  // Per-environment snapshot digests
  const lastStoredDigestByEnv = new Map<string, string>()
  const lastPublishedDigestByEnv = new Map<string, string>()

  // Singleflight & trailing refresh state
  let mutationSeq = 0

  type InFlightState = {
    id: number
    targetEnvironment: string
    epoch: number
    forceFull: boolean
    usedColdCache: boolean
    usedSlowCache: boolean
    hasPotentialColdCache: boolean
    startMutationSeq: number
    superseded: boolean
    onIdle?: () => void
    supersededTrailings: TrailingState[]
    promise: Promise<TSnapshot>
  }

  type TrailingState = {
    targetEnvironment: string
    epoch: number
    forceFull: boolean
    reason: PollReason
    onIdle?: () => void
    executor: (ctx: PollExecutionContext) => Promise<TSnapshot>
    promise: Promise<TSnapshot>
    resolve: (value: TSnapshot | PromiseLike<TSnapshot>) => void
    reject: (reason?: unknown) => void
  }

  let nextRunId = 1
  let inFlight: InFlightState | null = null
  let pendingTrailing: TrailingState | null = null

  const getEnvBotMap = (targetEnvironment: string): Map<string, BotTierEntry> => {
    const envKey = normalizeEnvKey(targetEnvironment)
    let map = botTiersByEnv.get(envKey)
    if (!map) {
      map = new Map<string, BotTierEntry>()
      botTiersByEnv.set(envKey, map)
    }
    return map
  }

  const getEnvForcedHotSet = (targetEnvironment: string): Set<string> => {
    const envKey = normalizeEnvKey(targetEnvironment)
    let set = forcedHotBotsByEnv.get(envKey)
    if (!set) {
      set = new Set<string>()
      forcedHotBotsByEnv.set(envKey, set)
    }
    return set
  }

  const hasPotentialColdBots = (targetEnvironment: string): boolean => {
    const envKey = normalizeEnvKey(targetEnvironment)
    const map = botTiersByEnv.get(envKey)
    if (!map || map.size === 0) {
      return false
    }
    for (const entry of map.values()) {
      if (
        (entry.tier === 'cold' && entry.remainingSkipTicks > 0 && maxColdTtlMs > 0) ||
        (entry.cachedChats !== null && entry.cachedChatsAtMs > 0 && chatsCacheTtlMs > 0) ||
        (entry.cachedClosedAtMs > 0 && closedItemsCacheTtlMs > 0 && !entry.needsClosedBackfill)
      ) {
        return true
      }
    }
    return false
  }

  const computeColdSkipWindow = (consecutiveIdlePolls: number): number => {
    if (consecutiveIdlePolls < idlePollsToEnterCold) {
      return 0
    }
    const step = consecutiveIdlePolls - idlePollsToEnterCold
    return Math.min(maxColdSkipTicks, minColdSkipTicks + step)
  }

  const markBotHot = (targetEnvironment: string, botId: string): void => {
    const cleanId = typeof botId === 'string' ? botId.trim() : ''
    if (!cleanId) {
      return
    }
    const envKey = normalizeEnvKey(targetEnvironment)
    getEnvForcedHotSet(envKey).add(cleanId)
    const entry = botTiersByEnv.get(envKey)?.get(cleanId)
    if (entry) {
      entry.tier = 'hot'
      entry.consecutiveIdlePolls = 0
      entry.remainingSkipTicks = 0
    }
  }

  const notifyStateMutation = (targetEnvironment?: string, botId?: string): number => {
    mutationSeq += 1
    if (targetEnvironment && botId) {
      markBotHot(targetEnvironment, botId)
    }
    return mutationSeq
  }

  const settleTrailingWaiter = (
    waiter: TrailingState,
    outcome: { ok: true; value: TSnapshot } | { ok: false; error: unknown }
  ): void => {
    if (outcome.ok) {
      waiter.resolve(outcome.value)
    } else {
      waiter.reject(outcome.error)
    }
  }

  const drainSupersededTrailings = (
    waiters: TrailingState[],
    outcome: { ok: true; value: TSnapshot } | { ok: false; error: unknown }
  ): void => {
    while (waiters.length > 0) {
      const waiter = waiters.shift()!
      settleTrailingWaiter(waiter, outcome)
    }
  }

  const invokeOnIdleSafely = (cb?: () => unknown): void => {
    if (typeof cb !== 'function') {
      return
    }
    try {
      const res = cb()
      if (
        res !== null &&
        (typeof res === 'object' || typeof res === 'function') &&
        typeof (res as { then?: unknown }).then === 'function'
      ) {
        void Promise.resolve(res).catch(() => {
          // Isolate async onIdle errors from causing unhandled rejections.
        })
      }
    } catch {
      // Isolate synchronous onIdle throws so runPoll callers never hang or reject unhandled.
    }
  }

  const launchExecution = (params: {
    targetEnvironment: string
    epoch: number
    forceFull: boolean
    hasPotentialSlowCache?: boolean
    reason: PollReason
    onIdle?: () => void
    executor: (ctx: PollExecutionContext) => Promise<TSnapshot>
    isTrailing: boolean
    inheritedSupersededTrailings?: TrailingState[]
  }): Promise<TSnapshot> => {
    const runId = nextRunId++
    const envKey = normalizeEnvKey(params.targetEnvironment)
    const startMutationSeq = mutationSeq
    const potentialCold = !params.forceFull && hasPotentialColdBots(envKey)

    const state: InFlightState = {
      id: runId,
      targetEnvironment: envKey,
      epoch: params.epoch,
      forceFull: params.forceFull,
      usedColdCache: false,
      usedSlowCache: false,
      hasPotentialColdCache: potentialCold || params.hasPotentialSlowCache === true,
      startMutationSeq,
      superseded: false,
      onIdle: params.onIdle,
      supersededTrailings: params.inheritedSupersededTrailings
        ? [...params.inheritedSupersededTrailings]
        : [],
      promise: undefined as unknown as Promise<TSnapshot>
    }

    const isCurrentActiveInFlight = (): boolean =>
      inFlight === state && inFlight.id === runId && !state.superseded

    const ctx: PollExecutionContext = {
      get forceFull() {
        return state.forceFull
      },
      get reason() {
        return params.reason
      },
      get startMutationSeq() {
        return state.startMutationSeq
      },
      updateEnvironment(nextTargetEnvironment: string, nextEpoch: number): void {
        // Strict ownership guard: once superseded, cancelled, or completed, a stale executor
        // must NEVER mutate shared scheduler queues (`pendingTrailing` / `inFlight`).
        if (!isCurrentActiveInFlight()) {
          return
        }
        const nextEnvKey = normalizeEnvKey(nextTargetEnvironment)
        state.targetEnvironment = nextEnvKey
        state.epoch = nextEpoch
        // Any trailing poll queued under the prior (environment, epoch) before this self-switch
        // must never be orphaned: park it on this execution so it settles deterministically with
        // this self-switched run (and frees `pendingTrailing` for new epoch requests).
        if (
          pendingTrailing &&
          (pendingTrailing.targetEnvironment !== nextEnvKey ||
            pendingTrailing.epoch !== nextEpoch)
        ) {
          state.supersededTrailings.push(pendingTrailing)
          pendingTrailing = null
        }
        // Self-switching into a new environment should always do a fresh full-coverage pass
        // unless cold cache already exists on that target environment.
        if (!state.forceFull) {
          state.hasPotentialColdCache = hasPotentialColdBots(nextEnvKey)
        }
      },
      markUsedColdCache(): void {
        if (!isCurrentActiveInFlight()) {
          return
        }
        state.usedColdCache = true
        state.hasPotentialColdCache = true
      },
      markUsedSlowCache(): void {
        if (!isCurrentActiveInFlight() || state.forceFull) {
          return
        }
        state.usedSlowCache = true
        state.hasPotentialColdCache = true
      }
    }

    if (inFlight) {
      inFlight.superseded = true
    }

    let resolveTracked!: (value: TSnapshot | PromiseLike<TSnapshot>) => void
    let rejectTracked!: (reason?: unknown) => void
    const trackedPromise = new Promise<TSnapshot>((resolve, reject) => {
      resolveTracked = resolve
      rejectTracked = reject
    })
    state.promise = trackedPromise
    inFlight = state

    metrics.totalRunsStarted += 1
    if (params.isTrailing) {
      metrics.trailingRunsExecuted += 1
    }
    metrics.activeConcurrentRuns += 1
    if (metrics.activeConcurrentRuns > metrics.peakConcurrentRuns) {
      metrics.peakConcurrentRuns = metrics.activeConcurrentRuns
    }

    const execPromise = (async () => {
      return await params.executor(ctx)
    })()

    const handlePostExecution = (
      outcome: { ok: true; value: TSnapshot } | { ok: false; error: unknown }
    ): (() => void) | undefined => {
      metrics.activeConcurrentRuns = Math.max(0, metrics.activeConcurrentRuns - 1)
      const wasActiveOwner = isCurrentActiveInFlight()
      state.superseded = true
      drainSupersededTrailings(state.supersededTrailings, outcome)
      if (!wasActiveOwner) {
        return undefined
      }
      inFlight = null

      if (pendingTrailing) {
        if (
          pendingTrailing.targetEnvironment === state.targetEnvironment &&
          pendingTrailing.epoch === state.epoch
        ) {
          const trailing = pendingTrailing
          pendingTrailing = null
          const trailingRun = launchExecution({
            targetEnvironment: trailing.targetEnvironment,
            epoch: trailing.epoch,
            forceFull: trailing.forceFull,
            reason: trailing.reason,
            onIdle: trailing.onIdle ?? state.onIdle,
            executor: trailing.executor,
            isTrailing: true
          })
          trailingRun.then(trailing.resolve, trailing.reject)
          return undefined
        }

        // Never drop a mismatched trailing waiter without settling its Promise.
        const mismatchedTrailing = pendingTrailing
        pendingTrailing = null
        settleTrailingWaiter(mismatchedTrailing, outcome)
      }

      return state.onIdle
    }

    execPromise.then(
      (value) => {
        const idleCb = handlePostExecution({ ok: true, value })
        resolveTracked(value)
        invokeOnIdleSafely(idleCb)
      },
      (error) => {
        const idleCb = handlePostExecution({ ok: false, error })
        rejectTracked(error)
        invokeOnIdleSafely(idleCb)
      }
    )

    return trackedPromise
  }

  const runPoll = (
    params: {
      targetEnvironment: string
      epoch: number
      forceFull?: boolean
      hasPotentialSlowCache?: boolean
      stateMutated?: boolean
      reason?: PollReason
      onIdle?: () => void
    },
    executor: (ctx: PollExecutionContext) => Promise<TSnapshot>
  ): Promise<TSnapshot> => {
    const envKey = normalizeEnvKey(params.targetEnvironment)
    const forceFull = params.forceFull === true
    const reason: PollReason = params.reason ?? (forceFull ? 'manual' : 'timer')
    if (params.stateMutated === true) {
      mutationSeq += 1
    }

    if (
      inFlight &&
      inFlight.targetEnvironment === envKey &&
      inFlight.epoch === params.epoch
    ) {
      if (params.onIdle && !inFlight.onIdle) {
        inFlight.onIdle = params.onIdle
      }

      const inFlightIsFullCoverage =
        inFlight.forceFull ||
        (!inFlight.usedColdCache && !inFlight.usedSlowCache && !inFlight.hasPotentialColdCache)
      const mutatedAfterInFlightStart = mutationSeq > inFlight.startMutationSeq
      const needsTrailingFullRefresh =
        mutatedAfterInFlightStart || (forceFull && !inFlightIsFullCoverage)

      if (!needsTrailingFullRefresh) {
        metrics.coalescedInFlightCount += 1
        return inFlight.promise
      }

      if (
        pendingTrailing &&
        pendingTrailing.targetEnvironment === envKey &&
        pendingTrailing.epoch === params.epoch
      ) {
        pendingTrailing.forceFull = pendingTrailing.forceFull || forceFull || params.stateMutated === true
        if (forceFull && pendingTrailing.reason === 'timer') {
          pendingTrailing.reason = reason
        }
        if (params.onIdle && !pendingTrailing.onIdle) {
          pendingTrailing.onIdle = params.onIdle
        }
        metrics.coalescedTrailingCount += 1
        return pendingTrailing.promise
      }

      if (pendingTrailing) {
        inFlight.supersededTrailings.push(pendingTrailing)
        pendingTrailing = null
      }

      let resolveTrailing!: (value: TSnapshot | PromiseLike<TSnapshot>) => void
      let rejectTrailing!: (reason?: unknown) => void
      const trailingPromise = new Promise<TSnapshot>((resolve, reject) => {
        resolveTrailing = resolve
        rejectTrailing = reject
      })
      pendingTrailing = {
        targetEnvironment: envKey,
        epoch: params.epoch,
        forceFull: forceFull || params.stateMutated === true,
        reason,
        onIdle: params.onIdle,
        executor,
        promise: trailingPromise,
        resolve: resolveTrailing,
        reject: rejectTrailing
      }
      metrics.queuedTrailingCount += 1
      return trailingPromise
    }

    // Superseding an active inFlight across an environment/epoch boundary without explicit
    // cancelInFlight: transfer any pendingTrailing waiter so it settles deterministically when
    // its paired inFlight (or the superseding execution) finishes.
    const orphanedTrailings: TrailingState[] = []
    if (pendingTrailing) {
      if (inFlight) {
        inFlight.supersededTrailings.push(pendingTrailing)
      } else {
        orphanedTrailings.push(pendingTrailing)
      }
      pendingTrailing = null
    }

    return launchExecution({
      targetEnvironment: envKey,
      epoch: params.epoch,
      forceFull,
      hasPotentialSlowCache: params.hasPotentialSlowCache,
      reason,
      onIdle: params.onIdle,
      executor,
      isTrailing: false,
      inheritedSupersededTrailings: orphanedTrailings
    })
  }

  const cancelInFlight = (fallbackResult: TSnapshot): void => {
    if (inFlight) {
      const cancelled = inFlight
      cancelled.superseded = true
      inFlight = null
      drainSupersededTrailings(cancelled.supersededTrailings, {
        ok: true,
        value: fallbackResult
      })
    }
    if (pendingTrailing) {
      const staleTrailing = pendingTrailing
      pendingTrailing = null
      staleTrailing.resolve(fallbackResult)
    }
  }

  const isInFlight = (): boolean => inFlight !== null

  const planBotPollCycle = (params: {
    targetEnvironment: string
    bots: readonly RawBotSummary[]
    nowMs: number
    forceFull: boolean
    activeWorkerBotIds?: ReadonlySet<string>
    externalWakeBotIds?: ReadonlySet<string>
    execCtx?: PollExecutionContext
  }): BotPollPlan => {
    const envKey = normalizeEnvKey(params.targetEnvironment)
    const botMap = getEnvBotMap(envKey)
    const forcedHot = getEnvForcedHotSet(envKey)

    // Prune deleted bots so per-environment tier map never leaks memory
    const currentBotKeys = new Set(params.bots.map((b) => getBotScopeKey(b.id, b.server)))
    for (const trackedKey of Array.from(botMap.keys())) {
      if (!currentBotKeys.has(trackedKey)) {
        botMap.delete(trackedKey)
        forcedHot.delete(trackedKey)
      }
    }

    const botsToPoll: RawBotSummary[] = []
    const cachedBots: BotPollPlan['cachedBots'] = []
    const coldSkippedBotIds = new Set<string>()

    for (const bot of params.bots) {
      const botKey = getBotScopeKey(bot.id, bot.server)
      const entry = botMap.get(botKey)
      const isForcedHot = forcedHot.delete(botKey) || (!bot.server && forcedHot.delete(bot.id))
      const hasActiveWorker =
        params.activeWorkerBotIds?.has(botKey) === true ||
        (!bot.server && params.activeWorkerBotIds?.has(bot.id) === true)
      const hasExternalWake =
        params.externalWakeBotIds?.has(botKey) === true ||
        (!bot.server && params.externalWakeBotIds?.has(bot.id) === true)

      const isPausedNow = bot.paused === true
      const unpausedSinceLastPoll = entry !== undefined && entry.paused && !isPausedNow
      const isPausedIdleCached =
        isPausedNow &&
        entry !== undefined &&
        entry.cachedItems.needsYou.length === 0 &&
        entry.cachedItems.active.length === 0 &&
        entry.remainingSkipTicks > 0 &&
        pausedBotTtlMs > 0 &&
        params.nowMs >= entry.lastPolledAtMs &&
        params.nowMs < entry.cachedUntilMs &&
        !isForcedHot &&
        !hasActiveWorker &&
        !hasExternalWake

      const wouldBeColdEligible =
        !unpausedSinceLastPoll &&
        entry?.needsClosedBackfill !== true &&
        (isPausedIdleCached ||
          (entry !== undefined &&
            entry.tier === 'cold' &&
            entry.remainingSkipTicks > 0 &&
            maxColdTtlMs > 0 &&
            params.nowMs >= entry.lastPolledAtMs &&
            params.nowMs < entry.cachedUntilMs &&
            !isForcedHot &&
            !hasActiveWorker &&
            !hasExternalWake))

      if (params.forceFull) {
        if (wouldBeColdEligible) {
          metrics.forceFullBypassCount += 1
        }
        metrics.liveBotPolls += 1
        botsToPoll.push(bot)
        continue
      }

      if (wouldBeColdEligible && entry) {
        entry.remainingSkipTicks = Math.max(0, entry.remainingSkipTicks - 1)
        metrics.coldBotSkips += 1
        if (isPausedIdleCached) {
          metrics.pausedBotSkips += 1
        }
        coldSkippedBotIds.add(botKey)
        cachedBots.push({
          bot,
          items: {
            needsYou: [...entry.cachedItems.needsYou],
            active: [...entry.cachedItems.active],
            closed: [...entry.cachedItems.closed]
          },
          chats: entry.cachedChats
        })
        continue
      }

      metrics.liveBotPolls += 1
      botsToPoll.push(bot)
    }

    if (coldSkippedBotIds.size > 0) {
      if (params.execCtx) {
        params.execCtx.markUsedColdCache()
      } else if (
        inFlight &&
        !inFlight.superseded &&
        !inFlight.forceFull &&
        inFlight.targetEnvironment === envKey
      ) {
        inFlight.usedColdCache = true
        inFlight.hasPotentialColdCache = true
      }
    }

    return {
      botsToPoll,
      cachedBots,
      coldSkippedBotIds
    }
  }

  const recordBotPollSuccess = (params: {
    targetEnvironment: string
    botId: string
    nowMs: number
    items: CachedBotItemsPayload
    hasActiveWorker?: boolean
    paused?: boolean
    refreshedClosed?: boolean
    needsClosedBackfill?: boolean
  }): BotTierEntry => {
    const envKey = normalizeEnvKey(params.targetEnvironment)
    const botMap = getEnvBotMap(envKey)
    const prev = botMap.get(params.botId)
    const nextDigest = computeBotItemsDigest(params.items, hashFn)
    const changed = prev !== undefined && prev.lastItemsDigest !== nextDigest
    const isPaused = params.paused === true
    const needsClosedBackfill = params.needsClosedBackfill === true
    const hasOpenOrWorkingActivity =
      params.items.needsYou.length > 0 ||
      params.items.active.length > 0 ||
      params.hasActiveWorker === true ||
      needsClosedBackfill

    let tier: BotActivityTier = 'hot'
    let consecutiveIdlePolls = 0
    let remainingSkipTicks = 0
    let cachedUntilMs = params.nowMs + maxColdTtlMs

    if (hasOpenOrWorkingActivity) {
      tier = 'hot'
      consecutiveIdlePolls = 0
      remainingSkipTicks = 0
    } else if (isPaused && pausedBotTtlMs > 0) {
      // Paused bot with no pending needs_you/in_progress items: skip with bounded 2.5m fallback TTL.
      tier = 'cold'
      consecutiveIdlePolls = Math.max(idlePollsToEnterCold, (prev?.consecutiveIdlePolls ?? 0) + 1)
      remainingSkipTicks = pausedBotSkipTicks
      cachedUntilMs = params.nowMs + pausedBotTtlMs
    } else if (changed) {
      // State changed to empty/completed-only on this poll: stay Hot for 1 confirmation cycle (0 skip)
      tier = 'hot'
      consecutiveIdlePolls = 1
      remainingSkipTicks = 0
    } else {
      consecutiveIdlePolls = (prev?.consecutiveIdlePolls ?? 0) + 1
      if (consecutiveIdlePolls >= idlePollsToEnterCold && maxColdTtlMs > 0) {
        tier = 'cold'
        remainingSkipTicks = computeColdSkipWindow(consecutiveIdlePolls)
      } else {
        tier = 'hot'
        remainingSkipTicks = 0
      }
    }

    const preserveChats = prev !== undefined && prev.cachedChats !== null
    const cachedClosedAtMs = needsClosedBackfill
      ? 0
      : params.refreshedClosed !== false
        ? params.nowMs
        : (prev?.cachedClosedAtMs ?? params.nowMs)

    const entry: BotTierEntry = {
      botId: params.botId,
      tier,
      paused: isPaused,
      consecutiveIdlePolls,
      remainingSkipTicks,
      lastPolledAtMs: params.nowMs,
      cachedUntilMs,
      changedOnLastPoll: changed,
      lastItemsDigest: nextDigest,
      cachedItems: {
        needsYou: [...params.items.needsYou],
        active: [...params.items.active],
        closed: [...params.items.closed]
      },
      // Preserve cachedChats with its original timestamp; TTL + unknown-chatId checks govern reuse
      cachedChats: preserveChats ? prev.cachedChats : null,
      cachedChatsAtMs: preserveChats ? prev.cachedChatsAtMs : 0,
      cachedClosedAtMs,
      needsClosedBackfill
    }
    botMap.set(params.botId, entry)
    return entry
  }

  const recordBotPollFailure = (targetEnvironment: string, botId: string): void => {
    const envKey = normalizeEnvKey(targetEnvironment)
    const botMap = botTiersByEnv.get(envKey)
    if (!botMap) {
      return
    }
    // Never reuse stale cache after a failure: force immediate live retry on the next cycle
    botMap.delete(botId)
  }

  const recordBotChats = (
    targetEnvironment: string,
    botId: string,
    chats: readonly RawBotChat[] | null,
    nowMs?: number
  ): void => {
    const envKey = normalizeEnvKey(targetEnvironment)
    const entry = botTiersByEnv.get(envKey)?.get(botId)
    if (!entry) {
      return
    }
    entry.cachedChats = chats ? [...chats] : null
    entry.cachedChatsAtMs =
      chats !== null
        ? typeof nowMs === 'number' && Number.isFinite(nowMs)
          ? nowMs
          : entry.lastPolledAtMs
        : 0
  }

  const getCachedBotChats = (
    targetEnvironment: string,
    botId: string
  ): readonly RawBotChat[] | null => {
    const envKey = normalizeEnvKey(targetEnvironment)
    return botTiersByEnv.get(envKey)?.get(botId)?.cachedChats ?? null
  }

  const getFreshCachedBotChats = (
    targetEnvironment: string,
    botId: string,
    nowMs: number,
    ttlMsOverride?: number
  ): readonly RawBotChat[] | null => {
    const ttl =
      typeof ttlMsOverride === 'number' && Number.isFinite(ttlMsOverride)
        ? Math.max(0, ttlMsOverride)
        : chatsCacheTtlMs
    if (ttl <= 0) {
      return null
    }
    const envKey = normalizeEnvKey(targetEnvironment)
    const entry = botTiersByEnv.get(envKey)?.get(botId)
    if (!entry || entry.cachedChats === null || entry.cachedChatsAtMs <= 0) {
      return null
    }
    if (nowMs >= entry.cachedChatsAtMs && nowMs - entry.cachedChatsAtMs < ttl) {
      metrics.chatsCacheHits += 1
      return entry.cachedChats
    }
    return null
  }

  const getFreshCachedClosedItems = (
    targetEnvironment: string,
    botId: string,
    nowMs: number,
    ttlMsOverride?: number
  ): { closed: RawBotItem[]; prevOpenUids: Set<string> } | null => {
    const ttl =
      typeof ttlMsOverride === 'number' && Number.isFinite(ttlMsOverride)
        ? Math.max(0, ttlMsOverride)
        : closedItemsCacheTtlMs
    if (ttl <= 0) {
      return null
    }
    const envKey = normalizeEnvKey(targetEnvironment)
    const entry = botTiersByEnv.get(envKey)?.get(botId)
    if (!entry || entry.cachedClosedAtMs <= 0 || entry.needsClosedBackfill === true) {
      return null
    }
    if (nowMs >= entry.cachedClosedAtMs && nowMs - entry.cachedClosedAtMs < ttl) {
      metrics.closedItemsCacheHits += 1
      const prevOpenUids = new Set<string>()
      for (const item of [...entry.cachedItems.needsYou, ...entry.cachedItems.active]) {
        if (typeof item.uid === 'string' && item.uid.trim()) {
          prevOpenUids.add(item.uid.trim())
        }
      }
      return {
        closed: [...entry.cachedItems.closed],
        prevOpenUids
      }
    }
    return null
  }

  const getBotTierState = (
    targetEnvironment: string,
    botId: string
  ): BotTierEntry | undefined => {
    const envKey = normalizeEnvKey(targetEnvironment)
    const entry = botTiersByEnv.get(envKey)?.get(botId)
    return entry ? { ...entry } : undefined
  }

  const evaluateSnapshotPublish = (
    targetEnvironment: string,
    snapshot: TSnapshot
  ): SnapshotPublishDecision => {
    const envKey = normalizeEnvKey(targetEnvironment)
    const digest = digestSnapshot(snapshot)
    const shouldPersistStorage = lastStoredDigestByEnv.get(envKey) !== digest
    const shouldBroadcastPanel = lastPublishedDigestByEnv.get(envKey) !== digest

    metrics.digestChecks += 1
    if (!shouldPersistStorage) {
      metrics.storageWritesSaved += 1
    }
    if (!shouldBroadcastPanel) {
      metrics.panelBroadcastsSaved += 1
    }
    if (!shouldPersistStorage && !shouldBroadcastPanel) {
      metrics.digestShortCircuits += 1
    }

    return {
      digest,
      shouldPersistStorage,
      shouldBroadcastPanel
    }
  }

  const recordStoredSnapshot = (
    targetEnvironment: string,
    snapshotOrDigest: TSnapshot | string
  ): string => {
    const envKey = normalizeEnvKey(targetEnvironment)
    const digest =
      typeof snapshotOrDigest === 'string' ? snapshotOrDigest : digestSnapshot(snapshotOrDigest)
    lastStoredDigestByEnv.set(envKey, digest)
    return digest
  }

  const recordPublishedSnapshot = (
    targetEnvironment: string,
    snapshotOrDigest: TSnapshot | string
  ): string => {
    const envKey = normalizeEnvKey(targetEnvironment)
    const digest =
      typeof snapshotOrDigest === 'string' ? snapshotOrDigest : digestSnapshot(snapshotOrDigest)
    lastPublishedDigestByEnv.set(envKey, digest)
    return digest
  }

  const clearSnapshotDigests = (targetEnvironment?: string): void => {
    if (typeof targetEnvironment === 'string') {
      const envKey = normalizeEnvKey(targetEnvironment)
      lastStoredDigestByEnv.delete(envKey)
      lastPublishedDigestByEnv.delete(envKey)
      return
    }
    lastStoredDigestByEnv.clear()
    lastPublishedDigestByEnv.clear()
  }

  const getMetrics = (): PollSchedulerMetrics => ({ ...metrics })

  return {
    runPoll,
    cancelInFlight,
    isInFlight,
    planBotPollCycle,
    recordBotPollSuccess,
    recordBotPollFailure,
    recordBotChats,
    getCachedBotChats,
    getFreshCachedBotChats,
    getFreshCachedClosedItems,
    markBotHot,
    notifyStateMutation,
    getBotTierState,
    evaluateSnapshotPublish,
    recordStoredSnapshot,
    recordPublishedSnapshot,
    clearSnapshotDigests,
    getMetrics
  }
}
