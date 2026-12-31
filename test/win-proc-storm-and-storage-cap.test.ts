import * as assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { JsonValue } from 'orca/worker'
import type { CliRunner } from '../src/cli.ts'
import { createPollScheduler } from '../src/poll-scheduler.ts'
import {
  InboxRpcError,
  STORAGE_KEY_CACHED,
  STORAGE_KEY_COMPLETED_READ,
  STORAGE_KEY_REPLIED,
  STORAGE_KEY_TOKEN_CACHE,
  type ActivePipelineItem,
  type CompletedPipelineItem,
  type InboxItem,
  type InboxSnapshot,
  type RelayNode
} from '../src/protocol.ts'
import {
  STORAGE_KEY_BUDGET_BYTES,
  buildTokenCacheWritePlan,
  createStorageWriteBackoffController,
  enforceRecordStorageBudget,
  enforceSnapshotStorageBudget,
  isAllowedTokenCacheShardKey,
  isShardedTokenCacheManifest,
  readShardedTokenCache,
  readShardedTokenCacheDetailed,
  utf8JsonByteLength
} from '../src/storage-budget.ts'
import type { TokenSummaryCacheEntry } from '../src/token-diagnostics.ts'
import * as workerModule from '../src/worker.ts'

function okJson(result: unknown): string {
  return JSON.stringify({ ok: true, result })
}

function makeFakeTokenEntry(idx: number, lastAccessedAt: number, padLen = 950): TokenSummaryCacheEntry {
  return {
    cacheKey: `sess-${String(idx).padStart(4, '0')}::fp-${'x'.repeat(32)}`,
    fingerprint: `fp-${idx}-${'a'.repeat(40)}`,
    lastAccessedAt,
    provider: 'claude',
    inputTokens: 1000 + idx,
    outputTokens: 500 + idx,
    cacheReadTokens: 8000,
    cacheCreationTokens: 200,
    llmCalls: 5,
    totalTokens: 9700 + idx * 2,
    isEstimated: false,
    cacheHitRate: 0.85,
    nonFirstLlmCalls: 4,
    nonFirstInputTokens: 800,
    nonFirstCacheReadTokens: 7500,
    nonFirstCacheCreationTokens: 100,
    ttlCacheBreakCount: 0,
    hotCacheBreakCount: 0,
    missingTimestampCacheBreakCount: 0,
    spikeCount: 0,
    // Extra realistic metadata payload to simulate ~1KB serialized entry size
    sessionPath: `/tmp/sessions/project-${idx}/${'segment-'.repeat(Math.max(1, Math.floor(padLen / 8)))}session.jsonl`
  } as unknown as TokenSummaryCacheEntry
}

function makeHeavyRelayNode(idx: number, mdSize = 2500): RelayNode {
  return {
    nodeId: `node-${idx}`,
    roleKind: 'bot',
    botId: `bot-${idx}`,
    displayName: `dev-bot-${idx}`,
    visualState: 'working',
    round: 1,
    chatId: `chat-${idx}`,
    chatAvailable: true,
    handedOffAt: 1_700_000_000_000 + idx,
    handoffSummary: `Handoff summary for PROJ-${idx} `.repeat(4),
    links: [{ label: `PR #${idx}`, url: `https://example.com/pr/${idx}`, kind: 'pr' }],
    assignmentSummary: `Assignment details for item #${idx} `.repeat(4),
    outputMarkdown: `## Output ${idx}\n` + 'Detailed markdown log line. '.repeat(Math.ceil(mdSize / 28))
  }
}

function makeHeavyPipeline(idx: number, zone: 'active' | 'waiting'): ActivePipelineItem
function makeHeavyPipeline(idx: number, zone: 'completed'): CompletedPipelineItem
function makeHeavyPipeline(
  idx: number,
  zone: 'active' | 'waiting' | 'completed'
): ActivePipelineItem | CompletedPipelineItem {
  if (zone === 'completed') {
    return {
      pipelineKey: `PROJ-${idx}`,
      taskKey: `PROJ-${idx}`,
      title: `[PROJ-${idx}] Pipeline ${idx}`,
      status: 'done',
      currentBotId: `bot-${idx}`,
      currentBotName: `dev-bot-${idx}`,
      currentChatId: `chat-${idx}`,
      itemNumber: idx,
      relayChain: [makeHeavyRelayNode(idx * 2), makeHeavyRelayNode(idx * 2 + 1)],
      closeNote: 'Completed summary '.repeat(120),
      externalLinks: [],
      completedAt: 1_700_000_000_000 + idx * 1000,
      updatedAt: 1_700_000_000_000 + idx * 1000,
      isUnreadCompleted: false
    }
  }
  return {
    pipelineKey: `PROJ-${idx}`,
    taskKey: `PROJ-${idx}`,
    title: `[PROJ-${idx}] Pipeline ${idx}`,
    currentBotId: `bot-${idx}`,
    currentBotName: `dev-bot-${idx}`,
    currentChatId: `chat-${idx}`,
    itemNumber: idx,
    relayChain: [makeHeavyRelayNode(idx * 2), makeHeavyRelayNode(idx * 2 + 1)],
    workerPods: [],
    externalLinks: [],
    updatedAt: 1_700_000_000_000 + idx * 1000
  } as ActivePipelineItem
}

function makeHeavyNeedsYouItem(idx: number): InboxItem {
  return {
    uid: `uid-ny-${idx}`,
    number: 100 + idx,
    version: 1,
    botId: `bot-${idx}`,
    botName: `dev-bot-${idx}`,
    chatId: `chat-ny-${idx}`,
    chatAvailable: true,
    title: `[PROJ-NY-${idx}] Needs approval #${idx}`,
    context: 'Context markdown block. '.repeat(180),
    questions: [
      {
        prompt: 'Approve release?',
        options: [{ label: 'Approve' }, { label: 'Hold' }],
        recommended: 0
      }
    ],
    askEventId: `ev-${idx}`,
    createdAt: 1_700_000_000_000 + idx,
    updatedAt: 1_700_000_000_000 + idx,
    links: [],
    pipelineKey: `PROJ-NY-${idx}`,
    taskKey: `PROJ-NY-${idx}`,
    relayChain: [makeHeavyRelayNode(1000 + idx)]
  } as unknown as InboxItem
}

afterEach(() => {
  workerModule.setWorkerTestDeps(undefined)
})

describe('Windows process storm throttling & concurrency convergence', () => {
  test('resolveEffectivePollConcurrency converges Windows local to 3, Windows remote to 2, non-Windows remote to 3, and honors explicit override', () => {
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({ platform: 'win32', isRemote: false }),
      workerModule.WINDOWS_POLL_CONCURRENCY
    )
    assert.equal(workerModule.WINDOWS_POLL_CONCURRENCY, 3)
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({ platform: 'win32', isRemote: true }),
      workerModule.WINDOWS_REMOTE_POLL_CONCURRENCY
    )
    assert.equal(workerModule.WINDOWS_REMOTE_POLL_CONCURRENCY, 2)
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({ platform: 'darwin', isRemote: false }),
      workerModule.POLL_CONCURRENCY
    )
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({ platform: 'darwin', isRemote: true }),
      workerModule.REMOTE_POLL_CONCURRENCY
    )
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({ platform: 'win32', isRemote: true, override: 5 }),
      5
    )
  })

  test('Windows poll semaphore caps instantaneous CLI concurrency across all phases (<=3 local, <=2 remote)', async () => {
    const bots = Array.from({ length: 12 }, (_, i) => ({
      id: `bot-${i + 1}`,
      name: `dev-bot-${i + 1}`,
      paused: false
    }))

    for (const scenario of [
      { targetEnvironment: 'local', expectedCap: 3 },
      { targetEnvironment: 'desktop', expectedCap: 2 }
    ]) {
      let activeCli = 0
      let peakCli = 0
      const runner: CliRunner = {
        async exec(args) {
          activeCli += 1
          if (activeCli > peakCli) {
            peakCli = activeCli
          }
          try {
            await new Promise((r) => setTimeout(r, 8))
            const cleanArgs = args[0] === '--environment' ? args.slice(2) : [...args]
            if (cleanArgs[0] === 'bot' && cleanArgs[1] === 'list') {
              return { stdout: okJson({ bots }), stderr: '' }
            }
            if (cleanArgs[0] === 'environment' && cleanArgs[1] === 'list') {
              return {
                stdout: okJson({
                  environments: [
                    { id: 'local', name: 'Local' },
                    { id: 'desktop', name: 'Desktop' }
                  ]
                }),
                stderr: ''
              }
            }
            if (cleanArgs[0] === 'bot' && cleanArgs[1] === 'item' && cleanArgs[2] === 'list') {
              return { stdout: okJson({ items: [], nextCursor: null }), stderr: '' }
            }
            return { stdout: okJson({ messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
          } finally {
            activeCli -= 1
          }
        }
      }

      workerModule.setWorkerTestDeps({
        cliRunner: runner,
        platform: 'win32'
      })
      const host = mockHost({
        settings: {
          pollIntervalSeconds: 60,
          notificationsEnabled: false,
          targetEnvironment: scenario.targetEnvironment
        }
      })
      const worker = await mountWorker(workerModule, { host })
      try {
        await worker.request('inbox.refresh')
        assert.ok(
          peakCli <= scenario.expectedCap,
          `env=${scenario.targetEnvironment}: expected peak CLI <= ${scenario.expectedCap}, got ${peakCli}`
        )
        assert.ok(peakCli >= 1, 'at least one CLI call must have executed')
      } finally {
        await worker.deactivate()
      }
    }
  })

  test('paused bots with no pending items are skipped immediately after 1st poll; paused bots with pending items remain hot; unpausing wakes immediately', () => {
    const scheduler = createPollScheduler()
    const pausedIdleBot = { id: 'b-paused-idle', name: 'paused-idle', paused: true }
    const pausedPendingBot = { id: 'b-paused-pending', name: 'paused-pending', paused: true }
    let t = 1_700_000_000_000

    // Poll 1: both must be polled initially
    const plan1 = scheduler.planBotPollCycle({
      targetEnvironment: 'local',
      bots: [pausedIdleBot, pausedPendingBot],
      nowMs: t,
      forceFull: false
    })
    assert.equal(plan1.botsToPoll.length, 2)

    scheduler.recordBotPollSuccess({
      targetEnvironment: 'local',
      botId: 'b-paused-idle',
      nowMs: t,
      items: { needsYou: [], active: [], closed: [] },
      paused: true
    })
    scheduler.recordBotPollSuccess({
      targetEnvironment: 'local',
      botId: 'b-paused-pending',
      nowMs: t,
      items: {
        needsYou: [{ uid: 'u-1', number: 1, status: 'needs_you', title: 'Need input' }],
        active: [],
        closed: []
      },
      paused: true
    })

    // Poll 2 (15s later): pausedIdleBot is skipped immediately; pausedPendingBot is still polled live
    t += 15_000
    const plan2 = scheduler.planBotPollCycle({
      targetEnvironment: 'local',
      bots: [pausedIdleBot, pausedPendingBot],
      nowMs: t,
      forceFull: false
    })
    assert.deepEqual(
      plan2.botsToPoll.map((b) => b.id),
      ['b-paused-pending']
    )
    assert.equal(plan2.coldSkippedBotIds.has('b-paused-idle'), true)
    assert.equal(scheduler.getMetrics().pausedBotSkips, 1)

    // Poll 3: unpause b-paused-idle -> must wake immediately without waiting for TTL
    t += 15_000
    const plan3 = scheduler.planBotPollCycle({
      targetEnvironment: 'local',
      bots: [{ ...pausedIdleBot, paused: false }, pausedPendingBot],
      nowMs: t,
      forceFull: false
    })
    assert.deepEqual(
      plan3.botsToPoll.map((b) => b.id),
      ['b-paused-idle', 'b-paused-pending']
    )
  })

  test('slow endpoint caching: environment list, bot chats --all, and done/canceled items are downsampled on warm polls and refreshed when open item closes', async () => {
    let virtualNow = 1_700_000_000_000
    let item1Open = true
    const callLog: string[] = []

    const runner: CliRunner = {
      async exec(args) {
        const cleanArgs = args[0] === '--environment' ? args.slice(2) : [...args]
        callLog.push(cleanArgs.join(' '))
        if (cleanArgs[0] === 'bot' && cleanArgs[1] === 'list') {
          return {
            stdout: okJson({
              bots: [{ id: 'bot-a', name: 'dev-bot', paused: false }]
            }),
            stderr: ''
          }
        }
        if (cleanArgs[0] === 'environment' && cleanArgs[1] === 'list') {
          return {
            stdout: okJson({ environments: [{ id: 'local', name: 'Local' }] }),
            stderr: ''
          }
        }
        if (cleanArgs[0] === 'bot' && cleanArgs[1] === 'item' && cleanArgs[2] === 'list') {
          const statusIdx = cleanArgs.indexOf('--status')
          const statusVal = statusIdx >= 0 ? cleanArgs[statusIdx + 1] : ''
          const items: unknown[] = []
          if (item1Open && statusVal.includes('in-progress')) {
            items.push({
              uid: 'u-active-1',
              number: 42,
              version: 1,
              status: 'in_progress',
              title: '[PROJ-12] Working task',
              updatedAt: virtualNow,
              chat: { id: 'chat-42', kind: 'thread', title: 'PROJ-12' }
            })
          }
          if (!item1Open && statusVal.includes('done')) {
            items.push({
              uid: 'u-active-1',
              number: 42,
              version: 2,
              status: 'done',
              title: '[PROJ-12] Working task',
              updatedAt: virtualNow,
              closedAt: virtualNow,
              chat: { id: 'chat-42', kind: 'thread', title: 'PROJ-12' }
            })
          }
          return { stdout: okJson({ items, nextCursor: null }), stderr: '' }
        }
        if (cleanArgs[0] === 'bot' && cleanArgs[1] === 'chats') {
          return {
            stdout: okJson({
              chats: [{ id: 'chat-42', kind: 'thread', title: 'PROJ-12', archived: false }]
            }),
            stderr: ''
          }
        }
        return { stdout: okJson({ messages: [], worktrees: [], terminals: [] }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      now: () => virtualNow,
      platform: 'win32'
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      // Wait for initial poll to settle
      await worker.request('inbox.getState')
      await new Promise((r) => setTimeout(r, 40))

      // Trigger a warm non-forceFull poll 15s later via panel_open (hidden -> visible)
      callLog.length = 0
      virtualNow += 15_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      virtualNow += 50_000 // > 60s? No, keep < 60s from initial poll so chatsCacheTtlMs (60s) hits!
      // Reset virtualNow to +20s from start for warm poll while chats cache (60s) & closed cache (120s) are fresh
      virtualNow = 1_700_000_000_000 + 20_000
      // Simulate timer poll by setting pollIntervalSeconds to 5 and triggering panel_open after >5s
      await worker.request('inbox.setPollInterval', { pollIntervalSeconds: 5 })
      callLog.length = 0
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 50))

      // Verify warm poll:
      // 1) environment list NOT called (cached for 5 min)
      assert.equal(
        callLog.some((c) => c.startsWith('environment list')),
        false,
        `expected environment list to be cached, calls: ${callLog.join(' | ')}`
      )
      // 2) bot chats --all NOT called (cached for 60s & chat-42 already known)
      assert.equal(
        callLog.some((c) => c.startsWith('bot chats')),
        false,
        `expected bot chats to be cached, calls: ${callLog.join(' | ')}`
      )
      // 3) bot item list queried open-only status (skipped done,canceled)
      const itemListCalls = callLog.filter((c) => c.startsWith('bot item list'))
      assert.ok(itemListCalls.length >= 1, 'expected at least one bot item list call')
      assert.ok(
        itemListCalls.every((c) => !c.includes('done,canceled')),
        `expected warm poll to skip done,canceled, got: ${itemListCalls.join(' | ')}`
      )

      // Now item #42 transitions to done! Next warm poll must detect disappeared open UID and fetch done,canceled immediately!
      item1Open = false
      virtualNow += 10_000
      callLog.length = 0
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 50))

      assert.equal(
        callLog.some((c) => c.startsWith('bot item list') && c.includes('--status done,canceled')),
        true,
        `expected immediate done,canceled refresh when open item disappeared, calls: ${callLog.join(' | ')}`
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('computeEffectivePollDelayMs applies exponential backoff on failures, background slowdown when hidden, and idle slowdown when inactive', () => {
    // Active & visible -> base interval (15s)
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 0,
        panelVisible: true,
        idleDurationMs: 10_000,
        hasPendingOrActiveWork: false
      }),
      15_000
    )

    // Panel hidden with active work -> mild slowdown (30s)
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 0,
        panelVisible: false,
        idleDurationMs: 0,
        hasPendingOrActiveWork: true
      }),
      30_000
    )

    // Panel hidden & idle -> deeper slowdown (60s)
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 0,
        panelVisible: false,
        idleDurationMs: 0,
        hasPendingOrActiveWork: false
      }),
      60_000
    )

    // Panel visible but idle >= 5 min & no active work -> 45s
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 0,
        panelVisible: true,
        idleDurationMs: workerModule.PANEL_IDLE_THRESHOLD_MS + 1_000,
        hasPendingOrActiveWork: false
      }),
      45_000
    )

    // Consecutive RPC failures -> exponential backoff (30s -> 60s -> 120s -> 240s -> 240s cap <= 300s)
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 1,
        panelVisible: true,
        idleDurationMs: 0,
        hasPendingOrActiveWork: true
      }),
      30_000
    )
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 2,
        panelVisible: true,
        idleDurationMs: 0,
        hasPendingOrActiveWork: true
      }),
      60_000
    )
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 3,
        panelVisible: true,
        idleDurationMs: 0,
        hasPendingOrActiveWork: true
      }),
      120_000
    )
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 60,
        consecutiveFailures: 10,
        panelVisible: true,
        idleDurationMs: 0,
        hasPendingOrActiveWork: true
      }),
      workerModule.MAX_POLL_BACKOFF_MS
    )
  })

  test('inbox.reportPanelActivity dynamically adjusts effectivePollIntervalMs and backs off on poll timeout', async () => {
    let shouldFail = false
    const runner: CliRunner = {
      async exec(args) {
        const cleanArgs = args[0] === '--environment' ? args.slice(2) : [...args]
        if (shouldFail) {
          throw new InboxRpcError('timeout', 'remote RPC timeout')
        }
        if (cleanArgs[0] === 'bot' && cleanArgs[1] === 'list') {
          return { stdout: okJson({ bots: [] }), stderr: '' }
        }
        return { stdout: okJson({ environments: [], messages: [], worktrees: [] }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      platform: 'win32'
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 15, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      await worker.request('inbox.refresh')
      const hiddenRes = await worker.request('inbox.reportPanelActivity', { visible: false })
      assert.equal(hiddenRes.ok, true)
      assert.equal(hiddenRes.effectivePollIntervalMs, 60_000)

      const visibleRes = await worker.request('inbox.reportPanelActivity', { visible: true })
      assert.equal(visibleRes.ok, true)
      assert.equal(visibleRes.effectivePollIntervalMs, 15_000)

      // Trigger RPC timeout failure -> exponential backoff kicks in
      shouldFail = true
      await worker.request('inbox.refresh')
      const afterFailRes = await worker.request('inbox.reportPanelActivity', { visible: true })
      assert.equal(afterFailRes.effectivePollIntervalMs, 30_000)
    } finally {
      await worker.deactivate()
    }
  })
})

describe('200 KB UTF-8 storage budget guard, sharding, legacy compatibility & write backoff', () => {
  test('tokenSummaryCache sharding keeps every key <= 200 KB, preserves LRU order, and round-trips cleanly', async () => {
    const bigCache: Record<string, TokenSummaryCacheEntry> = {}
    for (let i = 0; i < 320; i++) {
      const entry = makeFakeTokenEntry(i, 1_700_000_000_000 + i * 1000, 950)
      bigCache[entry.cacheKey] = entry
    }
    const rawBytes = utf8JsonByteLength(bigCache)
    assert.ok(rawBytes > 262_144, `test fixture must exceed 256 KB host limit, got ${rawBytes}`)

    const plan = buildTokenCacheWritePlan(STORAGE_KEY_TOKEN_CACHE, bigCache, {
      maxKeyBytes: STORAGE_KEY_BUDGET_BYTES,
      nowMs: 1_700_001_000_000
    })
    assert.equal(plan.stats.sharded, true)
    assert.ok(plan.stats.shardCount >= 2, `expected >= 2 shards, got ${plan.stats.shardCount}`)
    assert.ok(
      plan.stats.maxKeyBytes <= STORAGE_KEY_BUDGET_BYTES,
      `every key must be <= ${STORAGE_KEY_BUDGET_BYTES}, got ${plan.stats.maxKeyBytes}`
    )
    for (const w of plan.writes) {
      const keyBytes = utf8JsonByteLength(w.value)
      assert.ok(
        keyBytes <= STORAGE_KEY_BUDGET_BYTES,
        `write key ${w.key} exceeded 200 KB budget: ${keyBytes}`
      )
    }

    // Store in mock map and round-trip via readShardedTokenCache
    const store = new Map<string, JsonValue>()
    for (const w of plan.writes) {
      store.set(w.key, w.value)
    }
    assert.equal(isShardedTokenCacheManifest(store.get(STORAGE_KEY_TOKEN_CACHE)), true)

    const loaded = await readShardedTokenCache(STORAGE_KEY_TOKEN_CACHE, async (k) => store.get(k) ?? null)
    assert.equal(Object.keys(loaded.cache).length, plan.stats.keptEntries)
    assert.equal(loaded.shardKeys.length, plan.stats.shardCount)
    // Most recent entry (idx 319) must be preserved
    const newestKey = makeFakeTokenEntry(319, 0, 950).cacheKey
    assert.ok(loaded.cache[newestKey], 'newest LRU entry must be preserved')
  })

  test('readShardedTokenCache remains 100% compatible with legacy flat single-key token cache', async () => {
    const legacyCache: Record<string, TokenSummaryCacheEntry> = {}
    for (let i = 0; i < 5; i++) {
      const entry = makeFakeTokenEntry(i, 1_700_000_000_000 + i * 1000, 120)
      legacyCache[entry.cacheKey] = entry
    }
    const store = new Map<string, JsonValue>([
      [STORAGE_KEY_TOKEN_CACHE, legacyCache as unknown as JsonValue]
    ])
    const loaded = await readShardedTokenCache(STORAGE_KEY_TOKEN_CACHE, async (k) => store.get(k) ?? null)
    assert.equal(loaded.shardKeys.length, 0)
    assert.equal(Object.keys(loaded.cache).length, 5)
  })

  test('enforceSnapshotStorageBudget trims >400 KB snapshot strictly <= 200 KB while preserving Needs You items', () => {
    const hugeSnapshot: InboxSnapshot = {
      items: Array.from({ length: 10 }, (_, i) => makeHeavyNeedsYouItem(i)),
      activePipelines: Array.from({ length: 30 }, (_, i) => makeHeavyPipeline(i, 'active')),
      waitingPipelines: Array.from({ length: 20 }, (_, i) => makeHeavyPipeline(100 + i, 'waiting')),
      completedPipelines: Array.from({ length: 20 }, (_, i) => makeHeavyPipeline(200 + i, 'completed')),
      unreadCompletedCount: 0,
      lastSyncedAt: 1_700_000_000_000,
      pollError: null,
      pollErrorKind: null,
      partialWarnings: [],
      pollIntervalSeconds: 15,
      notificationsEnabled: true,
      colorTheme: 'orca',
      targetEnvironment: 'local',
      availableEnvironments: [{ id: 'local', name: 'Local' }],
      isRemoteEnvironment: false
    }

    const beforeBytes = utf8JsonByteLength(hugeSnapshot)
    assert.ok(beforeBytes > 300_000, `fixture must exceed 300 KB, got ${beforeBytes}`)

    const trimmed = enforceSnapshotStorageBudget(hugeSnapshot, STORAGE_KEY_BUDGET_BYTES)
    const afterBytes = utf8JsonByteLength(trimmed)
    assert.ok(
      afterBytes <= STORAGE_KEY_BUDGET_BYTES,
      `trimmed snapshot must be <= ${STORAGE_KEY_BUDGET_BYTES}, got ${afterBytes}`
    )
    // High-priority Needs You items must be preserved
    assert.equal(trimmed.items.length, 10)
    assert.equal(trimmed.items[0]?.uid, 'uid-ny-0')
  })

  test('enforceRecordStorageBudget trims oversized timestamped record keeping newest entries', () => {
    const bigMap: Record<string, number> = {}
    for (let i = 0; i < 6000; i++) {
      bigMap[`notified-key-${'x'.repeat(30)}-${i}`] = 1_700_000_000_000 + i
    }
    assert.ok(utf8JsonByteLength(bigMap) > STORAGE_KEY_BUDGET_BYTES)

    const trimmed = enforceRecordStorageBudget(bigMap, (ts) => ts, STORAGE_KEY_BUDGET_BYTES)
    assert.ok(utf8JsonByteLength(trimmed) <= STORAGE_KEY_BUDGET_BYTES)
    assert.equal(trimmed[`notified-key-${'x'.repeat(30)}-5999`], 1_700_000_005_999)
    assert.equal(trimmed[`notified-key-${'x'.repeat(30)}-0`], undefined)
  })

  test('storage write backoff controller prevents high-frequency retry storms after storage.set failure', async () => {
    let virtualNow = 1_700_000_000_000
    const ctrl = createStorageWriteBackoffController(() => virtualNow, {
      baseBackoffMs: 30_000,
      maxBackoffMs: 120_000
    })

    assert.equal(ctrl.canWrite('k1'), true)
    const f1 = ctrl.recordFailure('k1')
    assert.equal(f1.backoffMs, 30_000)
    assert.equal(ctrl.canWrite('k1'), false)

    virtualNow += 29_999
    assert.equal(ctrl.canWrite('k1'), false)
    virtualNow += 1
    assert.equal(ctrl.canWrite('k1'), true)

    const f2 = ctrl.recordFailure('k1')
    assert.equal(f2.backoffMs, 60_000)
    ctrl.recordSuccess('k1')
    assert.equal(ctrl.canWrite('k1'), true)
    assert.equal(ctrl.getState('k1'), null)

    // Also verify end-to-end inside worker: failing storage.set backs off instead of retrying every poll
    let storageSetCalls = 0
    const runner: CliRunner = {
      async exec(args) {
        const cleanArgs = args[0] === '--environment' ? args.slice(2) : [...args]
        if (cleanArgs[0] === 'bot' && cleanArgs[1] === 'list') {
          return { stdout: okJson({ bots: [] }), stderr: '' }
        }
        return { stdout: okJson({ environments: [], messages: [], worktrees: [] }), stderr: '' }
      }
    }
    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      now: () => virtualNow,
      platform: 'win32'
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const origWorkerDefault = workerModule.default
    const worker = await mountWorker(
      {
        default(orca) {
          const origSet = orca.storage.set.bind(orca.storage)
          return origWorkerDefault({
            ...orca,
            storage: {
              ...orca.storage,
              async set(key: string, value: JsonValue) {
                if (key === STORAGE_KEY_CACHED) {
                  storageSetCalls += 1
                  throw new Error('value exceeds 262144 bytes')
                }
                return origSet(key, value)
              }
            }
          })
        },
        deactivate: workerModule.deactivate
      },
      { host }
    )
    try {
      await worker.request('inbox.refresh')
      const callsAfterFirst = storageSetCalls
      assert.equal(callsAfterFirst, 1)

      // Second refresh 10s later (within 30s backoff window) must NOT hammer storage.set again!
      virtualNow += 10_000
      await worker.request('inbox.refresh')
      assert.equal(storageSetCalls, 1, 'storage.set must be suppressed during failure backoff window')

      // After 30s backoff expires, next refresh retries once
      virtualNow += 25_000
      await worker.request('inbox.refresh')
      assert.equal(storageSetCalls, 2, 'storage.set should retry after backoff window expires')
    } finally {
      await worker.deactivate()
    }
  })

  test('P1-1: dual-slot A/B atomic switch prevents torn reads on shard-2 failure, cleans inactive slot orphans on recovery, and blocks non-whitelisted manifest keys', async () => {
    const store = new Map<string, JsonValue>()
    const makeBatch = (prefix: string, tsBase: number) => {
      const m: Record<string, TokenSummaryCacheEntry> = {}
      for (let i = 0; i < 280; i++) {
        const entry = makeFakeTokenEntry(i, tsBase + i * 1000, 950)
        entry.cacheKey = `${prefix}-${String(i).padStart(4, '0')}::fp`
        m[entry.cacheKey] = entry
      }
      return m
    }

    // Step 1: Initial sharded write commits to slot A
    const batchA = makeBatch('alpha', 1_700_000_000_000)
    const planA = buildTokenCacheWritePlan(STORAGE_KEY_TOKEN_CACHE, batchA, {
      maxKeyBytes: STORAGE_KEY_BUDGET_BYTES,
      nowMs: 1_700_001_000_000
    })
    assert.equal(planA.activeSlot, 'a')
    assert.ok(planA.shardWrites.length >= 2)
    for (const w of planA.shardWrites) store.set(w.key, w.value)
    store.set(planA.manifestWrite.key, planA.manifestWrite.value)

    // Step 2: Second write targets slot B; simulate failure on shard 1 of slot B -> manifest NOT updated!
    const batchB = makeBatch('beta', 1_700_010_000_000)
    const planB = buildTokenCacheWritePlan(STORAGE_KEY_TOKEN_CACHE, batchB, {
      maxKeyBytes: STORAGE_KEY_BUDGET_BYTES,
      activeSlot: planA.activeSlot,
      generation: planA.generation,
      previousShardKeys: planA.shardWrites.map((w) => w.key),
      nowMs: 1_700_011_000_000
    })
    assert.equal(planB.activeSlot, 'b')
    // Write only shard 0 of slot B, then fail before shard 1 & manifest
    store.set(planB.shardWrites[0].key, planB.shardWrites[0].value)

    // Restart read MUST still read 100% untorn alpha dataset from slot A (zero beta contamination!)
    const afterFaultRead = await readShardedTokenCache(
      STORAGE_KEY_TOKEN_CACHE,
      async (k) => store.get(k) ?? null
    )
    assert.equal(afterFaultRead.activeSlot, 'a')
    assert.ok(Object.keys(afterFaultRead.cache).every((k) => k.startsWith('alpha-')))

    // Step 3: Next write succeeds completely on slot B -> commits manifest and sweeps slot A orphans
    for (const w of planB.shardWrites) store.set(w.key, w.value)
    store.set(planB.manifestWrite.key, planB.manifestWrite.value)
    for (const obs of planB.obsoleteShardKeys) {
      assert.equal(isAllowedTokenCacheShardKey(STORAGE_KEY_TOKEN_CACHE, obs), true)
      store.delete(obs)
    }
    const afterRecoverRead = await readShardedTokenCache(
      STORAGE_KEY_TOKEN_CACHE,
      async (k) => store.get(k) ?? null
    )
    assert.equal(afterRecoverRead.activeSlot, 'b')
    assert.ok(Object.keys(afterRecoverRead.cache).every((k) => k.startsWith('beta-')))
    for (const aShard of planA.shardWrites) {
      assert.equal(store.has(aShard.key), false, `old slot A shard ${aShard.key} must be cleaned up`)
    }

    // Step 4: Tampered manifest key outside whitelist is ignored on read & rejected by validator
    assert.equal(isAllowedTokenCacheShardKey(STORAGE_KEY_TOKEN_CACHE, STORAGE_KEY_REPLIED), false)
    assert.equal(
      isAllowedTokenCacheShardKey(STORAGE_KEY_TOKEN_CACHE, `${STORAGE_KEY_TOKEN_CACHE}::slot:a:shard:99`),
      false
    )
    store.set(STORAGE_KEY_REPLIED, { secret: { cacheKey: 'evil', fingerprint: 'x' } } as unknown as JsonValue)
    store.set(STORAGE_KEY_TOKEN_CACHE, {
      __orcaStorageSharded: 1,
      version: 2,
      activeSlot: 'b',
      generation: 3,
      shardKeys: [STORAGE_KEY_REPLIED, ...planB.shardWrites.map((w) => w.key)],
      updatedAt: 1_700_012_000_000
    } as unknown as JsonValue)
    const tamperedRead = await readShardedTokenCache(
      STORAGE_KEY_TOKEN_CACHE,
      async (k) => store.get(k) ?? null
    )
    assert.equal(tamperedRead.cache['secret'], undefined, 'non-whitelisted key must never be read')
  })
})

describe('P1-2..P1-6 & P2 regressions: dirty state, refresh merge, panel lease, domain backoff, backfill, 72-bot win32', () => {
  test('P1-2: failed interactive storage write preserves dirty replied state across next poll and flushes on recovery with env isolation', async () => {
    let failRepliedWrite = true
    let virtualNow = 1_700_000_000_000
    const runner: CliRunner = {
      async exec(args) {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') {
          return { stdout: okJson({ bots: [{ id: 'bot-1', name: 'dev-bot', paused: false }] }), stderr: '' }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
          return {
            stdout: okJson({
              items: [
                {
                  uid: 'u-dirty-1',
                  number: 77,
                  version: 1,
                  status: 'needs_you',
                  title: '[PROJ-77] Approve?',
                  updatedAt: virtualNow,
                  question: {
                    eventId: 'ev-77',
                    prompt: 'Proceed?',
                    options: [{ label: 'Yes' }]
                  },
                  chat: { id: 'chat-77', kind: 'thread', title: 'PROJ-77' }
                }
              ],
              nextCursor: null
            }),
            stderr: ''
          }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'show') {
          return {
            stdout: okJson({
              item: {
                uid: 'u-dirty-1',
                number: 77,
                version: 1,
                status: 'needs_you',
                title: '[PROJ-77] Approve?',
                lastEventId: 'ev-77',
                question: { eventId: 'ev-77', prompt: 'Proceed?', options: [{ label: 'Yes' }] },
                chat: { id: 'chat-77', kind: 'thread', title: 'PROJ-77' }
              },
              events: [{ id: 'ev-77', type: 'question', body: 'Proceed?' }]
            }),
            stderr: ''
          }
        }
        if (clean[0] === 'bot' && clean[1] === 'chat' && clean[2] === 'send') {
          return { stdout: okJson({ ok: true }), stderr: '' }
        }
        if (clean[0] === 'environment' && clean[1] === 'list') {
          return {
            stdout: okJson({
              environments: [
                { id: 'local', name: 'Local' },
                { id: 'desktop', name: 'Desktop' }
              ]
            }),
            stderr: ''
          }
        }
        return { stdout: okJson({ messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => virtualNow, platform: 'win32' })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const origDefault = workerModule.default
    let persistedRepliedWrites = 0
    const worker = await mountWorker(
      {
        default(orca) {
          const origSet = orca.storage.set.bind(orca.storage)
          return origDefault({
            ...orca,
            storage: {
              ...orca.storage,
              async set(key: string, value: JsonValue) {
                if (key === STORAGE_KEY_REPLIED && failRepliedWrite) {
                  throw new Error('transient disk busy')
                }
                if (key === STORAGE_KEY_REPLIED) {
                  persistedRepliedWrites += 1
                }
                return origSet(key, value)
              }
            }
          })
        },
        deactivate: workerModule.deactivate
      },
      { host }
    )
    try {
      await worker.request('inbox.refresh')
      // Submit reply while storage.set(STORAGE_KEY_REPLIED) fails
      const res = await worker.request('inbox.submitReply', {
        uid: 'u-dirty-1',
        itemNumber: 77,
        expectedVersion: 1,
        expectedAskEventId: 'ev-77',
        botId: 'bot-1',
        chatId: 'chat-77',
        submissionId: 'sub-77',
        answers: [{ prompt: 'Proceed?', selectedLabels: ['Yes'] }],
        customText: ''
      })
      assert.equal(res.ok, true)
      assert.equal(res.snapshot.items.length, 0)

      // Next poll still sees stale storage (empty), but dirty in-memory state keeps u-dirty-1 suppressed!
      virtualNow += 5_000
      const snapWhileFailing = await worker.request('inbox.refresh')
      assert.equal(
        snapWhileFailing.items.length,
        0,
        'dirty replied state must preserve 120s pending-ack even when storage.set failed'
      )

      // Switch to desktop env: local dirty state must NOT leak into desktop env!
      const sw = await worker.request('inbox.setTargetEnvironment', { targetEnvironment: 'desktop' })
      assert.equal(sw.targetEnvironment, 'desktop')
      await worker.request('inbox.setTargetEnvironment', { targetEnvironment: 'local' })

      // Storage recovers after 30s backoff -> next poll flushes dirty replied state and persists it
      failRepliedWrite = false
      virtualNow += 35_000
      const snapAfterRecover = await worker.request('inbox.refresh')
      assert.equal(snapAfterRecover.items.length, 0)
      assert.ok(persistedRepliedWrites >= 1, 'dirty replied state must flush to storage once recovered')
      const persistedLocal = host.data().storage[STORAGE_KEY_REPLIED] as Record<string, unknown> | undefined
      assert.ok(
        persistedLocal && 'u-dirty-1' in persistedLocal,
        'u-dirty-1 must be persisted in local STORAGE_KEY_REPLIED after recovery'
      )
      assert.equal(
        host.data().storage[`${STORAGE_KEY_REPLIED}::env:desktop`],
        undefined,
        'local dirty replied state must never leak into desktop environment storage'
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('P1-1b: readShardedTokenCacheDetailed forbids write/cleanup on root read_error or missing/errored shard', async () => {
    const store = new Map<string, JsonValue>()
    const batch: Record<string, TokenSummaryCacheEntry> = {}
    for (let i = 0; i < 260; i++) {
      const e = makeFakeTokenEntry(i, 1_700_000_000_000 + i * 1000, 950)
      batch[e.cacheKey] = e
    }
    const plan = buildTokenCacheWritePlan(STORAGE_KEY_TOKEN_CACHE, batch, {
      maxKeyBytes: STORAGE_KEY_BUDGET_BYTES,
      nowMs: 1_700_001_000_000
    })
    for (const w of plan.shardWrites) store.set(w.key, w.value)
    store.set(plan.manifestWrite.key, plan.manifestWrite.value)

    // 1. Root read_error -> status='read_error', allowWriteAndCleanup=false
    const rootErr = await readShardedTokenCacheDetailed(STORAGE_KEY_TOKEN_CACHE, async () => ({
      status: 'read_error'
    }))
    assert.equal(rootErr.status, 'read_error')
    assert.equal(rootErr.allowWriteAndCleanup, false)

    // 2. Missing shard 1 -> status='incomplete', allowWriteAndCleanup=false
    const missingKey = plan.shardWrites[1].key
    const missingRes = await readShardedTokenCacheDetailed(STORAGE_KEY_TOKEN_CACHE, async (k) => {
      if (k === missingKey) return { status: 'not_found' }
      const v = store.get(k)
      return v === undefined ? { status: 'not_found' } : { status: 'ok', value: v }
    })
    assert.equal(missingRes.status, 'incomplete')
    assert.equal(missingRes.allowWriteAndCleanup, false)

    // 3. Shard read_error -> status='incomplete', allowWriteAndCleanup=false
    const shardErrRes = await readShardedTokenCacheDetailed(STORAGE_KEY_TOKEN_CACHE, async (k) => {
      if (k === missingKey) return { status: 'read_error' }
      const v = store.get(k)
      return v === undefined ? { status: 'not_found' } : { status: 'ok', value: v }
    })
    assert.equal(shardErrRes.status, 'incomplete')
    assert.equal(shardErrRes.allowWriteAndCleanup, false)

    // 4. Tampered activeSlot ('a' -> 'b' while keeping slot A keys) -> incomplete & allowWriteAndCleanup=false (never flat fallback!)
    const tamperedSlotManifest: JsonValue = {
      __orcaStorageSharded: 1,
      version: 2,
      activeSlot: 'b',
      generation: 1,
      shardKeys: plan.shardWrites.map((w) => w.key),
      updatedAt: 1_700_002_000_000
    }
    const tamperedSlotRes = await readShardedTokenCacheDetailed(STORAGE_KEY_TOKEN_CACHE, async (k) => {
      if (k === STORAGE_KEY_TOKEN_CACHE) return { status: 'ok', value: tamperedSlotManifest }
      const v = store.get(k)
      return v === undefined ? { status: 'not_found' } : { status: 'ok', value: v }
    })
    assert.equal(tamperedSlotRes.status, 'incomplete')
    assert.equal(tamperedSlotRes.allowWriteAndCleanup, false)

    // 5. Mixed foreign key / duplicate / skipped index / malformed __orcaStorageSharded -> incomplete & allowWriteAndCleanup=false
    for (const badManifest of [
      {
        __orcaStorageSharded: 1,
        version: 2,
        activeSlot: 'a',
        generation: 1,
        shardKeys: [plan.shardWrites[0].key, STORAGE_KEY_REPLIED],
        updatedAt: 1_700_002_000_000
      },
      {
        __orcaStorageSharded: 1,
        version: 2,
        activeSlot: 'a',
        generation: 1,
        shardKeys: [plan.shardWrites[0].key, plan.shardWrites[0].key],
        updatedAt: 1_700_002_000_000
      },
      {
        __orcaStorageSharded: 1,
        version: 2,
        activeSlot: 'a',
        generation: 1,
        shardKeys: [`${STORAGE_KEY_TOKEN_CACHE}::slot:a:shard:1`],
        updatedAt: 1_700_002_000_000
      },
      {
        __orcaStorageSharded: 'corrupt',
        extra: { cacheKey: 'should-not-read-as-flat', fingerprint: 'x' }
      }
    ] as JsonValue[]) {
      const badRes = await readShardedTokenCacheDetailed(STORAGE_KEY_TOKEN_CACHE, async (k) => {
        if (k === STORAGE_KEY_TOKEN_CACHE) return { status: 'ok', value: badManifest }
        const v = store.get(k)
        return v === undefined ? { status: 'not_found' } : { status: 'ok', value: v }
      })
      assert.equal(badRes.status, 'incomplete')
      assert.equal(badRes.allowWriteAndCleanup, false)
      assert.equal(Object.keys(badRes.cache).length, 0, 'corrupt manifest must never fall back to flat entries')
    }

    // 6. Clean not_found -> allowWriteAndCleanup=true
    const emptyRes = await readShardedTokenCacheDetailed(STORAGE_KEY_TOKEN_CACHE, async () => ({
      status: 'not_found'
    }))
    assert.equal(emptyRes.status, 'not_found')
    assert.equal(emptyRes.allowWriteAndCleanup, true)
  })

  test('P1-2b: background dirty flush respects backoff (no per-poll spam) while direct interactive submitReply bypasses backoff', async () => {
    let virtualNow = 1_700_000_000_000
    let repliedSetAttempts = 0
    const runner: CliRunner = {
      async exec(args) {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') {
          return { stdout: okJson({ bots: [{ id: 'bot-1', name: 'dev-bot', paused: false }] }), stderr: '' }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
          return {
            stdout: okJson({
              items: [
                {
                  uid: 'u-bg-1',
                  number: 88,
                  version: 1,
                  status: 'needs_you',
                  title: '[PROJ-88] Approve?',
                  updatedAt: virtualNow,
                  question: { eventId: 'ev-88', prompt: 'Go?', options: [{ label: 'Yes' }] },
                  chat: { id: 'chat-88', kind: 'thread', title: 'PROJ-88' }
                }
              ],
              nextCursor: null
            }),
            stderr: ''
          }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'show') {
          return {
            stdout: okJson({
              item: {
                uid: 'u-bg-1',
                number: 88,
                version: 1,
                status: 'needs_you',
                title: '[PROJ-88] Approve?',
                lastEventId: 'ev-88',
                question: { eventId: 'ev-88', prompt: 'Go?', options: [{ label: 'Yes' }] },
                chat: { id: 'chat-88', kind: 'thread', title: 'PROJ-88' }
              },
              events: [{ id: 'ev-88', type: 'question', body: 'Go?' }]
            }),
            stderr: ''
          }
        }
        if (clean[0] === 'bot' && clean[1] === 'chat' && clean[2] === 'send') {
          return { stdout: okJson({ ok: true }), stderr: '' }
        }
        return { stdout: okJson({ environments: [], messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => virtualNow, platform: 'win32' })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const origDefault = workerModule.default
    const worker = await mountWorker(
      {
        default(orca) {
          const origSet = orca.storage.set.bind(orca.storage)
          return origDefault({
            ...orca,
            storage: {
              ...orca.storage,
              async set(key: string, value: JsonValue) {
                if (key === STORAGE_KEY_REPLIED) {
                  repliedSetAttempts += 1
                  throw new Error('disk full')
                }
                return origSet(key, value)
              }
            }
          })
        },
        deactivate: workerModule.deactivate
      },
      { host }
    )
    try {
      await worker.request('inbox.refresh')
      // Direct interactive submitReply attempts storage.set immediately (bypassBackoff: true)
      await worker.request('inbox.submitReply', {
        uid: 'u-bg-1',
        itemNumber: 88,
        expectedVersion: 1,
        expectedAskEventId: 'ev-88',
        botId: 'bot-1',
        chatId: 'chat-88',
        submissionId: 'sub-88',
        answers: [{ prompt: 'Go?', selectedLabels: ['Yes'] }],
        customText: ''
      })
      assert.equal(repliedSetAttempts, 1)

      // Background poll 5s later (inside 30s backoff): MUST NOT hammer storage.set, yet still keeps u-bg-1 suppressed!
      virtualNow += 5_000
      const snapWithinBackoff = await worker.request('inbox.refresh')
      assert.equal(snapWithinBackoff.items.length, 0)
      assert.equal(repliedSetAttempts, 1, 'background dirty flush must respect storage write backoff')

      // After 30s backoff expires, background poll retries once
      virtualNow += 30_000
      await worker.request('inbox.refresh')
      assert.equal(repliedSetAttempts, 2, 'background dirty flush must retry once backoff expires')
    } finally {
      await worker.deactivate()
    }
  })

  test('P1-3b: single-bot business error isolates from healthy bots on same host, and concurrent host timeouts aggregate once without being cleared by same-wave success', async () => {
    let virtualNow = 1_700_000_000_000
    let mode: 'business_single' | 'host_timeout_mixed' | 'probe' = 'business_single'
    const polledBots: string[] = []
    const bots = [
      { id: 'rem-1', name: 'rem-1', paused: false, server: { name: 'Laptop', on: 'laptop' } },
      { id: 'rem-2', name: 'rem-2', paused: false, server: { name: 'Laptop', on: 'laptop' } },
      { id: 'rem-3', name: 'rem-3', paused: false, server: { name: 'Laptop', on: 'laptop' } }
    ]

    const runner: CliRunner = {
      async exec(args) {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') {
          return { stdout: okJson({ bots }), stderr: '' }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
          const botId = clean[clean.indexOf('--bot') + 1]
          polledBots.push(botId)
          if (mode === 'business_single' && botId === 'rem-1') {
            return {
              stdout: JSON.stringify({ ok: false, error: { code: 'action_failed', message: 'bot busy' } }),
              stderr: ''
            }
          }
          if (mode === 'host_timeout_mixed' && (botId === 'rem-1' || botId === 'rem-2')) {
            throw new InboxRpcError('timeout', 'laptop transport timeout')
          }
          return { stdout: okJson({ items: [], nextCursor: null }), stderr: '' }
        }
        return { stdout: okJson({ environments: [], messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => virtualNow, platform: 'win32' })
    const host = mockHost({ settings: { pollIntervalSeconds: 5, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      // 1. Single-bot business error on rem-1: rem-2 & rem-3 on same host remain healthy!
      await worker.request('inbox.refresh')
      polledBots.length = 0
      mode = 'probe'
      virtualNow += 10_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(polledBots.includes('rem-1'), false, 'business-errored rem-1 should back off')
      assert.equal(polledBots.includes('rem-2'), true, 'healthy rem-2 on same host must NOT be skipped')

      // 2. Host transport timeouts on rem-1 & rem-2 while rem-3 succeeds in same wave:
      //    Must aggregate into 1 failure (30s backoff, NOT 60s, and NOT cleared by rem-3 success!)
      mode = 'host_timeout_mixed'
      await worker.request('inbox.refresh')
      // 10s later (inside 30s backoff): entire laptop host is backed off!
      polledBots.length = 0
      mode = 'probe'
      virtualNow += 10_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(polledBots.length, 0, 'all laptop bots must back off after host transport failure')

      // 25s later (total 35s > 30s single-failure backoff, < 60s double-failure backoff!):
      // Proves concurrent timeouts aggregated into 1 failure (30s), NOT 2 failures (60s)!
      polledBots.length = 0
      virtualNow += 25_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 40))
      assert.ok(
        polledBots.length > 0,
        'host backoff must expire after 30s (single aggregated failure, not amplified to 60s)'
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('P1-3c: direct remote single-bot business error does not escalate env global backoff, and JSON timeout/unavailable envelopes trigger paired host backoff', async () => {
    let virtualNow = 1_700_000_000_000
    // Part A: Direct remote targetEnvironment='desktop' with 1 business-failing bot + 1 healthy bot
    const directRunner: CliRunner = {
      async exec(args) {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') {
          return {
            stdout: okJson({
              bots: [
                { id: 'desk-bad', name: 'desk-bad', paused: false },
                { id: 'desk-ok', name: 'desk-ok', paused: false }
              ]
            }),
            stderr: ''
          }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
          const botId = clean[clean.indexOf('--bot') + 1]
          if (botId === 'desk-bad') {
            return {
              stdout: JSON.stringify({ ok: false, error: { code: 'action_failed', message: 'bot busy' } }),
              stderr: ''
            }
          }
          return { stdout: okJson({ items: [], nextCursor: null }), stderr: '' }
        }
        return { stdout: okJson({ environments: [{ id: 'desktop', name: 'Desktop' }], messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
      }
    }
    workerModule.setWorkerTestDeps({ cliRunner: directRunner, now: () => virtualNow, platform: 'win32' })
    const hostA = mockHost({
      settings: { pollIntervalSeconds: 15, notificationsEnabled: false, targetEnvironment: 'desktop' }
    })
    const workerA = await mountWorker(workerModule, { host: hostA })
    try {
      await workerA.request('inbox.refresh')
      const actA = await workerA.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      assert.equal(
        actA.effectivePollIntervalMs,
        15_000,
        'single-bot business error in direct remote mode must NOT escalate global env backoff'
      )
    } finally {
      await workerA.deactivate()
    }

    // Part B: JSON envelope { ok: false, error: { code: 'timeout' | 'unavailable', message: 'rpc failed' } } triggers paired host backoff
    let jsonCode: 'timeout' | 'unavailable' = 'timeout'
    let returnJsonError = true
    const polledRemoteBots: string[] = []
    const pairedRunner: CliRunner = {
      async exec(args) {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') {
          return {
            stdout: okJson({
              bots: [
                { id: 'r1', name: 'r1', paused: false, server: { name: 'Laptop', on: 'laptop' } },
                { id: 'r2', name: 'r2', paused: false, server: { name: 'Laptop', on: 'laptop' } }
              ]
            }),
            stderr: ''
          }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
          const botId = clean[clean.indexOf('--bot') + 1]
          polledRemoteBots.push(botId)
          if (returnJsonError && botId === 'r1') {
            return {
              stdout: JSON.stringify({ ok: false, error: { code: jsonCode, message: 'rpc failed' } }),
              stderr: ''
            }
          }
          return { stdout: okJson({ items: [], nextCursor: null }), stderr: '' }
        }
        return { stdout: okJson({ environments: [], messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
      }
    }
    workerModule.setWorkerTestDeps({ cliRunner: pairedRunner, now: () => virtualNow, platform: 'win32' })
    const hostB = mockHost({ settings: { pollIntervalSeconds: 5, notificationsEnabled: false } })
    const workerB = await mountWorker(workerModule, { host: hostB })
    try {
      for (const code of ['timeout', 'unavailable'] as const) {
        jsonCode = code
        returnJsonError = true
        await workerB.request('inbox.refresh')
        // Next warm poll 10s later (inside 30s host backoff) must skip BOTH r1 and r2 on laptop!
        returnJsonError = false
        polledRemoteBots.length = 0
        virtualNow += 10_000
        await workerB.request('inbox.reportPanelActivity', { visible: false })
        await workerB.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
        await new Promise((r) => setTimeout(r, 40))
        assert.equal(
          polledRemoteBots.length,
          0,
          `JSON error code=${code} must preserve transport classification and trigger paired host backoff`
        )
        virtualNow += 35_000
      }
    } finally {
      await workerB.deactivate()
    }
  })

  test('P1-3: concurrent inbox.refresh queues trailing forceFull poll when in-flight warm poll uses slow cache (0 cold bots)', async () => {
    let virtualNow = 1_700_000_000_000
    let releaseWarmBotList: (() => void) | null = null
    let itemTitle = '[PROJ-1] Old'
    let fullRefreshEnvListCalls = 0
    let warmInFlight = false

    const runner: CliRunner = {
      async exec(args) {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') {
          if (warmInFlight) {
            warmInFlight = false
            await new Promise<void>((resolve) => {
              releaseWarmBotList = resolve
            })
          }
          return { stdout: okJson({ bots: [{ id: 'bot-a', name: 'dev-bot', paused: false }] }), stderr: '' }
        }
        if (clean[0] === 'environment' && clean[1] === 'list') {
          fullRefreshEnvListCalls += 1
          return { stdout: okJson({ environments: [{ id: 'local', name: 'Local' }] }), stderr: '' }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
          return {
            stdout: okJson({
              items: [
                {
                  uid: 'u-1',
                  number: 1,
                  version: 1,
                  status: 'in_progress',
                  title: itemTitle,
                  updatedAt: virtualNow,
                  chat: { id: 'chat-1', kind: 'thread', title: 'PROJ-1' }
                }
              ],
              nextCursor: null
            }),
            stderr: ''
          }
        }
        if (clean[0] === 'bot' && clean[1] === 'chats') {
          return { stdout: okJson({ chats: [{ id: 'chat-1', kind: 'thread', title: 'PROJ-1' }] }), stderr: '' }
        }
        return { stdout: okJson({ messages: [], worktrees: [], terminals: [] }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => virtualNow, platform: 'win32' })
    const host = mockHost({ settings: { pollIntervalSeconds: 5, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      // Complete initial poll so env discovery + bot chats + closed cache are warm (bot-a is HOT, 0 cold bots)
      await worker.request('inbox.refresh')
      const envCallsBefore = fullRefreshEnvListCalls

      // Start a warm background poll (panel_open) and pause it mid-flight
      virtualNow += 10_000
      warmInFlight = true
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      // Wait briefly until warm poll reaches bot list barrier
      await new Promise((r) => setTimeout(r, 25))

      // Mutate upstream data and fire manual inbox.refresh while warm poll is still in-flight!
      itemTitle = '[PROJ-1] FreshAfterManual'
      const manualPromise = worker.request('inbox.refresh')
      if (releaseWarmBotList) releaseWarmBotList()

      const manualSnap = await manualPromise
      assert.equal(
        manualSnap.activePipelines[0]?.title,
        'FreshAfterManual',
        'manual refresh must run trailing full poll instead of coalescing onto slow-cached warm poll'
      )
      assert.ok(
        fullRefreshEnvListCalls > envCallsBefore,
        'trailing manual refresh must bypass slow environment list cache'
      )
    } finally {
      if (releaseWarmBotList) releaseWarmBotList()
      await worker.deactivate()
    }
  })

  test('P1-4: multi-panel lease visibility aggregation, lease expiry auto-reclaim, and activity never defers scheduled poll', async () => {
    let virtualNow = 1_700_000_000_000
    const runner: CliRunner = {
      async exec(args) {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') {
          return { stdout: okJson({ bots: [] }), stderr: '' }
        }
        return { stdout: okJson({ environments: [], messages: [], worktrees: [] }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      now: () => virtualNow,
      platform: 'win32',
      panelLeaseTtlMs: 30_000
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 15, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      await worker.request('inbox.refresh')

      // Panel A visible, Panel B visible -> visible (15s)
      const r1 = await worker.request('inbox.reportPanelActivity', {
        panelId: 'panel-a',
        visible: true,
        lastInteractionAt: virtualNow
      })
      assert.equal(r1.effectivePollIntervalMs, 15_000)

      // Panel B hides while Panel A is still visible -> MUST stay visible (15s)!
      const r2 = await worker.request('inbox.reportPanelActivity', {
        panelId: 'panel-b',
        visible: false
      })
      assert.equal(r2.effectivePollIntervalMs, 15_000)

      // Panel A hides -> now all panels hidden -> background slowdown (60s)
      const r3 = await worker.request('inbox.reportPanelActivity', {
        panelId: 'panel-a',
        visible: false
      })
      assert.equal(r3.effectivePollIntervalMs, 60_000)

      // Panel C becomes visible, then expires after panelLeaseTtlMs (30s) without pagehide -> reclaimed!
      const r4 = await worker.request('inbox.reportPanelActivity', {
        panelId: 'panel-c',
        visible: true,
        lastInteractionAt: virtualNow
      })
      assert.equal(r4.effectivePollIntervalMs, 15_000)

      // Activity heartbeat while already visible must NEVER defer an already-scheduled poll timer:
      // Observe real setTimeout scheduling via globalThis.setTimeout spy.
      const scheduledDelays: number[] = []
      const origSetTimeout = globalThis.setTimeout
      globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
        if (typeof delay === 'number' && delay >= 5_000) {
          scheduledDelays.push(delay)
        }
        return origSetTimeout(fn, delay, ...rest)
      }) as typeof setTimeout
      try {
        virtualNow += 5_000
        await worker.request('inbox.reportPanelActivity', {
          panelId: 'panel-c',
          visible: true,
          lastInteractionAt: virtualNow
        })
        assert.equal(
          scheduledDelays.length,
          0,
          'activity report on already-visible panel must NOT reset/defer existing poll timer'
        )
      } finally {
        globalThis.setTimeout = origSetTimeout
      }

      // Advance past panelLeaseTtlMs (30s) -> panel-c expires & map becomes empty with hasRegisteredPanelLease=true -> hidden (60s)
      virtualNow += 35_000
      const r5 = await worker.request('inbox.reportPanelActivity', {
        panelId: 'panel-b',
        visible: false
      })
      assert.equal(r5.effectivePollIntervalMs, 60_000, 'expired panel-c lease must auto-reclaim to hidden')
    } finally {
      await worker.deactivate()
    }
  })

  test('P1-5: paired remote sub-limiter caps remote <=2 under win32 local aggregation, isolates remote & sub-domain backoffs, and releases semaphore on abort', async () => {
    const bots = [
      { id: 'loc-1', name: 'local-1', paused: false },
      { id: 'loc-2', name: 'local-2', paused: false },
      { id: 'loc-3', name: 'local-3', paused: false },
      { id: 'rem-1', name: 'remote-1', paused: false, server: { name: 'Laptop', on: 'laptop' } },
      { id: 'rem-2', name: 'remote-2', paused: false, server: { name: 'Laptop', on: 'laptop' } },
      { id: 'rem-3', name: 'remote-3', paused: false, server: { name: 'Laptop', on: 'laptop' } },
      { id: 'rem-4', name: 'remote-4', paused: false, server: { name: 'Laptop', on: 'laptop' } }
    ]
    let activeTotal = 0
    let peakTotal = 0
    let activeRemote = 0
    let peakRemote = 0
    let failRemote = false
    let failWorktree = false
    let worktreeCalls = 0
    let virtualNow = 1_700_000_000_000

    const runner: CliRunner = {
      async exec(args) {
        const isRemoteCall =
          args.includes('--environment') && args[args.indexOf('--environment') + 1] === 'laptop'
        activeTotal += 1
        if (activeTotal > peakTotal) peakTotal = activeTotal
        if (isRemoteCall) {
          activeRemote += 1
          if (activeRemote > peakRemote) peakRemote = activeRemote
        }
        try {
          await new Promise((r) => setTimeout(r, 10))
          const clean = args[0] === '--environment' ? args.slice(2) : [...args]
          if (clean[0] === 'bot' && clean[1] === 'list') {
            return { stdout: okJson({ bots }), stderr: '' }
          }
          if (clean[0] === 'worktree' && clean[1] === 'ps') {
            worktreeCalls += 1
            if (failWorktree) {
              throw new InboxRpcError('timeout', 'worktree ps timeout')
            }
            return { stdout: okJson({ worktrees: [] }), stderr: '' }
          }
          if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
            if (isRemoteCall && failRemote) {
              throw new InboxRpcError('timeout', 'remote laptop timeout')
            }
            return { stdout: okJson({ items: [], nextCursor: null }), stderr: '' }
          }
          return { stdout: okJson({ environments: [], messages: [], chats: [], terminals: [] }), stderr: '' }
        } finally {
          activeTotal -= 1
          if (isRemoteCall) activeRemote -= 1
        }
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => virtualNow, platform: 'win32' })
    const host = mockHost({ settings: { pollIntervalSeconds: 15, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      await worker.request('inbox.refresh')
      assert.ok(peakTotal <= 3, `expected global peak <= 3 on win32, got ${peakTotal}`)
      assert.ok(peakRemote <= 2, `expected paired remote peak <= 2 on win32, got ${peakRemote}`)

      // Fail paired remote laptop + worktree ps; local bots still succeed -> local poll cadence stays 15s (NOT backed off!)
      failRemote = true
      failWorktree = true
      worktreeCalls = 0
      await worker.request('inbox.refresh')
      assert.equal(worktreeCalls, 1)
      const act = await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      assert.equal(
        act.effectivePollIntervalMs,
        15_000,
        'paired remote failure must not slow down local polling cadence'
      )

      // Next warm poll (virtualNow += 20s >= 15s poll interval) must actually trigger a poll and skip worktree ps while backing off!
      let botListCalls = 0
      const origExec = runner.exec.bind(runner)
      runner.exec = async (args, opts) => {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') botListCalls += 1
        return origExec(args, opts)
      }
      virtualNow += 20_000
      worktreeCalls = 0
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 50))
      assert.ok(botListCalls >= 1, 'warm poll must actually execute')
      assert.equal(worktreeCalls, 0, 'worktree ps must be skipped while its sub-domain is backing off')

      // Real abort/timeout cancellation mid-poll releases semaphore slots cleanly on the SAME worker instance!
      failRemote = false
      failWorktree = false
      let abortMode = true
      const sameWorkerRunner: CliRunner = {
        async exec(args, opts) {
          const clean = args[0] === '--environment' ? args.slice(2) : [...args]
          if (clean[0] === 'bot' && clean[1] === 'list') {
            return { stdout: okJson({ bots }), stderr: '' }
          }
          if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
            if (abortMode) {
              return await new Promise((resolve, reject) => {
                const onAbort = () => reject(new InboxRpcError('timeout', 'aborted'))
                if (opts.signal?.aborted) return onAbort()
                opts.signal?.addEventListener('abort', onAbort, { once: true })
              })
            }
            return { stdout: okJson({ items: [], nextCursor: null }), stderr: '' }
          }
          return { stdout: okJson({ environments: [], messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
        }
      }
      await worker.deactivate()
      workerModule.setWorkerTestDeps({
        cliRunner: sameWorkerRunner,
        now: () => virtualNow,
        platform: 'win32',
        pollTotalBudgetMs: 60
      })
      const abortWorker = await mountWorker(workerModule, { host })
      try {
        const abortedSnap = await abortWorker.request('inbox.refresh')
        assert.ok(abortedSnap.pollError, 'budget abort must surface pollError')
        // Re-run on the SAME worker instance: if semaphore leaked, this would hang or timeout!
        abortMode = false
        const okSnap = await abortWorker.request('inbox.refresh')
        assert.equal(okSnap.pollError, null, 'post-abort poll on SAME worker must complete cleanly without semaphore leak')
      } finally {
        await abortWorker.deactivate()
      }
    } finally {
      await worker.deactivate()
    }
  })

  test('P1-6: paginated closed backfill fetches multi-page closed items, strips reopened UIDs, and keeps bot hot on backfill failure', async () => {
    let virtualNow = 1_700_000_000_000
    let phase: 'initial' | 'closed_fail' | 'closed_ok' | 'reopened' = 'initial'
    const runner: CliRunner = {
      async exec(args) {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') {
          return { stdout: okJson({ bots: [{ id: 'bot-p6', name: 'dev-bot', paused: false }] }), stderr: '' }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
          const status = clean[clean.indexOf('--status') + 1] ?? ''
          const cursor = clean.includes('--cursor') ? clean[clean.indexOf('--cursor') + 1] : null
          if (phase === 'initial') {
            return {
              stdout: okJson({
                items: [
                  {
                    uid: 'u-p6-1',
                    number: 10,
                    version: 1,
                    status: 'in_progress',
                    title: '[PROJ-10] Active',
                    updatedAt: virtualNow,
                    chat: { id: 'chat-10', kind: 'thread', title: 'PROJ-10' }
                  }
                ],
                nextCursor: null
              }),
              stderr: ''
            }
          }
          if (phase === 'closed_fail') {
            if (status === 'done,canceled') {
              return { stdout: JSON.stringify({ ok: false, error: { code: 'action_failed', message: 'db busy' } }), stderr: '' }
            }
            return { stdout: okJson({ items: [], nextCursor: null }), stderr: '' }
          }
          if (phase === 'closed_ok') {
            if (status.includes('done')) {
              if (!cursor) {
                return {
                  stdout: okJson({
                    items: [
                      {
                        uid: 'u-p6-old',
                        number: 9,
                        version: 2,
                        status: 'done',
                        title: '[PROJ-9] Page 1',
                        updatedAt: virtualNow - 1000,
                        closedAt: virtualNow - 1000
                      }
                    ],
                    nextCursor: 'page-2'
                  }),
                  stderr: ''
                }
              }
              return {
                stdout: okJson({
                  items: [
                    {
                      uid: 'u-p6-1',
                      number: 10,
                      version: 2,
                      status: 'done',
                      title: '[PROJ-10] Active',
                      updatedAt: virtualNow,
                      closedAt: virtualNow
                    }
                  ],
                  nextCursor: null
                }),
                stderr: ''
              }
            }
            return { stdout: okJson({ items: [], nextCursor: null }), stderr: '' }
          }
          // reopened: u-p6-1 is open again in in_progress!
          return {
            stdout: okJson({
              items: [
                {
                  uid: 'u-p6-1',
                  number: 10,
                  version: 3,
                  status: 'in_progress',
                  title: '[PROJ-10] Active',
                  updatedAt: virtualNow,
                  chat: { id: 'chat-10', kind: 'thread', title: 'PROJ-10' }
                }
              ],
              nextCursor: null
            }),
            stderr: ''
          }
        }
        return { stdout: okJson({ environments: [], messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => virtualNow, platform: 'win32' })
    const host = mockHost({ settings: { pollIntervalSeconds: 5, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      await worker.request('inbox.refresh')

      // Item disappears, closed backfill fails -> bot must NOT enter cold tier & must retry next poll!
      phase = 'closed_fail'
      virtualNow += 10_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 40))

      // Next warm poll recovers via paginated backfill (page 1 + page 2 -> PROJ-10 found on page 2!)
      phase = 'closed_ok'
      virtualNow += 10_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 50))
      const afterBackfill = await worker.request('inbox.getState')
      assert.ok(
        (afterBackfill.completedPipelines ?? []).some((p) => p.taskKey === 'PROJ-10'),
        'paginated closed backfill must recover PROJ-10 from page 2'
      )

      // Item reopens -> warm poll must strip u-p6-1 from cached closed list (no stale completed duplicate!)
      phase = 'reopened'
      virtualNow += 10_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 50))
      const afterReopen = await worker.request('inbox.getState')
      assert.ok(
        afterReopen.activePipelines.some((p) => p.taskKey === 'PROJ-10'),
        'reopened PROJ-10 must be active'
      )
      assert.equal(
        (afterReopen.completedPipelines ?? []).some((p) => p.taskKey === 'PROJ-10'),
        false,
        'reopened PROJ-10 must not leave stale closed duplicate'
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('P1-6b: pure warm paginated closed backfill fetches page 1+2 directly and marks needsClosedBackfill when 5-page cursor remains unfinished', async () => {
    let virtualNow = 1_700_000_000_000
    let closedPhase: 'open' | 'closed_2pages' | 'closed_overflow' = 'open'
    let doneOnlyPagesFetched = 0
    const runner: CliRunner = {
      async exec(args) {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'list') {
          return { stdout: okJson({ bots: [{ id: 'bot-pg', name: 'dev-bot', paused: false }] }), stderr: '' }
        }
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
          const status = clean[clean.indexOf('--status') + 1] ?? ''
          const cursor = clean.includes('--cursor') ? clean[clean.indexOf('--cursor') + 1] : null
          if (closedPhase === 'open') {
            return {
              stdout: okJson({
                items: [
                  {
                    uid: 'u-pg-1',
                    number: 20,
                    version: 1,
                    status: 'in_progress',
                    title: '[PROJ-20] Open',
                    updatedAt: virtualNow,
                    chat: { id: 'chat-20', kind: 'thread', title: 'PROJ-20' }
                  }
                ],
                nextCursor: null
              }),
              stderr: ''
            }
          }
          if (status === 'done,canceled') {
            doneOnlyPagesFetched += 1
            if (closedPhase === 'closed_2pages') {
              if (!cursor) {
                return {
                  stdout: okJson({
                    items: [
                      {
                        uid: 'u-pg-older',
                        number: 19,
                        version: 1,
                        status: 'done',
                        title: '[PROJ-19] Older',
                        updatedAt: virtualNow - 1000,
                        closedAt: virtualNow - 1000
                      }
                    ],
                    nextCursor: 'p2'
                  }),
                  stderr: ''
                }
              }
              return {
                stdout: okJson({
                  items: [
                    {
                      uid: 'u-pg-1',
                      number: 20,
                      version: 2,
                      status: 'done',
                      title: '[PROJ-20] ClosedOnPage2',
                      updatedAt: virtualNow,
                      closedAt: virtualNow
                    }
                  ],
                  nextCursor: null
                }),
                stderr: ''
              }
            }
            // closed_overflow: always returns a non-null nextCursor for all 5 pages
            return {
              stdout: okJson({
                items: [
                  {
                    uid: `u-ov-${doneOnlyPagesFetched}`,
                    number: 100 + doneOnlyPagesFetched,
                    version: 1,
                    status: 'done',
                    title: `[PROJ-${100 + doneOnlyPagesFetched}] Page`,
                    updatedAt: virtualNow,
                    closedAt: virtualNow
                  }
                ],
                nextCursor: `next-${doneOnlyPagesFetched}`
              }),
              stderr: ''
            }
          }
          return { stdout: okJson({ items: [], nextCursor: null }), stderr: '' }
        }
        return { stdout: okJson({ environments: [], messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => virtualNow, platform: 'win32' })
    const host = mockHost({ settings: { pollIntervalSeconds: 5, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      await worker.request('inbox.refresh')
      // Warm poll: u-pg-1 closes -> direct paginated done,canceled backfill fetches 2 pages & recovers PROJ-20!
      closedPhase = 'closed_2pages'
      doneOnlyPagesFetched = 0
      virtualNow += 10_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(doneOnlyPagesFetched, 2, 'warm closed backfill must paginate across 2 pages')
      const snap2 = await worker.request('inbox.getState')
      assert.ok(
        (snap2.completedPipelines ?? []).some((p) => p.taskKey === 'PROJ-20'),
        'PROJ-20 from done,canceled page 2 must appear in completedPipelines'
      )

      // Now exercise 5-page unfinished cursor overflow path (closed_overflow):
      // Re-open u-pg-1 briefly, then close into 5-page overflow -> must hit 5 pages and keep bot hot (full status on next warm poll)!
      closedPhase = 'open'
      await worker.request('inbox.refresh')
      closedPhase = 'closed_overflow'
      doneOnlyPagesFetched = 0
      virtualNow += 10_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(doneOnlyPagesFetched, 5, 'overflow backfill must paginate all 5 pages')

      // Next warm poll must NOT treat closed cache as complete (must query mixed status including done,canceled!)
      let sawMixedWithDoneOnNextWarm = false
      const origExec2 = runner.exec.bind(runner)
      runner.exec = async (args, opts) => {
        const clean = args[0] === '--environment' ? args.slice(2) : [...args]
        if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
          const status = clean[clean.indexOf('--status') + 1] ?? ''
          if (status.includes('needs-you') && status.includes('done')) {
            sawMixedWithDoneOnNextWarm = true
          }
        }
        return origExec2(args, opts)
      }
      closedPhase = 'closed_2pages'
      virtualNow += 10_000
      await worker.request('inbox.reportPanelActivity', { visible: false })
      await worker.request('inbox.reportPanelActivity', { visible: true, lastInteractionAt: virtualNow })
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(
        sawMixedWithDoneOnNextWarm,
        true,
        'unfinished 5-page cursor must keep needsClosedBackfill=true so next warm poll does not skip done,canceled'
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('P2: 72-bot Windows scale poll completes intact with semaphore peak <= 3', async () => {
    const bots72 = Array.from({ length: 72 }, (_, i) => ({
      id: `win-bot-${i + 1}`,
      name: `win-bot-${i + 1}`,
      paused: false
    }))
    let active = 0
    let peak = 0
    const runner: CliRunner = {
      async exec(args) {
        active += 1
        if (active > peak) peak = active
        try {
          await new Promise((r) => setTimeout(r, 2))
          const clean = args[0] === '--environment' ? args.slice(2) : [...args]
          if (clean[0] === 'bot' && clean[1] === 'list') {
            return { stdout: okJson({ bots: bots72 }), stderr: '' }
          }
          if (clean[0] === 'bot' && clean[1] === 'item' && clean[2] === 'list') {
            const botId = clean[clean.indexOf('--bot') + 1]
            const num = Number(botId.replace('win-bot-', ''))
            return {
              stdout: okJson({
                items: [
                  {
                    uid: `u-win-${num}`,
                    number: 1000 + num,
                    version: 1,
                    status: 'in_progress',
                    title: `[WIN-${num}] Task ${num}`,
                    updatedAt: 1_700_000_000_000 + num,
                    chat: { id: `chat-win-${num}`, kind: 'thread', title: `WIN-${num}` }
                  }
                ],
                nextCursor: null
              }),
              stderr: ''
            }
          }
          return { stdout: okJson({ environments: [], messages: [], worktrees: [], chats: [], terminals: [] }), stderr: '' }
        } finally {
          active -= 1
        }
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: runner, platform: 'win32' })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      const snap = await worker.request('inbox.refresh')
      assert.equal(snap.pollError, null)
      assert.equal(snap.activePipelines.length, 72, 'all 72 bots must complete intact on win32')
      assert.ok(peak <= 3, `expected peak CLI <= 3 for 72 bots on win32, got ${peak}`)
    } finally {
      await worker.deactivate()
    }
  })
})
