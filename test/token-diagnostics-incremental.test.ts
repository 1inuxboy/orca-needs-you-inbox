import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, test } from 'orca/testing'

import {
  createIncrementalFileCursor,
  createSqliteFingerprintCache,
  readFirstJsonlLine
} from '../src/incremental-file-cursor.ts'
import {
  getRustWasmByteLength,
  isRustWasmLoaded,
  redactSensitiveText,
  scanJsonlChunk
} from '../src/rust-wasm-bridge.ts'
import {
  createTokenDiagnosticsEngine,
  parseAntigravityTranscriptJsonl,
  parseClaudeJsonlContent,
  parseCodexJsonlContent,
  sanitizeToolArgsForPrompt,
  type TokenPipelineTarget,
  type TokenSummaryCacheEntry
} from '../src/token-diagnostics.ts'

function makeClaudeJsonlLine(params: {
  id: string
  ts: number | string
  input: number
  cacheRead?: number
  cacheWrite?: number
  output: number
  thinking?: number
  model?: string
  note?: string
}): string {
  return JSON.stringify({
    timestamp: params.ts,
    note: params.note ?? 'turn-record',
    message: {
      id: params.id,
      model: params.model ?? 'claude-sonnet-4-5',
      usage: {
        input_tokens: params.input,
        cache_read_input_tokens: params.cacheRead ?? 0,
        cache_creation_input_tokens: params.cacheWrite ?? 0,
        output_tokens: params.output,
        output_tokens_details: {
          thinking_tokens: params.thinking ?? 0
        }
      }
    }
  })
}

function makeCodexMetaLine(sessionId: string, model = 'gpt-5-codex'): string {
  return JSON.stringify({
    timestamp: '2026-12-30T01:00:00.000Z',
    type: 'session_meta',
    payload: {
      id: sessionId,
      model
    }
  })
}

function makeCodexTokenLine(params: {
  ts: string
  input: number
  cachedInput: number
  output: number
  reasoningOutput?: number
  cumulativeTotal: number
  model?: string
}): string {
  return JSON.stringify({
    timestamp: params.ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        ...(params.model ? { model: params.model } : {}),
        last_token_usage: {
          input_tokens: params.input,
          cached_input_tokens: params.cachedInput,
          output_tokens: params.output,
          reasoning_output_tokens: params.reasoningOutput ?? 0
        },
        total_token_usage: {
          total_tokens: params.cumulativeTotal
        }
      }
    }
  })
}

function makeAntigravityLine(params: {
  stepIndex: number
  ts: string
  input: number
  cacheRead: number
  output: number
  thinking?: number
  model?: string
}): string {
  return JSON.stringify({
    type: 'PLANNER_RESPONSE',
    step_index: params.stepIndex,
    created_at: params.ts,
    model: params.model ?? 'gemini-2.5-pro',
    input_tokens: params.input,
    cache_read_tokens: params.cacheRead,
    output_tokens: params.output,
    ...(params.thinking !== undefined ? { thinking_tokens: params.thinking } : {})
  })
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-diag-inc-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

describe('Incremental File Cursor & Lazy Token Diagnostics', () => {
  test('O(1) unchanged (size, mtimeMs) cache hit performs zero disk reads and zero JSON parsing', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'claude-session.jsonl')
      const content =
        [
          makeClaudeJsonlLine({ id: 'msg-1', ts: 1_700_000_001_000, input: 4000, cacheRead: 1000, output: 200 }),
          makeClaudeJsonlLine({ id: 'msg-2', ts: 1_700_000_005_000, input: 1200, cacheRead: 4200, output: 300 })
        ].join('\n') + '\n'
      await fs.writeFile(filePath, content, 'utf8')
      const initialBytes = Buffer.from(content, 'utf8').byteLength

      const cursor = createIncrementalFileCursor({ maxEntries: 16 })

      const r1 = await cursor.readAndParse(filePath, 'claude')
      assert.ok(r1)
      assert.equal(r1.readMode, 'full')
      assert.equal(r1.steps.length, 2)
      assert.equal(r1.bytesRead, initialBytes)
      assert.equal(r1.parsedByteOffset, initialBytes)
      assert.equal(r1.trailingBytes, 0)

      // Unchanged file: must hit O(1) cache with 0 bytes read
      const r2 = await cursor.readAndParse(filePath, 'claude')
      assert.ok(r2)
      assert.equal(r2.readMode, 'cache-hit')
      assert.equal(r2.bytesRead, 0)
      assert.equal(r2.bytesSkipped, initialBytes)
      assert.equal(r2.steps.length, 2)

      const r3 = await cursor.readAndParse(filePath, 'claude', {
        size: r1.size,
        mtimeMs: r1.mtimeMs
      })
      assert.ok(r3)
      assert.equal(r3.readMode, 'cache-hit')
      assert.equal(r3.bytesRead, 0)

      const m = cursor.getMetrics()
      assert.equal(m.fullReads, 1)
      assert.equal(m.cacheHits, 2)
      assert.equal(m.incrementalReads, 0)
      assert.equal(m.bytesRead, initialBytes)
      assert.equal(m.bytesSkipped, initialBytes * 2)
    })
  })

  test('Appended JSONL reads ONLY [parsedByteOffset, newSize) across Claude, Codex, and Antigravity with exact full-parse parity', async () => {
    await withTempDir(async (dir) => {
      const cursor = createIncrementalFileCursor()

      // 1. Claude (including streaming msg.id update across append boundary)
      const claudePath = path.join(dir, 'claude.jsonl')
      const cChunk1 =
        [
          makeClaudeJsonlLine({ id: 'm1', ts: 1000, input: 2000, output: 80 }),
          makeClaudeJsonlLine({ id: 'm2', ts: 2000, input: 1500, cacheRead: 2000, output: 20 })
        ].join('\n') + '\n'
      await fs.writeFile(claudePath, cChunk1, 'utf8')
      const cr1 = await cursor.readAndParse(claudePath, 'claude')
      assert.ok(cr1)
      assert.equal(cr1.readMode, 'full')
      assert.equal(cr1.steps.length, 2)

      const cChunk2 =
        [
          // Updated final usage for m2 + brand new m3
          makeClaudeJsonlLine({ id: 'm2', ts: 2100, input: 1500, cacheRead: 2000, output: 190, thinking: 50 }),
          makeClaudeJsonlLine({ id: 'm3', ts: 3000, input: 800, cacheRead: 3600, output: 240, model: 'claude-opus-4-6' })
        ].join('\n') + '\n'
      await fs.appendFile(claudePath, cChunk2, 'utf8')
      const tStatClaude = new Date(Date.now() + 2000)
      await fs.utimes(claudePath, tStatClaude, tStatClaude)

      const cr2 = await cursor.readAndParse(claudePath, 'claude')
      assert.ok(cr2)
      assert.equal(cr2.readMode, 'incremental')
      assert.equal(cr2.bytesRead, Buffer.from(cChunk2, 'utf8').byteLength)
      assert.equal(cr2.bytesSkipped, Buffer.from(cChunk1, 'utf8').byteLength)

      const fullClaude = parseClaudeJsonlContent(await fs.readFile(claudePath, 'utf8'))
      assert.deepEqual(cr2.steps, fullClaude.steps)
      assert.equal(cr2.logModel, fullClaude.logModel)

      // 2. Codex (including session_meta + cumulative total deduplication across append boundary)
      const codexPath = path.join(dir, 'codex.jsonl')
      const xChunk1 =
        [
          makeCodexMetaLine('codex-uuid-1234', 'gpt-5.3-codex'),
          makeCodexTokenLine({
            ts: '2026-12-30T01:01:00Z',
            input: 10_000,
            cachedInput: 6_000,
            output: 500,
            reasoningOutput: 200,
            cumulativeTotal: 10_500
          })
        ].join('\n') + '\n'
      await fs.writeFile(codexPath, xChunk1, 'utf8')
      const xr1 = await cursor.readAndParse(codexPath, 'codex')
      assert.ok(xr1)
      assert.equal(xr1.sessionMetaId, 'codex-uuid-1234')
      assert.equal(xr1.steps.length, 1)

      const xChunk2 =
        [
          // Duplicate cumulativeTotal 10_500 must be skipped even across incremental boundary
          makeCodexTokenLine({
            ts: '2026-12-30T01:01:01Z',
            input: 10_000,
            cachedInput: 6_000,
            output: 500,
            cumulativeTotal: 10_500
          }),
          makeCodexTokenLine({
            ts: '2026-12-30T01:02:00Z',
            input: 14_000,
            cachedInput: 11_000,
            output: 700,
            reasoningOutput: 300,
            cumulativeTotal: 25_200
          })
        ].join('\n') + '\n'
      await fs.appendFile(codexPath, xChunk2, 'utf8')
      const tStatCodex = new Date(Date.now() + 3000)
      await fs.utimes(codexPath, tStatCodex, tStatCodex)

      const xr2 = await cursor.readAndParse(codexPath, 'codex')
      assert.ok(xr2)
      assert.equal(xr2.readMode, 'incremental')
      assert.equal(xr2.bytesRead, Buffer.from(xChunk2, 'utf8').byteLength)
      const fullCodex = parseCodexJsonlContent(await fs.readFile(codexPath, 'utf8'))
      assert.deepEqual(xr2.steps, fullCodex.steps)
      assert.equal(xr2.sessionMetaId, fullCodex.sessionMetaId)

      // 3. Antigravity (including step_index deduplication across append boundary)
      const agyPath = path.join(dir, 'transcript.jsonl')
      const aChunk1 =
        makeAntigravityLine({
          stepIndex: 0,
          ts: '2026-12-30T02:00:00Z',
          input: 5000,
          cacheRead: 0,
          output: 300,
          thinking: 100
        }) + '\n'
      await fs.writeFile(agyPath, aChunk1, 'utf8')
      const ar1 = await cursor.readAndParse(agyPath, 'antigravity')
      assert.ok(ar1)
      assert.equal(ar1.steps.length, 1)

      const aChunk2 =
        [
          makeAntigravityLine({
            stepIndex: 0,
            ts: '2026-12-30T02:00:01Z',
            input: 5000,
            cacheRead: 0,
            output: 350,
            thinking: 120
          }),
          makeAntigravityLine({
            stepIndex: 1,
            ts: '2026-12-30T02:01:00Z',
            input: 1200,
            cacheRead: 4900,
            output: 400,
            thinking: 140
          })
        ].join('\n') + '\n'
      await fs.appendFile(agyPath, aChunk2, 'utf8')
      const tStatAgy = new Date(Date.now() + 4000)
      await fs.utimes(agyPath, tStatAgy, tStatAgy)

      const ar2 = await cursor.readAndParse(agyPath, 'antigravity')
      assert.ok(ar2)
      assert.equal(ar2.readMode, 'incremental')
      assert.equal(ar2.bytesRead, Buffer.from(aChunk2, 'utf8').byteLength)
      const fullAgy = parseAntigravityTranscriptJsonl(await fs.readFile(agyPath, 'utf8'))
      assert.deepEqual(ar2.steps, fullAgy.steps)
    })
  })

  test('Partial trailing line & split multi-byte UTF-8 boundary holds parsedByteOffset safely until newline arrives', async () => {
    await withTempDir(async (dir) => {
      const filePath = path.join(dir, 'utf8-partial.jsonl')
      const cursor = createIncrementalFileCursor()

      const line1 =
        makeClaudeJsonlLine({
          id: 'utf8-1',
          ts: 1_700_000_010_000,
          input: 3000,
          output: 120,
          note: '首轮完整记录'
        }) + '\n'
      await fs.writeFile(filePath, line1, 'utf8')
      const line1Bytes = Buffer.from(line1, 'utf8').byteLength

      const r1 = await cursor.readAndParse(filePath, 'claude')
      assert.ok(r1)
      assert.equal(r1.parsedByteOffset, line1Bytes)
      assert.equal(r1.steps.length, 1)

      // Construct line 2 with multi-byte UTF-8 (3-byte CJK + 4-byte emoji 🚀) and split right inside the 4-byte emoji!
      const line2Full =
        makeClaudeJsonlLine({
          id: 'utf8-2',
          ts: 1_700_000_020_000,
          input: 1800,
          cacheRead: 2900,
          output: 260,
          model: 'claude-opus-4-6-🚀-诊断',
          note: '跨字节边界🚀多字节UTF8流式写入'
        }) + '\n'
      const line2Buf = Buffer.from(line2Full, 'utf8')

      // Find the first 0xF0 byte (start of 4-byte UTF-8 emoji 🚀: F0 9F 9A 80) and split 2 bytes into it!
      const emojiStart = line2Buf.indexOf(0xf0)
      assert.ok(emojiStart > 10, 'must locate 4-byte UTF-8 lead byte')
      const splitPoint = emojiStart + 2
      const halfA = line2Buf.subarray(0, splitPoint)
      const halfB = line2Buf.subarray(splitPoint)

      // Flush incomplete halfA (no \n, ends mid-emoji & mid-JSON)
      await fs.appendFile(filePath, halfA)
      const tA = new Date(Date.now() + 2000)
      await fs.utimes(filePath, tA, tA)

      const rPartial = await cursor.readAndParse(filePath, 'claude')
      assert.ok(rPartial)
      assert.equal(rPartial.readMode, 'incremental')
      assert.equal(rPartial.bytesRead, halfA.byteLength)
      // parsedByteOffset MUST NOT advance past incomplete trailing bytes!
      assert.equal(rPartial.parsedByteOffset, line1Bytes)
      assert.equal(rPartial.trailingBytes, halfA.byteLength)
      assert.equal(rPartial.steps.length, 1)

      // Flush remaining halfB (completes emoji + JSON + \n)
      await fs.appendFile(filePath, halfB)
      const tB = new Date(Date.now() + 4000)
      await fs.utimes(filePath, tB, tB)

      const rRecovered = await cursor.readAndParse(filePath, 'claude')
      assert.ok(rRecovered)
      assert.equal(rRecovered.readMode, 'incremental')
      // Re-reads from parsedByteOffset (line1Bytes) -> full line2Buf reassembled cleanly!
      assert.equal(rRecovered.bytesRead, line2Buf.byteLength)
      assert.equal(rRecovered.parsedByteOffset, line1Bytes + line2Buf.byteLength)
      assert.equal(rRecovered.trailingBytes, 0)
      assert.equal(rRecovered.steps.length, 2)
      assert.equal(rRecovered.logModel, 'claude-opus-4-6-🚀-诊断')
      assert.equal(rRecovered.logModel?.includes('\uFFFD'), false)
    })
  })

  test('File truncation / shrink and bounded LRU eviction safely reset state without corruption or leaks', async () => {
    await withTempDir(async (dir) => {
      const cursor = createIncrementalFileCursor({ maxEntries: 3 })
      const mainPath = path.join(dir, 'rotatable.jsonl')

      const initialThreeLines =
        [
          makeClaudeJsonlLine({ id: 'a1', ts: 1000, input: 5000, output: 100 }),
          makeClaudeJsonlLine({ id: 'a2', ts: 2000, input: 6000, output: 150 }),
          makeClaudeJsonlLine({ id: 'a3', ts: 3000, input: 7000, output: 200 })
        ].join('\n') + '\n'
      await fs.writeFile(mainPath, initialThreeLines, 'utf8')

      const r1 = await cursor.readAndParse(mainPath, 'claude')
      assert.ok(r1)
      assert.equal(r1.steps.length, 3)

      // Truncate / rotate file to a single smaller line (newSize < parsedByteOffset)
      const rotatedSingleLine =
        makeClaudeJsonlLine({ id: 'rotated-1', ts: 9000, input: 1234, output: 56 }) + '\n'
      await fs.writeFile(mainPath, rotatedSingleLine, 'utf8')
      const tRot = new Date(Date.now() + 3000)
      await fs.utimes(mainPath, tRot, tRot)

      const r2 = await cursor.readAndParse(mainPath, 'claude')
      assert.ok(r2)
      assert.equal(r2.readMode, 'full')
      assert.equal(r2.steps.length, 1)
      assert.equal(r2.steps[0].uncachedInputTokens, 1234)
      assert.equal(r2.parsedByteOffset, Buffer.from(rotatedSingleLine, 'utf8').byteLength)
      assert.equal(cursor.getMetrics().truncationResets, 1)

      // Bounded LRU eviction: maxEntries = 3 -> inserting 4 additional distinct files keeps size() === 3
      for (let i = 0; i < 4; i++) {
        const extraPath = path.join(dir, `extra-${i}.jsonl`)
        await fs.writeFile(
          extraPath,
          makeClaudeJsonlLine({ id: `e-${i}`, ts: 1000 + i, input: 500, output: 20 }) + '\n',
          'utf8'
        )
        await cursor.readAndParse(extraPath, 'claude')
      }
      assert.equal(cursor.size(), 3)
      assert.equal(cursor.getMetrics().evictions >= 2, true)
      assert.equal(cursor.getEntrySnapshot(mainPath, 'claude'), null)
    })
  })

  test('SQLite + -wal (size, mtimeMs) fingerprint cache skips redundant Codex/session SQLite queries and invalidates on WAL growth', async () => {
    await withTempDir(async (dir) => {
      const orcaDataDir = path.join(dir, 'orca-data')
      const claudeDir = path.join(dir, 'claude-projects')
      const codexDir = path.join(dir, 'codex-sessions')
      await fs.mkdir(orcaDataDir, { recursive: true })
      await fs.mkdir(claudeDir, { recursive: true })
      await fs.mkdir(codexDir, { recursive: true })

      // Check standalone SqliteFingerprintCache WAL tracking
      const rawDbPath = path.join(dir, 'sample.db')
      await fs.writeFile(rawDbPath, 'sqlite-stub-header', 'utf8')
      const fpCache = createSqliteFingerprintCache({ maxEntries: 8 })
      const miss1 = fpCache.get<number>(rawDbPath, 'q1')
      assert.equal(miss1.hit, false)
      fpCache.set(rawDbPath, 'q1', miss1.fp, 42)
      const hit1 = fpCache.get<number>(rawDbPath, 'q1')
      assert.equal(hit1.hit, true)
      if (hit1.hit) assert.equal(hit1.value, 42)

      // Creating / growing -wal file must change fingerprint and invalidate stale entry
      await fs.writeFile(`${rawDbPath}-wal`, 'wal-frames-appended-12345', 'utf8')
      const afterWal = fpCache.get<number>(rawDbPath, 'q1')
      assert.equal(afterWal.hit, false)

      // Verify end-to-end Codex SQLite fallback caching inside TokenDiagnosticsEngine
      const sessDbPath = path.join(orcaDataDir, 'agent-session-domain.db')
      const sessDb = new DatabaseSync(sessDbPath)
      sessDb.exec(`
        CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
        CREATE TABLE journal_items (
          ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          kind TEXT,
          payload_json TEXT,
          turn_completed_at TEXT
        );
      `)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-codex-sqlite',
          JSON.stringify({
            provider: 'codex',
            providerHandleChain: [{ handle: { provider: 'codex', sessionId: 'missing-codex-rollout-id' } }],
            lastTurn: { state: 'running' }
          })
        )
      sessDb
        .prepare(
          'INSERT INTO journal_items (session_id, kind, payload_json, turn_completed_at) VALUES (?, ?, ?, ?)'
        )
        .run(
          'sess-codex-sqlite',
          'turn',
          JSON.stringify({
            contextUsage: {
              used: {
                usage: {
                  inputTokens: 18_000,
                  cacheReadInputTokens: 9_000,
                  outputTokens: 600
                }
              }
            }
          }),
          '2026-12-30T03:00:00Z'
        )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir,
          claudeProjectsDir: claudeDir,
          codexSessionsDir: codexDir
        }
      })

      const target: TokenPipelineTarget = {
        pipelineKey: 'task:CODEX-SQLITE',
        taskKey: 'CODEX-SQLITE',
        title: 'Codex SQLite Fallback Task',
        isCompleted: false,
        relayChain: [
          {
            nodeId: 'worker:1',
            roleKind: 'bot',
            botId: 'bot-1',
            displayName: 'codex-worker',
            visualState: 'working',
            round: 1,
            chatId: 'sess-codex-sqlite',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_010_000
      }

      const p1 = await engine.collectPipelineBadges([target], {})
      assert.equal(p1.badgesByPipelineKey.get('task:CODEX-SQLITE')?.llmCalls, 1)
      const mAfter1 = engine.getMetrics()

      const p2 = await engine.collectPipelineBadges([target], {})
      assert.equal(p2.badgesByPipelineKey.get('task:CODEX-SQLITE')?.llmCalls, 1)
      const mAfter2 = engine.getMetrics()
      assert.ok(
        (mAfter2.sqliteCacheHits ?? 0) >= (mAfter1.sqliteCacheHits ?? 0) + 2,
        'unchanged SQLite DB must hit fingerprint cache for both session metas and Codex turn fallback'
      )
    })
  })

  test('Lazy diagnostic redaction: list/badge polling performs ZERO prompt synthesis or secret redaction; on-demand diagnosePipeline redacts & memoizes by session fingerprint', async () => {
    await withTempDir(async (dir) => {
      const orcaDataDir = path.join(dir, 'orca-data')
      const claudeDir = path.join(dir, 'claude-projects')
      const codexDir = path.join(dir, 'codex-sessions')
      const projDir = path.join(claudeDir, 'proj-lazy')
      await fs.mkdir(orcaDataDir, { recursive: true })
      await fs.mkdir(projDir, { recursive: true })
      await fs.mkdir(codexDir, { recursive: true })

      const nativeId = '11111111-2222-4333-8444-555555555555'
      const jsonlPath = path.join(projDir, `${nativeId}.jsonl`)
      await fs.writeFile(
        jsonlPath,
        [
          makeClaudeJsonlLine({ id: 's1', ts: 1_700_000_001_000, input: 15_000, output: 300 }),
          makeClaudeJsonlLine({ id: 's2', ts: 1_700_000_005_000, input: 65_000, cacheRead: 10_000, output: 500 })
        ].join('\n') + '\n',
        'utf8'
      )

      const fakeGhp = `${'ghp'}_${'X9y8Z7w6'.repeat(4)}`
      const fakeSk = `${'sk'}-projSecretKey987654321`
      const fakeHome = 'C:\\Users\\AliceDev'

      const sessDbPath = path.join(orcaDataDir, 'agent-session-domain.db')
      const sessDb = new DatabaseSync(sessDbPath)
      sessDb.exec(`
        CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
        CREATE TABLE journal_items (
          ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT,
          kind TEXT,
          payload_json TEXT,
          turn_completed_at TEXT
        );
      `)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-lazy-1',
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: nativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb
        .prepare(
          'INSERT INTO journal_items (session_id, kind, payload_json, turn_completed_at) VALUES (?, ?, ?, ?)'
        )
        .run(
          'sess-lazy-1',
          'tool-call',
          JSON.stringify({
            name: 'run_command',
            observedAt: 1_700_000_004_000,
            input: `curl -H "Authorization: Bearer ${fakeGhp}" --api-key=${fakeSk} ${fakeHome}\\secrets\\env.txt admin@corp.example.com`,
            tokens: 48_000
          }),
          '2026-12-30T03:00:04Z'
        )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir,
          claudeProjectsDir: claudeDir,
          codexSessionsDir: codexDir
        },
        homedir: fakeHome
      })

      const target: TokenPipelineTarget = {
        pipelineKey: 'task:LAZY-REDACT-1',
        taskKey: 'LAZY-REDACT-1',
        title: 'Lazy Redaction Verification',
        isCompleted: true,
        relayChain: [
          {
            nodeId: 'dev:1',
            roleKind: 'bot',
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-lazy-1',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_010_000
      }

      // 3 background badge polls: ZERO tool-call SQLite queries, ZERO redactions, ZERO prompt syntheses!
      let persisted: Record<string, TokenSummaryCacheEntry> = {}
      for (let i = 0; i < 3; i++) {
        const res = await engine.collectPipelineBadges([target], persisted)
        persisted = res.nextPersistedCache
        assert.equal(res.badgesByPipelineKey.get('task:LAZY-REDACT-1')?.llmCalls, 2)
      }

      const pollMetrics = engine.getMetrics()
      assert.equal(pollMetrics.journalToolCallQueries, 0)
      assert.equal(pollMetrics.redactionCalls, 0)
      assert.equal(pollMetrics.promptSyntheses, 0)
      assert.equal(pollMetrics.billReads, 1)
      assert.equal(pollMetrics.cacheHits >= 2, true)

      // On-demand detail request #1: performs redaction & prompt synthesis once, AND reuses cached JSONL steps (0 new billReads!)
      const detail1 = await engine.diagnosePipeline(target)
      const afterDetail1 = engine.getMetrics()
      assert.equal(afterDetail1.billReads, 1, 'diagnosePipeline must reuse IncrementalFileCursor steps without re-reading JSONL')
      assert.equal(afterDetail1.journalToolCallQueries, 1)
      assert.equal(afterDetail1.redactionCalls, 1)
      assert.equal(afterDetail1.promptSyntheses, 1)
      assert.equal(detail1.spikes.length, 1)
      const summary = detail1.spikes[0].argsSummary
      assert.equal(summary.includes(fakeGhp), false)
      assert.equal(summary.includes(fakeSk), false)
      assert.equal(summary.includes('AliceDev'), false)
      assert.equal(summary.includes('admin@corp.example.com'), false)
      assert.ok(summary.includes('[REDACTED]'))
      assert.ok(summary.length <= 120)
      assert.equal(detail1.optimizationPrompt.includes(fakeGhp), false)
      assert.equal(detail1.optimizationPrompt.includes(fakeSk), false)

      // On-demand detail request #2 (e.g. copy prompt / guardrail rules with unchanged fingerprint): O(1) memo hit!
      const detail2 = await engine.diagnosePipeline(target)
      const afterDetail2 = engine.getMetrics()
      assert.equal(afterDetail2.diagnosisMemoHits, 1)
      assert.equal(afterDetail2.promptSyntheses, 1)
      assert.equal(afterDetail2.redactionCalls, 1)
      assert.equal(afterDetail2.journalToolCallQueries, 1)
      assert.equal(detail2.optimizationPrompt, detail1.optimizationPrompt)
    })
  })

  test('readFirstJsonlLine inspects session_meta header without loading multi-MB tail and benchmarks incremental byte-offset append on ~4MB JSONL', async () => {
    await withTempDir(async (dir) => {
      const largePath = path.join(dir, 'large-transcript.jsonl')
      const lineCount = 6_000
      const padding = 'x'.repeat(520)
      const lines: string[] = []
      for (let i = 0; i < lineCount; i++) {
        lines.push(
          makeClaudeJsonlLine({
            id: `bench-msg-${i}`,
            ts: 1_700_000_000_000 + i * 1000,
            input: 2_000 + (i % 50) * 100,
            cacheRead: 40_000,
            output: 180,
            note: padding
          })
        )
      }
      const initialPayload = lines.join('\n') + '\n'
      await fs.writeFile(largePath, initialPayload, 'utf8')
      const initialByteSize = Buffer.from(initialPayload, 'utf8').byteLength
      assert.ok(initialByteSize > 4 * 1024 * 1024, `expected >4MB fixture, got ${initialByteSize} bytes`)

      const headerLine = await readFirstJsonlLine(largePath)
      assert.ok(headerLine && headerLine.includes('"bench-msg-0"'))

      // Baseline: full read + full parse
      const fullStart = performance.now()
      const rawFullText = await fs.readFile(largePath, 'utf8')
      const fullParsed = parseClaudeJsonlContent(rawFullText)
      const fullElapsedMs = performance.now() - fullStart
      assert.equal(fullParsed.steps.length, lineCount)

      // Seed cursor once
      const cursor = createIncrementalFileCursor()
      const seedRes = await cursor.readAndParse(largePath, 'claude')
      assert.ok(seedRes)
      assert.equal(seedRes.steps.length, lineCount)
      assert.equal(isRustWasmLoaded(), true, 'needs_you_core.wasm must load natively without JS fallback')
      assert.equal(seedRes.usedWasmScanner, true, 'initial read must scan via Rust WASM')

      // Benchmark 1: Unchanged O(1) cache hit on >4MB JSONL
      const hitStart = performance.now()
      const hitRes = await cursor.readAndParse(largePath, 'claude')
      const hitElapsedMs = performance.now() - hitStart
      assert.ok(hitRes)
      assert.equal(hitRes.readMode, 'cache-hit')
      assert.equal(hitRes.bytesRead, 0)

      // Benchmark 2: Incremental append of 1 new turn (~730 bytes) onto >4MB JSONL
      const appendedLine =
        makeClaudeJsonlLine({
          id: 'bench-msg-appended',
          ts: 1_700_010_000_000,
          input: 3_500,
          cacheRead: 45_000,
          output: 250,
          note: padding
        }) + '\n'
      const appendedByteSize = Buffer.from(appendedLine, 'utf8').byteLength
      await fs.appendFile(largePath, appendedLine, 'utf8')
      const tNext = new Date(Date.now() + 5000)
      await fs.utimes(largePath, tNext, tNext)

      const incStart = performance.now()
      const incRes = await cursor.readAndParse(largePath, 'claude')
      const incElapsedMs = performance.now() - incStart

      assert.ok(incRes)
      assert.equal(incRes.readMode, 'incremental')
      assert.equal(incRes.usedWasmScanner, true, 'incremental append must scan via Rust WASM')
      assert.equal(incRes.bytesRead, appendedByteSize)
      assert.equal(incRes.bytesSkipped, initialByteSize)
      assert.equal(incRes.steps.length, lineCount + 1)
      assert.ok(
        incElapsedMs < fullElapsedMs,
        `expected incremental append (${incElapsedMs.toFixed(2)}ms) < full re-read (${fullElapsedMs.toFixed(2)}ms)`
      )
      assert.ok(hitElapsedMs < fullElapsedMs)

      console.info(
        `[BENCH:incremental-cursor] file=${(initialByteSize / (1024 * 1024)).toFixed(2)}MB (${lineCount} lines) | fullRead+JS=${fullElapsedMs.toFixed(2)}ms (${initialByteSize}B) | incrementalAppend+WASM=${incElapsedMs.toFixed(2)}ms (${appendedByteSize}B, ${(fullElapsedMs / Math.max(incElapsedMs, 0.01)).toFixed(1)}x faster) | cacheHit=${hitElapsedMs.toFixed(3)}ms (0B) | wasmBytes=${getRustWasmByteLength()}B`
      )

      // Verify real Rust WASM bridge integration end-to-end (scanJsonlChunk + redactSensitiveText)
      const directScan = scanJsonlChunk(Buffer.from(appendedLine, 'utf8'), 'claude')
      assert.equal(directScan.engine, 'wasm')
      assert.equal(directScan.records.length, 1)

      const secretSample =
        'curl -H "Authorization: Bearer ghp_1234567890abcdef1234567890abcdef" --password="mySecret99" AKIA0123456789ABCDEF sk-proj1234567890abcdef user@example.com C:\\Users\\Demo\\secret.env'
      const redactedByBridge = redactSensitiveText(secretSample, 'C:\\Users\\Demo', 120)
      const redactedByDiag = sanitizeToolArgsForPrompt(secretSample, 'C:\\Users\\Demo')
      assert.equal(redactedByDiag, redactedByBridge)
      assert.equal(redactedByDiag.includes('ghp_'), false)
      assert.equal(redactedByDiag.includes('mySecret99'), false)
      assert.equal(redactedByDiag.includes('AKIA0123456789ABCDEF'), false)
      assert.equal(redactedByDiag.includes('sk-proj'), false)
      assert.equal(redactedByDiag.includes('user@example.com'), false)
      assert.equal(redactedByDiag.includes('Demo'), false)
      assert.ok(redactedByDiag.length <= 120)
    })
  })
})
