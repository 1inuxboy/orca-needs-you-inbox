import { afterEach, assert, beforeEach, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { CliRunner } from '../src/cli.ts'
import type { RawBotItem, RawBotSummary, RawWorktreeEntry } from '../src/domain.ts'
import {
  computeBotItemsDigest,
  computeSnapshotContentDigest,
  createPollScheduler,
  fnv1a64Hex,
  type PollExecutionContext
} from '../src/poll-scheduler.ts'
import {
  COMMAND_REFRESH_INBOX,
  STORAGE_KEY_CACHED,
  type InboxSnapshot
} from '../src/protocol.ts'
import {
  createFnv1a64State,
  fnv1a64DigestHex,
  fnv1a64Update,
  hashSnapshotFnv1a64
} from '../src/pure-ts-fast-utils.ts'
import * as workerModule from '../src/worker.ts'

type RecordedExec = {
  args: readonly string[]
  timeoutMs: number
}

function okJson(result: unknown): string {
  return JSON.stringify({ ok: true, result })
}

function createFakeRunner(
  handler: (
    args: readonly string[],
    options: { timeoutMs: number; signal?: AbortSignal }
  ) => Promise<string> | string
): { runner: CliRunner; calls: RecordedExec[] } {
  const calls: RecordedExec[] = []
  return {
    calls,
    runner: {
      async exec(args, options) {
        calls.push({ args, timeoutMs: options.timeoutMs })
        const stdout = await handler(args, options)
        return { stdout, stderr: '' }
      }
    }
  }
}

function makeRawItem(overrides: Record<string, unknown> = {}): RawBotItem {
  const uid = (overrides.uid as string) ?? 'uid-1'
  const number = (overrides.number as number) ?? 10
  return {
    uid,
    number,
    title: `Demo task #${number}`,
    description: 'Fallback description',
    status: 'needs_you',
    chat: {
      id: `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`,
      kind: 'home',
      title: 'Home'
    },
    question: {
      eventId: `ev-${number}`,
      gist: 'Need approval',
      text: 'Choose next action',
      decisions: [
        {
          question: 'Deploy target?',
          multi: false,
          replies: [
            { label: 'Staging', detail: 'Safe preview', recommended: true },
            { label: 'Hold', detail: 'Wait for review', recommended: false }
          ]
        }
      ]
    },
    links: [],
    version: 1,
    lastEventId: `ev-${number}`,
    lastActivityAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides
  }
}

function makeSampleSnapshot(overrides: Partial<InboxSnapshot> = {}): InboxSnapshot {
  return {
    items: [],
    activePipelines: [],
    waitingPipelines: [],
    completedPipelines: [],
    unreadCompletedCount: 0,
    lastSyncedAt: 1_700_000_000_000,
    pollError: null,
    pollErrorKind: null,
    partialWarnings: [],
    pollIntervalSeconds: 15,
    notificationsEnabled: true,
    colorTheme: 'classic',
    targetEnvironment: 'local',
    availableEnvironments: [],
    isRemoteEnvironment: false,
    ...overrides
  }
}

describe('poll-scheduler unit & 70-bot fleet benchmarks', () => {
  beforeEach(() => {
    workerModule.setWorkerTestDeps(undefined)
  })

  afterEach(() => {
    workerModule.deactivate()
    workerModule.setWorkerTestDeps(undefined)
  })

  test('64-bit FNV-1a & snapshot digest: matches standard 64-bit FNV-1a test vectors & chunk-invariant streaming, ignores volatile lastSyncedAt, and detects every meaningful state transition', () => {
    // Official 64-bit FNV-1a test vectors
    assert.equal(hashSnapshotFnv1a64(''), 'cbf29ce484222325')
    assert.equal(hashSnapshotFnv1a64('a'), 'af63dc4c8601ec8c')
    assert.equal(hashSnapshotFnv1a64('foobar'), '85944171f73967e8')

    const vectors = [
      '',
      'empty:0:0:0',
      'needs-you-inbox-70-bots',
      '跨 Bot 协同指挥塔 · 待拍板 #42 🚀🔥',
      JSON.stringify(makeSampleSnapshot({ pollError: '部分 Bot 轮询失败' }))
    ]
    for (const sample of vectors) {
      const utf8Bytes = Buffer.from(sample, 'utf8')
      assert.equal(
        fnv1a64Hex(sample),
        hashSnapshotFnv1a64(utf8Bytes),
        `Pure-TS SMI fnv1a64Hex must match Uint8Array hashSnapshotFnv1a64 bit-for-bit for: ${sample}`
      )
      // Verify chunk-boundary invariance across arbitrary byte splits
      const splitPoint = Math.floor(utf8Bytes.byteLength / 2)
      const rolling = createFnv1a64State()
      fnv1a64Update(rolling, utf8Bytes.subarray(0, splitPoint))
      fnv1a64Update(rolling, utf8Bytes.subarray(splitPoint))
      assert.equal(
        fnv1a64DigestHex(rolling),
        hashSnapshotFnv1a64(sample),
        `Streaming fnv1a64Update must be chunk-boundary invariant for: ${sample}`
      )
    }

    // Cold-start skeleton (lastSyncedAt: null) -> first sync (lastSyncedAt: T0) MUST change digest
    const coldUnsynced = makeSampleSnapshot({ lastSyncedAt: null })
    const syncedAtT0 = makeSampleSnapshot({ lastSyncedAt: 1_700_000_000_000 })
    const syncedAtT1 = makeSampleSnapshot({ lastSyncedAt: 1_700_000_015_000 })
    assert.notEqual(
      computeSnapshotContentDigest(coldUnsynced),
      computeSnapshotContentDigest(syncedAtT0),
      'null -> non-null lastSyncedAt transition must trigger initial sync broadcast'
    )
    assert.equal(
      computeSnapshotContentDigest(syncedAtT0),
      computeSnapshotContentDigest(syncedAtT1),
      'volatile numeric lastSyncedAt drift must produce identical snapshot content digest'
    )

    // Any meaningful payload change MUST change digest
    const withError = makeSampleSnapshot({
      lastSyncedAt: 1_700_000_015_000,
      pollError: 'cli offline',
      pollErrorKind: 'offline'
    })
    const withTheme = makeSampleSnapshot({
      lastSyncedAt: 1_700_000_015_000,
      colorTheme: 'restrained'
    })
    const withUnread = makeSampleSnapshot({
      lastSyncedAt: 1_700_000_015_000,
      unreadCompletedCount: 2
    })
    assert.notEqual(computeSnapshotContentDigest(syncedAtT1), computeSnapshotContentDigest(withError))
    assert.notEqual(computeSnapshotContentDigest(syncedAtT1), computeSnapshotContentDigest(withTheme))
    assert.notEqual(computeSnapshotContentDigest(syncedAtT1), computeSnapshotContentDigest(withUnread))

    // Scheduler evaluateSnapshotPublish short-circuits unchanged snapshots and tracks A -> B -> A accurately
    const scheduler = createPollScheduler()
    const pub1 = scheduler.evaluateSnapshotPublish('local', syncedAtT0)
    assert.equal(pub1.shouldPersistStorage, true)
    assert.equal(pub1.shouldBroadcastPanel, true)
    scheduler.recordStoredSnapshot('local', pub1.digest)
    scheduler.recordPublishedSnapshot('local', pub1.digest)

    const pub2 = scheduler.evaluateSnapshotPublish('local', syncedAtT1)
    assert.equal(pub2.shouldPersistStorage, false)
    assert.equal(pub2.shouldBroadcastPanel, false)
    assert.equal(scheduler.getMetrics().digestShortCircuits, 1)

    // Out-of-band theme change A -> B, then next poll B -> A must NOT falsely short-circuit
    scheduler.recordStoredSnapshot('local', withTheme)
    scheduler.recordPublishedSnapshot('local', withTheme)
    const pubBackToA = scheduler.evaluateSnapshotPublish('local', syncedAtT1)
    assert.equal(pubBackToA.shouldPersistStorage, true)
    assert.equal(pubBackToA.shouldBroadcastPanel, true)
  })

  test('Singleflight poll coalescing: deduplicates overlapping timer ticks onto in-flight promise and queues at most 1 trailing refresh on forceFull or state mutation', async () => {
    const scheduler = createPollScheduler<string>({
      digestSnapshot: (s) => hashSnapshotFnv1a64(s)
    })

    // 1. 10 overlapping automatic background timer ticks -> 1 execution, 9 coalesced, 0 trailing
    let releaseFirst!: () => void
    let execCount = 0
    const runSlow = () =>
      scheduler.runPoll({ targetEnvironment: 'local', epoch: 1, forceFull: false }, async () => {
        execCount += 1
        const seq = execCount
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
        return `snap-${seq}`
      })

    const overlappingTimers = Array.from({ length: 10 }, () => runSlow())
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(execCount, 1, 'overlapping timer ticks must never spawn parallel executions')
    assert.equal(scheduler.getMetrics().peakConcurrentRuns, 1)
    assert.equal(scheduler.getMetrics().coalescedInFlightCount, 9)
    assert.equal(scheduler.getMetrics().queuedTrailingCount, 0)

    releaseFirst()
    const timerResults = await Promise.all(overlappingTimers)
    assert.deepEqual(timerResults, Array.from({ length: 10 }, () => 'snap-1'))
    assert.equal(execCount, 1)

    // 2. Seed a cold-cached bot so the next background poll uses cold-tier cache (partial coverage).
    // While that partial background poll is in-flight, fire 3 manual refreshes (forceFull: true) +
    // 2 post-reply mutation refreshes (stateMutated: true) -> must execute AT MOST 1 trailing full poll!
    const botIdle: RawBotSummary = { id: 'bot-idle', name: 'idle-bot' }
    let t = 1_000_000
    for (let warm = 0; warm < 2; warm++) {
      scheduler.planBotPollCycle({
        targetEnvironment: 'local',
        bots: [botIdle],
        nowMs: t,
        forceFull: false
      })
      scheduler.recordBotPollSuccess({
        targetEnvironment: 'local',
        botId: 'bot-idle',
        nowMs: t,
        items: { needsYou: [], active: [], closed: [] }
      })
      t += 10_000
    }
    assert.equal(scheduler.getBotTierState('local', 'bot-idle')?.tier, 'cold')

    let releaseBg!: () => void
    const observedForceFullFlags: boolean[] = []
    const bgPromise = scheduler.runPoll(
      { targetEnvironment: 'local', epoch: 1, forceFull: false, reason: 'timer' },
      async (ctx) => {
        execCount += 1
        observedForceFullFlags.push(ctx.forceFull)
        const plan = scheduler.planBotPollCycle({
          targetEnvironment: 'local',
          bots: [botIdle],
          nowMs: t,
          forceFull: ctx.forceFull
        })
        assert.equal(plan.coldSkippedBotIds.has('bot-idle'), true)
        await new Promise<void>((resolve) => {
          releaseBg = resolve
        })
        return 'bg-cached-snap'
      }
    )

    await new Promise((r) => setTimeout(r, 10))

    // Fire 5 state-mutating / manual refresh requests while bgPromise is still mid-flight
    const trailingWaiters = [
      scheduler.runPoll(
        { targetEnvironment: 'local', epoch: 1, forceFull: true, reason: 'manual' },
        async (ctx) => {
          execCount += 1
          observedForceFullFlags.push(ctx.forceFull)
          return `trailing-full-${execCount}`
        }
      ),
      scheduler.runPoll(
        {
          targetEnvironment: 'local',
          epoch: 1,
          forceFull: true,
          stateMutated: true,
          reason: 'mutation'
        },
        async (ctx) => {
          execCount += 1
          observedForceFullFlags.push(ctx.forceFull)
          return `trailing-full-${execCount}`
        }
      ),
      scheduler.runPoll(
        { targetEnvironment: 'local', epoch: 1, forceFull: true, reason: 'manual' },
        async (ctx) => {
          execCount += 1
          observedForceFullFlags.push(ctx.forceFull)
          return `trailing-full-${execCount}`
        }
      ),
      scheduler.runPoll(
        {
          targetEnvironment: 'local',
          epoch: 1,
          forceFull: false,
          stateMutated: true,
          reason: 'mutation'
        },
        async (ctx) => {
          execCount += 1
          observedForceFullFlags.push(ctx.forceFull)
          return `trailing-full-${execCount}`
        }
      ),
      scheduler.runPoll(
        { targetEnvironment: 'local', epoch: 1, forceFull: true, reason: 'manual' },
        async (ctx) => {
          execCount += 1
          observedForceFullFlags.push(ctx.forceFull)
          return `trailing-full-${execCount}`
        }
      )
    ]

    // Still strictly 1 active execution while bgPromise is running!
    assert.equal(execCount, 2, 'trailing poll must wait until in-flight poll finishes')
    assert.equal(scheduler.getMetrics().peakConcurrentRuns, 1)
    assert.equal(scheduler.getMetrics().queuedTrailingCount, 1)
    assert.equal(scheduler.getMetrics().coalescedTrailingCount, 4)

    releaseBg()
    const [bgRes, ...trailingResults] = await Promise.all([bgPromise, ...trailingWaiters])
    assert.equal(bgRes, 'bg-cached-snap')
    assert.deepEqual(
      trailingResults,
      Array.from({ length: 5 }, () => 'trailing-full-3'),
      'all 5 mutation/manual callers must coalesce onto a single trailing forceFull execution'
    )
    assert.equal(execCount, 3, 'at most 1 trailing refresh may execute after in-flight completes')
    assert.deepEqual(observedForceFullFlags, [false, true])
    assert.equal(scheduler.getMetrics().peakConcurrentRuns, 1)
  })

  test('Singleflight trailing settlement across updateEnvironment, cancelInFlight, error rejection, and rapid epoch superseding (Codex P1 regression)', async () => {
    // 1. Exact Codex blind-review reproduction:
    // Queue `tail` on ('a', 1), then call `ctx.updateEnvironment('b', 2)` before `first` settles.
    // `tail` MUST settle deterministically (never hang!) when `first` completes.
    {
      const s = createPollScheduler<number>({ digestSnapshot: String })
      const o = { targetEnvironment: 'a', epoch: 1 }
      let ctx!: PollExecutionContext
      const first = s.runPoll(o, async (x) => {
        ctx = x
        return 1
      })
      const tail = s.runPoll({ ...o, stateMutated: true, forceFull: true }, async () => 2)
      ctx.updateEnvironment('b', 2)
      assert.equal(await first, 1)
      assert.equal(s.isInFlight(), false)
      const tailOutcome = await Promise.race([
        tail,
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 50))
      ])
      assert.equal(
        tailOutcome,
        1,
        'superseded trailing waiter must resolve deterministically with self-switched run instead of hanging'
      )
    }

    // 2. Chained trailing across self-switch:
    // `tailA` queued on ('a', 1) -> `ctx.updateEnvironment('b', 2)` -> `tailB` queued on ('b', 2)
    // while `first` is still running -> `tailA` settles with `first` (10), `tailB` executes trailing on ('b', 2) (20)!
    {
      const s = createPollScheduler<number>({ digestSnapshot: String })
      let ctx!: PollExecutionContext
      let releaseFirst!: () => void
      const first = s.runPoll({ targetEnvironment: 'a', epoch: 1 }, async (x) => {
        ctx = x
        await new Promise<void>((r) => {
          releaseFirst = r
        })
        return 10
      })
      const tailA = s.runPoll(
        { targetEnvironment: 'a', epoch: 1, stateMutated: true, forceFull: true },
        async () => 999
      )
      ctx.updateEnvironment('b', 2)
      const tailB = s.runPoll(
        { targetEnvironment: 'b', epoch: 2, stateMutated: true, forceFull: true },
        async () => 20
      )
      releaseFirst()
      const [rFirst, rTailA, rTailB] = await Promise.all([first, tailA, tailB])
      assert.equal(rFirst, 10)
      assert.equal(rTailA, 10, 'tailA from old epoch must settle with self-switched first run')
      assert.equal(rTailB, 20, 'tailB on new epoch must execute trailing poll on new environment')
      assert.equal(s.isInFlight(), false)
    }

    // 3. `cancelInFlight` after `updateEnvironment` settles both `supersededTrailings` AND active `pendingTrailing`
    {
      const s = createPollScheduler<string>({ digestSnapshot: (v) => v })
      let ctx!: PollExecutionContext
      let releaseFirst!: () => void
      const first = s.runPoll({ targetEnvironment: 'a', epoch: 1 }, async (x) => {
        ctx = x
        await new Promise<void>((r) => {
          releaseFirst = r
        })
        return 'late-first'
      })
      const tailA = s.runPoll(
        { targetEnvironment: 'a', epoch: 1, stateMutated: true, forceFull: true },
        async () => 'never-a'
      )
      ctx.updateEnvironment('b', 2)
      const tailB = s.runPoll(
        { targetEnvironment: 'b', epoch: 2, stateMutated: true, forceFull: true },
        async () => 'never-b'
      )
      s.cancelInFlight('cancelled-fallback')
      assert.equal(s.isInFlight(), false)
      assert.equal(await tailA, 'cancelled-fallback')
      assert.equal(await tailB, 'cancelled-fallback')
      releaseFirst()
      assert.equal(await first, 'late-first')
    }

    // 4. Error rejection after `updateEnvironment`: `tail` rejects deterministically instead of hanging
    {
      const s = createPollScheduler<number>({ digestSnapshot: String })
      let ctx!: PollExecutionContext
      const first = s.runPoll({ targetEnvironment: 'a', epoch: 1 }, async (x) => {
        ctx = x
        await Promise.resolve()
        throw new Error('boom-after-switch')
      })
      const tail = s.runPoll(
        { targetEnvironment: 'a', epoch: 1, stateMutated: true, forceFull: true },
        async () => 2
      )
      ctx.updateEnvironment('b', 2)
      await assert.rejects(() => first, /boom-after-switch/)
      await assert.rejects(() => tail, /boom-after-switch/)
      assert.equal(s.isInFlight(), false)
    }

    // 5. Direct rapid epoch/environment superseding via `runPoll` WITHOUT calling `cancelInFlight`:
    // `tail1` queued behind `p1` ('a', 1) must settle cleanly when `p1` finishes even after `p2` ('b', 2) supersedes `inFlight`!
    {
      const s = createPollScheduler<string>({ digestSnapshot: (v) => v })
      let releaseA!: () => void
      const p1 = s.runPoll({ targetEnvironment: 'a', epoch: 1 }, async () => {
        await new Promise<void>((r) => {
          releaseA = r
        })
        return 'res-a'
      })
      const tail1 = s.runPoll(
        { targetEnvironment: 'a', epoch: 1, stateMutated: true, forceFull: true },
        async () => 'tail-a'
      )
      const p2 = s.runPoll({ targetEnvironment: 'b', epoch: 2 }, async () => 'res-b')
      assert.equal(await p2, 'res-b')
      releaseA()
      assert.equal(await p1, 'res-a')
      assert.equal(await tail1, 'res-a', 'superseded epoch trailing waiter must never hang')
      assert.equal(s.isInFlight(), false)
    }

    // 6. Codex Round-2 P1 regression:
    // Stale superseded executor calling `ctx.updateEnvironment` (or `ctx.markUsedColdCache`) late
    // while a newer run + new-environment `pendingTrailing` are active MUST be a strict no-op on
    // shared scheduler queues and NEVER hijack the new environment's `pendingTrailing`!
    {
      const s = createPollScheduler<string>({ digestSnapshot: (v) => v })
      let staleCtx!: PollExecutionContext
      let releaseOldRun!: () => void
      let releaseNewPrimary!: () => void

      const oldRun = s.runPoll({ targetEnvironment: 'env-old', epoch: 1 }, async (ctx) => {
        staleCtx = ctx
        await new Promise<void>((r) => {
          releaseOldRun = r
        })
        return 'old'
      })

      // Newer run takes over `inFlight` on ('env-new', 2), and a trailing refresh is queued on ('env-new', 2)
      const newPrimary = s.runPoll({ targetEnvironment: 'env-new', epoch: 2 }, async () => {
        await new Promise<void>((r) => {
          releaseNewPrimary = r
        })
        return 'new'
      })
      const newTrailing = s.runPoll(
        { targetEnvironment: 'env-new', epoch: 2, stateMutated: true, forceFull: true },
        async () => 'new'
      )

      // Stale oldRun wakes up late and attempts to call `ctx.updateEnvironment` & `ctx.markUsedColdCache`!
      staleCtx.updateEnvironment('env-other', 99)
      staleCtx.updateEnvironment('env-old', 1)
      staleCtx.markUsedColdCache()
      releaseOldRun()
      assert.equal(await oldRun, 'old')

      // `newPrimary` MUST still own `inFlight` and `newTrailing` MUST still execute on ('env-new', 2) returning 'new'!
      assert.equal(s.isInFlight(), true, 'stale run completion must not clear active newPrimary inFlight')
      releaseNewPrimary()
      const [primaryRes, trailingRes] = await Promise.all([newPrimary, newTrailing])
      assert.equal(primaryRes, 'new')
      assert.equal(
        trailingRes,
        'new',
        'stale ctx.updateEnvironment must NEVER hijack new environment pendingTrailing and resolve it with old'
      )
      assert.equal(s.isInFlight(), false)
    }

    // 7. Same stale-executor guard after explicit `cancelInFlight` + new run takeover
    {
      const s = createPollScheduler<string>({ digestSnapshot: (v) => v })
      let cancelledCtx!: PollExecutionContext
      let releaseCancelled!: () => void
      let releaseActive!: () => void

      const cancelledRun = s.runPoll({ targetEnvironment: 'env-a', epoch: 1 }, async (ctx) => {
        cancelledCtx = ctx
        await new Promise<void>((r) => {
          releaseCancelled = r
        })
        return 'stale-cancelled'
      })
      s.cancelInFlight('fallback-cancel')

      const activeRun = s.runPoll(
        { targetEnvironment: 'env-b', epoch: 2, forceFull: true },
        async () => {
          await new Promise<void>((r) => {
            releaseActive = r
          })
          return 'fresh-b-1'
        }
      )
      const activeTrailing = s.runPoll(
        { targetEnvironment: 'env-b', epoch: 2, stateMutated: true, forceFull: true },
        async () => 'fresh-b-2'
      )

      // Cancelled run calls `updateEnvironment` late before settling
      cancelledCtx.updateEnvironment('env-a', 1)
      releaseCancelled()
      assert.equal(await cancelledRun, 'stale-cancelled')

      releaseActive()
      assert.equal(await activeRun, 'fresh-b-1')
      assert.equal(
        await activeTrailing,
        'fresh-b-2',
        'cancelled stale ctx.updateEnvironment must not hijack activeTrailing'
      )
      assert.equal(s.isInFlight(), false)
    }

    // 8. Codex Round-3 P2 regression:
    // `onIdle` throwing synchronously (or returning a rejected Promise) MUST NEVER leave caller
    // Promises pending, emit unhandled rejections, or wedge subsequent `runPoll` executions!
    {
      const s = createPollScheduler<string>({ digestSnapshot: (v) => v })
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason)
      }
      const procEmitter = process as unknown as {
        on(event: string, listener: (reason: unknown) => void): void
        off(event: string, listener: (reason: unknown) => void): void
      }
      procEmitter.on('unhandledRejection', onUnhandled)

      try {
        // Synchronous throw in `onIdle` on fulfilled run
        const r1 = await Promise.race([
          s.runPoll(
            {
              targetEnvironment: 'local',
              epoch: 1,
              onIdle: () => {
                throw new Error('boom-sync-onIdle')
              }
            },
            async () => 'ok-1'
          ),
          new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 50))
        ])
        assert.equal(r1, 'ok-1')
        assert.equal(s.isInFlight(), false)

        // Async rejection in `onIdle` + trailing chain
        let releaseFirst!: () => void
        const pFirst = s.runPoll(
          {
            targetEnvironment: 'local',
            epoch: 1,
            onIdle: (() => Promise.reject(new Error('boom-async-onIdle'))) as unknown as () => void
          },
          async () => {
            await new Promise<void>((r) => {
              releaseFirst = r
            })
            return 'ok-2a'
          }
        )
        const pTrailing = s.runPoll(
          {
            targetEnvironment: 'local',
            epoch: 1,
            stateMutated: true,
            forceFull: true,
            onIdle: () => {
              throw new Error('boom-trailing-onIdle')
            }
          },
          async () => 'ok-2b'
        )
        releaseFirst()
        assert.equal(await pFirst, 'ok-2a')
        assert.equal(await pTrailing, 'ok-2b')
        assert.equal(s.isInFlight(), false)

        // Synchronous throw in `onIdle` when executor itself rejects
        await assert.rejects(
          () =>
            s.runPoll(
              {
                targetEnvironment: 'local',
                epoch: 1,
                onIdle: () => {
                  throw new Error('boom-on-error-onIdle')
                }
              },
              async () => {
                throw new Error('executor-failed')
              }
            ),
          /executor-failed/
        )
        assert.equal(s.isInFlight(), false)

        // Subsequent normal polls continue working cleanly
        const rNext = await s.runPoll(
          { targetEnvironment: 'local', epoch: 1 },
          async () => 'recovered-clean'
        )
        assert.equal(rNext, 'recovered-clean')
        assert.equal(s.isInFlight(), false)

        await new Promise((r) => setTimeout(r, 20))
        assert.equal(unhandled.length, 0, 'throwing/rejecting onIdle must cause zero unhandled rejections')
      } finally {
        procEmitter.off('unhandledRejection', onUnhandled)
      }
    }
  })

  test('Tiered adaptive bot scheduling: 70-bot simulation cuts background CLI spawns by >74%, enforces hot-tier 0-skip rules, honors TTL, and deterministic forceFull bypass', () => {
    const scheduler = createPollScheduler()
    const bots70: RawBotSummary[] = Array.from({ length: 70 }, (_, idx) => ({
      id: `bot-${idx + 1}`,
      name: `bot-${idx + 1}`,
      paused: false
    }))

    // Bots 1..5 are HOT:
    // - bot-1: needs_you item
    // - bot-2: in_progress item
    // - bot-3: waiting item
    // - bot-4: active child worker pod (no items)
    // - bot-5: mutates closed items every tick (changed on previous poll!)
    // Bots 6..20: IDLE with unchanged completed-only items
    // Bots 21..70: IDLE with empty item list
    let nowMs = 1_700_000_000_000
    const tickIntervalMs = 10_000
    let tickCounter = 0

    const simulateBotFetch = (botId: string) => {
      if (botId === 'bot-1') {
        return {
          needsYou: [makeRawItem({ uid: 'u-hot-1', number: 1, status: 'needs_you' })],
          active: [],
          closed: []
        }
      }
      if (botId === 'bot-2') {
        return {
          needsYou: [],
          active: [makeRawItem({ uid: 'u-hot-2', number: 2, status: 'in_progress' })],
          closed: []
        }
      }
      if (botId === 'bot-3') {
        return {
          needsYou: [],
          active: [makeRawItem({ uid: 'u-hot-3', number: 3, status: 'waiting' })],
          closed: []
        }
      }
      if (botId === 'bot-5') {
        // Completes a brand-new item on every poll -> changedOnLastPoll stays true -> 0 skip!
        return {
          needsYou: [],
          active: [],
          closed: [
            makeRawItem({
              uid: `u-mut-${tickCounter}`,
              number: 500 + tickCounter,
              status: 'done',
              closedAt: nowMs,
              updatedAt: nowMs
            })
          ]
        }
      }
      const num = Number(botId.replace('bot-', ''))
      if (num >= 6 && num <= 20) {
        return {
          needsYou: [],
          active: [],
          closed: [
            makeRawItem({
              uid: `u-done-${num}`,
              number: 100 + num,
              status: 'done',
              closedAt: 1_700_000_000_000 - 3600_000,
              updatedAt: 1_700_000_000_000 - 3600_000
            })
          ]
        }
      }
      return { needsYou: [], active: [], closed: [] }
    }

    const activeWorkerBotIds = new Set<string>(['bot-4'])
    const spawnsPerTick: number[] = []
    const hotBotPollCounts = new Map<string, number>()

    // Run 2 warmup ticks + 10 steady-state background ticks (12 ticks total)
    for (let tick = 1; tick <= 12; tick++) {
      tickCounter = tick
      const plan = scheduler.planBotPollCycle({
        targetEnvironment: 'local',
        bots: bots70,
        nowMs,
        forceFull: false,
        activeWorkerBotIds
      })
      spawnsPerTick.push(plan.botsToPoll.length)

      // All 5 hot bots MUST be polled on EVERY SINGLE tick (0 skip)
      for (const hotId of ['bot-1', 'bot-2', 'bot-3', 'bot-4', 'bot-5']) {
        assert.equal(
          plan.botsToPoll.some((b) => b.id === hotId),
          true,
          `Hot ${hotId} must have 0 skip on tick ${tick}`
        )
        hotBotPollCounts.set(hotId, (hotBotPollCounts.get(hotId) ?? 0) + 1)
      }

      // Every tick must account for all 70 bots across live + cold-cached
      assert.equal(plan.botsToPoll.length + plan.cachedBots.length, 70)

      for (const bot of plan.botsToPoll) {
        const items = simulateBotFetch(bot.id)
        scheduler.recordBotPollSuccess({
          targetEnvironment: 'local',
          botId: bot.id,
          nowMs,
          items,
          hasActiveWorker: activeWorkerBotIds.has(bot.id)
        })
      }
      nowMs += tickIntervalMs
    }

    for (const hotId of ['bot-1', 'bot-2', 'bot-3', 'bot-4', 'bot-5']) {
      assert.equal(hotBotPollCounts.get(hotId), 12, `${hotId} must be polled 12/12 ticks`)
    }

    // Verify adaptive backoff progression on cold bots:
    // Tick 1: 70 spawns (baseline #1)
    // Tick 2: 70 spawns (baseline #2 -> 65 idle bots enter Cold tier with skip=2)
    // Tick 3: 5 spawns (65 skipped!)
    // Tick 4: 5 spawns (65 skipped!)
    // Tick 5: 70 spawns (re-check -> skip=3)
    // Tick 6..8: 5 spawns each (65 skipped!)
    // Tick 9: 70 spawns (re-check -> skip=4)
    // Tick 10..12: 5 spawns each (65 skipped!)
    assert.deepEqual(spawnsPerTick, [70, 70, 5, 5, 70, 5, 5, 5, 70, 5, 5, 5])

    const steadyStateBaselineSpawns = 10 * 70 // 700 per-bot CLI spawns across Ticks 3..12
    const steadyStateTieredSpawns = spawnsPerTick.slice(2).reduce((sum, n) => sum + n, 0) // 180 spawns
    const reductionPct =
      ((steadyStateBaselineSpawns - steadyStateTieredSpawns) / steadyStateBaselineSpawns) * 100

    assert.equal(steadyStateTieredSpawns, 180)
    assert.ok(
      reductionPct >= 74,
      `Expected >=74% steady-state per-bot CLI spawn reduction, got ${reductionPct.toFixed(1)}%`
    )

    // Verify forceFull: true manual refresh bypasses cold-tier cache 100% deterministically
    // right in the middle of a cold backoff window (when remainingSkipTicks > 0)!
    assert.ok(
      (scheduler.getBotTierState('local', 'bot-42')?.remainingSkipTicks ?? 0) > 0,
      'bot-42 should currently be inside its cold-tier skip window'
    )
    const manualPlan = scheduler.planBotPollCycle({
      targetEnvironment: 'local',
      bots: bots70,
      nowMs,
      forceFull: true,
      activeWorkerBotIds
    })
    assert.equal(
      manualPlan.botsToPoll.length,
      70,
      'forceFull: true must bypass cold cache and poll all 70 bots immediately'
    )
    assert.equal(manualPlan.cachedBots.length, 0)
    assert.equal(scheduler.getMetrics().forceFullBypassCount, 65)

    // Verify TTL upper bound (maxColdTtlMs = 60s): jumping clock +61s forces refresh even when remainingSkipTicks > 0
    for (const bot of manualPlan.botsToPoll) {
      scheduler.recordBotPollSuccess({
        targetEnvironment: 'local',
        botId: bot.id,
        nowMs,
        items: simulateBotFetch(bot.id),
        hasActiveWorker: activeWorkerBotIds.has(bot.id)
      })
    }
    const afterTtlPlan = scheduler.planBotPollCycle({
      targetEnvironment: 'local',
      bots: bots70,
      nowMs: nowMs + 61_000,
      forceFull: false,
      activeWorkerBotIds
    })
    assert.equal(
      afterTtlPlan.botsToPoll.length,
      70,
      'Cold TTL expiration (>=60s) must force live refresh of all cold bots'
    )
  })

  test('End-to-end Worker integration (70-bot workspace): cuts background CLI spawns (item list + chats), short-circuits redundant storage/panel writes, wakes cold bots on worktree activity, and guarantees 100% real-time manual refresh', async () => {
    const bots70: RawBotSummary[] = Array.from({ length: 70 }, (_, idx) => ({
      id: `bot-${idx + 1}`,
      name: `fleet-bot-${idx + 1}`,
      paused: false
    }))

    let virtualNow = 1_700_000_000_000
    let coldBot60HasNewQuestion = false
    let coldBot70Worktrees: RawWorktreeEntry[] = []
    let coldBot70HasNewQuestion = false

    const { runner, calls } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: bots70 })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: [] })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: coldBot70Worktrees })
      }
      if (args[0] === 'environment' && args[1] === 'list') {
        return okJson({ environments: [] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botId = args[args.indexOf('--bot') + 1]
        const botNum = Number(botId.replace('bot-', ''))
        // 3 hot bots with needs_you / in_progress
        if (botNum === 1) {
          return okJson({
            items: [makeRawItem({ uid: 'u-live-1', number: 101, status: 'needs_you' })],
            nextCursor: null
          })
        }
        if (botNum === 2 || botNum === 3) {
          return okJson({
            items: [
              makeRawItem({
                uid: `u-work-${botNum}`,
                number: 100 + botNum,
                status: 'in_progress',
                title: `[TASK-${botNum}] Active work`
              })
            ],
            nextCursor: null
          })
        }
        if (botNum === 60 && coldBot60HasNewQuestion) {
          return okJson({
            items: [makeRawItem({ uid: 'u-cold-60', number: 160, status: 'needs_you' })],
            nextCursor: null
          })
        }
        if (botNum === 70 && coldBot70HasNewQuestion) {
          return okJson({
            items: [makeRawItem({ uid: 'u-wake-70', number: 170, status: 'needs_you' })],
            nextCursor: null
          })
        }
        // 12 idle bots (4..15) with an unchanged recent completed item (normally triggers `bot chats` too!)
        if (botNum >= 4 && botNum <= 15) {
          return okJson({
            items: [
              makeRawItem({
                uid: `u-closed-${botNum}`,
                number: 200 + botNum,
                status: 'done',
                title: `[DONE-${botNum}] Finished task`,
                closedAt: 1_700_000_000_000 - 7200_000,
                updatedAt: 1_700_000_000_000 - 7200_000
              })
            ],
            nextCursor: null
          })
        }
        return okJson({ items: [], nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        return okJson({
          item: makeRawItem({ uid: `u-show-${num}`, number: num }),
          events: []
        })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return okJson({ chats: [] })
      }
      return okJson({})
    })

    // Capture scheduled poll timer callback so we can step background timer ticks deterministically
    // without wall-clock sleeps!
    const origSetTimeout = globalThis.setTimeout
    let scheduledPollCallback: (() => void) | null = null
    globalThis.setTimeout = ((fn: (...a: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
      if (delay === 10_000) {
        scheduledPollCallback = () => fn()
        return 999_999 as unknown as ReturnType<typeof setTimeout>
      }
      return origSetTimeout(fn, delay, ...rest)
    }) as unknown as typeof setTimeout

    const waitNextTimerArmed = async () => {
      const deadline = Date.now() + 2_000
      while (!scheduledPollCallback && Date.now() < deadline) {
        await new Promise((r) => origSetTimeout(r, 5))
      }
      assert.ok(scheduledPollCallback, 'expected worker to arm next background poll timer')
    }

    const fireBackgroundTick = async () => {
      const cb = scheduledPollCallback
      assert.ok(cb, 'no scheduled background timer callback armed')
      scheduledPollCallback = null
      virtualNow += 10_000
      cb()
      await waitNextTimerArmed()
    }

    let storageCachedWrites = 0
    const host = mockHost({
      settings: { pollIntervalSeconds: 10, notificationsEnabled: false }
    })
    const origWorkerDefault = workerModule.default
    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      now: () => virtualNow
    })

    const worker = await mountWorker(
      {
        default(orca) {
          const origStorageSet = orca.storage.set.bind(orca.storage)
          return origWorkerDefault({
            ...orca,
            storage: {
              ...orca.storage,
              async set(key, value) {
                if (key === STORAGE_KEY_CACHED) {
                  storageCachedWrites += 1
                }
                return origStorageSet(key, value)
              }
            }
          })
        },
        deactivate: workerModule.deactivate
      },
      { host }
    )

    try {
      // Wait for Tick 1 (initial cold-start poll) to finish
      await waitNextTimerArmed()
      const postsAfterTick1 = worker.posts.filter((p) => p.event === 'inbox.updated').length
      assert.equal(postsAfterTick1, 1, 'initial sync must broadcast inbox.updated once')
      assert.equal(storageCachedWrites, 1, 'initial sync must write STORAGE_KEY_CACHED once')

      // Tick 2 (background warmup #2 -> 67 idle bots enter Cold tier!)
      await fireBackgroundTick()
      assert.equal(
        storageCachedWrites,
        1,
        'unchanged Tick 2 must short-circuit STORAGE_KEY_CACHED disk write'
      )
      assert.equal(
        worker.posts.filter((p) => p.event === 'inbox.updated').length,
        1,
        'unchanged Tick 2 must short-circuit redundant inbox.updated panel push'
      )

      // Measure total CLI spawns across Ticks 3 & 4 (cold-tier skip window!)
      const callsBeforeColdTicks = calls.length
      await fireBackgroundTick() // Tick 3 (skips 67 cold bots for BOTH `bot item list` AND `bot chats`!)
      const callsAfterTick3 = calls.length
      await fireBackgroundTick() // Tick 4 (skips 67 cold bots again!)
      const callsAfterTick4 = calls.length

      const tick3CliSpawns = callsAfterTick3 - callsBeforeColdTicks
      const tick4CliSpawns = callsAfterTick4 - callsAfterTick3
      // Unoptimized baseline per tick = 4 phase-1 + 70 `bot item list` + 15 `bot chats` = 89 CLI spawns/tick!
      // Optimized cold tick = 4 phase-1 + 3 hot `bot item list` + 3 hot `bot chats` = 10 CLI spawns/tick (88.8% reduction)!
      assert.equal(tick3CliSpawns, 10, `expected 10 CLI spawns on cold Tick 3, got ${tick3CliSpawns}`)
      assert.equal(tick4CliSpawns, 10, `expected 10 CLI spawns on cold Tick 4, got ${tick4CliSpawns}`)
      assert.equal(storageCachedWrites, 1, 'Ticks 3 & 4 must perform 0 redundant storage writes')
      assert.equal(
        worker.posts.filter((p) => p.event === 'inbox.updated').length,
        1,
        'Ticks 3 & 4 must perform 0 redundant panel broadcasts'
      )

      // Completed pipelines from cold-cached bots 4..15 MUST remain 100% intact in snapshot!
      const stateDuringCold = (await worker.request('inbox.getState')) as InboxSnapshot
      assert.equal(stateDuringCold.items.length, 1)
      assert.equal(stateDuringCold.activePipelines.length, 2)
      assert.equal(
        stateDuringCold.completedPipelines?.length,
        12,
        'completed pipelines from cold-cached bots must be preserved seamlessly'
      )

      // Tick 5 refreshes cold bots -> enters skip=3 window.
      await fireBackgroundTick()

      // Now while bot-70 is deep inside its cold-skip window, simulate Phase-1 worktree activity
      // (`lastActivityAt` advancing on bot-70) -> next background tick MUST auto-wake bot-70 immediately!
      coldBot70HasNewQuestion = true
      coldBot70Worktrees = [
        {
          worktreeId: 'wt-home-70',
          bot: 'bot-70',
          botHome: true,
          lastActivityAt: virtualNow + 5_000,
          agents: []
        }
      ]
      await fireBackgroundTick() // Tick 6 (background tick!)
      const stateAfterWake = (await worker.request('inbox.getState')) as InboxSnapshot
      assert.equal(
        stateAfterWake.items.some((it) => it.uid === 'u-wake-70'),
        true,
        'Phase-1 worktree activity must immediately wake sleeping cold bot-70 on background tick'
      )
      assert.equal(storageCachedWrites, 2, 'new item from woken bot-70 must persist to storage')
      assert.equal(
        worker.posts.filter((p) => p.event === 'inbox.updated').length,
        2,
        'new item from woken bot-70 must broadcast inbox.updated'
      )

      // Now while bot-60 is STILL sleeping in Cold tier (no worktree activity), inject a new item on bot-60
      // and invoke explicit manual refresh (`inbox.refresh` / `COMMAND_REFRESH_INBOX`) -> MUST bypass cold cache!
      coldBot60HasNewQuestion = true
      const manualSnap = (await worker.request('inbox.refresh')) as InboxSnapshot
      assert.equal(
        manualSnap.items.some((it) => it.uid === 'u-cold-60'),
        true,
        'manual inbox.refresh must bypass cold-tier cache (forceFull: true) for 100% real-time determinism'
      )

      // Also verify COMMAND_REFRESH_INBOX forces full bypass
      const callsBeforeCmd = calls.filter(
        (c) => c.args[0] === 'bot' && c.args[1] === 'item' && c.args[2] === 'list'
      ).length
      await worker.command(COMMAND_REFRESH_INBOX)
      const callsAfterCmd = calls.filter(
        (c) => c.args[0] === 'bot' && c.args[1] === 'item' && c.args[2] === 'list'
      ).length
      assert.equal(
        callsAfterCmd - callsBeforeCmd,
        70,
        'COMMAND_REFRESH_INBOX must poll all 70 bots live'
      )

      const metrics = workerModule.getLastWorkerPollSchedulerMetrics()
      assert.ok(metrics)
      assert.equal(metrics.peakConcurrentRuns, 1)
      assert.equal(
        metrics.coldBotSkips,
        67 + 67 + 66,
        'Tick 3 (67) + Tick 4 (67) + Tick 6 (66, with bot-70 woken) = 200 cold bot skips'
      )
      assert.ok(metrics.digestShortCircuits >= 3)
      assert.ok(metrics.forceFullBypassCount >= 60)

      console.log(
        `[BENCH:poll-scheduler] 70-bot workspace | unoptimized=89 CLI spawns/tick vs cold-tick=${tick3CliSpawns} CLI spawns/tick (88.8% reduction) | 10-tick steady-state per-bot spawns: 700 -> 180 (74.3% reduction) | redundant storage/panel writes saved: ${metrics.storageWritesSaved}/${metrics.panelBroadcastsSaved}`
      )
    } finally {
      globalThis.setTimeout = origSetTimeout
      await worker.deactivate()
    }
  })
})
