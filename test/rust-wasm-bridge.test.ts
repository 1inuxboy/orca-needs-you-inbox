import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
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

function hasUnpairedUtf16Surrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++
      } else {
        return true
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function buildDeeplyNestedArrayJson(depth: number, leaf: string = '"leaf"'): string {
  return `${'['.repeat(depth)}${leaf}${']'.repeat(depth)}`
}

describe('Rust -> WebAssembly Core Engine & Bridge (rust-wasm-bridge)', () => {
  test('loads compiled src/needs_you_core.wasm synchronously (< 250 KB) and ignores untrusted files in process.cwd()', async () => {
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

    // Verify cwd independence & untrusted-cwd immunity: even if process.cwd() contains corrupt
    // `needs_you_core.wasm` and `src/needs_you_core.wasm`, authoritative `import.meta.url` wins.
    const procWithChdir = process as unknown as { cwd(): string; chdir?(dir: string): void }
    if (typeof procWithChdir.chdir === 'function') {
      const origCwd = procWithChdir.cwd()
      const bogusDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wasm-cwd-guard-'))
      try {
        await fs.mkdir(path.join(bogusDir, 'src'), { recursive: true })
        await fs.writeFile(path.join(bogusDir, 'needs_you_core.wasm'), 'CORRUPT_WASM_ROOT', 'utf8')
        await fs.writeFile(
          path.join(bogusDir, 'src', 'needs_you_core.wasm'),
          'CORRUPT_WASM_SRC',
          'utf8'
        )
        procWithChdir.chdir(bogusDir)
        const cwdIndependentEngine = createRustWasmEngine()
        assert.equal(
          cwdIndependentEngine.isWasmLoaded,
          true,
          `Expected WASM load to succeed from bogus cwd, got: ${cwdIndependentEngine.loadError}`
        )
        assert.equal(cwdIndependentEngine.hashSnapshotFnv1a64('foobar'), '85944171f73967e8')
      } finally {
        procWithChdir.chdir(origCwd)
        await fs.rm(bogusDir, { recursive: true, force: true })
      }
    }
  })

  test('hashSnapshotFnv1a64 matches canonical 64-bit FNV-1a test vectors and pure-TS fallback', () => {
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

  test('regression (P1): redacts backslash-escaped quotes inside JSON/CLI/header secrets and structured nested objects without leaking tails', () => {
    const home = '/Users/dev'

    // 1. JSON string value containing escaped double quotes
    const jsonEscapedQuote = '{"password":"secret\\"tail123","safe":"visible_ok"}'
    const rJsonWasm = redactSensitiveText(jsonEscapedQuote, home, 200)
    const rJsonJs = redactSensitiveTextJsFallback(jsonEscapedQuote, home, 200)
    assert.equal(rJsonWasm, '{"password":"[REDACTED]","safe":"visible_ok"}')
    assert.equal(rJsonJs, rJsonWasm)
    assert.equal(rJsonWasm.includes('tail123'), false)

    // 2. JSON string value ending with escaped backslash `\\` right before closing quote
    const jsonTrailingBackslash = '{"api_key":"secret_bs\\\\\\\\","user":"bob"}'
    const rBsWasm = redactSensitiveText(jsonTrailingBackslash, home, 200)
    const rBsJs = redactSensitiveTextJsFallback(jsonTrailingBackslash, home, 200)
    assert.equal(rBsWasm, '{"api_key":"[REDACTED]","user":"bob"}')
    assert.equal(rBsJs, rBsWasm)

    // 3. CLI flags with escaped double/single quotes
    const cliEscaped = '--password "secret\\"tail123" --api-key=\'key\\\'tail456\' --flag ok'
    const rCliWasm = redactSensitiveText(cliEscaped, home, 200)
    const rCliJs = redactSensitiveTextJsFallback(cliEscaped, home, 200)
    assert.equal(rCliWasm, '--password [REDACTED] --api-key=[REDACTED] --flag ok')
    assert.equal(rCliJs, rCliWasm)
    assert.equal(rCliWasm.includes('tail123'), false)
    assert.equal(rCliWasm.includes('tail456'), false)

    // 4. Authorization & unquoted key=value with escaped quotes, plus JSON-wrapped shell command
    const authEscaped = 'Authorization: "Bearer tok\\"tail789" secret="abc\\"xyz999"'
    assert.equal(
      redactSensitiveText(authEscaped, home, 200),
      'Authorization: [REDACTED] secret=[REDACTED]'
    )
    assert.equal(
      redactSensitiveTextJsFallback(authEscaped, home, 200),
      'Authorization: [REDACTED] secret=[REDACTED]'
    )

    const cmdObj = { CommandLine: 'deploy --password "inner\\"tail_secret" --env prod' }
    const rCmdVal = redactSensitiveValue(cmdObj, home, 200)
    assert.equal(rCmdVal.includes('inner'), false)
    assert.equal(rCmdVal.includes('tail_secret'), false)
    assert.ok(rCmdVal.includes('--env prod'))

    // 5. Recursive structured object/array redaction in redactSensitiveValue & balanced JSON container redaction
    const structuredInput: Record<string, unknown> = {
      action: 'connect',
      auth: { user: 'admin', nestedSecretVal: 'do_not_leak_alpha' },
      items: [
        { id: 1, clientSecret: ['part_one_leak', 'part_two_leak'] },
        { id: 2, password: 'secret"with"quotes_beta' }
      ]
    }
    const rStruct = redactSensitiveValue(structuredInput, home, 240)
    assert.equal(rStruct.includes('do_not_leak_alpha'), false)
    assert.equal(rStruct.includes('part_one_leak'), false)
    assert.equal(rStruct.includes('part_two_leak'), false)
    assert.equal(rStruct.includes('quotes_beta'), false)
    assert.ok(rStruct.includes('"auth":"[REDACTED]"'))
    assert.ok(rStruct.includes('"clientSecret":"[REDACTED]"'))

    // Direct JSON string passed to redactSensitiveText with nested object/array under secret key
    const rawNestedJson = JSON.stringify(structuredInput)
    const rNestedTextWasm = redactSensitiveText(rawNestedJson, home, 240)
    const rNestedTextJs = redactSensitiveTextJsFallback(rawNestedJson, home, 240)
    assert.equal(rNestedTextWasm.includes('do_not_leak_alpha'), false)
    assert.equal(rNestedTextWasm.includes('part_one_leak'), false)
    assert.equal(rNestedTextJs, rNestedTextWasm)
  })

  test('regression (P1): extracts usage from deeply nested JSONL lines (150-level native iterative & 2500-level per-line fallback) with zero silent drops', () => {
    const deep150 = buildDeeplyNestedArrayJson(150, '{"note":"deep"}')
    const ultraDeep2500 = buildDeeplyNestedArrayJson(2500, '42')

    // 1. Claude JSONL with 150-level (native WASM) & 2500-level (honest js-fallback replay) nested fields
    const claude150Only = `{"timestamp":"2026-12-22T10:00:01.000Z","extra":${deep150},"message":{"id":"msg_deep_150","nested":${deep150},"model":"claude-sonnet-4-6","usage":{"input_tokens":1200,"cache_read_input_tokens":3000,"output_tokens":200}}}\n`
    const claude150Scan = scanJsonlChunk(claude150Only, 'claude')
    assert.equal(claude150Scan.engine, 'wasm', '150-level nesting must execute natively in Rust WASM')
    assert.equal(claude150Scan.records.length, 1)

    const claudeDeepJsonl = [
      claude150Only.trimEnd(),
      `{"timestamp":"2026-12-22T10:00:02.000Z","ultra":${ultraDeep2500},"message":{"id":"msg_deep_2500","model":"claude-sonnet-4-6","usage":{"input_tokens":800,"cache_read_input_tokens":4000,"output_tokens":150}}}`
    ].join('\n')

    const claudeExpected = parseClaudeJsonlContent(claudeDeepJsonl)
    const claudeWasmScan = scanJsonlChunk(claudeDeepJsonl, 'claude', { flushTrailingLine: true })
    assert.equal(
      claudeWasmScan.engine,
      'js-fallback',
      'chunk triggering >2048-depth fallback replay must truthfully report engine=js-fallback'
    )
    assert.equal(claudeWasmScan.records.length, 2, 'neither 150-level nor 2500-level valid JSONL line may be dropped')
    const claudeFast = parseJsonlTranscriptFast(claudeDeepJsonl, 'claude')
    assert.deepEqual(claudeFast.steps, claudeExpected.steps)

    // 2. Antigravity JSONL with 150-level nested metadata
    const agyDeepJsonl = `{"type":"PLANNER_RESPONSE","step_index":7,"tree":${deep150},"created_at":"2026-12-23T02:00:10Z","model":"gemini-3-pro","input_tokens":2500,"output_tokens":410}\n`
    const agyExpected = parseAntigravityTranscriptJsonl(agyDeepJsonl)
    const agyFast = parseJsonlTranscriptFast(agyDeepJsonl, 'antigravity')
    assert.equal(agyFast.steps.length, 1)
    assert.deepEqual(agyFast.steps, agyExpected.steps)

    // 3. Codex JSONL interleaving normal line -> 2500-level fallback line -> duplicate normal line
    const codexDeepJsonl = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-deep-1', model: 'gpt-5-codex' } }),
      `{"type":"event_msg","timestamp":"2026-12-22T10:01:00.000Z","deep":${deep150},"payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":5000},"last_token_usage":{"input_tokens":4500,"cached_input_tokens":1500,"output_tokens":500}}}}`,
      `{"type":"event_msg","timestamp":"2026-12-22T10:01:05.000Z","ultra":${ultraDeep2500},"payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":9000},"last_token_usage":{"input_tokens":3600,"cached_input_tokens":1600,"output_tokens":400}}}}`,
      // Duplicate of total_tokens=9000 after fallback line must STILL be deduplicated!
      `{"type":"event_msg","timestamp":"2026-12-22T10:01:06.000Z","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":9000},"last_token_usage":{"input_tokens":3600,"cached_input_tokens":1600,"output_tokens":400}}}}`
    ].join('\n')

    const codexExpected = parseCodexJsonlContent(codexDeepJsonl)
    const codexScan = scanJsonlChunk(codexDeepJsonl, 'codex', { flushTrailingLine: true })
    assert.equal(codexScan.nextCodexLastTotalTokens, 9000)
    const codexFast = accumulateScannedJsonlRecords(codexScan.records, 'codex', codexScan.engine)
    assert.equal(codexFast.steps.length, 2)
    assert.deepEqual(codexFast.steps, codexExpected.steps)
  })

  test('regression (P2): preserves UTF-16 lone-surrogate dedupKey uniqueness and truncates paired/lone surrogates cleanly at <= 120 chars', () => {
    // 1. Two distinct lone surrogates in JSON `message.id` (\uD800 vs \uD801) must NOT collide onto U+FFFD
    const claudeLoneSurrogateIds = [
      '{"timestamp":"2026-12-22T10:00:01.000Z","message":{"id":"msg_\\uD800_alpha","model":"claude-sonnet-4-6","usage":{"input_tokens":100,"output_tokens":20}}}',
      '{"timestamp":"2026-12-22T10:00:02.000Z","message":{"id":"msg_\\uD801_alpha","model":"claude-sonnet-4-6","usage":{"input_tokens":200,"output_tokens":30}}}'
    ].join('\n')

    const expectedClaude = parseClaudeJsonlContent(claudeLoneSurrogateIds)
    const wasmScan = scanJsonlChunk(claudeLoneSurrogateIds, 'claude', { flushTrailingLine: true })
    assert.equal(wasmScan.records.length, 2)
    assert.equal(
      wasmScan.records[0].kind === 'step' ? wasmScan.records[0].dedupKey : null,
      'id:msg_\ud800_alpha'
    )
    assert.equal(
      wasmScan.records[1].kind === 'step' ? wasmScan.records[1].dedupKey : null,
      'id:msg_\ud801_alpha'
    )
    const fastClaude = parseJsonlTranscriptFast(claudeLoneSurrogateIds, 'claude')
    assert.equal(fastClaude.steps.length, 2)
    assert.deepEqual(fastClaude.steps, expectedClaude.steps)

    // 2. Paired astral surrogate (`🚀`, 2 UTF-16 code units) straddling truncation boundary (index 116..118 for maxChars=120)
    const straddlingEmoji = `${'a'.repeat(116)}🚀${'b'.repeat(30)}`
    const truncEmojiWasm = redactSensitiveText(straddlingEmoji, '/Users/dev', 120)
    const truncEmojiJs = redactSensitiveTextJsFallback(straddlingEmoji, '/Users/dev', 120)
    assert.equal(truncEmojiWasm, `${'a'.repeat(116)}...`)
    assert.equal(truncEmojiJs, truncEmojiWasm)
    assert.equal(hasUnpairedUtf16Surrogate(truncEmojiWasm), false)
    assert.ok(truncEmojiWasm.length <= 120)

    // 3. Unpaired lone high/low surrogates in raw JS input string (including at truncation boundary)
    const loneSurrogateInput = `prefix_\ud800_mid_\udc00_${'x'.repeat(130)}`
    const truncLoneWasm = redactSensitiveText(loneSurrogateInput, '/Users/dev', 120)
    const truncLoneJs = redactSensitiveTextJsFallback(loneSurrogateInput, '/Users/dev', 120)
    assert.equal(truncLoneWasm, truncLoneJs)
    assert.equal(hasUnpairedUtf16Surrogate(truncLoneWasm), false)
    assert.equal(truncLoneWasm.length, 120)
  })

  test('regression (R2 P0 & P1): Codex zero-usage watermark + A->B->omitted model sync across fallback, \\uXXXX-escaped JSON keys, and unquoted backslash-escaped secrets', () => {
    const ultraDeep2500 = buildDeeplyNestedArrayJson(2500, '7')

    // 1. P0: Codex zero-usage cumulative total_tokens=10 followed by 2500-deep fallback total_tokens=10,
    // PLUS model sequence `model-A` (session_meta) -> `model-B` (2500-deep fallback step) -> omitted (normal WASM step)
    const codexInterleavedJsonl = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: 'codex-r2-sync', model: 'model-A' }
      }),
      // Zero-usage line advances cumulative watermark to 10 without emitting a step
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-22T10:00:01.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 10 },
            last_token_usage: { input_tokens: 0, output_tokens: 0 }
          }
        }
      }),
      // 2500-deep line with same cumulative total_tokens=10 MUST be deduplicated (not double-counted!)
      `{"type":"event_msg","timestamp":"2026-12-22T10:00:02.000Z","ultra":${ultraDeep2500},"payload":{"type":"token_count","info":{"model":"model-X","total_token_usage":{"total_tokens":10},"last_token_usage":{"input_tokens":5,"output_tokens":5}}}}`,
      // 2500-deep line advancing total_tokens=50 and switching model to `model-B`
      `{"type":"event_msg","timestamp":"2026-12-22T10:00:03.000Z","ultra":${ultraDeep2500},"payload":{"type":"token_count","info":{"model":"model-B","total_token_usage":{"total_tokens":50},"last_token_usage":{"input_tokens":30,"output_tokens":10}}}}`,
      // Normal WASM line with model OMITTED must inherit `model-B` (NOT revert to `model-A`!)
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-22T10:00:04.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 90 },
            last_token_usage: { input_tokens: 35, output_tokens: 5 }
          }
        }
      })
    ].join('\n')

    const codexExpected = parseCodexJsonlContent(codexInterleavedJsonl)
    const codexWasmScan = scanJsonlChunk(codexInterleavedJsonl, 'codex', {
      flushTrailingLine: true
    })
    assert.equal(codexWasmScan.engine, 'js-fallback', 'fallback replay chunk must report engine=js-fallback truthfully')
    assert.equal(codexWasmScan.nextCodexLastTotalTokens, 90)
    const codexFast = accumulateScannedJsonlRecords(
      codexWasmScan.records,
      'codex',
      codexWasmScan.engine
    )
    assert.equal(codexFast.steps.length, 2, 'zero-usage total_tokens=10 watermark must suppress duplicate fallback step')
    assert.equal(codexFast.steps[0].logModel, 'model-B')
    assert.equal(codexFast.steps[1].logModel, 'model-B', 'omitted model after fallback B must stay model-B, not revert to model-A')
    assert.deepEqual(codexFast.steps, codexExpected.steps)
    assert.equal(codexFast.logModel, codexExpected.logModel)

    // Also verify pure-WASM Codex path (without 2500-deep fallback) on the exact same watermark + A->B->omitted rules
    const codexPureWasmJsonl = codexInterleavedJsonl.replaceAll(`"ultra":${ultraDeep2500},`, '')
    const codexPureExpected = parseCodexJsonlContent(codexPureWasmJsonl)
    const codexPureFast = parseJsonlTranscriptFast(codexPureWasmJsonl, 'codex')
    assert.equal(codexPureFast.engine, 'wasm')
    assert.deepEqual(codexPureFast.steps, codexPureExpected.steps)
    assert.equal(codexPureFast.logModel, 'model-B')

    // 2. P1: `\uXXXX`-escaped JSON key names & enum values across Claude, Codex, and Antigravity
    const claudeEscapedKeys =
      '{"timestamp":"2026-12-22T10:00:01.000Z","m\\u0065ssage":{"id":"msg_esc_1","model":"claude-sonnet-4-6","us\\u0061ge":{"input_\\u0074okens":420,"output_tokens":80}}}\n'
    assert.deepEqual(
      parseJsonlTranscriptFast(claudeEscapedKeys, 'claude').steps,
      parseClaudeJsonlContent(claudeEscapedKeys).steps
    )
    assert.equal(parseJsonlTranscriptFast(claudeEscapedKeys, 'claude').steps.length, 1)

    const codexEscapedKeys = [
      '{"type":"session_\\u006deta","payload":{"id":"codex-esc-1","model":"gpt-5-codex"}}',
      '{"type":"event_msg","timestamp":"2026-12-22T10:01:00.000Z","payload":{"type":"token_\\u0063ount","info":{"total_token_usage":{"total_tokens":500},"last_token_\\u0075sage":{"input_tokens":400,"output_tokens":100}}}}'
    ].join('\n')
    const codexEscFast = parseJsonlTranscriptFast(codexEscapedKeys, 'codex')
    const codexEscExpected = parseCodexJsonlContent(codexEscapedKeys)
    assert.equal(codexEscFast.steps.length, 1)
    assert.equal(codexEscFast.sessionMetaId, 'codex-esc-1')
    assert.deepEqual(codexEscFast.steps, codexEscExpected.steps)

    const agyEscapedKeys =
      '{"type":"PLANNER_\\u0052ESPONSE","step_index":0,"created_at":"2026-12-23T02:00:10Z","model":"gemini-3-pro","input_\\u0074okens":700,"cache_\\u0072ead_tokens":1300,"output_\\u0074okens":90}\n'
    assert.deepEqual(
      parseJsonlTranscriptFast(agyEscapedKeys, 'antigravity').steps,
      parseAntigravityTranscriptJsonl(agyEscapedKeys).steps
    )
    assert.equal(parseJsonlTranscriptFast(agyEscapedKeys, 'antigravity').steps.length, 1)

    // 3. P1: Unquoted backslash-escaped spaces & delimiters in CLI flags, key=val assignments, and Authorization
    const home = '/Users/dev'
    const unquotedCliEsc = 'cli --password secret\\ tail123 --api-key=tok\\;part2 --user bob'
    assert.equal(
      redactSensitiveText(unquotedCliEsc, home, 200),
      'cli --password [REDACTED] --api-key=[REDACTED] --user bob'
    )
    assert.equal(
      redactSensitiveTextJsFallback(unquotedCliEsc, home, 200),
      'cli --password [REDACTED] --api-key=[REDACTED] --user bob'
    )

    const unquotedAssignEsc =
      'password=secret\\ tail123 secret=alpha\\,beta456, pwd=ends_with_bs\\\\ next=ok'
    assert.equal(
      redactSensitiveText(unquotedAssignEsc, home, 200),
      'password=[REDACTED] secret=[REDACTED], pwd=[REDACTED] next=ok'
    )
    assert.equal(
      redactSensitiveTextJsFallback(unquotedAssignEsc, home, 200),
      'password=[REDACTED] secret=[REDACTED], pwd=[REDACTED] next=ok'
    )

    const unquotedAuthEsc = 'Authorization: Basic cred\\ tail789; status=200'
    assert.equal(
      redactSensitiveText(unquotedAuthEsc, home, 200),
      'Authorization: [REDACTED]; status=200'
    )
    assert.equal(
      redactSensitiveTextJsFallback(unquotedAuthEsc, home, 200),
      'Authorization: [REDACTED]; status=200'
    )
  })

  test('regression (R3 P1 & P2): pre-stringify leaf redaction, JSON-double-escaped \\\\  unquoted secrets, and truthful fallback engine metric', () => {
    const home = '/Users/dev'
    const fallbackEngine = createRustWasmEngine(null)

    // 1. Exact Codex repro: `{ cmd: "--password=abc\\ TAIL" }` via redactSensitiveValue (leaf redaction before JSON.stringify)
    const objRepro = {
      cmd: '--password=abc\\ TAIL',
      nested: ['run --api-key sec\\ TAIL2 --verbose'],
      extraMap: new Map([['shellArg', 'password=my\\ TAIL3 next=ok']])
    }
    const rValWasm = redactSensitiveValue(objRepro, home, 240)
    const rValJs = fallbackEngine.redactSensitiveValue(objRepro, home, 240)
    assert.equal(rValWasm.includes('TAIL'), false, `Leaked TAIL in WASM redactSensitiveValue: ${rValWasm}`)
    assert.equal(rValWasm.includes('abc'), false)
    assert.equal(rValJs, rValWasm)
    assert.ok(rValWasm.includes('{"cmd":"--password=[REDACTED]"'))
    assert.ok(rValWasm.includes('--verbose'))
    assert.ok(rValWasm.includes('next=ok'))

    // 2. Defense-in-depth: already-JSON.stringify'd string `{"cmd":"--password=abc\\\\ TAIL"}` passed directly to redactSensitiveText
    const preStringified = JSON.stringify({
      cmd: '--password=abc\\ TAIL --flag ok',
      assign: 'secret=xyz\\;TAIL_B; keep=1',
      auth: 'Authorization: Bearer tok\\ TAIL_C',
      literalBsEnd: 'password=ends_in_bs\\\\ keep_after=1'
    })
    const rPreWasm = redactSensitiveText(preStringified, home, 300)
    const rPreJs = redactSensitiveTextJsFallback(preStringified, home, 300)
    assert.equal(rPreWasm.includes('TAIL'), false, `Leaked TAIL in pre-stringified JSON: ${rPreWasm}`)
    assert.equal(rPreWasm.includes('ends_in_bs'), false)
    assert.ok(rPreWasm.includes('--flag ok'))
    assert.ok(rPreWasm.includes('keep=1'))
    assert.ok(rPreWasm.includes('keep_after=1'))
    assert.equal(rPreJs, rPreWasm)

    // 3. Honest `engine` metric: normal/150-deep line reports 'wasm', lone-surrogate or >2048-deep fallback replay reports 'js-fallback'
    const normalChunk =
      '{"timestamp":"2026-12-22T10:00:01.000Z","message":{"id":"msg_ok","model":"claude-sonnet-4-6","usage":{"input_tokens":10,"output_tokens":5}}}\n'
    const fallbackChunk =
      '{"timestamp":"2026-12-22T10:00:01.000Z","message":{"id":"msg_\\uD800_lone","model":"claude-sonnet-4-6","usage":{"input_tokens":10,"output_tokens":5}}}\n'
    assert.equal(scanJsonlChunk(normalChunk, 'claude').engine, 'wasm')
    assert.equal(scanJsonlChunk(fallbackChunk, 'claude').engine, 'js-fallback')
  })

  test('scanJsonlChunk & parseJsonlTranscriptFast match existing Antigravity, Claude Code, and Codex parsers 100%', () => {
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

    const emojiOffset = fullBytes.lastIndexOf(Buffer.from('🎯', 'utf8'))
    assert.ok(emojiOffset > 0)
    const splitPoint = emojiOffset + 2

    const chunk1 = fullBytes.subarray(0, splitPoint)
    const res1 = scanJsonlChunk(chunk1, 'claude')
    assert.equal(res1.engine, 'wasm')
    assert.equal(res1.records.length, 1)
    assert.ok(res1.trailingPartialBytes > 0)
    assert.equal(res1.consumedBytes + res1.trailingPartialBytes, chunk1.byteLength)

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
      const decoded = largeJsonlBytes.toString('utf8')
      const r = parseClaudeJsonlContent(decoded)
      jsStepCount = r.steps.length
    }
    const jsScanMs = (performance.now() - tJsStart) / scanIterations

    assert.equal(wasmRecCount, 160)
    assert.equal(jsStepCount, 80)

    const redactSamples: string[] = []
    for (let i = 0; i < 2000; i++) {
      redactSamples.push(
        `cmd_${i} --api-key="topsecret_${i}" Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig_${i} C:\\Users\\dev\\repo_${i}\\src\\index.ts user_${i}@corp.example.com sk-proj1234567890abcdef`
      )
    }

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
