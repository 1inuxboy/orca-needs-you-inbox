import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, test } from 'orca/testing'

import {
  computeFastFileSignature,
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
      assert.equal(incRes.verificationBytesRead, initialByteSize)
      assert.equal(incRes.totalDiskBytesRead, initialByteSize + appendedByteSize)
      assert.equal(incRes.bytesSkipped, initialByteSize)
      assert.equal(hitRes.verificationBytesRead, initialByteSize)
      assert.equal(hitRes.totalDiskBytesRead, initialByteSize)
      assert.equal(incRes.steps.length, lineCount + 1)
      assert.ok(
        incElapsedMs < fullElapsedMs,
        `expected incremental append (${incElapsedMs.toFixed(2)}ms) < full re-read (${fullElapsedMs.toFixed(2)}ms)`
      )
      assert.ok(hitElapsedMs < fullElapsedMs)

      console.info(
        `[BENCH:incremental-cursor] file=${(initialByteSize / (1024 * 1024)).toFixed(2)}MB (${lineCount} lines) | fullRead+JS=${fullElapsedMs.toFixed(2)}ms (${initialByteSize}B) | incrementalAppend+WASM=${incElapsedMs.toFixed(2)}ms (scan=${appendedByteSize}B, verify=${incRes.verificationBytesRead}B, totalDisk=${incRes.totalDiskBytesRead}B) | cacheHit=${hitElapsedMs.toFixed(3)}ms (scan=0B, verify=${hitRes.verificationBytesRead}B) | wasmBytes=${getRustWasmByteLength()}B`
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

  test('Codex R1 Repro P0-1: larger full-file overwrite ([1] -> [7,8]) and identical (size, mtimeMs) overwrite ([1,2,3] -> [4,5,6]) reset cursor to 0 without stale steps or stale Codex watermark', async () => {
    await withTempDir(async (dir) => {
      const cursor = createIncrementalFileCursor()

      // Repro A1 (Claude): [line(1)] overwritten with larger [line(7), line(8)] (newSize > oldParsedByteOffset)
      const claudeOverwritePath = path.join(dir, 'overwrite-larger.jsonl')
      await fs.writeFile(
        claudeOverwritePath,
        makeClaudeJsonlLine({ id: 'msg-1', ts: 1000, input: 1111, output: 11 }) + '\n',
        'utf8'
      )
      const rInitial = await cursor.readAndParse(claudeOverwritePath, 'claude')
      assert.ok(rInitial)
      assert.equal(rInitial.steps.length, 1)
      assert.equal(rInitial.steps[0].uncachedInputTokens, 1111)

      const largerReplacement =
        [
          makeClaudeJsonlLine({ id: 'msg-7', ts: 7000, input: 7777, output: 77 }),
          makeClaudeJsonlLine({ id: 'msg-8', ts: 8000, input: 8888, output: 88 })
        ].join('\n') + '\n'
      await fs.writeFile(claudeOverwritePath, largerReplacement, 'utf8')
      const rAfterLargerOverwrite = await cursor.readAndParse(claudeOverwritePath, 'claude')
      assert.ok(rAfterLargerOverwrite)
      assert.equal(rAfterLargerOverwrite.readMode, 'full')
      assert.deepEqual(
        rAfterLargerOverwrite.steps.map((s) => s.uncachedInputTokens),
        [7777, 8888],
        'larger overwrite must return [7, 8] and NEVER [1, 8]'
      )

      // Repro A2 (Codex): larger overwrite must ALSO reset lastTotalTokens watermark
      const codexOverwritePath = path.join(dir, 'codex-overwrite-larger.jsonl')
      await fs.writeFile(
        codexOverwritePath,
        [
          makeCodexMetaLine('codex-old', 'gpt-5-codex'),
          makeCodexTokenLine({
            ts: '2026-12-30T01:00:00Z',
            input: 50_000,
            cachedInput: 0,
            output: 1_000,
            cumulativeTotal: 51_000
          })
        ].join('\n') + '\n',
        'utf8'
      )
      const cx1 = await cursor.readAndParse(codexOverwritePath, 'codex')
      assert.ok(cx1)
      assert.equal(cx1.steps.length, 1)

      // Overwrite with larger file whose cumulativeTotal starts smaller (2_000, 4_500 < old 51_000)
      await fs.writeFile(
        codexOverwritePath,
        [
          makeCodexMetaLine('codex-new-rotated', 'gpt-5.3-codex'),
          makeCodexTokenLine({
            ts: '2026-12-30T02:00:00Z',
            input: 1_900,
            cachedInput: 0,
            output: 100,
            cumulativeTotal: 2_000
          }),
          makeCodexTokenLine({
            ts: '2026-12-30T02:01:00Z',
            input: 2_400,
            cachedInput: 0,
            output: 100,
            cumulativeTotal: 4_500
          })
        ].join('\n') + '\n',
        'utf8'
      )
      const cx2 = await cursor.readAndParse(codexOverwritePath, 'codex')
      assert.ok(cx2)
      assert.equal(cx2.readMode, 'full')
      assert.equal(cx2.sessionMetaId, 'codex-new-rotated')
      assert.deepEqual(
        cx2.steps.map((s) => s.uncachedInputTokens),
        [1_900, 2_400],
        'Codex overwrite must discard old lastTotalTokens watermark'
      )

      // Repro B: [1,2,3] overwritten with [4,5,6] of IDENTICAL byte length and IDENTICAL mtime (utimes(p, 1, 1))
      const sameSizePath = path.join(dir, 'same-size-same-mtime.jsonl')
      const payload123 =
        [
          makeClaudeJsonlLine({ id: 'id-1', ts: 1000, input: 1001, output: 10 }),
          makeClaudeJsonlLine({ id: 'id-2', ts: 2000, input: 1002, output: 20 }),
          makeClaudeJsonlLine({ id: 'id-3', ts: 3000, input: 1003, output: 30 })
        ].join('\n') + '\n'
      const payload456 =
        [
          makeClaudeJsonlLine({ id: 'id-4', ts: 4000, input: 1004, output: 40 }),
          makeClaudeJsonlLine({ id: 'id-5', ts: 5000, input: 1005, output: 50 }),
          makeClaudeJsonlLine({ id: 'id-6', ts: 6000, input: 1006, output: 60 })
        ].join('\n') + '\n'
      assert.equal(
        Buffer.from(payload123, 'utf8').byteLength,
        Buffer.from(payload456, 'utf8').byteLength,
        'fixture payloads must have identical byte length'
      )

      await fs.writeFile(sameSizePath, payload123, 'utf8')
      await fs.utimes(sameSizePath, 1, 1)
      const s123 = await cursor.readAndParse(sameSizePath, 'claude')
      assert.ok(s123)
      assert.deepEqual(
        s123.steps.map((s) => s.uncachedInputTokens),
        [1001, 1002, 1003]
      )

      await fs.writeFile(sameSizePath, payload456, 'utf8')
      await fs.utimes(sameSizePath, 1, 1)
      const s456 = await cursor.readAndParse(sameSizePath, 'claude')
      assert.ok(s456)
      assert.equal(s456.readMode, 'full')
      assert.deepEqual(
        s456.steps.map((s) => s.uncachedInputTokens),
        [1004, 1005, 1006],
        'same-size same-mtime overwrite must detect boundary digest mismatch and return [4,5,6]'
      )
    })
  })

  test('Codex R1 Repro P0-2: concurrent Promise.all([readAndParse, readAndParse]) on appended anonymous Claude usage lines never mutates shared accumulator or double-counts', async () => {
    await withTempDir(async (dir) => {
      const cursor = createIncrementalFileCursor()
      const anonPath = path.join(dir, 'claude-anon-concurrent.jsonl')

      const makeAnonClaudeLine = (ts: number, input: number, output: number): string =>
        JSON.stringify({
          timestamp: ts,
          message: {
            model: 'claude-sonnet-4-5',
            usage: {
              input_tokens: input,
              output_tokens: output
            }
          }
        })

      await fs.writeFile(anonPath, makeAnonClaudeLine(1000, 2000, 100) + '\n', 'utf8')
      const first = await cursor.readAndParse(anonPath, 'claude')
      assert.ok(first)
      assert.equal(first.steps.length, 1)

      // Append 1 anonymous line (no message.id) and fire 6 concurrent readAndParse calls
      await fs.appendFile(anonPath, makeAnonClaudeLine(2000, 3500, 150) + '\n', 'utf8')
      const t2 = new Date(Date.now() + 2000)
      await fs.utimes(anonPath, t2, t2)

      const concurrentResults = await Promise.all([
        cursor.readAndParse(anonPath, 'claude'),
        cursor.readAndParse(anonPath, 'claude'),
        cursor.readAndParse(anonPath, 'claude'),
        cursor.readAndParse(anonPath, 'claude'),
        cursor.readAndParse(path.join(dir, '.', 'claude-anon-concurrent.jsonl'), 'claude'),
        cursor.readAndParse(anonPath, 'claude')
      ])

      for (const res of concurrentResults) {
        assert.ok(res)
        assert.equal(res.steps.length, 2, 'every concurrent caller must see exactly 2 steps')
        assert.deepEqual(
          res.steps.map((s) => s.uncachedInputTokens),
          [2000, 3500]
        )
      }
      assert.equal(cursor.getMetrics().incrementalReads, 1)
    })
  })

  test('Codex R1 Repro P1: diagnosePipeline memo invalidates on node affiliation/round change, real SQLite WAL+SHM commits invalidate fingerprint cache, and soft-budget aborts never cache partial pipeline badges', async () => {
    await withTempDir(async (dir) => {
      const orcaDataDir = path.join(dir, 'orca-data')
      const claudeDir = path.join(dir, 'claude-projects')
      const codexDir = path.join(dir, 'codex-sessions')
      const projDir = path.join(claudeDir, 'proj-p1')
      await fs.mkdir(orcaDataDir, { recursive: true })
      await fs.mkdir(projDir, { recursive: true })
      await fs.mkdir(codexDir, { recursive: true })

      const s1Native = 'aaaaaaaa-1111-4111-8111-111111111111'
      const s2Native = 'bbbbbbbb-2222-4222-8222-222222222222'
      const s3Native = 'cccccccc-3333-4333-8333-333333333333'
      for (const [nid, inp] of [
        [s1Native, 10_000],
        [s2Native, 20_000],
        [s3Native, 30_000]
      ] as const) {
        await fs.writeFile(
          path.join(projDir, `${nid}.jsonl`),
          makeClaudeJsonlLine({ id: `m-${nid}`, ts: 1_700_000_001_000, input: inp, output: 200 }) +
            '\n',
          'utf8'
        )
      }

      // Real SQLite DB in WAL mode (`PRAGMA journal_mode=WAL`)
      const sessDbPath = path.join(orcaDataDir, 'agent-session-domain.db')
      const sessDb = new DatabaseSync(sessDbPath)
      sessDb.exec('PRAGMA journal_mode = WAL;')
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
      for (const [sid, nid] of [
        ['sess-1', s1Native],
        ['sess-2', s2Native],
        ['sess-3', s3Native]
      ] as const) {
        sessDb
          .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
          .run(
            sid,
            JSON.stringify({
              provider: 'claude',
              providerHandleChain: [{ handle: { provider: 'claude', sessionId: nid } }],
              lastTurn: { state: 'settled' }
            })
          )
      }
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-wal-codex',
          JSON.stringify({
            provider: 'codex',
            providerHandleChain: [{ handle: { provider: 'codex', sessionId: 'no-jsonl-yet' } }],
            lastTurn: { state: 'running' }
          })
        )
      sessDb
        .prepare(
          'INSERT INTO journal_items (session_id, kind, payload_json, turn_completed_at) VALUES (?, ?, ?, ?)'
        )
        .run(
          'sess-wal-codex',
          'turn',
          JSON.stringify({
            contextUsage: { used: { usage: { inputTokens: 8_000, outputTokens: 200 } } }
          }),
          '2026-12-30T03:00:01Z'
        )

      // 1. Affiliation & round change invalidates diagnosePipeline memo even when bill file & pipelineKey are unchanged
      const engine = createTokenDiagnosticsEngine({
        sources: { orcaDataDir, claudeProjectsDir: claudeDir, codexSessionsDir: codexDir }
      })

      const targetRound1: TokenPipelineTarget = {
        pipelineKey: 'task:AFF-MEMO',
        taskKey: 'AFF-MEMO',
        title: 'Affiliation Memo Test',
        isCompleted: false,
        relayChain: [
          {
            nodeId: 'bot-a:1',
            roleKind: 'bot',
            botId: 'bot-alpha',
            displayName: 'AlphaBot',
            visualState: 'working',
            round: 1,
            chatId: 'sess-1',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_005_000
      }

      const diagR1 = await engine.diagnosePipeline(targetRound1)
      assert.equal(diagR1.botSummaries?.[0]?.botId, 'bot-alpha')
      assert.equal(diagR1.botSummaries?.[0]?.displayName, 'AlphaBot')
      assert.deepEqual(diagR1.botSummaries?.[0]?.rounds, [1])

      // Re-affiliate the same sessionId & pipelineKey to BetaBot Round 2 without touching JSONL or SQLite
      const targetRound2: TokenPipelineTarget = {
        ...targetRound1,
        relayChain: [
          {
            nodeId: 'bot-b:2',
            roleKind: 'bot',
            botId: 'bot-beta',
            displayName: 'BetaBot',
            visualState: 'working',
            round: 2,
            chatId: 'sess-1',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ]
      }
      const hitsBeforeReaff = engine.getMetrics().diagnosisMemoHits ?? 0
      const diagR2 = await engine.diagnosePipeline(targetRound2)
      assert.equal(
        engine.getMetrics().diagnosisMemoHits ?? 0,
        hitsBeforeReaff,
        'changed node affiliation/round must NOT hit stale diagnosis memo'
      )
      assert.equal(diagR2.botSummaries?.[0]?.botId, 'bot-beta')
      assert.equal(diagR2.botSummaries?.[0]?.displayName, 'BetaBot')
      assert.deepEqual(diagR2.botSummaries?.[0]?.rounds, [2])

      // 2. Live WAL commit without closing/checkpointing main .db invalidates SQLite fingerprint cache immediately
      const walTarget: TokenPipelineTarget = {
        pipelineKey: 'task:WAL-LIVE',
        taskKey: 'WAL-LIVE',
        title: 'Live WAL Update',
        isCompleted: false,
        relayChain: [
          {
            nodeId: 'w:1',
            roleKind: 'bot',
            botId: 'bot-w',
            displayName: 'WalBot',
            visualState: 'working',
            round: 1,
            chatId: 'sess-wal-codex',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_005_000
      }
      const walPoll1 = await engine.collectPipelineBadges([walTarget], {})
      assert.equal(walPoll1.badgesByPipelineKey.get('task:WAL-LIVE')?.llmCalls, 1)

      // Append second turn in open WAL connection (writes only to -wal/-shm, main .db uncheckpointed)
      sessDb
        .prepare(
          'INSERT INTO journal_items (session_id, kind, payload_json, turn_completed_at) VALUES (?, ?, ?, ?)'
        )
        .run(
          'sess-wal-codex',
          'turn',
          JSON.stringify({
            contextUsage: { used: { usage: { inputTokens: 14_000, outputTokens: 350 } } }
          }),
          '2026-12-30T03:00:09Z'
        )

      const walPoll2 = await engine.collectPipelineBadges([walTarget], {})
      assert.equal(
        walPoll2.badgesByPipelineKey.get('task:WAL-LIVE')?.llmCalls,
        2,
        'uncheckpointed WAL commit must invalidate SQLite fingerprint cache and reflect turn 2'
      )
      sessDb.close()

      // 3. Soft-budget abort TRUE mid-pipeline (AFTER candidate #1 parses with billReads === 1, BEFORE candidate #2)
      let tightEngineRef: ReturnType<typeof createTokenDiagnosticsEngine> | null = null
      const baseBudgetClock = 1_700_000_100_000
      let startObserved = false
      const tightBudgetEngine = createTokenDiagnosticsEngine({
        sources: { orcaDataDir, claudeProjectsDir: claudeDir, codexSessionsDir: codexDir },
        softBudgetMs: 10,
        now: () => {
          if (!startObserved) {
            startObserved = true
            return baseBudgetClock
          }
          const readsSoFar = tightEngineRef ? tightEngineRef.getMetrics().billReads : 0
          return readsSoFar >= 1 ? baseBudgetClock + 25 : baseBudgetClock + 2
        }
      })
      tightEngineRef = tightBudgetEngine

      const multiSessionTarget: TokenPipelineTarget = {
        pipelineKey: 'task:MULTI-BUDGET',
        taskKey: 'MULTI-BUDGET',
        title: 'Multi Session Soft Budget',
        isCompleted: true,
        relayChain: [
          {
            nodeId: 'n1',
            roleKind: 'bot',
            botId: 'b1',
            displayName: 'B1',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-1',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'n2',
            roleKind: 'bot',
            botId: 'b2',
            displayName: 'B2',
            visualState: 'completed',
            round: 2,
            chatId: 'sess-2',
            chatAvailable: true,
            handedOffAt: 1_700_000_001_000,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'n3',
            roleKind: 'bot',
            botId: 'b3',
            displayName: 'B3',
            visualState: 'completed',
            round: 3,
            chatId: 'sess-3',
            chatAvailable: true,
            handedOffAt: 1_700_000_002_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_010_000
      }

      const abortedPoll = await tightBudgetEngine.collectPipelineBadges(
        [multiSessionTarget],
        {}
      )
      assert.equal(
        tightBudgetEngine.getMetrics().billReads,
        1,
        'candidate #1 MUST parse before softBudgetMs triggers ahead of candidate #2'
      )
      assert.equal(
        abortedPoll.badgesByPipelineKey.has('task:MULTI-BUDGET'),
        false,
        'soft-budget abort mid-pipeline must NOT emit partial 1-of-3 badge'
      )
      assert.equal(
        Object.keys(abortedPoll.nextPersistedCache).length,
        0,
        'soft-budget abort mid-pipeline must NOT persist partial target cache updates'
      )
      assert.equal(abortedPoll.cacheChanged, false)

      // Subsequent poll with normal budget evaluates all 3/3 sessions completely (10k + 20k + 30k = 60k input)
      const fullBudgetEngine = createTokenDiagnosticsEngine({
        sources: { orcaDataDir, claudeProjectsDir: claudeDir, codexSessionsDir: codexDir },
        softBudgetMs: 5_000
      })
      const completePoll = await fullBudgetEngine.collectPipelineBadges(
        [multiSessionTarget],
        abortedPoll.nextPersistedCache
      )
      const completeBadge = completePoll.badgesByPipelineKey.get('task:MULTI-BUDGET')
      assert.ok(completeBadge)
      assert.equal(completeBadge.llmCalls, 3)
      assert.equal(completeBadge.totalInputTokens, 60_000)
      assert.equal(Object.keys(completePoll.nextPersistedCache).length, 3)
    })
  })

  test('Codex R2 Repro P0 & P1: 400B-padded middle-of-prefix rewrite ([1]->[7,8] & equal-length utimes), bounded 256B chunk streaming across 64KB hash blocks, and open-ended Home window diagnosePipeline memo stability', async () => {
    await withTempDir(async (dir) => {
      // 1. P0: 400+ identical leading bytes AND 400+ identical trailing bytes around a middle mutation
      const headComment = JSON.stringify({ type: 'log_comment', pad: 'H'.repeat(450) })
      const tailComment = JSON.stringify({ type: 'log_comment', pad: 'T'.repeat(450) })
      assert.ok(Buffer.from(headComment, 'utf8').byteLength > 400)
      assert.ok(Buffer.from(tailComment, 'utf8').byteLength > 400)

      const cursor = createIncrementalFileCursor()
      const midLargerPath = path.join(dir, 'middle-larger-overwrite.jsonl')
      await fs.writeFile(
        midLargerPath,
        [
          headComment,
          makeClaudeJsonlLine({ id: 'mid-1', ts: 1000, input: 1111, output: 10 }),
          tailComment
        ].join('\n') + '\n',
        'utf8'
      )

      const m1 = await cursor.readAndParse(midLargerPath, 'claude')
      assert.ok(m1)
      assert.deepEqual(
        m1.steps.map((s) => s.uncachedInputTokens),
        [1111]
      )

      // Rewrite middle [1] -> [7, 8] while keeping >400B identical prefix AND >400B identical suffix!
      await fs.writeFile(
        midLargerPath,
        [
          headComment,
          makeClaudeJsonlLine({ id: 'mid-7', ts: 7000, input: 7777, output: 70 }),
          makeClaudeJsonlLine({ id: 'mid-8', ts: 8000, input: 8888, output: 80 }),
          tailComment
        ].join('\n') + '\n',
        'utf8'
      )
      const m78 = await cursor.readAndParse(midLargerPath, 'claude')
      assert.ok(m78)
      assert.equal(m78.readMode, 'full')
      assert.deepEqual(
        m78.steps.map((s) => s.uncachedInputTokens),
        [7777, 8888],
        '400B-padded middle overwrite [1]->[7,8] must reset to 0 and return [7, 8], NEVER [1, 8]'
      )

      // Equal-length + identical mtime (utimes(p, 1, 1)) middle rewrite flanked by >400B identical head & tail
      const midSameLenPath = path.join(dir, 'middle-eq-overwrite.jsonl')
      const midBodyA = [
        headComment,
        makeClaudeJsonlLine({ id: 'eq-1', ts: 1000, input: 1001, output: 10 }),
        makeClaudeJsonlLine({ id: 'eq-2', ts: 2000, input: 1002, output: 20 }),
        makeClaudeJsonlLine({ id: 'eq-3', ts: 3000, input: 1003, output: 30 }),
        tailComment
      ].join('\n') + '\n'
      const midBodyB = [
        headComment,
        makeClaudeJsonlLine({ id: 'eq-4', ts: 4000, input: 1004, output: 40 }),
        makeClaudeJsonlLine({ id: 'eq-5', ts: 5000, input: 1005, output: 50 }),
        makeClaudeJsonlLine({ id: 'eq-6', ts: 6000, input: 1006, output: 60 }),
        tailComment
      ].join('\n') + '\n'
      assert.equal(
        Buffer.from(midBodyA, 'utf8').byteLength,
        Buffer.from(midBodyB, 'utf8').byteLength
      )

      await fs.writeFile(midSameLenPath, midBodyA, 'utf8')
      await fs.utimes(midSameLenPath, 1, 1)
      const eqA = await cursor.readAndParse(midSameLenPath, 'claude')
      assert.ok(eqA)
      assert.deepEqual(
        eqA.steps.map((s) => s.uncachedInputTokens),
        [1001, 1002, 1003]
      )

      await fs.writeFile(midSameLenPath, midBodyB, 'utf8')
      await fs.utimes(midSameLenPath, 1, 1)
      const eqB = await cursor.readAndParse(midSameLenPath, 'claude')
      assert.ok(eqB)
      assert.equal(eqB.readMode, 'full')
      assert.deepEqual(
        eqB.steps.map((s) => s.uncachedInputTokens),
        [1004, 1005, 1006],
        '400B-padded equal-size + utimes(1,1) middle rewrite must detect full rolling digest change'
      )

      // 2. Bounded small-window chunk streaming (256B stream window across >140KB multi-64KB hash blocks & 4-byte UTF-8 emojis)
      const smallWindowCursor = createIncrementalFileCursor({ streamChunkBytes: 256 })
      const streamPath = path.join(dir, 'bounded-stream.jsonl')
      const streamLines: string[] = []
      for (let i = 0; i < 220; i++) {
        streamLines.push(
          makeClaudeJsonlLine({
            id: `str-${i}`,
            ts: 1_700_000_000_000 + i * 1000,
            input: 1000 + i,
            cacheRead: 5000,
            output: 50,
            note: `流式窗口🚀跨块边界验证-${'p'.repeat(500)}-${i}`
          })
        )
      }
      const streamInitial = streamLines.join('\n') + '\n'
      assert.ok(Buffer.from(streamInitial, 'utf8').byteLength > 140 * 1024)
      await fs.writeFile(streamPath, streamInitial, 'utf8')

      const st1 = await smallWindowCursor.readAndParse(streamPath, 'claude')
      assert.ok(st1)
      assert.equal(st1.steps.length, 220)

      // Unchanged hit verifies >2x 64KB rolling hash blocks
      const stHit = await smallWindowCursor.readAndParse(streamPath, 'claude')
      assert.ok(stHit)
      assert.equal(stHit.readMode, 'cache-hit')

      // Append multi-KB chunk (> 256B window) and verify rolling digest stays synchronized across 64KB boundaries
      const streamAppended =
        [
          makeClaudeJsonlLine({
            id: 'str-220',
            ts: 1_700_000_500_000,
            input: 9001,
            output: 80,
            note: `追加跨窗口🚀-${'q'.repeat(600)}`
          }),
          makeClaudeJsonlLine({
            id: 'str-221',
            ts: 1_700_000_501_000,
            input: 9002,
            output: 90,
            note: `追加第二行🚀-${'r'.repeat(600)}`
          })
        ].join('\n') + '\n'
      await fs.appendFile(streamPath, streamAppended, 'utf8')
      const stInc = await smallWindowCursor.readAndParse(streamPath, 'claude')
      assert.ok(stInc)
      assert.equal(stInc.readMode, 'incremental')
      assert.equal(stInc.steps.length, 222)
      const stPostIncHit = await smallWindowCursor.readAndParse(streamPath, 'claude')
      assert.ok(stPostIncHit)
      assert.equal(stPostIncHit.readMode, 'cache-hit')

      // 3. P1: Open-ended Home Chat window `endMs` advancing with `now()` must NOT thrash `diagnosePipeline` memo
      const orcaDataDir = path.join(dir, 'orca-open-memo')
      const claudeDir = path.join(dir, 'claude-open-memo')
      const codexDir = path.join(dir, 'codex-open-memo')
      const projDir = path.join(claudeDir, 'proj')
      await fs.mkdir(orcaDataDir, { recursive: true })
      await fs.mkdir(projDir, { recursive: true })
      await fs.mkdir(codexDir, { recursive: true })

      const homeNativeId = '99999999-8888-4777-8666-555555555555'
      const homeJsonl = path.join(projDir, `${homeNativeId}.jsonl`)
      const baseTs = 1_700_000_000_000
      await fs.writeFile(
        homeJsonl,
        [
          makeClaudeJsonlLine({ id: 'h-1', ts: baseTs + 1_000, input: 12_000, output: 200 }),
          makeClaudeJsonlLine({ id: 'h-2', ts: baseTs + 3_000, input: 18_000, cacheRead: 10_000, output: 300 })
        ].join('\n') + '\n',
        'utf8'
      )

      const sessDb = new DatabaseSync(path.join(orcaDataDir, 'agent-session-domain.db'))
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
          'sess-home-open',
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: homeNativeId } }],
            lastTurn: { state: 'running' }
          })
        )
      sessDb.close()

      let liveClock = baseTs + 10_000
      const homeEngine = createTokenDiagnosticsEngine({
        sources: { orcaDataDir, claudeProjectsDir: claudeDir, codexSessionsDir: codexDir },
        now: () => liveClock
      })

      const openHomeTarget: TokenPipelineTarget = {
        pipelineKey: 'task:OPEN-HOME-MEMO',
        taskKey: 'OPEN-HOME-MEMO',
        title: 'Open Home Memo Stability',
        isCompleted: false,
        homeChatIds: new Set(['sess-home-open']),
        relayChain: [
          {
            nodeId: 'pm:1',
            roleKind: 'bot',
            botId: 'bot-pm',
            displayName: 'PMBot',
            visualState: 'working',
            round: 1,
            chatId: 'sess-home-open',
            chatAvailable: true,
            handedOffAt: baseTs,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: baseTs + 5_000
      }

      const d1 = await homeEngine.diagnosePipeline(openHomeTarget)
      assert.equal(d1.badge.llmCalls, 2)
      assert.equal(homeEngine.getMetrics().promptSyntheses, 1)
      assert.equal(homeEngine.getMetrics().diagnosisMemoHits, 0)

      // Advance clock +15s and +45s without transcript changes -> MUST hit diagnosis memo (zero thrashing!)
      liveClock += 15_000
      const d2 = await homeEngine.diagnosePipeline(openHomeTarget)
      liveClock += 30_000
      const d3 = await homeEngine.diagnosePipeline(openHomeTarget)
      assert.equal(d2.badge.llmCalls, 2)
      assert.equal(d3.badge.llmCalls, 2)
      assert.equal(homeEngine.getMetrics().diagnosisMemoHits, 2)
      assert.equal(homeEngine.getMetrics().promptSyntheses, 1)

      // Appending a real new turn to open Home Chat JSONL immediately invalidates memo and updates to 3 calls
      await fs.appendFile(
        homeJsonl,
        makeClaudeJsonlLine({ id: 'h-3', ts: liveClock - 1_000, input: 22_000, cacheRead: 16_000, output: 400 }) +
          '\n',
        'utf8'
      )
      const d4 = await homeEngine.diagnosePipeline(openHomeTarget)
      assert.equal(d4.badge.llmCalls, 3)
      assert.equal(homeEngine.getMetrics().promptSyntheses, 2)
    })
  })

  test('Codex R3 Repro P0, P1 & P2: 16-file x 1,000-line concurrent diagnosePipeline isolation + repeat memo hits, pre-stringify { cmd: "--password=abc\\\\ TAIL" } redaction, maxSingleLineBytes streaming cap, and async file signature', async () => {
    await withTempDir(async (dir) => {
      // 1. P1: `{ cmd: "--password=abc\\ TAIL" }` pre-stringify string leaf redaction
      const structuredInput = {
        cmd: '--password=abc\\ TAIL',
        nested: {
          args: ['curl', '--api-key', 'tok123\\ LEAKED_SUFFIX', '--verbose'],
          clientSecret: 'raw_secret_val\"quote'
        }
      }
      const sanitizedStructured = sanitizeToolArgsForPrompt(structuredInput, 'C:\\Users\\Demo')
      assert.equal(
        sanitizedStructured.includes('TAIL'),
        false,
        'escaped space tail inside structured object leaf must be redacted BEFORE JSON.stringify'
      )
      assert.equal(sanitizedStructured.includes('abc'), false)
      assert.equal(sanitizedStructured.includes('LEAKED_SUFFIX'), false)
      assert.equal(sanitizedStructured.includes('raw_secret_val'), false)
      assert.ok(sanitizedStructured.includes('[REDACTED]'))

      // Also verify already-stringified JSON containing `--password=abc\\ TAIL`
      const preStringified = JSON.stringify({ cmd: '--password=abc\\ TAIL' })
      const sanitizedPreStringified = sanitizeToolArgsForPrompt(preStringified, 'C:\\Users\\Demo')
      assert.equal(sanitizedPreStringified.includes('TAIL'), false)
      assert.equal(sanitizedPreStringified.includes('abc'), false)

      // 2. P0: Exact Codex E2E 16-file x 1,000-line concurrent diagnosePipeline across distinct files
      const orcaDataDir = path.join(dir, 'orca-16')
      const claudeDir = path.join(dir, 'claude-16')
      const codexDir = path.join(dir, 'codex-16')
      const projDir = path.join(claudeDir, 'proj-16')
      await fs.mkdir(orcaDataDir, { recursive: true })
      await fs.mkdir(projDir, { recursive: true })
      await fs.mkdir(codexDir, { recursive: true })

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

      const fileCount = 16
      const linesPerFile = 1_000
      const targets: TokenPipelineTarget[] = []

      for (let i = 0; i < fileCount; i++) {
        const hexSuffix = i.toString(16).padStart(12, '0')
        const nativeId = `16161616-0000-4000-8000-${hexSuffix}`
        const sessionId = `sess-concurrent-${i}`
        const filePath = path.join(projDir, `${nativeId}.jsonl`)
        const perLineInput = 100 + i
        const fileLines: string[] = new Array(linesPerFile)
        for (let lineIdx = 0; lineIdx < linesPerFile; lineIdx++) {
          fileLines[lineIdx] = makeClaudeJsonlLine({
            id: `f${i}-m${lineIdx}`,
            ts: 1_700_000_000_000 + lineIdx * 100,
            input: perLineInput,
            output: 10,
            note: `payload-file-${i}-${'z'.repeat(160)}`
          })
        }
        await fs.writeFile(filePath, fileLines.join('\n') + '\n', 'utf8')

        sessDb
          .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
          .run(
            sessionId,
            JSON.stringify({
              provider: 'claude',
              providerHandleChain: [{ handle: { provider: 'claude', sessionId: nativeId } }],
              lastTurn: { state: 'settled' }
            })
          )
        if (i === 0) {
          sessDb
            .prepare(
              'INSERT INTO journal_items (session_id, kind, payload_json, turn_completed_at) VALUES (?, ?, ?, ?)'
            )
            .run(
              sessionId,
              'tool-call',
              JSON.stringify({
                name: 'exec_cmd',
                observedAt: 1_700_000_000_500,
                input: { cmd: '--password=abc\\ TAIL' },
                tokens: 25_000
              }),
              '2026-12-30T04:00:00Z'
            )
        }

        targets.push({
          pipelineKey: `task:CONCURRENT-${i}`,
          taskKey: `CONCURRENT-${i}`,
          title: `Concurrent Pipeline ${i}`,
          isCompleted: true,
          relayChain: [
            {
              nodeId: `worker:${i}`,
              roleKind: 'bot',
              botId: `bot-${i}`,
              displayName: `Bot-${i}`,
              visualState: 'completed',
              round: 1,
              chatId: sessionId,
              chatAvailable: true,
              handedOffAt: 1_700_000_000_000,
              handoffSummary: null,
              links: []
            }
          ],
          workerPods: [],
          updatedAt: 1_700_000_500_000
        })
      }
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: { orcaDataDir, claudeProjectsDir: claudeDir, codexSessionsDir: codexDir }
      })

      // Fire all 16 pipelines concurrently!
      const wave1 = await Promise.all(targets.map((t) => engine.diagnosePipeline(t)))
      for (let i = 0; i < fileCount; i++) {
        const expectedTotalInput = (100 + i) * linesPerFile
        assert.equal(
          wave1[i].badge.llmCalls,
          linesPerFile,
          `file_${i} concurrent diagnosePipeline must parse all ${linesPerFile} calls`
        )
        assert.equal(
          wave1[i].badge.totalInputTokens,
          expectedTotalInput,
          `file_${i} expected ${expectedTotalInput} totalInputTokens without cross-file buffer corruption`
        )
      }
      // Verify file_0 tool-call spike redacted `{ cmd: "--password=abc\\ TAIL" }` end-to-end
      assert.equal(wave1[0].spikes.length, 1)
      assert.equal(wave1[0].spikes[0].argsSummary.includes('TAIL'), false)
      assert.equal(wave1[0].optimizationPrompt.includes('TAIL'), false)

      // Repeat concurrent wave -> all 16 must hit uncorrupted memo cache cleanly!
      const memoHitsBeforeWave2 = engine.getMetrics().diagnosisMemoHits ?? 0
      const wave2 = await Promise.all(targets.map((t) => engine.diagnosePipeline(t)))
      assert.equal(
        (engine.getMetrics().diagnosisMemoHits ?? 0) - memoHitsBeforeWave2,
        fileCount,
        'second concurrent wave must achieve 16/16 memo hits'
      )
      for (let i = 0; i < fileCount; i++) {
        assert.equal(wave2[i].badge.totalInputTokens, (100 + i) * linesPerFile)
      }

      // 3. P2-a & P2-b & P2-c: maxSingleLineBytes bounded streaming cap + async computeFastFileSignature + truthful metrics
      const boundedLineCursor = createIncrementalFileCursor({
        streamChunkBytes: 256,
        maxSingleLineBytes: 1024
      })
      const oversizedPath = path.join(dir, 'oversized-single-line.jsonl')
      const validBefore = makeClaudeJsonlLine({ id: 'ok-1', ts: 1000, input: 1500, output: 50 })
      const giantNonUsageBlob = JSON.stringify({ type: 'giant_blob', dump: 'G'.repeat(5000) })
      const validAfter = makeClaudeJsonlLine({ id: 'ok-2', ts: 2000, input: 2500, output: 70 })
      await fs.writeFile(
        oversizedPath,
        [validBefore, giantNonUsageBlob, validAfter].join('\n') + '\n',
        'utf8'
      )

      const ov1 = await boundedLineCursor.readAndParse(oversizedPath, 'claude')
      assert.ok(ov1)
      assert.equal(ov1.skippedOversizedLines, 1)
      assert.deepEqual(
        ov1.steps.map((s) => s.uncachedInputTokens),
        [1500, 2500],
        'oversized single line must be skipped in O(1) memory while preserving surrounding valid lines'
      )
      assert.equal(boundedLineCursor.getMetrics().oversizedLinesSkipped, 1)

      // Subsequent cache hit & incremental append after oversized line must preserve exact rolling prefix digest!
      const ovHit = await boundedLineCursor.readAndParse(oversizedPath, 'claude')
      assert.ok(ovHit)
      assert.equal(ovHit.readMode, 'cache-hit')
      assert.equal(ovHit.bytesRead, 0)
      assert.ok(ovHit.verificationBytesRead > 5000)
      assert.equal(ovHit.totalDiskBytesRead, ovHit.verificationBytesRead)

      await fs.appendFile(
        oversizedPath,
        makeClaudeJsonlLine({ id: 'ok-3', ts: 3000, input: 3500, output: 90 }) + '\n',
        'utf8'
      )
      const ovAppended = await boundedLineCursor.readAndParse(oversizedPath, 'claude')
      assert.ok(ovAppended)
      assert.equal(ovAppended.readMode, 'incremental')
      assert.deepEqual(
        ovAppended.steps.map((s) => s.uncachedInputTokens),
        [1500, 2500, 3500]
      )

      const asyncSig1 = await computeFastFileSignature(oversizedPath)
      assert.ok(typeof asyncSig1 === 'string' && asyncSig1.length > 10)
    })
  })
})
