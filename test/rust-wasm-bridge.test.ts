import { assert, describe, test } from 'orca/testing'

import {
  accumulateScannedJsonlRecords,
  createRustWasmEngine,
  getRustWasmByteLength,
  getRustWasmLoadError,
  hashSnapshotFnv1a64,
  hashSnapshotFnv1a64BigInt,
  hashSnapshotFnv1a64JsFallback,
  isRustWasmLoaded,
  parseJsonlTranscriptFast,
  redactSensitiveText,
  redactSensitiveTextJsFallback,
  redactSensitiveValue,
  scanJsonlChunk,
  scanJsonlChunkJsFallback,
  type ScannedJsonlRecord
} from '../src/rust-wasm-bridge.ts'
import {
  parseAntigravityTranscriptJsonl,
  parseClaudeJsonlContent,
  parseCodexJsonlContent,
  sanitizeToolArgsForPrompt
} from '../src/token-diagnostics.ts'

describe('Rust -> WebAssembly Core Engine & Bridge (rust-wasm-bridge)', () => {
  test('loads compiled src/needs_you_core.wasm synchronously (< 250 KB) with zero load errors', () => {
    assert.equal(
      isRustWasmLoaded(),
      true,
      `Expected Rust WASM to load cleanly, got error: ${getRustWasmLoadError()}`
    )
    assert.equal(getRustWasmLoadError(), null)
    const byteLen = getRustWasmByteLength()
    assert.ok(byteLen > 1024, `Expected non-trivial WASM binary size, got ${byteLen}`)
    assert.ok(
      byteLen < 250 * 1024,
      `Expected WASM binary < 250 KB, got ${(byteLen / 1024).toFixed(2)} KB`
    )
  })

  test('hashSnapshotFnv1a64 matches canonical 64-bit FNV-1a test vectors and pure-TS fallback', () => {
    // Official FNV-1a 64-bit test vectors
    assert.equal(hashSnapshotFnv1a64(''), 'cbf29ce484222325')
    assert.equal(hashSnapshotFnv1a64('a'), 'af63dc4c8601ec8c')
    assert.equal(hashSnapshotFnv1a64('foobar'), '85944171f73967e8')
    assert.equal(hashSnapshotFnv1a64BigInt('foobar'), 0x85944171f73967e8n)

    const unicodePayload = JSON.stringify({
      active: [{ key: 'task:PROJ-88', title: '跨 Bot 协同审批与增量索引 🚀', count: 42 }],
      completed: []
    })
    const wasmHex = hashSnapshotFnv1a64(unicodePayload)
    const jsHex = hashSnapshotFnv1a64JsFallback(unicodePayload)
    assert.equal(wasmHex, jsHex)
    assert.equal(wasmHex.length, 16)

    // Identical digest when passed as raw UTF-8 Uint8Array
    assert.equal(hashSnapshotFnv1a64(Buffer.from(unicodePayload, 'utf8')), wasmHex)
  })

  test('redactSensitiveText & redactSensitiveValue match sanitizeToolArgsForPrompt across all security & boundary rules', () => {
    const winHome = 'C:\\Users\\dev'
    const posixHome = '/Users/owner-box'

    const cases: Array<{ input: unknown; home: string; label: string }> = [
      {
        label: 'Basic Authorization header',
        home: posixHome,
        input: 'curl -H "Authorization: Basic dXNlcjpwYXNz" https://api.example.com'
      },
      {
        label: 'Bearer token & Authorization assignment',
        home: posixHome,
        input: 'Authorization=Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sigXYZ123'
      },
      {
        label: 'CLI flags and email redaction',
        home: posixHome,
        input: 'cli --password hunter2 --api-key="topsecret99" --user alice.dev@example.org'
      },
      {
        label: 'CLI flag followed by another flag (--token --verbose)',
        home: posixHome,
        input: 'runner --token --verbose --client-secret=\'s3cr3t!\' --ok'
      },
      {
        label: 'Quoted password with spaces & unquoted secret=ab',
        home: posixHome,
        input: 'password: "p@ss w0rd" secret=ab'
      },
      {
        label: 'URL basic-auth user:pass@host',
        home: posixHome,
        input: 'git clone https://deploy:s3cr3tPass@github.com/example/repo.git'
      },
      {
        label: 'All secret token prefixes (ghp_, github_pat_, sk-, AKIA, ASIA, xoxb-, JWT)',
        home: posixHome,
        input: [
          `ghp_${'a1B2'.repeat(9)}`,
          `github_pat_${'c3D4'.repeat(7)}`,
          `sk-${'e5F6'.repeat(6)}`,
          'AKIA0123456789ABCDEF',
          'ASIAFEDCBA9876543210',
          'xoxb-123456789012-abcdefABCDEF',
          'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig_99'
        ].join(' ')
      },
      {
        label: 'Non-secret words ending/starting with partial keywords (author, total_tokens) preserved',
        home: posixHome,
        input: JSON.stringify({ author: 'alice', total_tokens: 12345, api_key: 'secret_val' })
      },
      {
        label: 'Cross-platform home directories (/Users/*, /home/*, C:\\Users\\*)',
        home: posixHome,
        input: 'cat /Users/alice/secret/id_rsa /home/bob/.config/creds.json C:\\Users\\charlie\\secrets.txt'
      },
      {
        label: 'Windows same-prefix raw path boundary (dev vs dev-admin)',
        home: winHome,
        input: 'type C:\\Users\\dev\\a.txt C:\\Users\\dev-admin\\secret.txt'
      },
      {
        label: 'Windows same-prefix JSON-escaped path boundary',
        home: winHome,
        input: { own: 'C:\\Users\\dev\\a.txt', other: 'C:\\Users\\dev-admin\\secret.txt' }
      },
      {
        label: 'POSIX same-prefix path boundary',
        home: '/Users/dev',
        input: 'cat /Users/dev/a.txt /Users/dev-admin/secret.txt'
      },
      {
        label: 'Control characters, newlines, CJK UTF-16 truncation at <= 120 chars',
        home: winHome,
        input: `读取文件\n\t\x07 C:\\Users\\dev\\project\\${'中文目录_segment_'.repeat(15)}`
      }
    ]

    for (const c of cases) {
      const expected = sanitizeToolArgsForPrompt(c.input, c.home)
      const actualWasm = redactSensitiveValue(c.input, c.home, 120)
      const rawStr = typeof c.input === 'string' ? c.input : JSON.stringify(c.input)
      const actualJs = redactSensitiveTextJsFallback(rawStr, c.home, 120)
      assert.equal(actualWasm, expected, `WASM mismatch on [${c.label}]`)
      assert.equal(actualJs, expected, `JS fallback mismatch on [${c.label}]`)
      assert.ok(actualWasm.length <= 120, `Expected <= 120 chars on [${c.label}]`)
    }
  })

  test('scanJsonlChunk & parseJsonlTranscriptFast match existing Antigravity, Claude Code, and Codex parsers 100%', () => {
    // 1. Antigravity transcript with step_index dedup, nested usage, thinking_tokens, and non-usage lines
    const agyJsonl = [
      JSON.stringify({ type: 'USER_INPUT', text: 'hello world' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-23T02:00:10Z',
        model: 'gemini-3-flash',
        input_tokens: 1200,
        cache_read_tokens: 4000,
        output_tokens: 150
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-23T02:00:12Z',
        model: 'gemini-3-flash',
        input_tokens: 1200,
        cache_read_tokens: 4000,
        output_tokens: 300,
        thinking_tokens: 80
      }),
      JSON.stringify({
        type: 'STEP_SUMMARY',
        timestamp: '2026-12-23T02:00:40.250+08:00',
        model: 'gemini-4-carbon-medium',
        usage: {
          input_tokens: 5800,
          cache_read_input_tokens: 31200,
          cache_creation_input_tokens: 500,
          output_tokens: 720,
          thinking_tokens: 220
        }
      }),
      '{malformed_line_should_be_ignored'
    ].join('\n')

    const agyExpected = parseAntigravityTranscriptJsonl(agyJsonl)
    const agyFast = parseJsonlTranscriptFast(agyJsonl, 'antigravity')
    assert.equal(agyFast.engine, 'wasm')
    assert.deepEqual(agyFast.steps, agyExpected.steps)
    assert.equal(agyFast.logModel, agyExpected.logModel)

    // 2. Claude Code JSONL with streaming message.id dedup, huge tool_result line, and malformed trailing line
    const claudeJsonl = [
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', content: '\u001b[32mOK\u001b[0m '.repeat(500) }] }
      }),
      JSON.stringify({
        timestamp: '2026-12-22T10:00:01.000Z',
        message: {
          id: 'msg_01ABC',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 500,
            cache_creation_input_tokens: 1000,
            cache_read_input_tokens: 2000,
            output_tokens: 40
          }
        }
      }),
      JSON.stringify({
        timestamp: '2026-12-22T10:00:02.000Z',
        message: {
          id: 'msg_01ABC',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 500,
            cache_creation_input_tokens: 1000,
            cache_read_input_tokens: 2000,
            output_tokens: 350,
            output_tokens_details: { thinking_tokens: 150 }
          }
        }
      }),
      '{"timestamp":"2026-12-22T10:00:03.000Z","message":{"id":"msg_partial'
    ].join('\n')

    const claudeExpected = parseClaudeJsonlContent(claudeJsonl)
    const claudeFast = parseJsonlTranscriptFast(claudeJsonl, 'claude')
    assert.equal(claudeFast.engine, 'wasm')
    assert.deepEqual(claudeFast.steps, claudeExpected.steps)
    assert.equal(claudeFast.logModel, claudeExpected.logModel)

    // 3. Codex JSONL with session_meta, monotonic total_tokens dedup, and cached_input_tokens subtraction
    const codexJsonl = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-thread-99', model: 'gpt-5-codex' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-22T10:01:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 10_500 },
            last_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 4_000,
              cache_write_input_tokens: 1_000,
              output_tokens: 500,
              reasoning_output_tokens: 200
            }
          }
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-22T10:01:01.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 10_500 },
            last_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 4_000,
              cache_write_input_tokens: 1_000,
              output_tokens: 500,
              reasoning_output_tokens: 200
            }
          }
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-22T10:02:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            model: 'gpt-5-codex-high',
            total_token_usage: { total_tokens: 25_000 },
            last_token_usage: {
              input_tokens: 14_000,
              cached_input_tokens: 10_000,
              cache_write_input_tokens: 0,
              output_tokens: 500,
              reasoning_output_tokens: 100
            }
          }
        }
      })
    ].join('\n')

    const codexExpected = parseCodexJsonlContent(codexJsonl)
    const codexFast = parseJsonlTranscriptFast(codexJsonl, 'codex')
    assert.equal(codexFast.engine, 'wasm')
    assert.deepEqual(codexFast.steps, codexExpected.steps)
    assert.equal(codexFast.logModel, codexExpected.logModel)
    assert.equal(codexFast.sessionMetaId, codexExpected.sessionMetaId)
  })

  test('scanJsonlChunk handles incremental byte-offset streaming across split partial lines & multi-byte UTF-8 boundaries', () => {
    const fullLines = [
      JSON.stringify({
        timestamp: '2026-12-22T10:00:01.000Z',
        message: {
          id: 'msg_stream_1',
          model: 'claude-opus-4-6',
          note: '跨字节边界测试 🚀🔥 中文上下文',
          usage: { input_tokens: 2000, cache_read_input_tokens: 8000, output_tokens: 120 }
        }
      }),
      JSON.stringify({
        timestamp: '2026-12-22T10:00:05.000Z',
        message: {
          id: 'msg_stream_2',
          model: 'claude-opus-4-6',
          note: '第二条消息含多字节 UTF-8 字符 🎯✨',
          usage: { input_tokens: 1500, cache_read_input_tokens: 9500, output_tokens: 240 }
        }
      })
    ]
    const fullBytes = Buffer.from(`${fullLines.join('\n')}\n`, 'utf8')

    // Split deliberately right in the middle of a multi-byte UTF-8 sequence inside line 2!
    const emojiOffset = fullBytes.lastIndexOf(Buffer.from('🎯', 'utf8'))
    assert.ok(emojiOffset > 0)
    const splitPoint = emojiOffset + 2 // inside 4-byte UTF-8 sequence of 🎯

    // Chunk 1: [0 .. splitPoint) -> contains complete line 1 + partial line 2 (no trailing '\n')
    const chunk1 = fullBytes.subarray(0, splitPoint)
    const res1 = scanJsonlChunk(chunk1, 'claude')
    assert.equal(res1.engine, 'wasm')
    assert.equal(res1.records.length, 1)
    assert.ok(res1.trailingPartialBytes > 0)
    assert.equal(res1.consumedBytes + res1.trailingPartialBytes, chunk1.byteLength)

    // Next incremental read starts at `parsedByteOffset = res1.consumedBytes`
    const parsedByteOffset = res1.consumedBytes
    const chunk2 = fullBytes.subarray(parsedByteOffset)
    const res2 = scanJsonlChunk(chunk2, 'claude')
    assert.equal(res2.engine, 'wasm')
    assert.equal(res2.records.length, 1)
    assert.equal(res2.trailingPartialBytes, 0)
    assert.equal(parsedByteOffset + res2.consumedBytes, fullBytes.byteLength)

    const combined: ScannedJsonlRecord[] = [...res1.records, ...res2.records]
    const accumulated = accumulateScannedJsonlRecords(combined, 'claude')
    const expected = parseClaudeJsonlContent(fullBytes.toString('utf8'))
    assert.deepEqual(accumulated.steps, expected.steps)
  })

  test('automatic pure-TS fallback works seamlessly when WASM bytes are unavailable', () => {
    const fallbackEngine = createRustWasmEngine(null)
    assert.equal(fallbackEngine.isWasmLoaded, false)
    assert.ok(fallbackEngine.loadError !== null)

    const sample = 'curl -H "Authorization: Bearer sk-abcdef1234567890" /Users/alice/app.ts'
    assert.equal(
      fallbackEngine.redactSensitiveText(sample, '/Users/alice'),
      redactSensitiveText(sample, '/Users/alice')
    )
    assert.equal(
      fallbackEngine.hashSnapshotFnv1a64('snapshot-payload'),
      hashSnapshotFnv1a64('snapshot-payload')
    )

    const jsonl = `${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 0,
      created_at: '2026-12-23T02:00:10Z',
      model: 'gemini-3-pro',
      input_tokens: 900,
      output_tokens: 110
    })}\n`
    const fbScan = fallbackEngine.scanJsonlChunk(jsonl, 'antigravity')
    const wasmScan = scanJsonlChunk(jsonl, 'antigravity')
    assert.equal(fbScan.engine, 'js-fallback')
    assert.equal(wasmScan.engine, 'wasm')
    assert.deepEqual(fbScan.records, wasmScan.records)
  })

  test('micro-benchmark: Rust WASM vs JS throughput on large multi-MB JSONL scanning & multi-pattern redaction', () => {
    // Build a realistic ~4.5 MB Claude Code JSONL transcript (800 lines: heavy tool outputs + 160 usage events)
    const lines: string[] = []
    const bigToolOutput = `{"status":"ok","stdout":"${'line_output_with_ansi_\\u001b[32mPASS\\u001b[0m_'.repeat(110)}"}`
    for (let i = 0; i < 800; i++) {
      if (i % 5 === 0) {
        lines.push(
          JSON.stringify({
            timestamp: '2026-12-30T03:30:00.000Z',
            message: {
              id: `msg_bench_${Math.floor(i / 10)}`,
              model: 'claude-sonnet-4-6',
              content: [{ type: 'text', text: 'Analyzing workspace diagnostics and incremental cursor '.repeat(25) }],
              usage: {
                input_tokens: 1800 + i,
                cache_creation_input_tokens: 400,
                cache_read_input_tokens: 45_000 + i * 10,
                output_tokens: 320,
                output_tokens_details: { thinking_tokens: 110 }
              }
            }
          })
        )
      } else {
        lines.push(
          `{"type":"user","timestamp":"2026-12-30T03:30:01.000Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_${i}","content":${JSON.stringify(bigToolOutput)}}]}}`
        )
      }
    }
    const largeJsonlString = `${lines.join('\n')}\n`
    const largeJsonlBytes = Buffer.from(largeJsonlString, 'utf8')

    // Warmup
    scanJsonlChunk(largeJsonlBytes, 'claude')
    scanJsonlChunkJsFallback(largeJsonlBytes, 'claude')
    parseClaudeJsonlContent(largeJsonlString)

    const scanIterations = 8
    const tWasmStart = performance.now()
    let wasmRecCount = 0
    for (let it = 0; it < scanIterations; it++) {
      const r = scanJsonlChunk(largeJsonlBytes, 'claude')
      wasmRecCount = r.records.length
    }
    const wasmScanMs = (performance.now() - tWasmStart) / scanIterations

    const tJsStart = performance.now()
    let jsStepCount = 0
    for (let it = 0; it < scanIterations; it++) {
      // Include UTF-8 Buffer -> string decode to reflect real disk read -> parseClaudeJsonlContent cost
      const decoded = largeJsonlBytes.toString('utf8')
      const r = parseClaudeJsonlContent(decoded)
      jsStepCount = r.steps.length
    }
    const jsScanMs = (performance.now() - tJsStart) / scanIterations

    assert.equal(wasmRecCount, 160)
    assert.equal(jsStepCount, 80) // 160 streaming records across 80 unique msg_bench_<k> IDs

    // Multi-pattern redaction benchmark (2,000 invocations without memo-cache shortcut)
    const redactSamples: string[] = []
    for (let i = 0; i < 2000; i++) {
      redactSamples.push(
        `cmd_${i} --api-key="topsecret_${i}" Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig_${i} C:\\Users\\dev\\repo_${i}\\src\\index.ts user_${i}@corp.example.com sk-proj1234567890abcdef`
      )
    }

    // Warmup
    redactSensitiveText(redactSamples[0], 'C:\\Users\\dev', 120)
    redactSensitiveTextJsFallback(redactSamples[0], 'C:\\Users\\dev', 120)

    const tRedactWasm0 = performance.now()
    for (let i = 0; i < redactSamples.length; i++) {
      redactSensitiveText(redactSamples[i], 'C:\\Users\\dev', 120)
    }
    const wasmRedactMs = performance.now() - tRedactWasm0

    const tRedactJs0 = performance.now()
    for (let i = 0; i < redactSamples.length; i++) {
      redactSensitiveTextJsFallback(redactSamples[i], 'C:\\Users\\dev', 120)
    }
    const jsRedactMs = performance.now() - tRedactJs0

    // Snapshot FNV-1a 64-bit hash benchmark on large payload
    const tHashWasm0 = performance.now()
    let hWasm = ''
    for (let i = 0; i < 20; i++) {
      hWasm = hashSnapshotFnv1a64(largeJsonlBytes)
    }
    const wasmHashMs = (performance.now() - tHashWasm0) / 20

    const tHashJs0 = performance.now()
    let hJs = ''
    for (let i = 0; i < 20; i++) {
      hJs = hashSnapshotFnv1a64JsFallback(largeJsonlBytes)
    }
    const jsHashMs = (performance.now() - tHashJs0) / 20
    assert.equal(hWasm, hJs)

    console.info(
      `[rust-wasm-bridge benchmark] payload=${(largeJsonlBytes.byteLength / (1024 * 1024)).toFixed(2)}MB | ` +
        `JSONL scan: WASM=${wasmScanMs.toFixed(2)}ms vs JS=${jsScanMs.toFixed(2)}ms (${(jsScanMs / Math.max(0.01, wasmScanMs)).toFixed(2)}x) | ` +
        `Redact x2000: WASM=${wasmRedactMs.toFixed(2)}ms vs JS=${jsRedactMs.toFixed(2)}ms (${(jsRedactMs / Math.max(0.01, wasmRedactMs)).toFixed(2)}x) | ` +
        `FNV1a-64 hash: WASM=${wasmHashMs.toFixed(2)}ms vs JS=${jsHashMs.toFixed(2)}ms (${(jsHashMs / Math.max(0.01, wasmHashMs)).toFixed(2)}x)`
    )
  })
})
